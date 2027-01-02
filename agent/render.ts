import { spawn } from 'node:child_process'
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalizeEffect } from './cut-plan.js'
import { STYLES } from './styles.js'

/**
 * Real video editing: the nine catalogue looks, rendered with ffmpeg.
 *
 * Each style is a filter graph validated against ffmpeg (local 7.x and the
 * sprite's 8.x). One request = one clip + one slug; the clip is probed first so
 * the graph can be sized to the source (longest side capped, dimensions snapped
 * to multiples of 8 so every crop/tile stays exact).
 *
 * Env:
 *   FFMPEG_PATH            default `ffmpeg` (the sprite has /usr/bin/ffmpeg)
 *   FFPROBE_PATH           default `ffprobe`
 *   MAX_UPLOAD_MB          default `80`
 *   RENDER_MAX_SIDE        default `1280` (longest side of the rendered MP4)
 *   RENDER_MAX_SECONDS     default `30`   (longer clips are trimmed)
 *   RENDER_TIMEOUT_MS      default `120000`
 *   TRANSFER_FRAME_SIDE    default `768`  (longest side of the frame sent to the AI model)
 *   TRANSFER_FRAME_TIMEOUT_MS default `30000`
 */

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg'
const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe'

export const MAX_UPLOAD_BYTES = Number(process.env.MAX_UPLOAD_MB || 80) * 1024 * 1024
export const RENDER_MAX_SECONDS = Number(process.env.RENDER_MAX_SECONDS || 30)
const RENDER_MAX_SIDE = Number(process.env.RENDER_MAX_SIDE || 1280)
const RENDER_TIMEOUT_MS = Number(process.env.RENDER_TIMEOUT_MS || 120000)
const TRANSFER_FRAME_SIDE = Number(process.env.TRANSFER_FRAME_SIDE || 768)
const TRANSFER_FRAME_TIMEOUT_MS = Number(process.env.TRANSFER_FRAME_TIMEOUT_MS || 30000)

export type ErrorStatus = 400 | 413 | 422 | 500 | 504

export class VideoError extends Error {
  status: ErrorStatus

  constructor(status: ErrorStatus, message: string) {
    super(message)
    this.name = 'VideoError'
    this.status = status
  }
}

export type VideoInfo = { width: number; height: number; duration: number }

function capture(bin: string, args: string[], timeoutMs: number): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, timeoutMs)

    child.stdout.on('data', (d: Buffer) => {
      stdout += d.toString()
    })
    child.stderr.on('data', (d: Buffer) => {
      stderr += d.toString()
      if (stderr.length > 8000) stderr = stderr.slice(-8000)
    })
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (timedOut) return reject(new VideoError(504, 'The video service timed out.'))
      if (code !== 0) return reject(new VideoError(500, `${bin} exited with code ${code}: ${stderr.trim().slice(-600)}`))
      resolve({ stdout, stderr })
    })
  })
}

export async function probeVideo(path: string): Promise<VideoInfo> {
  let stdout: string
  try {
    const result = await capture(
      FFPROBE,
      [
        '-v',
        'error',
        '-select_streams',
        'v:0',
        '-show_entries',
        'stream=width,height:stream_tags=rotate:stream_side_data=rotation',
        '-show_entries',
        'format=duration',
        '-of',
        'json',
        path,
      ],
      15000,
    )
    stdout = result.stdout
  } catch (err) {
    if (err instanceof VideoError && err.status === 504) throw err
    throw new VideoError(422, "Couldn't read that video. Try an MP4, MOV or WebM clip.")
  }

  let raw: {
    streams?: { width?: number; height?: number; tags?: { rotate?: string }; side_data_list?: { rotation?: number }[] }[]
    format?: { duration?: string }
  }
  try {
    raw = JSON.parse(stdout) as typeof raw
  } catch {
    throw new VideoError(422, "Couldn't read that video. Try an MP4, MOV or WebM clip.")
  }

  const stream = raw.streams?.[0]
  if (!stream?.width || !stream?.height) {
    throw new VideoError(422, "That file doesn't contain a video track.")
  }

  let width = stream.width
  let height = stream.height
  // Phones record portrait video as landscape pixels plus a rotation flag;
  // ffmpeg auto-rotates on decode, so size the graph from the displayed frame.
  const rotation = Math.abs(
    Number(stream.side_data_list?.find((d) => typeof d.rotation === 'number')?.rotation ?? stream.tags?.rotate ?? 0),
  )
  if (rotation % 180 === 90) [width, height] = [height, width]

  const duration = Number(raw.format?.duration)
  return { width, height, duration: Number.isFinite(duration) && duration > 0 ? duration : 0 }
}

