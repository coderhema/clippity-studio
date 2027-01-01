import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { VideoError } from './render.js'

/**
 * Pull a source clip from a link so it can be cut with ffmpeg.
 *
 * Direct media URLs (an .mp4 on a CDN, a signed storage link, ...) are fetched
 * straight into a temp file with a size ceiling. Anything else — YouTube,
 * Vimeo, a social post — goes through yt-dlp (installed on the sprite under
 * ~/.local/bin), which resolves the page to a single downloadable MP4.
 *
 * Env:
 *   YTDLP_PATH        default `yt-dlp` (found on PATH on the sprite) falling back to `python3 -m yt_dlp`
 *   CUT_DOWNLOAD_MB   default `150`  (max bytes downloaded for a cut)
 *   CUT_DOWNLOAD_TIMEOUT_MS default `90000`
 *   CUT_MAX_HEIGHT    default `720`  (yt-dlp format ceiling)
 */

const YTDLP = process.env.YTDLP_PATH || (existsSync('/home/sprite/.local/bin/yt-dlp') ? '/home/sprite/.local/bin/yt-dlp' : 'yt-dlp')
const DOWNLOAD_BYTES = Number(process.env.CUT_DOWNLOAD_MB || 150) * 1024 * 1024
const DOWNLOAD_TIMEOUT_MS = Number(process.env.CUT_DOWNLOAD_TIMEOUT_MS || 90000)
const MAX_HEIGHT = Number(process.env.CUT_MAX_HEIGHT || 720)

const DIRECT = /\.(mp4|m4v|mov|webm|mkv)(?:\?|#|$)/i
const YT_HOSTS = /(?:youtube\.com|youtu\.be|youtube-nocookie\.com)/i

function run(bin: string, args: string[], timeoutMs: number): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, timeoutMs)
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()))
    child.stderr.on('data', (d: Buffer) => {
      stderr += d.toString()
      if (stderr.length > 6000) stderr = stderr.slice(-6000)
    })
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (timedOut) return reject(Object.assign(new Error('download timed out'), { timedOut: true }))
      resolve({ code: code ?? 1, stdout, stderr })
    })
  })
}

function ytDlp(): { bin: string; prefix: string[] } {
  return existsSync(YTDLP) ? { bin: YTDLP, prefix: [] } : { bin: 'python3', prefix: ['-m', 'yt_dlp'] }
}

