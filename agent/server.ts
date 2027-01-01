import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveSuggest } from './agent.js'
import { cutModelEnabled, planCut } from './cut-plan.js'
import { HF_SETUP_URL, hfEnabled, transferVideo } from './connectors/huggingface.js'
import { nvidiaEnabled } from './connectors/nvidia.js'
import { memoryEnabled, remember } from './connectors/pinecone.js'
import { MAX_UPLOAD_BYTES, VideoError, cutVideo, grabFrame, probeVideo, renderStyle } from './render.js'
import { fetchSource } from './source.js'
import { STYLES } from './styles.js'

const app = new Hono()

app.use('*', cors())

function chatMode(): 'nvidia' | 'openai' | 'local' {
  if (nvidiaEnabled()) return 'nvidia'
  if (process.env.OPENAI_API_KEY) return 'openai'
  return 'local'
}

app.get('/health', (c) =>
  c.json({
    ok: true,
    service: 'clippity-agent',
    chat: chatMode(),
    memory: memoryEnabled(),
    transfer: hfEnabled(),
    cut: true,
    cutModel: cutModelEnabled(),
  }),
)

const VALID_SLUGS = new Set(STYLES.map((s) => s.slug))
const MAX_UPLOAD_LABEL = `${Math.round(MAX_UPLOAD_BYTES / (1024 * 1024))} MB`
const TOO_LARGE = `That clip is too large. Keep uploads under ${MAX_UPLOAD_LABEL}.`
const TEMP_EXT = /^\.[a-z0-9]{1,5}$/i
// Base64 inflates the clip by a third; the extracted frame is far smaller.
const MAX_TRANSFER_CHARS = 30 * 1024 * 1024
const DATA_URI = /^data:video\/[\w.+-]+;base64,/i
// The starting frame is taken just inside the clip so short videos still yield one.
const FRAME_AT_SECONDS = 0.5

