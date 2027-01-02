import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { stream } from 'hono/streaming'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveSuggest } from './agent.js'
import { cutModelEnabled, planMultiCut, type ReferenceCuts, type StyleRecipe } from './cut-plan.js'
import { BOX_SETUP_URL, boxEnabled, contentHeaders, contentUrl, uploadFile } from './connectors/box.js'
import { fetchOverlay, findOverlay, gifMedia, giphyEnabled, searchGifs, trendingGifs, type GiphyKind } from './connectors/giphy.js'
import { HF_SETUP_URL, hfEnabled, transferVideo } from './connectors/huggingface.js'
import { nvidiaEnabled } from './connectors/nvidia.js'
import { RECIPES, libraryEnabled, memoryEnabled, recallRecipes, remember, seedRecipes } from './connectors/pinecone.js'
import { MAX_UPLOAD_BYTES, VideoError, cutClips, detectCuts, grabFrame, overlayKey, probeVideo, renderStyle, type OverlaySource, type VideoInfo } from './render.js'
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
    library: libraryEnabled(),
    recipes: RECIPES.length,
    transfer: hfEnabled(),
    box: boxEnabled(),
    cut: true,
    cutModel: cutModelEnabled(),
    giphy: giphyEnabled(),
  }),
)

const VALID_SLUGS = new Set(STYLES.map((s) => s.slug))
const MAX_UPLOAD_LABEL = `${Math.round(MAX_UPLOAD_BYTES / (1024 * 1024))} MB`
// How often the /cut NDJSON stream sends a keep-alive `ping` line.
const HEARTBEAT_MS = Math.max(2000, Number(process.env.CUT_HEARTBEAT_MS || 8000) || 8000)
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

// Agentic editing: give it one or more clips (uploads, base64 data URIs or
// links — YouTube and friends are fetched with yt-dlp), an optional reference
// video whose cuts should be matched, and a plain-English instruction like
// "cut clip 1 to the beat with VHS on clip 2 and a whip pan". The instruction
// is planned across all sources (deterministic parser, reference rhythm, or
// the NVIDIA model), recalled Pinecone recipes inform the plan, ffmpeg renders
// every scene with its own effect/speed/transition, the finished edit is
// published to Box when connected, and the whole run streams back as NDJSON:
//   {"type":"step","label":"..."}            one per stage, as it happens
//   {"type":"result", mp4, segments, ...}    the finished edit
//   {"type":"error","error":"...", ...}      a failure mid-run
// Validation errors before the stream starts stay ordinary JSON non-200s.

const MAX_CUT_CLIPS = 8

type CutInput = { file?: File; dataUri?: string; url?: string; name?: string }

function field(form: FormData, key: string): string {
  const value = form.get(key)
  return typeof value === 'string' ? value.trim() : ''
}

function fmtClock(seconds: number): string {
  const m = Math.floor(seconds / 60)
  const s = seconds - m * 60
  return `${m}:${s.toFixed(1).padStart(4, '0')}`
}

