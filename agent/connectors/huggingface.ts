/**
 * Hugging Face Inference Providers connector (fal-ai queue models).
 *
 * Hugging Face has no hosted video-in / video-out model, so AI restyling works
 * from a single representative frame: the server extracts it with ffmpeg and
 * sends it to an image-to-video model on fal-ai (`Wan-AI/Wan2.2-I2V-A14B` by
 * default), which animates that frame under the written instruction. Hugging
 * Face bills the account's Inference Providers credits for the run.
 *
 * Two ways to authenticate, same as the NVIDIA connector:
 *   - Sprites connector gateway: `HF_GATEWAY_URL` points at
 *     `https://api.sprites.dev/v1/gateway/huggingface/<id>` and the gateway
 *     attaches the stored Hugging Face token, so no Authorization header is sent.
 *   - Direct token: `HF_TOKEN` (a `hf_...` fine-grained token with "Make calls
 *     to Inference Providers" permission), sent as a bearer to the public router.
 *
 * Protocol (mirrors huggingface_hub's FalAIQueueTask):
 *   POST {base}/fal-ai/{providerId}?_subdomain=queue   { image_url, prompt, ... }
 *     -> { request_id, status, response_url }
 *   GET  {base}/fal-ai{falPath}/status?_subdomain=queue   poll until COMPLETED
 *   GET  {base}/fal-ai{falPath}?_subdomain=queue          { video: { url } }
 * then the MP4 is downloaded and returned as a data URI so the browser can
 * play and save it without touching fal's CDN.
 *
 * Env:
 *   HF_GATEWAY_URL          gateway base (preferred on the sprite)
 *   HF_TOKEN                direct token (local development)
 *   HF_ROUTER_URL           default `https://router.huggingface.co`
 *   TRANSFER_MODEL          default `Wan-AI/Wan2.2-I2V-A14B` (label for the UI)
 *   TRANSFER_PROVIDER_ID    default `fal-ai/wan/v2.2-a14b/image-to-video`
 *   TRANSFER_RESOLUTION     default `480p` (`580p` and `720p` also work)
 *   TRANSFER_TIMEOUT_MS     default `300000` (generation budget)
 *   TRANSFER_POLL_MS        default `1500`
 *   HF_SETUP_URL            where the UI sends visitors to connect Hugging Face
 */

export type TransferResult = {
  /** Playable MP4 as a base64 data URI (works straight in a <video>). */
  video: string
  /** Which model produced it. */
  model: string
}

export type TransferInput = {
  /** Starting frame: public HTTP(S) URL or `data:image/...;base64,...`. */
  image: string
  /** How to restyle / animate the frame. */
  prompt: string
}

const GATEWAY = (process.env.HF_GATEWAY_URL || '').replace(/\/+$/, '')
const TOKEN = (process.env.HF_TOKEN || '').trim()
const ROUTER = (process.env.HF_ROUTER_URL || 'https://router.huggingface.co').replace(/\/+$/, '')
const MODEL = process.env.TRANSFER_MODEL || 'Wan-AI/Wan2.2-I2V-A14B'
const PROVIDER_ID = (process.env.TRANSFER_PROVIDER_ID || 'fal-ai/wan/v2.2-a14b/image-to-video').replace(/^\/+/, '')
const RESOLUTION = process.env.TRANSFER_RESOLUTION || '480p'
const TIMEOUT_MS = Number(process.env.TRANSFER_TIMEOUT_MS || 300000)
const POLL_MS = Number(process.env.TRANSFER_POLL_MS || 1500)
const QUEUE_QUERY = '?_subdomain=queue'

export const HF_SETUP_URL =
  process.env.HF_SETUP_URL ||
  'https://fly.io/dashboard/olugbemi-tolulope/sprites/connectors/new?type=huggingface&sprite=clippity-agent'

/** True when a Sprites gateway or a direct Hugging Face token is configured. */
export function hfEnabled(): boolean {
  return Boolean(GATEWAY || TOKEN)
}

type Target = { base: string; headers: Record<string, string> }

function target(): Target {
  if (TOKEN) return { base: ROUTER, headers: { authorization: `Bearer ${TOKEN}` } }
  if (GATEWAY) return { base: GATEWAY, headers: {} }
  throw new Error('Hugging Face is not configured')
}

// The router prefixes fal's routes with `/fal-ai`, while fal's own queue URLs
// already start with the `fal-ai/...` provider id. Normalise both shapes to the
// path the router (or the Sprites gateway in front of it) expects.
function upstreamFalPath(pathname: string): string {
  const path = pathname.startsWith('/') ? pathname : `/${pathname}`
  return path.startsWith('/fal-ai/fal-ai/') ? path : `/fal-ai${path}`
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

type Json = Record<string, unknown>

async function call(
  url: string,
  headers: Record<string, string>,
  init: { method: 'GET' | 'POST'; body?: string; timeoutMs?: number },
): Promise<{ json: Json; text: string }> {
  const res = await fetch(url, {
    method: init.method,
    headers: { ...headers, ...(init.body ? { 'content-type': 'application/json' } : {}) },
    body: init.body,
    signal: AbortSignal.timeout(init.timeoutMs ?? 30000),
  })
  const text = await res.text()
  let json: Json = {}
  try {
    json = text ? (JSON.parse(text) as Json) : {}
  } catch {
    // not JSON; fall back to the raw text in the error below
  }
  if (!res.ok) {
    const detail =
      messageOf(json.error) ||
      (typeof json.detail === 'string' && json.detail) ||
      (typeof json.message === 'string' && json.message) ||
      text.slice(0, 300) ||
      res.statusText
    throw new Error(`Hugging Face ${res.status}: ${detail}`)
  }
  return { json, text }
}

function messageOf(value: unknown): string {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object') {
    const record = value as Json
    for (const key of ['message', 'detail', 'error']) {
      const found = messageOf(record[key])
      if (found) return found
    }
  }
  return ''
}