// Real editing: upload a clip and a style slug, get back a rendered H.264 MP4
// produced by ffmpeg on this machine (see render.ts for the look recipes).
app.post('/render', async (c) => {
  const declared = Number(c.req.header('content-length') || 0)
  // multipart adds boundaries and headers around the file itself
  if (declared > MAX_UPLOAD_BYTES + 1024 * 1024) return c.json({ error: TOO_LARGE }, 413)

  let form: FormData
  try {
    form = await c.req.formData()
  } catch {
    return c.json({ error: 'Expected a multipart form with a video "file" and a style "slug".' }, 400)
  }

  const upload = form.get('file')
  if (!(upload instanceof File) || upload.size === 0) return c.json({ error: 'Attach a video file to render.' }, 422)
  if (upload.size > MAX_UPLOAD_BYTES) return c.json({ error: TOO_LARGE }, 413)

  const slug = typeof form.get('slug') === 'string' ? (form.get('slug') as string) : ''
  if (!VALID_SLUGS.has(slug)) return c.json({ error: `Unknown style "${slug}".` }, 422)

  const dir = await mkdtemp(join(tmpdir(), 'clippity-render-'))
  try {
    const ext = extname(upload.name || '').toLowerCase()
    const inputPath = join(dir, TEMP_EXT.test(ext) ? `input${ext}` : 'input.bin')
    const outputPath = join(dir, 'out.mp4')
    await writeFile(inputPath, new Uint8Array(await upload.arrayBuffer()))
    await renderStyle(inputPath, outputPath, slug)
    const mp4 = await readFile(outputPath)
    return c.body(new Uint8Array(mp4), 200, {
      'content-type': 'video/mp4',
      'content-length': String(mp4.byteLength),
      'content-disposition': `attachment; filename="clippity-${slug}.mp4"`,
      'cache-control': 'no-store',
    })
  } catch (err) {
    if (err instanceof VideoError) return c.json({ error: err.message }, err.status)
    console.error('render failed:', err)
    return c.json({ error: 'The render failed on the video service.' }, 500)
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

// Timestamp cutting: give it a clip (upload, base64 data URI or a link —
// YouTube and friends are fetched with yt-dlp) and an instruction like
// "cut from 0:05 to 0:12 and 0:30-0:40". The instruction becomes keep-ranges
// (parser or NVIDIA), ffmpeg trims and joins them, and the MP4 comes back with
// the resolved ranges in the x-cut-segments header.
app.post('/cut', async (c) => {
  const declared = Number(c.req.header('content-length') || 0)
  if (declared > MAX_UPLOAD_BYTES + 1024 * 1024) return c.json({ error: TOO_LARGE }, 413)

  let instruction = ''
  let url = ''
  let upload: File | null = null
  let dataUri = ''
  const type = c.req.header('content-type') || ''
  if (type.includes('multipart/form-data')) {
    let form: FormData
    try {
      form = await c.req.formData()
    } catch {
      return c.json({ error: 'Expected a multipart form with a video "file" and an "instruction".' }, 400)
    }
    const f = form.get('file')
    if (f instanceof File && f.size > 0) upload = f
    instruction = typeof form.get('instruction') === 'string' ? (form.get('instruction') as string) : ''
    url = typeof form.get('url') === 'string' ? ((form.get('url') as string) || '').trim() : ''
    dataUri = typeof form.get('video') === 'string' ? ((form.get('video') as string) || '').trim() : ''
  } else {
    let body: { url?: unknown; video?: unknown; instruction?: unknown }
    try {
      body = await c.req.json()
    } catch {
      return c.json({ error: 'Expected JSON with "url" (or "video") and "instruction".' }, 400)
    }
    instruction = typeof body?.instruction === 'string' ? body.instruction : ''
    url = typeof body?.url === 'string' ? body.url.trim() : ''
    dataUri = typeof body?.video === 'string' ? body.video.trim() : ''
  }

  if (!instruction.trim()) return c.json({ error: 'Say where to cut, for example "0:05 to 0:12".' }, 422)
  if (upload && upload.size > MAX_UPLOAD_BYTES) return c.json({ error: TOO_LARGE }, 413)
  if (dataUri && dataUri.length > MAX_TRANSFER_CHARS) return c.json({ error: 'That clip is too large to upload. Try a shorter one.' }, 413)
  if (!upload && !url && !dataUri) return c.json({ error: 'Give a video link or upload a clip to cut.' }, 422)

  const dir = await mkdtemp(join(tmpdir(), 'clippity-cut-'))
  try {
    let inputPath: string
    if (upload) {
      const ext = extname(upload.name || '').toLowerCase()
      inputPath = join(dir, TEMP_EXT.test(ext) ? `input${ext}` : 'input.bin')
      await writeFile(inputPath, new Uint8Array(await upload.arrayBuffer()))
    } else if (dataUri) {
      if (!DATA_URI.test(dataUri)) return c.json({ error: "'video' must be a base64 video data URI." }, 422)
      inputPath = join(dir, 'input.bin')
      await writeFile(inputPath, Buffer.from(dataUri.slice(dataUri.indexOf(',') + 1), 'base64'))
    } else {
      inputPath = await fetchSource(url, dir)
    }

    const info = await probeVideo(inputPath)
    if (!(info.duration > 0)) return c.json({ error: "Couldn't measure that clip, so timestamps can't be resolved." }, 422)
    const plan = await planCut(instruction.trim(), info.duration)
    if (plan.segments.length === 0) {
      return c.json({ error: `Couldn't find a time range in that instruction. Try "0:05 to 0:12" — the clip is ${Math.round(info.duration)}s long.` }, 422)
    }

    const outputPath = join(dir, 'cut.mp4')
    await cutVideo(inputPath, outputPath, plan.segments)
    const mp4 = await readFile(outputPath)
    const span = plan.segments.reduce((n, s) => n + (s.end - s.start), 0)
    return c.body(new Uint8Array(mp4), 200, {
      'content-type': 'video/mp4',
      'content-length': String(mp4.byteLength),
      'content-disposition': 'attachment; filename="clippity-cut.mp4"',
      'cache-control': 'no-store',
      'access-control-expose-headers': 'x-cut-segments,x-cut-source,x-cut-duration',
      'x-cut-segments': JSON.stringify(plan.segments),
      'x-cut-source': plan.source,
      'x-cut-duration': String(Math.round(info.duration * 100) / 100),
      'x-cut-output': String(Math.round(span * 100) / 100),
    })
  } catch (err) {
    if (err instanceof VideoError) return c.json({ error: err.message }, err.status)
    console.error('cut failed:', err)
    return c.json({ error: 'The cut failed on the video service.' }, 500)
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

// Record a style the visitor picked for a prompt, so later similar prompts
// surface it first. Accepted from the UI on card pick; never blocks the deck.
app.post('/remember', async (c) => {
  let body: { prompt?: unknown; slug?: unknown; slugs?: unknown }
  try {
    body = await c.req.json()
  } catch {
    return c.json({ error: 'Expected JSON body with "prompt" and "slug".' }, 400)
  }

  const prompt = typeof body?.prompt === 'string' ? body.prompt.trim() : ''
  const raw = Array.isArray(body?.slugs) ? body.slugs : body?.slug !== undefined ? [body.slug] : []
  const slugs = raw.filter((s): s is string => typeof s === 'string' && VALID_SLUGS.has(s))
  if (!prompt) return c.json({ error: 'Prompt is required.' }, 422)
  if (slugs.length === 0) return c.json({ error: 'A valid style slug is required.' }, 422)

  if (!memoryEnabled()) return c.json({ remembered: false, reason: 'memory not configured' }, 200)

  try {
    const remembered = await remember({ prompt, slugs })
    return c.json({ remembered }, 200)
  } catch (err) {
    console.error('remember failed:', err instanceof Error ? err.message : err)
    return c.json({ error: 'Failed to remember pick.' }, 502)
  }
})

// AI restyle: Hugging Face Inference Providers (see connectors/huggingface.ts)
// has no video-in / video-out model, so one representative frame is pulled out
// of the clip with ffmpeg and an image-to-video model animates it under the
// written instruction. The source can be a data URI from the browser or a
// public URL; the result comes back as a playable MP4 data URI.
app.post('/transfer', async (c) => {
  if (!hfEnabled()) {
    return c.json({ error: 'AI restyling needs Hugging Face connected to this sprite.', setupUrl: HF_SETUP_URL }, 501)
  }

  let body: { video?: unknown; reference?: unknown; style?: unknown; prompt?: unknown }
  try {
    body = await c.req.json()
  } catch {
    return c.json({ error: 'Expected JSON body.' }, 400)
  }

  const source =
    typeof body.video === 'string' ? body.video.trim() : typeof body.reference === 'string' ? body.reference.trim() : ''
  if (!source) return c.json({ error: "A 'video' (URL or base64 data URI) is required." }, 422)

  const styleSlug = typeof body.style === 'string' ? body.style : ''
  const style = styleSlug ? STYLES.find((s) => s.slug === styleSlug) : undefined
  const prompt =
    (typeof body.prompt === 'string' && body.prompt.trim()) || (style ? `Restyle this clip: ${style.edit}` : '')
  if (!prompt) return c.json({ error: 'Describe the edit you want, or pick a style.' }, 422)

  try {
    const dir = await mkdtemp(join(tmpdir(), 'clippity-transfer-'))
    try {
      const framePath = join(dir, 'frame.jpg')
      let local: string | null = null
      let input = source
      if (DATA_URI.test(source)) {
        if (source.length > MAX_TRANSFER_CHARS) {
          return c.json({ error: 'That clip is too large for AI restyling. Try a shorter one.' }, 413)
        }
        local = join(dir, 'input.bin')
        await writeFile(local, Buffer.from(source.slice(source.indexOf(',') + 1), 'base64'))
        input = local
      } else if (!/^https?:\/\//i.test(source)) {
        return c.json({ error: "'video' must be an http(s) URL or a base64 data URI." }, 422)
      }

      const info = await probeVideo(input)
      const at = info.duration > 0 ? Math.min(FRAME_AT_SECONDS, info.duration / 2) : FRAME_AT_SECONDS
      await grabFrame(input, framePath, at)
      const frame = await readFile(framePath)

      const result = await transferVideo({ image: `data:image/jpeg;base64,${frame.toString('base64')}`, prompt })
      return c.json(result)
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  } catch (err) {
    if (err instanceof VideoError) return c.json({ error: err.message }, err.status)
    const message = err instanceof Error ? err.message : 'Unknown error'
    console.error('transfer failed:', message)
    if (/took too long/i.test(message)) {
      return c.json({ error: 'The AI edit took too long. Try a shorter clip.' }, 504)
    }
    return c.json({ error: `Failed to restyle the clip: ${message.slice(0, 300)}` }, 502)
  }
})

app.post('/suggest', async (c) => {
  let prompt: string
  try {
    const body = await c.req.json<{ prompt?: unknown }>()
    prompt = typeof body?.prompt === 'string' ? body.prompt : ''
  } catch {
    return c.json({ error: 'Expected JSON body with a string "prompt".' }, 400)
  }

  if (!prompt.trim()) return c.json({ error: 'Prompt is required.' }, 422)

  const suggest = resolveSuggest()
  try {
    const styles = await suggest(prompt.trim())
    return c.json({ styles })
  } catch (err) {
    console.error('suggest failed', err)
    return c.json({ error: 'Failed to suggest styles.' }, 500)
  }
})

// Serve the built frontend from the same origin as the API. On the sprite the
// Vite build (`dist/`) is pushed next to this file; locally `agent/dist` is
// absent unless STATIC_DIR points at the repo's `dist/`.
const here = dirname(fileURLToPath(import.meta.url))
const STATIC_DIR = process.env.STATIC_DIR || join(here, 'dist')
const INDEX_HTML = join(STATIC_DIR, 'index.html')
const hasStatic = existsSync(INDEX_HTML)
const API_PATHS = ['/health', '/suggest', '/remember', '/transfer', '/render', '/cut']

if (hasStatic) {
  app.use(
    '*',
    serveStatic({
      root: STATIC_DIR,
      onFound: (path, c) => {
        if (path.endsWith('index.html')) c.header('Cache-Control', 'no-cache')
        else if (/[\\/]assets[\\/]/.test(path)) c.header('Cache-Control', 'public, max-age=31536000, immutable')
      },
    }),
  )
}

app.notFound((c) => {
  const { path } = c.req
  const isApi = API_PATHS.some((p) => path === p || path.startsWith(`${p}/`))
  const isAsset = path === '/assets' || path.startsWith('/assets/')
  const isPage = c.req.method === 'GET' || c.req.method === 'HEAD'
  // Unknown extension-less paths fall back to the single page; missing assets
  // and unknown API routes stay 404s.
  if (hasStatic && !isApi && !isAsset && isPage && !/\.[a-z0-9]+$/i.test(path)) {
    c.header('Cache-Control', 'no-cache')
    return c.html(readFileSync(INDEX_HTML, 'utf8'))
  }
  return c.json({ error: 'Not found' }, 404)
})

const port = Number(process.env.PORT ?? 8787)
serve({ fetch: app.fetch, port, hostname: '0.0.0.0' }, (info) => {
  console.log(
    `clippity-agent listening on :${info.port} (chat=${chatMode()}, memory=${memoryEnabled() ? 'pinecone' : 'off'}, static=${hasStatic ? STATIC_DIR : 'off'})`,
  )
})