// Snap output dimensions to multiples of 8 (libx264 wants even; the
// kaleidoscope graph divides by 8 for its mirrored quarter).
function fit(width: number, height: number, maxSide: number): { w: number; h: number } {
  const scale = Math.min(1, maxSide / Math.max(width, height))
  const snap = (v: number) => Math.max(8, Math.round((v * scale) / 8) * 8)
  return { w: snap(width), h: snap(height) }
}

const BASE = (w: number, h: number) => `scale=${w}:${h}:flags=lanczos,setsar=1`

/** The look-only part of a style graph, assuming the frame is already w×h. */
export function styleChain(slug: string, w: number, h: number): string {
  switch (slug) {
    case 'vhs':
      return `eq=saturation=1.5:contrast=1.08:gamma=0.96,rgbashift=rh=4:gh=0:bh=-5:edge=wrap,drawgrid=w=iw:h=4:t=1:c=black@0.22,vignette=PI/5,noise=alls=8:allf=t+u`
    case 'aspect-ratio-switch':
      return `drawbox=x=0:y=0:w=iw:h=48:color=black:t=fill,drawbox=x=0:y=ih-48:w=iw:h=48:color=black:t=fill`
    case 'fisheye':
      return `lenscorrection=cx=0.5:cy=0.5:k1=-0.22:k2=-0.05:i=bilinear:fc=black`
    case 'kaleidoscope':
      // quarter strip -> mirrored -> tiled 2x2 -> slow spin
      return `scale=${w / 2}:${h / 2},crop=${w / 4}:${h / 2}:${w / 8}:0,hflip,scale=${w}:${h}:flags=bilinear,crop=${w / 2}:${h}:${w / 4}:0,hflip,tile=2x2,rotate=a='0.5*sin(2*PI*t/6)':c=black:ow=${w}:oh=${h}`
    case 'slit-scan':
      return `rgbashift=rh=8:gh=4:bh=-8:edge=wrap,tmix=frames=6:weights='1 2 3 4 5 6',hue=h='40*sin(2*PI*t/3)':s=1.3`
    case 'wigglegram':
      return `rotate=a='0.022*sin(2*PI*t*1.5)':c=black:ow=${w}:oh=${h},scale=w='trunc(iw*1.08/2)*2':h='trunc(ih*1.08/2)*2':eval=frame,crop=${w}:${h}`
    case 'morphing':
      return `gblur=sigma=2,colorbalance=rs=0.15:bs=-0.1,eq=saturation=1.35:contrast=1.05`
    case 'trip':
      return `fps=24,zoompan=z='min(zoom+0.0015,1.25)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=${w}x${h}:fps=24,hue=h='t*20':s=1.5`
    case 'void':
      return `eq=saturation=0:contrast=1.25,pad=iw+40:ih+40:20:20:color=white,noise=alls=6:allf=t+u,vignette=PI/6`
    default:
      throw new VideoError(422, `Unknown style "${slug}".`)
  }
}

export function styleGraph(slug: string, w: number, h: number): string {
  return `${BASE(w, h)},${styleChain(slug, w, h)}`
}

/** True when a slug has a real ffmpeg recipe (every catalogued style does). */
export function canRender(slug: string): boolean {
  return STYLES.some((s) => s.slug === slug)
}

/** Render one style over the clip at `inputPath`, writing an H.264/AAC MP4. */
export async function renderStyle(inputPath: string, outputPath: string, slug: string): Promise<void> {
  if (!canRender(slug)) throw new VideoError(422, `Unknown style "${slug}".`)
  const info = await probeVideo(inputPath)
  const { w, h } = fit(info.width, info.height, RENDER_MAX_SIDE)

  const args = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-i',
    inputPath,
    '-t',
    String(RENDER_MAX_SECONDS),
    '-vf',
    styleGraph(slug, w, h),
    '-r',
    '30',
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '20',
    '-pix_fmt',
    'yuv420p',
    '-movflags',
    '+faststart',
    '-map',
    '0:v:0',
    '-map',
    '0:a?',
    '-c:a',
    'aac',
    '-b:a',
    '128k',
    outputPath,
  ]

  try {
    await capture(FFMPEG, args, RENDER_TIMEOUT_MS)
  } catch (err) {
    if (err instanceof VideoError && err.status === 504) {
      throw new VideoError(504, 'Rendering took too long. Try a shorter clip.')
    }
    if (err instanceof VideoError) throw new VideoError(500, 'The render failed on the video service.')
    throw err
  }
}