async function readCutRequest(c: {
  req: { header: (name: string) => string | undefined; formData: () => Promise<FormData>; json: () => Promise<unknown> }
}): Promise<{ clips: CutInput[]; reference: string; instruction: string } | { error: string; status: 400 | 413 | 422 }> {
  const type = c.req.header('content-type') || ''
  let clips: CutInput[] = []
  let instruction = ''
  let reference = ''
  let totalBytes = 0

  if (type.includes('multipart/form-data')) {
    let form: FormData
    try {
      form = await c.req.formData()
    } catch {
      return { error: 'Expected a multipart form with clip files/links and an "instruction".', status: 400 }
    }
    instruction = field(form, 'instruction')
    reference = field(form, 'reference')
    // "clip" entries keep the caller's order: a File is an upload, a string is a link.
    for (const entry of form.getAll('clip')) {
      if (entry instanceof File && entry.size > 0) {
        totalBytes += entry.size
        clips.push({ file: entry, name: entry.name })
      } else if (typeof entry === 'string' && entry.trim()) {
        clips.push({ url: entry.trim() })
      }
    }
    if (clips.length === 0) {
      for (const key of ['files', 'file']) {
        for (const entry of form.getAll(key)) {
          if (entry instanceof File && entry.size > 0) {
            totalBytes += entry.size
            clips.push({ file: entry, name: entry.name })
          }
        }
      }
      for (const key of ['urls', 'url']) {
        for (const entry of form.getAll(key)) {
          const value = typeof entry === 'string' ? entry.trim() : ''
          if (value) clips.push({ url: value })
        }
      }
      const video = field(form, 'video')
      if (video) clips.push({ dataUri: video })
    }
  } else {
    let body: { clips?: unknown; urls?: unknown; url?: unknown; video?: unknown; reference?: unknown; instruction?: unknown }
    try {
      body = (await c.req.json()) as typeof body
    } catch {
      return { error: 'Expected JSON with "clips" (or "url"/"video") and "instruction".', status: 400 }
    }
    instruction = typeof body?.instruction === 'string' ? body.instruction.trim() : ''
    reference = typeof body?.reference === 'string' ? body.reference.trim() : ''
    const list = Array.isArray(body?.clips) ? body.clips : []
    for (const item of list) {
      if (typeof item === 'string' && item.trim()) clips.push({ url: item.trim() })
      else if (item && typeof item === 'object') {
        const row = item as { url?: unknown; video?: unknown; name?: unknown }
        const url = typeof row.url === 'string' ? row.url.trim() : ''
        const video = typeof row.video === 'string' ? row.video.trim() : ''
        const name = typeof row.name === 'string' ? row.name : undefined
        if (url) clips.push({ url, name })
        else if (video) clips.push({ dataUri: video, name })
      }
    }
    if (clips.length === 0) {
      if (typeof body?.url === 'string' && body.url.trim()) clips.push({ url: body.url.trim() })
      if (typeof body?.video === 'string' && body.video.trim()) clips.push({ dataUri: body.video.trim() })
    }
  }

  if (!instruction) return { error: 'Say what to cut or edit, for example "0:05 to 0:12".', status: 422 }
  if (clips.length === 0) return { error: 'Give a video link or upload a clip to cut.', status: 422 }
  if (clips.length > MAX_CUT_CLIPS) return { error: `Up to ${MAX_CUT_CLIPS} clips can be edited at once.`, status: 422 }
  if (totalBytes > MAX_UPLOAD_BYTES * MAX_CUT_CLIPS) {
    return { error: `Those clips add up to more than ${MAX_UPLOAD_BYTES * MAX_CUT_CLIPS / (1024 * 1024)} MB. Remove one or upload shorter clips.`, status: 413 }
  }
  for (const clip of clips) {
    if (clip.file && clip.file.size > MAX_UPLOAD_BYTES) {
      const name = clip.file.name ? `"${clip.file.name}" is` : 'That clip is'
      return { error: `${name} too large (${Math.round(clip.file.size / (1024 * 1024))} MB). Keep uploads under ${MAX_UPLOAD_BYTES / (1024 * 1024)} MB — try a shorter clip.`, status: 413 }
    }
    if (clip.dataUri && clip.dataUri.length > MAX_TRANSFER_CHARS) return { error: 'That clip is too large to upload. Try a shorter one.', status: 413 }
  }
  return { clips, reference, instruction }
}