/** Download a direct media URL with a hard byte cap and timeout. */
export async function fetchDirect(url: string, dir: string): Promise<string> {
  let res: Response
  try {
    res = await fetch(url, {
      redirect: 'follow',
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; Clippity/1.0; +https://github.com/coderhema/clippity-studio)', accept: 'video/*,*/*;q=0.8' },
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    })
  } catch (err) {
    const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')
    throw timedOut ? new VideoError(504, 'Downloading that link took too long. Try a shorter clip or upload the file.') : new VideoError(422, "Couldn't download that link. Check that it is public and points at a video file.")
  }
  if (!res.ok || !res.body) {
    throw new VideoError(422, `That link answered ${res.status}. Use a public video link, or upload the file.`)
  }
  const type = res.headers.get('content-type') || ''
  if (/^(text\/html|application\/json|text\/xml)/i.test(type)) {
    throw new VideoError(422, "That link is a web page, not a video file. YouTube and other pages are fetched separately — try again or upload the file.")
  }
  const declared = Number(res.headers.get('content-length') || 0)
  if (declared > DOWNLOAD_BYTES) {
    throw new VideoError(413, `That video is too large to fetch (limit ${Math.round(DOWNLOAD_BYTES / (1024 * 1024))} MB). Upload a shorter clip instead.`)
  }
  const chunks: Uint8Array[] = []
  let total = 0
  const reader = res.body.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > DOWNLOAD_BYTES) {
        await reader.cancel().catch(() => {})
        throw new VideoError(413, `That video is too large to fetch (limit ${Math.round(DOWNLOAD_BYTES / (1024 * 1024))} MB). Upload a shorter clip instead.`)
      }
      chunks.push(value)
    }
  } catch (err) {
    if (err instanceof VideoError) throw err
    throw new VideoError(504, 'Downloading that link was interrupted. Try again.')
  }
  if (total === 0) throw new VideoError(422, 'That link returned an empty file.')
  const buf = Buffer.concat(chunks, total)
  const ext = (url.split(/[?#]/)[0].match(/\.(mp4|m4v|mov|webm|mkv)$/i)?.[1] || 'mp4').toLowerCase()
  const path = join(dir, `source.${ext}`)
  await writeFile(path, buf)
  return path
}

/** Resolve a page URL (YouTube, Vimeo, ...) to a local MP4 via yt-dlp. */
export async function fetchWithYtDlp(url: string, dir: string): Promise<string> {
  await mkdir(dir, { recursive: true })
  const tool = ytDlp()
  const outTpl = join(dir, 'source.%(ext)s')
  const args = [
    ...tool.prefix,
    '--no-playlist',
    '--no-progress',
    '--no-warnings',
    '--socket-timeout',
    '20',
    '--retries',
    '2',
    '--max-filesize',
    `${Math.round(DOWNLOAD_BYTES / (1024 * 1024))}M`,
    '-f',
    `bv*[height<=${MAX_HEIGHT}][ext=mp4]+ba[ext=m4a]/b[height<=${MAX_HEIGHT}][ext=mp4]/b[height<=${MAX_HEIGHT}]/b`,
    '--merge-output-format',
    'mp4',
    '-o',
    outTpl,
    url,
  ]
  // YouTube sometimes wants a different player client from datacenter IPs.
  if (YT_HOSTS.test(url)) args.push('--extractor-args', 'youtube:player_client=web_safari,android,web')
  let result: { code: number; stdout: string; stderr: string }
  try {
    result = await run(tool.bin, args, DOWNLOAD_TIMEOUT_MS)
  } catch (err) {
    if (err instanceof Error && 'timedOut' in err) {
      throw new VideoError(504, 'Fetching that link took too long. Try a shorter clip or a direct video file.')
    }
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') throw new VideoError(500, 'The link fetcher (yt-dlp) is not installed on the video service.')
    throw new VideoError(500, "Couldn't start the link fetcher.")
  }
  await mkdir(dir, { recursive: true })
  const files = (await readdir(dir)).filter((f) => f.startsWith('source.'))
  if (result.code !== 0 || files.length === 0) {
    const tail = result.stderr || result.stdout
    if (/larger than max-filesize|File is larger than/i.test(tail)) {
      throw new VideoError(413, `That video is too large to fetch (limit ${Math.round(DOWNLOAD_BYTES / (1024 * 1024))} MB). Upload a shorter clip instead.`)
    }
    if (/Sign in to confirm|not a bot|cookies|login required|Private video|Video unavailable|age/i.test(tail)) {
      throw new VideoError(422, "That site wouldn't hand the video to a server (it wants a signed-in browser). Upload the file or paste a direct MP4 link.")
    }
    if (/Unsupported URL/i.test(tail)) throw new VideoError(422, "That link isn't a video page we can fetch. Try a YouTube link, a direct MP4, or upload the file.")
    console.error('yt-dlp failed:', tail.slice(-800))
    throw new VideoError(422, "Couldn't fetch that link. Make sure it is public, or upload the file.")
  }
  // Prefer the merged mp4 when yt-dlp left more than one file.
  files.sort((a, b) => (a.endsWith('.mp4') ? -1 : 1) - (b.endsWith('.mp4') ? -1 : 1))
  const first = files[0]
  const path = join(dir, first)
  const info = await stat(path)
  if (info.size > DOWNLOAD_BYTES) throw new VideoError(413, 'That video is too large to fetch. Upload a shorter clip instead.')
  return path
}

/** Get a link's video onto disk, picking the right fetcher for the URL. */
export async function fetchSource(url: string, dir: string): Promise<string> {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new VideoError(422, "That doesn't look like a link.")
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new VideoError(422, 'Only http(s) links can be fetched.')
  }
  if (DIRECT.test(parsed.pathname) || /mime=video|\.m3u8|\.mpd/i.test(parsed.search)) {
    return fetchDirect(url, dir)
  }
  if (YT_HOSTS.test(parsed.hostname)) return fetchWithYtDlp(url, dir)
  // Unknown page host: yt-dlp knows many sites; if it fails, try a direct fetch.
  try {
    return await fetchWithYtDlp(url, dir)
  } catch (err) {
    if (err instanceof VideoError && err.status === 504) throw err
    return fetchDirect(url, dir)
  }
}
