import type { Style } from './styles'

/**
 * Thin client for the Clippity agent endpoint.
 *
 * The endpoint answers `POST /suggest` with `{ "styles": Style[] }`, renders
 * `POST /render` (multipart clip + style slug) into an MP4, and restyles a clip
 * with AI at `POST /transfer`. When no endpoint is configured (local dev, static
 * preview) suggestions fall back to the in-browser keyword matcher so the UI
 * always responds.
 */
import { suggestStyles } from './styles'

export type TransferResult = {
  /** Restyled MP4 (data URI) or URL, playable straight in a <video>. */
  video: string
  model?: string
}

export class AgentError extends Error {
  status: number
  setupUrl?: string

  constructor(message: string, status: number, setupUrl?: string) {
    super(message)
    this.name = 'AgentError'
    this.status = status
    this.setupUrl = setupUrl
  }
}

/** Gateways, captive portals and auth pages answer with HTML, never with an edit. */
function looksLikeHtml(text: string): boolean {
  return /^\s*<(?:!doctype\s+html|html[\s>]|head[\s>]|body[\s>]|!doctype)/i.test(text)
}

/** Message for when the host/proxy sends a web page where the agent's answer should be. */
function htmlInsteadOfResult(status: number): AgentError {
  const code = status >= 400 ? ` (HTTP ${status})` : ''
  const hint =
    status === 401 || status === 403
      ? 'Something between your browser and the agent asked for a sign-in'
      : 'It is probably waking up, restarting or briefly unreachable'
  return new AgentError(`The agent's host sent back a web page instead of a result${code}. ${hint} — wait a few seconds and try again, and check your connection.`, status)
}

async function readError(res: Response, fallback: string): Promise<AgentError> {
  const text = await res.text().catch(() => '')
  try {
    const json = JSON.parse(text) as { error?: unknown; setupUrl?: unknown }
    const message = typeof json.error === 'string' && json.error ? json.error : fallback
    const setupUrl = typeof json.setupUrl === 'string' ? json.setupUrl : undefined
    return new AgentError(message, res.status, setupUrl)
  } catch {
    // Never surface raw HTML (gateway/auth/proxy error pages) to the visitor.
    if (looksLikeHtml(text)) return htmlInsteadOfResult(res.status)
    const plain = text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
    return new AgentError(plain.slice(0, 300) || fallback, res.status)
  }
}

export function agentUrl(): string {
  const fromEnv = import.meta.env?.VITE_AGENT_URL as string | undefined
  if (fromEnv) return fromEnv.replace(/\/$/, '')
  // No override: in dev the Vite proxy forwards /suggest to the agent; in a
  // static build without a backend, the same-origin path just 404s and we fall
  // back to the local matcher.
  return ''
}

/** Same-origin proxy for a finished edit stored in Box. */
export function boxPlayUrl(fileId: string, download = false): string {
  return `${agentUrl()}/box/${encodeURIComponent(fileId)}${download ? '?download=1' : ''}`
}

/** Per-clip upload cap the agent enforces (80 MB), shown before a long upload starts. */
export const MAX_CLIP_BYTES = 80 * 1024 * 1024
export const MAX_TOTAL_BYTES = MAX_CLIP_BYTES * 8

function mb(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))} MB`
}

/**
 * Why a fetch to the agent failed. A network error from fetch is opaque, so ask
 * the agent's `/health` once: if it answers, the connection dropped mid-flight;
 * if it doesn't, the service is unreachable (offline, or local dev without the
 * agent running). Returns a message the visitor can act on.
 */
async function unreachable(base: string, action: string): Promise<AgentError> {
  const host = base ? base.replace(/^https?:\/\//, '').split('/')[0] : window.location.host
  const local = !base || /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host)
  let reachable = false
  try {
    const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(5000), cache: 'no-store' })
    // Only the agent's own JSON counts — a gateway HTML page can also be a 200.
    const type = res.headers.get('content-type') || ''
    if (res.ok && type.includes('application/json')) {
      const json = (await res.json().catch(() => null)) as { ok?: unknown; service?: unknown } | null
      reachable = json?.ok === true && json?.service === 'clippity-agent'
    }
  } catch {
    reachable = false
  }
  if (reachable) {
    return new AgentError(`The connection to the agent dropped while it was ${action}. Nothing was lost — try again.`, 0)
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return new AgentError(`You're offline. Reconnect and try again — the agent at ${host} can't be reached.`, 0)
  }
  const hint = local
    ? 'The local agent at :8787 is not running. Start it with "npm run dev" in the agent folder, or point the app at the deployed agent.'
    : `${host} is not answering right now. It may be waking up or restarting — wait a moment and try again, and check your connection.`
  return new AgentError(`Couldn't reach the agent. ${hint}`, 0)
}