app.post('/cut', async (c) => {
  const declared = Number(c.req.header('content-length') || 0)
  if (declared > MAX_UPLOAD_BYTES * MAX_CUT_CLIPS + 2 * 1024 * 1024) return c.json({ error: TOO_LARGE }, 413)

  const parsed = await readCutRequest(c)
  if ('error' in parsed) return c.json({ error: parsed.error }, parsed.status)
  const { clips, reference, instruction } = parsed

  c.header('content-type', 'application/x-ndjson; charset=utf-8')
  c.header('cache-control', 'no-store')
  c.header('x-accel-buffering', 'no')

  return stream(c, async (s) => {
    const emit = async (event: Record<string, unknown>) => {
      try {
        await s.write(`${JSON.stringify(event)}\n`)
      } catch {
        // client went away; keep rendering so the work isn't half-done on retry
      }
    }
    const step = (label: string, extra: Record<string, unknown> = {}) => emit({ type: 'step', label, ...extra })

    // Mobile networks and proxies cut idle streams. A tiny ping line every few
    // seconds keeps bytes flowing while ffmpeg/model calls run; the client
    // ignores `ping` events.
    const started = Date.now()
    const heartbeat = setInterval(() => {
      void emit({ type: 'ping', t: Date.now() - started })
    }, HEARTBEAT_MS)
    s.onAbort(() => {
      console.warn(`cut stream: client disconnected after ${Math.round((Date.now() - started) / 1000)}s — keeping the render alive for a retry`)
    })

    const dir = await mkdtemp(join(tmpdir(), 'clippity-cut-'))
    try {
      const paths: string[] = []
      const infos: VideoInfo[] = []
      const names: string[] = []
      for (let i = 0; i < clips.length; i++) {
        const clip = clips[i]
        const label = clips.length > 1 ? `clip ${i + 1} of ${clips.length}` : 'the clip'
        const name = clip.name || (clip.url ? clip.url.split(/[?#]/)[0].split('/').pop() || `clip ${i + 1}` : `clip ${i + 1}`)
        await step(clip.url ? `Fetching ${label}` : `Reading ${label}`, { clip: i })
        const sub = join(dir, `src-${i}`)
        await mkdir(sub, { recursive: true })
        let inputPath: string
        if (clip.file) {
          const ext = extname(clip.file.name || '').toLowerCase()
          inputPath = join(sub, TEMP_EXT.test(ext) ? `input${ext}` : 'input.bin')
          await writeFile(inputPath, new Uint8Array(await clip.file.arrayBuffer()))
        } else if (clip.dataUri) {
          if (!DATA_URI.test(clip.dataUri)) throw new VideoError(422, "'video' must be a base64 video data URI.")
          inputPath = join(sub, 'input.bin')
          await writeFile(inputPath, Buffer.from(clip.dataUri.slice(clip.dataUri.indexOf(',') + 1), 'base64'))
        } else {
          inputPath = await fetchSource(clip.url || '', sub)
        }
        const info = await probeVideo(inputPath)
        if (!(info.duration > 0) || !(info.width > 0) || !(info.height > 0)) {
          throw new VideoError(422, `Couldn't measure ${clips.length > 1 ? `clip ${i + 1}` : 'that clip'}, so timestamps can't be resolved.`)
        }
        paths.push(inputPath)
        infos.push(info)
        names.push(name)
      }
      const totalDuration = infos.reduce((n, info) => n + info.duration, 0)
      const sources = infos.map((info, i) => ({ duration: info.duration, name: names[i] }))

      let referenceCuts: ReferenceCuts | undefined
      if (reference) {
        await step('Fetching the reference video')
        const refDir = join(dir, 'ref')
        await mkdir(refDir, { recursive: true })
        const refPath = await fetchSource(reference, refDir)
        const refInfo = await probeVideo(refPath)
        if (!(refInfo.duration > 0)) throw new VideoError(422, "Couldn't measure the reference video.")
        await step('Watching the reference for its cuts')
        const detected = await detectCuts(refPath, refInfo.duration)
        referenceCuts = { duration: detected.duration, cuts: detected.cuts }
        await step(
          detected.cuts.length > 0
            ? `Found ${detected.cuts.length} cut${detected.cuts.length === 1 ? '' : 's'} in the reference at ${detected.cuts.slice(0, 8).map(fmtClock).join(', ')}${detected.cuts.length > 8 ? '…' : ''}`
            : 'The reference plays as one shot — matching its pacing',
          { cuts: detected.cuts.length },
        )
      }

      await step('Recalling clipping techniques from the style library')
      const recalled: StyleRecipe[] = await recallRecipes(instruction, 6)
      if (recalled.length > 0 && libraryEnabled()) {
        await step(`Style library: ${recalled.slice(0, 3).map((r) => r.name).join(', ')}`, { recipes: recalled.length })
      } else if (recalled.length > 0) {
        await step(`Style library offline — local techniques: ${recalled.slice(0, 3).map((r) => r.name).join(', ')}`, { recipes: recalled.length, offline: true })
      } else {
        await step('No library recipe matched — using the built-in editing vocabulary')
      }

      await step('Planning the edit')
      const plan = await planMultiCut(sources, instruction, { recipes: recalled, reference: referenceCuts })
      if (plan.error) throw new VideoError(422, plan.error)
      if (plan.segments.length === 0) {
        const hint = clips.length === 1 ? ` — the clip is ${Math.round(totalDuration)}s long` : ` — the clips add up to ${Math.round(totalDuration)}s`
        throw new VideoError(422, `Couldn't turn that into cut ranges. Try "0:05 to 0:12", "make a fast montage with VHS", or "match the cuts of the reference"${hint}.`)
      }
      const sceneWord = `${plan.segments.length} scene${plan.segments.length === 1 ? '' : 's'}`
      const how = plan.source === 'reference' ? `matched to the reference's rhythm` : plan.source === 'model' ? 'understood by the editor model' : 'parsed from your instruction'
      await step(`Planned ${sceneWord}, ${how}`, { source: plan.source, scenes: plan.segments.length })

      // Resolve every requested GIF / sticker overlay through Giphy. A missing
      // overlay never fails the edit — the scene simply renders without it.
      const overlayAssets: Record<string, OverlaySource> = {}
      const picks: { term: string; id: string; title: string; kind: GiphyKind; page: string }[] = []
      const wanted = new Map<string, { term: string; kind: GiphyKind }>()
      for (const seg of plan.segments) {
        if (!seg.overlay) continue
        const key = overlayKey(seg.overlay)
        if (!wanted.has(key)) wanted.set(key, { term: seg.overlay, kind: seg.overlayKind === 'sticker' ? 'sticker' : 'gif' })
      }
      if (wanted.size > 0) {
        const ovDir = join(dir, 'overlays')
        await mkdir(ovDir, { recursive: true })
        let index = 0
        for (const [key, want] of wanted) {
          index += 1
          await step(`Searching Giphy for "${want.term}"`, { overlay: want.term })
          try {
            const item = await findOverlay(want.term, want.kind)
            if (!item) {
              await step(`No GIF found for "${want.term}" — that scene renders without it`, { overlay: want.term, missing: true })
              continue
            }
            await step(`Giphy: ${item.title}`, { overlay: want.term, gif: item.id })
            const asset = await fetchOverlay(item, ovDir, `ov-${index}`)
            overlayAssets[key] = { path: asset.path, format: asset.format }
            picks.push({ term: want.term, id: item.id, title: item.title, kind: item.kind, page: item.page })
          } catch (err) {
            console.error('giphy overlay failed:', err instanceof Error ? err.message : err)
            await step(`Couldn't load a GIF for "${want.term}" — that scene renders without it`, { overlay: want.term, missing: true })
          }
        }
      }

      const outputPath = join(dir, 'cut.mp4')
      await cutClips(
        paths.map((path, i) => ({ path, info: infos[i] })),
        outputPath,
        plan.segments,
        (done, total, label) => {
          void step(label, { scene: done, scenes: total })
          if (done === total) void step('Joining the scenes')
        },
        overlayAssets,
      )
      const mp4 = await readFile(outputPath)

      let shareUrl: string | undefined
      let boxUrl: string | undefined
      let boxFileId: string | undefined
      let boxError: string | undefined
      let boxSetupUrl: string | undefined
      if (boxEnabled()) {
        await step('Storing the edit in Box')
        try {
          const uploaded = await uploadFile(`clippity-edit-${Date.now()}.mp4`, new Uint8Array(mp4), 'video/mp4')
          boxFileId = uploaded.id
          // Prefer the agent-proxied playback URL (plays with no Box account);
          // only a real Box shared link is handed to the client as `shareUrl`.
          boxUrl = uploaded.downloadUrl
          shareUrl = uploaded.sharedUrl
          await step(uploaded.sharedUrl ? 'Saved to Box with a shareable link' : 'Saved to Box')
        } catch (err) {
          boxError = err instanceof Error ? err.message.slice(0, 240) : 'Box upload failed'
          console.error('box upload failed:', boxError)
          await step("Couldn't save to Box — the edit is still ready below")
        }
      } else {
        boxSetupUrl = BOX_SETUP_URL
      }

      const outSeconds = plan.segments.reduce((n, seg) => n + (seg.end - seg.start) / (seg.speed ?? 1), 0)
      await emit({
        type: 'result',
        mp4: mp4.toString('base64'),
        mime: 'video/mp4',
        segments: plan.segments,
        source: plan.source,
        duration: Math.round(totalDuration * 100) / 100,
        clips: infos.map((info, i) => ({ index: i, name: names[i], duration: Math.round(info.duration * 100) / 100, width: info.width, height: info.height })),
        cuts: plan.cuts,
        output: Math.round(outSeconds * 100) / 100,
        recipes: recalled.map((r) => ({ slug: r.slug, name: r.name, summary: r.summary, score: r.score })),
        ...(picks.length > 0 ? { picks } : {}),
        ...(shareUrl ? { shareUrl } : {}),
        ...(boxUrl ? { boxUrl } : {}),
        ...(boxFileId ? { boxFileId } : {}),
        ...(boxSetupUrl ? { boxSetupUrl } : {}),
        ...(boxError ? { boxError } : {}),
      })
    } catch (err) {
      if (err instanceof VideoError) {
        await emit({ type: 'error', error: err.message, status: err.status })
      } else {
        console.error('cut failed:', err)
        await emit({ type: 'error', error: 'The cut failed on the video service.', status: 500 })
      }
    } finally {
      clearInterval(heartbeat)
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })
})

// Giphy search for the editor. `type=stickers` returns transparent cutouts,
// anything else returns GIFs. An empty query returns what is trending.
app.get('/gifs/search', async (c) => {
  const q = (c.req.query('q') || '').trim().slice(0, 60)
  const kind: GiphyKind = /^stickers?$/i.test(c.req.query('type') || '') ? 'sticker' : 'gif'
  const limit = Math.max(1, Math.min(24, Number(c.req.query('limit') || 12) || 12))
  try {
    const items = q ? await searchGifs(q, { kind, limit }) : await trendingGifs({ kind, limit })
    return c.json({ query: q, type: kind === 'sticker' ? 'stickers' : 'gifs', items })
  } catch (err) {
    console.error('giphy search failed:', err instanceof Error ? err.message : err)
    return c.json({ error: 'Giphy is not reachable right now.' }, 502)
  }
})

// Giphy's trending GIFs / stickers (used to populate the deck before typing).
app.get('/gifs/trending', async (c) => {
  const kind: GiphyKind = /^stickers?$/i.test(c.req.query('type') || '') ? 'sticker' : 'gif'
  const limit = Math.max(1, Math.min(24, Number(c.req.query('limit') || 12) || 12))
  try {
    return c.json({ type: kind === 'sticker' ? 'stickers' : 'gifs', items: await trendingGifs({ kind, limit }) })
  } catch (err) {
    console.error('giphy trending failed:', err instanceof Error ? err.message : err)
    return c.json({ error: 'Giphy is not reachable right now.' }, 502)
  }
})

// Stream a Giphy animation through this origin so the editor can preview it
// without third-party scripts or hotlink issues. Only whitelisted Giphy media
// URLs are ever fetched. `?type=gif` returns the animated GIF, `?type=still` a
// preview image, default is the compact MP4.
app.get('/gifs/file/:id', async (c) => {
  const id = c.req.param('id')
  if (!/^[A-Za-z0-9]{1,64}$/.test(id)) return c.json({ error: 'Not found.' }, 404)
  const typeParam = c.req.query('type')
  const type = typeParam === 'gif' ? 'gif' : typeParam === 'still' ? 'still' : 'mp4'
  try {
    const media = await gifMedia(id, type)
    if (!media) return c.json({ error: 'Giphy did not return that GIF.' }, 404)
    const upstream = await fetch(media.url, { signal: AbortSignal.timeout(20000) })
    if (!upstream.ok) return c.json({ error: 'Giphy did not return that GIF.' }, 502)
    const headers = new Headers({ 'content-type': upstream.headers.get('content-type') || media.contentType, 'cache-control': 'public, max-age=3600' })
    const len = upstream.headers.get('content-length')
    if (len) headers.set('content-length', len)
    return new Response(upstream.body, { status: 200, headers })
  } catch (err) {
    console.error('giphy proxy failed:', err instanceof Error ? err.message : err)
    return c.json({ error: 'Giphy is not reachable right now.' }, 502)
  }
})

// The clipping-style library: the catalogued looks plus the editing
// techniques (montage, B-roll intercut, beat-synced cuts, ...) that live in
// Pinecone's `clippity-styles` namespace and are recalled when planning edits.
app.get('/library', (c) => c.json({ enabled: libraryEnabled(), namespace: process.env.PINECONE_STYLES_NAMESPACE || 'clippity-styles', recipes: RECIPES }))

// Stream a stored edit back from Box (including byte ranges) so the stage can
// play a saved clip without any Box login. Read-only and limited to files the
// connector can fetch; `?download=1` adds a filename for saving.
app.get('/box/:id', async (c) => {
  const id = c.req.param('id')
  if (!/^[A-Za-z0-9]{1,64}$/.test(id) || !boxEnabled()) return c.json({ error: 'Not found.' }, 404)
  const headers = contentHeaders()
  const range = c.req.header('range')
  if (range) headers.range = range
  try {
    const upstream = await fetch(contentUrl(id), { headers, signal: AbortSignal.timeout(120000) })
    if (!upstream.ok) return c.json({ error: 'Box did not return that file.' }, upstream.status === 416 ? 416 : 502)
    const out = new Headers()
    for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
      const value = upstream.headers.get(name)
      if (value) out.set(name, value)
    }
    if (!out.has('accept-ranges')) out.set('accept-ranges', 'bytes')
    if (!out.has('content-type')) out.set('content-type', 'video/mp4')
    out.set('cache-control', 'private, max-age=300')
    if (c.req.query('download')) out.set('content-disposition', `attachment; filename="clippity-${id}.mp4"`)
    return new Response(upstream.body, { status: upstream.status, headers: out })
  } catch (err) {
    console.error('box proxy failed:', err instanceof Error ? err.message : err)
    return c.json({ error: 'Box is not reachable right now.' }, 502)
  }
})

app.post('/library', async (c) => {
  if (!libraryEnabled()) return c.json({ seeded: 0, reason: 'memory not configured' }, 200)
  try {
    const seeded = await seedRecipes()
    return c.json({ seeded }, 200)
  } catch (err) {
    console.error('library seed failed:', err instanceof Error ? err.message : err)
    return c.json({ error: 'Failed to seed the style library.' }, 502)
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
const API_PATHS = ['/health', '/suggest', '/remember', '/transfer', '/render', '/cut', '/library', '/box', '/gifs']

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
    `clippity-agent listening on :${info.port} (chat=${chatMode()}, memory=${memoryEnabled() ? 'pinecone' : 'off'}, library=${libraryEnabled() ? `${RECIPES.length} recipes` : 'off'}, box=${boxEnabled() ? 'on' : 'off'}, giphy=${giphyEnabled() ? 'on' : 'off'}, static=${hasStatic ? STATIC_DIR : 'off'})`,
  )
  if (libraryEnabled()) {
    // Keep the Pinecone style library in step with the code on every boot.
    seedRecipes()
      .then((n) => console.log(`style library seeded: ${n} recipes`))
      .catch((err) => console.error('style library seed failed:', err instanceof Error ? err.message : err))
  }
})
