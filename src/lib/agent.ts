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

async function readError(res: Response, fallback: string): Promise<AgentError> {
  const text = await res.text().catch(() => '')
  try {
    const json = JSON.parse(text) as { error?: unknown; setupUrl?: unknown }
    const message = typeof json.error === 'string' && json.error ? json.error : fallback
    const setupUrl = typeof json.setupUrl === 'string' ? json.setupUrl : undefined
    return new AgentError(message, res.status, setupUrl)
  } catch {
    return new AgentError(text.trim().slice(0, 300) || fallback, res.status)
  }
}

export function agentUrl(): string {
  const fromEnv = import.meta.env.VITE_AGENT_URL as string | undefined
  if (fromEnv) return fromEnv.replace(/\/$/, '')
  // No override: in dev the Vite proxy forwards /suggest to the agent; in a
  // static build without a backend, the same-origin path just 404s and we fall
  // back to the local matcher.
  return ''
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
  let res: Response
  try {
    res = await fetch(`${base}/render`, { method: 'POST', body: form })
  } catch {
    throw new AgentError("Couldn't reach the render service. Check your connection.", 0)
  }
  if (!res.ok) throw await readError(res, 'The render failed.')
  return res.blob()
}

export type CutSegment = { start: number; end: number }
export type CutResult = {
  blob: Blob
  /** Source ranges (seconds) that were kept, in playing order. */
  segments: CutSegment[]
  /** Source length in seconds. */
  duration: number
  /** How the ranges were decided: deterministic timestamp parser or the model. */
  source: 'parser' | 'model'
}

/**
 * Cut a clip to the timestamps named in `instruction`. `file` wins over `url`;
 * with neither, the already-loaded link is sent. Throws AgentError with the
 * server's message (e.g. a site that blocks server downloads).
 */
export async function cutVideo(input: { file?: File | null; url?: string; instruction: string }): Promise<CutResult> {
  const base = agentUrl()
  let res: Response
  try {
    if (input.file) {
      const form = new FormData()
      form.append('file', input.file, input.file.name || 'clip')
      form.append('instruction', input.instruction)
      res = await fetch(`${base}/cut`, { method: 'POST', body: form })
    } else {
      res = await fetch(`${base}/cut`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: input.url, instruction: input.instruction }),
      })
    }
  } catch {
    throw new AgentError("Couldn't reach the agent. Check your connection.", 0)
  }
  if (!res.ok) throw await readError(res, 'The cut failed.')
  const segments = JSON.parse(res.headers.get('x-cut-segments') || '[]') as CutSegment[]
  const duration = Number(res.headers.get('x-cut-duration') || 0)
  const source = res.headers.get('x-cut-source') === 'model' ? 'model' : 'parser'
  return { blob: await res.blob(), segments, duration, source }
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
    throw new AgentError("Couldn't reach the agent. Check your connection.", 0)
  }
  if (!res.ok) throw await readError(res, 'Failed to restyle the clip.')
  return (await res.json()) as TransferResult
}
