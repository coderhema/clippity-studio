/**
 * Replicate video-to-video connector (Wan 2.7 Video Edit by default).
 *
 * Replicates an instruction-driven video edit: the clip plus a prompt ("VHS
 * look: boost saturation, soften, add scanlines...") go in, an edited MP4 URL
 * comes out.
 *
 * Two ways to authenticate, same as the NVIDIA connector:
 *   - Sprites connector gateway: `REPLICATE_GATEWAY_URL` points at
 *     `https://api.sprites.dev/v1/gateway/replicate/<id>` and the gateway
 *     attaches the stored Replicate token, so no Authorization header is sent.
 *   - Direct token: `REPLICATE_API_TOKEN` (or `REPLICATE_API_KEY`), a `r8_...`
 *     token from https://replicate.com/account/api-tokens, sent as a bearer.
 *
 * API used:
 *   POST {base}/v1/models/{owner}/{name}/predictions   { input: {...} }
 *   GET  {base}/v1/predictions/{id}                     poll until terminal
 *
 * Env:
 *   REPLICATE_GATEWAY_URL   gateway base (preferred on the sprite)
 *   REPLICATE_API_TOKEN     direct token (local development)
 *   REPLICATE_API_BASE      default `https://api.replicate.com`
 *   TRANSFER_MODEL          default `wan-video/wan-2.7-videoedit`
 *   TRANSFER_RESOLUTION     default `720p` (1080p also available)
 *   TRANSFER_TIMEOUT_MS     default `240000` (generation budget)
 *   TRANSFER_POLL_MS        default `2000`
 *   REPLICATE_SETUP_URL     where the UI sends visitors to connect Replicate
 */

export type TransferResult = {
  /** Public URL of the edited MP4 (playable straight in a <video>). */
  video: string
  /** Which model produced it. */
  model: string
}

export type TransferInput = {
  /** Source clip: public HTTP(S) URL or data URI (MP4). */
  video: string
  /** What to change, e.g. "make it look like a 90s VHS tape". */
  prompt: string
}

const GATEWAY = (process.env.REPLICATE_GATEWAY_URL || '').replace(/\/$/, '')
const TOKEN = (process.env.REPLICATE_API_TOKEN || process.env.REPLICATE_API_KEY || '').trim()
const DIRECT = (process.env.REPLICATE_API_BASE || 'https://api.replicate.com').replace(/\/$/, '')
const MODEL = process.env.TRANSFER_MODEL || 'wan-video/wan-2.7-videoedit'
const RESOLUTION = process.env.TRANSFER_RESOLUTION || '720p'
const TIMEOUT_MS = Number(process.env.TRANSFER_TIMEOUT_MS || 240000)
const POLL_MS = Number(process.env.TRANSFER_POLL_MS || 2000)

export const REPLICATE_SETUP_URL =
  process.env.REPLICATE_SETUP_URL ||
  'https://fly.io/dashboard/olugbemi-tolulope/sprites/connectors/new?type=replicate&sprite=clippity-agent'

/** True when a Sprites gateway or a direct Replicate token is configured. */
export function replicateEnabled(): boolean {
  return Boolean(GATEWAY || TOKEN)
}

function target(): { base: string; headers: Record<string, string> } {
  if (TOKEN) return { base: DIRECT, headers: { authorization: `Bearer ${TOKEN}` } }
  if (GATEWAY) return { base: GATEWAY, headers: {} }
  throw new Error('Replicate is not configured')
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function call(
  base: string,
  headers: Record<string, string>,
  path: string,
  init: { method: 'GET' | 'POST'; body?: string },
): Promise<Record<string, unknown>> {
  const res = await fetch(`${base}${path}`, {
    method: init.method,
    headers: { ...headers, ...(init.body ? { 'content-type': 'application/json' } : {}) },
    body: init.body,
    signal: AbortSignal.timeout(30000),
  })
  const text = await res.text()
  let json: Record<string, unknown> = {}
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {}
  } catch {
    // not JSON; fall back to the raw text in the error below
  }
  if (!res.ok) {
    const detail =
      (typeof json.detail === 'string' && json.detail) ||
      (typeof json.error === 'string' && json.error) ||
      text.slice(0, 300) ||
      res.statusText
    throw new Error(`Replicate ${res.status} on ${path}: ${detail}`)
  }
  return json
}

function pickVideo(output: unknown): string {
  if (typeof output === 'string') return output
  if (Array.isArray(output)) {
    for (let i = output.length - 1; i >= 0; i--) {
      const found = pickVideo(output[i])
      if (found) return found
    }
  }
  if (output && typeof output === 'object') {
    const record = output as Record<string, unknown>
    for (const key of ['video', 'url', 'mp4', 'output']) {
      const found = pickVideo(record[key])
      if (found) return found
    }
  }
  return ''
}

/**
 * Run an instruction-driven video edit. Creates a prediction, polls until it
 * finishes, and returns the edited video's URL. Throws with the provider's
 * message on failure.
 */
export async function transferVideo(input: TransferInput): Promise<TransferResult> {
  const { base, headers } = target()

  const created = await call(base, headers, `/v1/models/${MODEL}/predictions`, {
    method: 'POST',
    body: JSON.stringify({
      input: {
        video: input.video,
        prompt: input.prompt,
        resolution: RESOLUTION,
        audio_setting: 'auto',
      },
    }),
  })

  const id = typeof created.id === 'string' ? created.id : ''
  if (!id) throw new Error(`Replicate returned no prediction id: ${JSON.stringify(created).slice(0, 300)}`)

  const finish = (output: unknown): TransferResult => {
    const video = pickVideo(output)
    if (!video) throw new Error('Replicate finished without returning a video.')
    return { video, model: MODEL }
  }
  const fail = (prediction: Record<string, unknown>): never => {
    const reason = typeof prediction.error === 'string' && prediction.error ? prediction.error : 'unknown error'
    throw new Error(`Replicate prediction failed: ${reason}`)
  }

  let status = typeof created.status === 'string' ? created.status : ''
  if (status === 'succeeded') return finish(created.output)
  if (status === 'failed') return fail(created)
  if (status === 'canceled') throw new Error('Replicate canceled the prediction.')

  const deadline = Date.now() + TIMEOUT_MS
  for (;;) {
    if (Date.now() > deadline) throw new Error('Replicate took too long to finish.')
    await sleep(POLL_MS)
    const polled = await call(base, headers, `/v1/predictions/${id}`, { method: 'GET' })
    status = typeof polled.status === 'string' ? polled.status : ''
    if (status === 'succeeded') return finish(polled.output)
    if (status === 'failed') return fail(polled)
    if (status === 'canceled') throw new Error('Replicate canceled the prediction.')
  }
}