function videoUrlOf(output: unknown): string {
  if (typeof output === 'string') return output
  if (output && typeof output === 'object') {
    const record = output as Json
    for (const key of ['video', 'video_url', 'url', 'output']) {
      const found = videoUrlOf(record[key])
      if (found) return found
    }
  }
  return ''
}

function statusOf(json: Json): string {
  return typeof json.status === 'string' ? json.status.toUpperCase() : ''
}

async function download(url: string): Promise<TransferResult> {
  if (url.startsWith('data:')) return { video: url, model: MODEL }
  const res = await fetch(url, { signal: AbortSignal.timeout(60000) })
  if (!res.ok) throw new Error(`Hugging Face returned the video but downloading it failed (${res.status}).`)
  const type = res.headers.get('content-type')?.split(';')[0] || 'video/mp4'
  const body = Buffer.from(await res.arrayBuffer())
  return { video: `data:${type};base64,${body.toString('base64')}`, model: MODEL }
}

/**
 * Restyle one frame as an animated clip through Hugging Face Inference
 * Providers. Submits the job, polls until it finishes, downloads the MP4 and
 * returns it as a data URI. Throws with the provider's message on failure.
 */
export async function transferVideo(input: TransferInput): Promise<TransferResult> {
  const { base, headers } = target()
  const submitUrl = `${base}/fal-ai/${PROVIDER_ID}${QUEUE_QUERY}`

  const created = await call(submitUrl, headers, {
    method: 'POST',
    timeoutMs: 60000,
    body: JSON.stringify({
      image_url: input.image,
      prompt: input.prompt,
      resolution: RESOLUTION,
    }),
  })

  // A synchronous answer (or an error dressed as 200) can already carry the clip.
  const direct = videoUrlOf(created.json.video)
  if (direct) return download(direct)
  const failed = messageOf(created.json.error) || messageOf(created.json.detail)
  if (failed) throw new Error(`Hugging Face rejected the request: ${failed}`)

  const responseUrl = typeof created.json.response_url === 'string' ? created.json.response_url : ''
  const requestId = typeof created.json.request_id === 'string' ? created.json.request_id : ''
  if (!responseUrl && !requestId) {
    throw new Error(`Hugging Face returned no request id: ${created.text.slice(0, 300)}`)
  }

  // Poll/result URLs follow fal's queue shape under the Hugging Face prefix.
  let falPath = `/${PROVIDER_ID}`
  if (responseUrl) {
    try {
      falPath = new URL(responseUrl).pathname
    } catch {
      // keep the submitted provider route
    }
  }
  const upstream = upstreamFalPath(falPath)
  const statusUrl = `${base}${upstream}/status${QUEUE_QUERY}`
  const resultUrl = `${base}${upstream}${QUEUE_QUERY}`
  const tag = requestId || new URL(responseUrl).pathname.split('/').pop() || 'unknown'

  let status = statusOf(created.json)
  const deadline = Date.now() + TIMEOUT_MS
  while (status !== 'COMPLETED') {
    if (status === 'FAILED' || status === 'ERROR' || status === 'CANCELED' || status === 'CANCELLED') {
      const reason = messageOf(created.json.error) || messageOf(created.json.detail) || status.toLowerCase()
      throw new Error(`Hugging Face job ${tag} failed: ${reason}`)
    }
    if (Date.now() > deadline) throw new Error('Hugging Face took too long to finish the edit.')
    await sleep(POLL_MS)
    const polled = await call(statusUrl, headers, { method: 'GET', timeoutMs: 30000 })
    status = statusOf(polled.json)
    if (status === 'FAILED' || status === 'ERROR' || status === 'CANCELED' || status === 'CANCELLED') {
      const reason = messageOf(polled.json.error) || messageOf(polled.json.detail) || status.toLowerCase()
      throw new Error(`Hugging Face job ${tag} failed: ${reason}`)
    }
    // Fal answers the plain request URL once a job is COMPLETED; some routes
    // return the output straight from the status poll instead.
    const early = videoUrlOf(polled.json.video)
    if (early) return download(early)
  }

  const result = await call(resultUrl, headers, { method: 'GET', timeoutMs: 30000 })
  const video = videoUrlOf(result.json.video) || videoUrlOf(result.json.output) || videoUrlOf(result.json)
  if (!video) {
    throw new Error(`Hugging Face finished without returning a video: ${result.text.slice(0, 300)}`)
  }
  return download(video)
}