export async function suggestAgent(prompt: string): Promise<Style[]> {
  const base = agentUrl()
  // Same-origin: the Vite dev proxy (or a static host) serves /suggest. When
  // both are absent it 404s and we fall back to the local matcher.
  try {
    const res = await fetch(`${base}/suggest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt }),
    })
    if (!res.ok) throw new Error(`agent ${res.status}`)
    const json = (await res.json()) as { styles?: Style[] }
    if (!Array.isArray(json.styles) || json.styles.length === 0) {
      return suggestStyles(prompt)
    }
    return json.styles
  } catch {
    return suggestStyles(prompt)
  }
}

/**
 * Tell the agent which style the visitor picked for a prompt, so style memory
 * (Pinecone) can surface it first for similar prompts later. Fire-and-forget:
 * failures are swallowed, and with no memory configured the call is a no-op.
 */
export function rememberPick(prompt: string, slug: string): void {
  const text = prompt.trim()
  if (!text || !slug) return
  void fetch(`${agentUrl()}/remember`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: text, slug }),
    keepalive: true,
  }).catch(() => {})
}

/**
 * Render a catalogued style over a clip with ffmpeg on the agent. Resolves to
 * the MP4 blob. Throws AgentError with the server's message on failure.
 */
export async function renderVideo(file: File, slug: string): Promise<Blob> {
  const base = agentUrl()
  const form = new FormData()
  form.append('file', file, file.name || 'clip')
  form.append('slug', slug)
  if (file.size > MAX_CLIP_BYTES) {
    throw new AgentError(`"${file.name}" is ${mb(file.size)} — too large to render. Keep uploads under ${mb(MAX_CLIP_BYTES)}.`, 413)
  }
  let res: Response
  try {
    res = await fetch(`${base}/render`, { method: 'POST', body: form })
  } catch {
    throw await unreachable(base, 'rendering')
  }
  if (!res.ok) throw await readError(res, 'The render failed.')
  const type = res.headers.get('content-type') || ''
  if (!type.startsWith('video/') && !type.startsWith('application/octet-stream')) {
    // 200 with an HTML body means something in front of the agent answered
    // (wake/restart page, captive portal) — never feed a web page to <video>.
    const text = await res.text().catch(() => '')
    if (looksLikeHtml(text)) throw htmlInsteadOfResult(res.status)
    throw new AgentError('The agent answered with something other than a video. Try again in a moment.', res.status || 502)
  }
  return res.blob()
}

/** One source clip for the agent: an uploaded File or a link it fetches itself. */
export type CutClip = { file?: File | null; url?: string; name?: string }

export type CutSegment = {
  /** Index into the clips sent, in order (0-based). */
  source: number
  start: number
  end: number
  effect?: string
  speed?: number
  reverse?: boolean
  transition?: string
  /** Giphy overlay drawn on top of this scene (search phrase). */
  overlay?: string
  overlayKind?: 'gif' | 'sticker'
  overlayPosition?: 'br' | 'bl' | 'tr' | 'tl' | 'center'
}

export type CutRecipe = { slug: string; name: string; summary: string; score?: number }

/** A Giphy GIF or sticker the agent picked for an overlay. */
export type CutPick = { term: string; id: string; title: string; kind: 'gif' | 'sticker'; page?: string }

export type CutResult = {
  blob: Blob
  /** Scenes that were rendered, in playing order. */
  segments: CutSegment[]
  /** Length of all source footage in seconds. */
  duration: number
  /** How the edit was planned: parser, reference rhythm or the model. */
  source: 'parser' | 'model' | 'reference'
  clips: { index: number; name: string; duration: number; width: number; height: number }[]
  /** Cut points detected in the reference video, if one was matched. */
  cuts?: number[]
  /** Length of the finished edit in seconds. */
  output?: number
  /** Clipping techniques recalled from the style library. */
  recipes?: CutRecipe[]
  /** Giphy GIFs / stickers the agent added on top of scenes. */
  picks?: CutPick[]
  /** Box shared link, when the connection allows one. */
  shareUrl?: string
  /** Link to open the stored edit in Box. */
  boxUrl?: string
  /** Id of the stored edit in Box. */
  boxFileId?: string
  boxError?: string
  boxSetupUrl?: string
}

/** A progress line streamed by the agent while it works. */
export type CutStep = {
  label: string
  clip?: number
  scene?: number
  scenes?: number
  recipes?: number
  offline?: boolean
  source?: string
  /** A Giphy GIF id the agent selected. */
  gif?: string
  /** Overlay phrase being searched for. */
  overlay?: string
  /** An overlay could not be found; its scene renders without it. */
  missing?: boolean
}

type CutEvent =
  | ({ type: 'step' } & CutStep)
  | { type: 'ping'; t?: number }
  | ({ type: 'result' } & Record<string, unknown>)
  | { type: 'error'; error?: string; status?: number }

function base64ToBlob(b64: string, type: string): Blob {
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return new Blob([bytes], { type })
}

function toResult(ev: Record<string, unknown>): CutResult {
  // `boxUrl` is the agent's own playback proxy (/box/<id>) — it plays with no Box
  // account. `shareUrl` is only ever a real Box shared link.
  const boxUrl = typeof ev.boxUrl === 'string' ? ev.boxUrl : typeof ev.downloadUrl === 'string' ? ev.downloadUrl : undefined
  return {
    blob: base64ToBlob(String(ev.mp4 ?? ''), typeof ev.mime === 'string' ? ev.mime : 'video/mp4'),
    segments: Array.isArray(ev.segments) ? (ev.segments as CutSegment[]) : [],
    duration: Number(ev.duration ?? 0),
    source: ev.source === 'model' ? 'model' : ev.source === 'reference' ? 'reference' : 'parser',
    clips: Array.isArray(ev.clips) ? (ev.clips as CutResult['clips']) : [],
    cuts: Array.isArray(ev.cuts) ? (ev.cuts as number[]) : undefined,
    output: typeof ev.output === 'number' ? ev.output : undefined,
    recipes: Array.isArray(ev.recipes) ? (ev.recipes as CutRecipe[]) : undefined,
    picks: Array.isArray(ev.picks) ? (ev.picks as CutPick[]) : undefined,
    shareUrl: typeof ev.shareUrl === 'string' ? ev.shareUrl : undefined,
    boxUrl,
    boxFileId: typeof ev.boxFileId === 'string' ? ev.boxFileId : undefined,
    boxError: typeof ev.boxError === 'string' ? ev.boxError : undefined,
    boxSetupUrl: typeof ev.boxSetupUrl === 'string' ? ev.boxSetupUrl : undefined,
  }
}

/**
 * Hand the agent one or more clips and an instruction. Uploads are sent in
 * order (multipart), links as JSON. The agent streams NDJSON: `step` lines
 * feed `onProgress` (so the UI can show what it is doing), the final `result`
 * carries the finished MP4 as base64. Throws AgentError with the server's
 * message on failure.
 */
export async function cutVideo(input: {
  clips: CutClip[]
  instruction: string
  reference?: string
  onProgress?: (step: CutStep) => void
}): Promise<CutResult> {
  const base = agentUrl()
  const { clips, instruction, reference, onProgress } = input
  // Check the upload limits before spending minutes sending a file the agent
  // will refuse (or a connection that will time out halfway).
  let total = 0
  for (const clip of clips) {
    if (!clip.file) continue
    total += clip.file.size
    if (clip.file.size > MAX_CLIP_BYTES) {
      const name = clip.name || clip.file.name || 'That clip'
      throw new AgentError(`"${name}" is ${mb(clip.file.size)} — too large to edit. Keep each clip under ${mb(MAX_CLIP_BYTES)}; trim it first or pick a shorter one.`, 413)
    }
  }
  if (total > MAX_TOTAL_BYTES) {
    throw new AgentError(`Those clips add up to ${mb(total)} — too large to upload together (limit ${mb(MAX_TOTAL_BYTES)}). Remove one or try shorter clips.`, 413)
  }
  let res: Response
  try {
    if (clips.some((clip) => clip.file)) {
      const form = new FormData()
      // repeated "clip" fields preserve the caller's order of uploads and links
      for (const clip of clips) {
        if (clip.file) form.append('clip', clip.file, clip.name || clip.file.name || 'clip')
        else if (clip.url) form.append('clip', clip.url)
      }
      form.append('instruction', instruction)
      if (reference) form.append('reference', reference)
      res = await fetch(`${base}/cut`, { method: 'POST', body: form })
    } else {
      res = await fetch(`${base}/cut`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          clips: clips.map((clip) => ({ url: clip.url, name: clip.name })),
          ...(reference ? { reference } : {}),
          instruction,
        }),
      })
    }
  } catch {
    throw await unreachable(base, 'taking your upload')
  }
  if (!res.ok) {
    const err = await readError(res, 'The cut failed.')
    if (res.status === 413 && !/too large|MB/.test(err.message)) err.message = `Your upload is too large for the agent. Keep each clip under ${mb(MAX_CLIP_BYTES)} and the total under ${mb(MAX_TOTAL_BYTES)}.`
    if (res.status === 404 && !base) err.message = 'The agent is not answering on this address (404). In local dev, start it with "npm run dev" in the agent folder.'
    throw err
  }

  const type = res.headers.get('content-type') || ''
  if (type.includes('application/json')) {
    const json = (await res.json()) as Record<string, unknown>
    if (json.type === 'error' || json.error) throw new AgentError(String(json.error || 'The cut failed.'), Number(json.status) || 422)
    return toResult(json)
  }
  if (type.includes('text/html')) {
    // 200 with an HTML page: a gateway/wake page intercepted the request.
    await res.body?.cancel().catch(() => {})
    throw htmlInsteadOfResult(200)
  }
  if (!res.body) throw new AgentError('The agent returned an empty response.', 500)

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let sawHtml = false
  const handle = (line: string) => {
    const trimmed = line.trim()
    if (!trimmed) return undefined
    let ev: CutEvent
    try {
      ev = JSON.parse(trimmed) as CutEvent
    } catch {
      if (looksLikeHtml(trimmed)) sawHtml = true
      return undefined
    }
    if (ev.type === 'step') {
      onProgress?.(ev)
      return undefined
    }
    if (ev.type === 'error') throw new AgentError(ev.error || 'The cut failed.', ev.status ?? 422)
    if (ev.type === 'result') return toResult(ev as unknown as Record<string, unknown>)
    return undefined
  }

  let result: CutResult | undefined
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let nl = buffer.indexOf('\n')
      while (nl >= 0) {
        result = handle(buffer.slice(0, nl)) ?? result
        buffer = buffer.slice(nl + 1)
        nl = buffer.indexOf('\n')
      }
    }
    buffer += decoder.decode()
    if (buffer.trim()) result = handle(buffer) ?? result
  } catch (err) {
    if (err instanceof AgentError) throw err
    // The stream broke mid-edit (restart, sleep, dropped connection). The
    // agent keeps rendering server-side, so tell the visitor what to do next.
    throw await unreachable(base, 'editing the clip')
  }
  if (!result) {
    try {
      await reader.cancel()
    } catch {
      // already closed
    }
    if (sawHtml) throw htmlInsteadOfResult(200)
    throw new AgentError(
      'The agent stopped before the edit was finished. It may have restarted — try again, it usually finishes on the second run.',
      502,
    )
  }
  return result
}

/**
 * Restyle a clip with AI on Hugging Face Inference Providers: the agent pulls
 * one frame from the clip and an image-to-video model animates it under the
 * instruction.
 *
 * `video` is the source clip (base64 data URI from the browser, or a public
 * URL). `style` names a catalogued look and `prompt` describes the edit; at
 * least one is required. Throws AgentError (with `setupUrl` when Hugging Face
 * is not connected yet) — the caller decides how to surface it.
 */
export async function transferVideo(input: {
  video: string
  style?: string
  prompt?: string
}): Promise<TransferResult> {
  const base = agentUrl()
  let res: Response
  try {
    res = await fetch(`${base}/transfer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    })
  } catch {
    throw await unreachable(base, 'restyling the clip')
  }
  if (!res.ok) throw await readError(res, 'Failed to restyle the clip.')
  const type = res.headers.get('content-type') || ''
  if (!type.includes('application/json')) {
    const text = await res.text().catch(() => '')
    if (looksLikeHtml(text)) throw htmlInsteadOfResult(res.status)
    throw new AgentError('The agent answered with something other than a restyle result. Try again in a moment.', res.status || 502)
  }
  return (await res.json()) as TransferResult
}