async function hasAudio(path: string): Promise<boolean> {
  try {
    const { stdout } = await capture(FFPROBE, ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', path], 10000)
    return stdout.trim().length > 0
  } catch {
    return false
  }
}

/** Output cap for a timestamp cut, in seconds. */
export const CUT_MAX_SECONDS = Number(process.env.CUT_MAX_SECONDS || 90)
const CUT_TIMEOUT_MS = Number(process.env.CUT_TIMEOUT_MS || 150000)
const CUT_FPS = Number(process.env.CUT_FPS || 30)
const FADE_SECONDS = 0.25
const FLASH_SECONDS = 0.18
const XFADE_SECONDS: Record<string, number> = { dissolve: 0.4, whip: 0.2 }

export type CutSource = { path: string; info?: VideoInfo }
export type CutProgress = (done: number, total: number, label: string) => void
const SCENE_THRESHOLD = Number(process.env.SCENE_THRESHOLD || 0.3)
const DETECT_MAX_SECONDS = Number(process.env.DETECT_MAX_SECONDS || 240)
type CutTransition = 'dissolve' | 'whip' | 'flash' | 'fade'
export type CutSegment = {
  source?: number
  start: number
  end: number
  effect?: string
  /** Playback speed multiplier (0.25–4): 0.5 is slow motion, 2 is fast forward. */
  speed?: number
  reverse?: boolean
  /** How this segment enters the edit. `dissolve` and `whip` overlap the neighbour. */
  transition?: CutTransition
}

/** atempo only takes 0.5–2 per instance, so extreme speeds are chained. */
function atempo(speed: number): string {
  const parts: number[] = []
  let left = speed
  while (left > 2) {
    parts.push(2)
    left /= 2
  }
  while (left < 0.5) {
    parts.push(0.5)
    left /= 0.5
  }
  parts.push(left)
  return parts.map((p) => `atempo=${p.toFixed(4)}`).join(',')
}

/** Extra look recipes beyond the nine catalogued styles, for b-roll energy. */
function energyChain(slug: string, w: number, h: number): string | null {
  if (slug === 'punch-in') {
    // snap zoom over the first 24 frames, then hold
    return `scale=w='trunc(iw*(1+0.1*min(n,24)/24)/2)*2':h=-2:eval=frame,crop=${w}:${h}`
  }
  if (slug === 'shake') {
    // handheld jitter: wobble a slightly larger crop window
    const pad = Math.max(8, Math.round(Math.min(w, h) * 0.03))
    const cw = w - pad * 2
    const ch = h - pad * 2
    return `crop=${cw}:${ch}:x='${pad}+${pad - 2}*sin(n*2.1)':y='${pad}+${pad - 3}*sin(n*2.9+1.3)'`
  }
  return null
}

function effectChain(slug: string, w: number, h: number): string {
  return energyChain(slug, w, h) ?? styleChain(slug, w, h)
}

/**
 * Cut one or more clips down to the requested ranges and join them into one
 * edit. Every range can carry its own style effect, playback speed, reversal
 * and transition. Ranges are rendered one at a time to an intermediate file
 * (so a source can be reused any number of times, effects that resize the
 * frame never break the join, and slow-motion gets exact frame pacing), then
 * the pieces are joined: straight cuts are stream-copied, while dissolves and
 * whip pans overlap neighbours with xfade/acrossfade. Dip-to-black and white
 * flash are baked into the pieces. If the ranges add up to more than
 * CUT_MAX_SECONDS the tail is dropped.
 */
export async function cutClips(inputs: CutSource[], outputPath: string, segments: CutSegment[], onProgress?: CutProgress): Promise<void> {
  if (inputs.length === 0) throw new VideoError(422, 'No source clip was given.')
  if (segments.length === 0) throw new VideoError(422, 'No usable time range was found in that instruction.')

  const infos: VideoInfo[] = []
  for (const input of inputs) infos.push(input.info ?? (await probeVideo(input.path)))
  const first = infos[0]
  if (!(first.width > 0 && first.height > 0)) throw new VideoError(422, "Couldn't read the video dimensions.")
  const { w, h } = fit(first.width, first.height, RENDER_MAX_SIDE)
  // Pad to the canvas so clips with different aspect ratios keep their shape.
  const VIDEO = `scale=${w}:${h}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1`

  let remaining = CUT_MAX_SECONDS
  const ranges: (CutSegment & { source: number; speed: number; span: number; out: number })[] = []
  for (const s of segments) {
    if (remaining <= 0.05) break
    const source = Math.max(0, Math.min(inputs.length - 1, Math.trunc(s.source ?? 0)))
    const speed = Math.max(0.25, Math.min(4, Number.isFinite(s.speed) ? (s.speed as number) : 1))
    const start = Math.max(0, s.start)
    const span = Math.min(s.end - s.start, remaining * speed)
    if (!(span >= 0.1)) continue
    const out = span / speed
    ranges.push({ ...s, source, speed, start, span, out })
    remaining -= out
  }
  if (ranges.length === 0) throw new VideoError(422, 'The requested range starts past the end of the video.')

  const sound = await Promise.all(inputs.map((i) => hasAudio(i.path)))
  const tmp = await mkdtemp(join(tmpdir(), 'clippity-cut-'))
  try {
    const files: string[] = []
    for (let i = 0; i < ranges.length; i++) {
      const r = ranges[i]
      const speed = r.speed
      const outDur = r.out.toFixed(3)
      const enter = r.transition
      const leave = ranges[i + 1]?.transition
      const effect = r.effect ? normalizeEffect(r.effect) : undefined

      const vf: string[] = ['setpts=PTS-STARTPTS', VIDEO, `fps=${CUT_FPS}`]
      if (r.reverse) vf.push('reverse')
      if (r.reverse || speed !== 1) vf.push(`setpts=PTS/${speed.toFixed(4)}`, `fps=${CUT_FPS}`)
      if (effect) vf.push(effectChain(effect, w, h), `fps=${CUT_FPS}`)
      if (enter === 'fade') vf.push(`fade=t=in:st=0:d=${FADE_SECONDS}`)
      if (enter === 'flash') vf.push(`fade=t=in:st=0:d=${FLASH_SECONDS}:color=white`)
      if (leave === 'fade') vf.push(`fade=t=out:st=${Math.max(0, r.out - FADE_SECONDS).toFixed(3)}:d=${FADE_SECONDS}`)
      if (leave === 'flash') vf.push(`fade=t=out:st=${Math.max(0, r.out - FLASH_SECONDS).toFixed(3)}:d=${FLASH_SECONDS}:color=white`)
      vf.push(`scale=${w}:${h}`, 'setsar=1', 'format=yuv420p')

      const SILENCE = `anullsrc=r=48000:cl=stereo,atrim=duration=${outDur},asetpts=PTS-STARTPTS,aformat=sample_fmts=fltp:channel_layouts=stereo`
      let af: string
      if (sound[r.source]) {
        af = 'asetpts=PTS-STARTPTS,aresample=48000:async=1,aformat=sample_fmts=fltp:channel_layouts=stereo'
        if (r.reverse) af += ',areverse'
        if (speed !== 1) af += `,${atempo(speed)}`
        af += `,apad,atrim=duration=${outDur},asetpts=PTS-STARTPTS`
      } else {
        af = SILENCE
      }
      if (enter === 'fade' || enter === 'flash') af += `,afade=t=in:st=0:d=${FADE_SECONDS}`
      if (leave === 'fade' || leave === 'flash') af += `,afade=t=out:st=${Math.max(0, r.out - FADE_SECONDS).toFixed(3)}:d=${FADE_SECONDS}`

      const graph = `[0:v]${vf.join(',')}[v];${sound[r.source] ? '[0:a]' : ''}${af}[a]`
      const file = join(tmp, `seg${i}.mp4`)
      await capture(
        FFMPEG,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-y',
          '-ss',
          r.start.toFixed(3),
          '-t',
          r.span.toFixed(3),
          '-i',
          inputs[r.source].path,
          '-filter_complex',
          graph,
          '-map',
          '[v]',
          '-map',
          '[a]',
          '-t',
          outDur,
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-crf',
          '20',
          '-pix_fmt',
          'yuv420p',
          '-c:a',
          'aac',
          '-b:a',
          '128k',
          '-ar',
          '48000',
          '-ac',
          '2',
          file,
        ],
        CUT_TIMEOUT_MS,
      ).catch(async (err) => {
        if (sound[r.source]) {
          // A clip may advertise audio we can't decode; fall back to silence.
          const fadeTails = enter === 'fade' || enter === 'flash' ? `,afade=t=in:st=0:d=${FADE_SECONDS}` : ''
          const fadeLeave = leave === 'fade' || leave === 'flash' ? `,afade=t=out:st=${Math.max(0, r.out - FADE_SECONDS).toFixed(3)}:d=${FADE_SECONDS}` : ''
          const silent = `${graph.replace(/\[0:a\][^;]*\[a\]$/, `${SILENCE}${fadeTails}${fadeLeave}[a]`)}`
          if (silent !== graph) {
            return capture(
              FFMPEG,
              [
                '-hide_banner',
                '-loglevel',
                'error',
                '-y',
                '-ss',
                r.start.toFixed(3),
                '-t',
                r.span.toFixed(3),
                '-i',
                inputs[r.source].path,
                '-filter_complex',
                silent,
                '-map',
                '[v]',
                '-map',
                '[a]',
                '-t',
                outDur,
                '-c:v',
                'libx264',
                '-preset',
                'veryfast',
                '-crf',
                '20',
                '-pix_fmt',
                'yuv420p',
                '-c:a',
                'aac',
                '-b:a',
                '128k',
                '-ar',
                '48000',
                '-ac',
                '2',
                file,
              ],
              CUT_TIMEOUT_MS,
            )
          }
        }
        throw err
      })
      files.push(file)
      onProgress?.(i + 1, ranges.length, `Rendering scene ${i + 1} of ${ranges.length}`)
    }

    const overlap = ranges.some((r, i) => i > 0 && (r.transition === 'dissolve' || r.transition === 'whip'))
    if (files.length === 1) {
      await copyFile(files[0], outputPath)
    } else if (!overlap) {
      const list = join(tmp, 'list.txt')
      await writeFile(list, files.map((f) => `file '${f.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n'))
      try {
        await capture(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-movflags', '+faststart', outputPath], CUT_TIMEOUT_MS)
      } catch {
        // Unusual pixel formats can refuse a stream copy; re-encode the join instead.
        const labels = files.map((_, i) => `[${i}:v][${i}:a]`).join('')
        await capture(
          FFMPEG,
          [
            '-hide_banner',
            '-loglevel',
            'error',
            '-y',
            ...files.flatMap((f) => ['-i', f]),
            '-filter_complex',
            `${labels}concat=n=${files.length}:v=1:a=1[v][a]`,
            '-map',
            '[v]',
            '-map',
            '[a]',
            '-c:v',
            'libx264',
            '-preset',
            'veryfast',
            '-crf',
            '20',
            '-pix_fmt',
            'yuv420p',
            '-c:a',
            'aac',
            '-b:a',
            '128k',
            '-movflags',
            '+faststart',
            outputPath,
          ],
          CUT_TIMEOUT_MS,
        )
      }
    } else {
      const durs: number[] = []
      for (const f of files) durs.push((await probeVideo(f)).duration)
      const chains: string[] = []
      let vcur = '[0:v]'
      let acur = '[0:a]'
      let total = durs[0]
      for (let i = 1; i < files.length; i++) {
        const t = ranges[i].transition
        const di = durs[i]
        const vlabel = `[v${i}]`
        const alabel = `[a${i}]`
        if (t === 'dissolve' || t === 'whip') {
          const d = Math.min(XFADE_SECONDS[t], total * 0.5, di * 0.5)
          const kind = t === 'whip' ? 'smoothleft' : 'fade'
          chains.push(`${vcur}[${i}:v]xfade=transition=${kind}:duration=${d.toFixed(3)}:offset=${Math.max(0, total - d).toFixed(3)}${vlabel}`)
          chains.push(`${acur}[${i}:a]acrossfade=d=${d.toFixed(3)}:c1=tri:c2=tri${alabel}`)
          total = total + di - d
        } else {
          chains.push(`${vcur}[${i}:v]concat=n=2:v=1:a=0${vlabel}`)
          chains.push(`${acur}[${i}:a]concat=n=2:v=0:a=1${alabel}`)
          total += di
        }
        vcur = vlabel
        acur = alabel
      }
      await capture(
        FFMPEG,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-y',
          ...files.flatMap((f) => ['-i', f]),
          '-filter_complex',
          chains.join(';'),
          '-map',
          vcur,
          '-map',
          acur,
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-crf',
          '20',
          '-pix_fmt',
          'yuv420p',
          '-c:a',
          'aac',
          '-b:a',
          '128k',
          '-movflags',
          '+faststart',
          outputPath,
        ],
        CUT_TIMEOUT_MS,
      )
    }
  } catch (err) {
    if (err instanceof VideoError && err.status === 504) throw new VideoError(504, 'Cutting took too long. Try a shorter range or upload a shorter clip.')
    if (err instanceof VideoError) {
      console.error('cut failed:', err.message)
      throw new VideoError(422, 'The cut failed on that clip. Try a different range or clip.')
    }
    throw err
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => {})
  }
}

/** Single-clip convenience wrapper around `cutClips`. */
export async function cutVideo(inputPath: string, outputPath: string, segments: CutSegment[]): Promise<void> {
  await cutClips([{ path: inputPath }], outputPath, segments)
}

/**
 * Find where a reference video cuts, from its visual scene changes. Returns
 * the cut times in seconds (without 0 or the duration) plus the duration itself.
 */
export async function detectCuts(path: string, duration?: number): Promise<{ duration: number; cuts: number[] }> {
  const info = duration && duration > 0 ? { duration } : await probeVideo(path)
  const total = info.duration
  if (!(total > 0)) return { duration: 0, cuts: [] }
  const limit = Math.min(total, DETECT_MAX_SECONDS)
  let stdout = ''
  try {
    const result = await capture(
      FFMPEG,
      [
        '-hide_banner',
        '-nostats',
        '-loglevel',
        'error',
        '-t',
        limit.toFixed(3),
        '-i',
        path,
        '-an',
        '-sn',
        '-dn',
        '-vf',
        `scale=320:-2,select='gt(scene,${SCENE_THRESHOLD})',metadata=print:file=-`,
        '-f',
        'null',
        '-',
      ],
      60000,
    )
    stdout = result.stdout
  } catch (err) {
    if (err instanceof VideoError && err.status === 504) throw err
    console.error('scene detection failed:', err instanceof Error ? err.message : err)
    return { duration: total, cuts: [] }
  }
  const cuts: number[] = []
  for (const line of stdout.split(/\r?\n/)) {
    const m = line.match(/pts_time:\s*([\d.]+)/)
    if (!m) continue
    const t = Number(m[1])
    if (!Number.isFinite(t) || t < 0.2 || t > limit - 0.2) continue
    cuts.push(Math.round(t * 1000) / 1000)
  }
  cuts.sort((a, b) => a - b)
  return { duration: total, cuts }
}

/**
 * Grab one representative frame for an AI restyle. Hugging Face Inference
 * Providers has no video-in / video-out model, so the frame becomes the first
 * frame of a freshly animated clip. `input` may be a local path or an http(s)
 * URL; the frame is capped to `TRANSFER_FRAME_SIDE` on its longest side and
 * written as a JPEG.
 */
export async function grabFrame(input: string, outputPath: string, seconds = 0): Promise<void> {
  const args = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-ss',
    String(seconds),
    '-i',
    input,
    '-frames:v',
    '1',
    '-vf',
    `scale='min(${TRANSFER_FRAME_SIDE},iw)':-2`,
    '-q:v',
    '3',
    outputPath,
  ]

  try {
    await capture(FFMPEG, args, TRANSFER_FRAME_TIMEOUT_MS)
  } catch (err) {
    if (err instanceof VideoError && err.status === 504) {
      throw new VideoError(504, 'Reading a frame from the clip took too long. Try a shorter clip.')
    }
    if (err instanceof VideoError) throw new VideoError(422, "Couldn't read a frame from that clip.")
    throw err
  }
}
