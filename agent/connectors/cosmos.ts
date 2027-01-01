/**
 * NVIDIA Cosmos3 style/format transfer connector.
 *
 * Cosmos3 (`cosmos3-nano` on NVIDIA NIM) can re-render a *content* video in the
 * structural style of a *reference* video using its `video2video` mode with
 * `transfer` controls. This adapter copies a reference video's look/format onto
 * a content video and returns the result as base64 MP4 (`b64_video`).
 *
 * Transfer controls available (at least one must be enabled):
 *   - edge: line/cartoon/print style (canny edges), derivable from input_reference
 *   - blur: depth-of-field / bokeh
 *   - depth: perspective / parallax structure  (supplied video required)
 *   - seg:   semantic regions  (supplied video required)
 *   - wsm:   whole-scene motion — the reference's movement/format
 *
 * For a hackathon budget we keep it cheap: `seg` (structural look) is the least
 * costly "what the reference looks like" signal, low resolution (480), and the
 * minimum 25 frames. The caller can override `control` to `edge`/`blur` or pass
 * richer params later. Media is base64 or a public URL; responses carry a
 * SynthID watermark (mandatory).
 *
 * Endpoint: POST https://ai.api.nvidia.com/v1/cosmos/nvidia/cosmos3-nano
 * Auth: `Authorization: Bearer $NVIDIA_API_KEY`.
 */

export type TransferControl = 'edge' | 'blur' | 'seg' | 'wsm'

export type TransferResult = {
  /** Result video as data URI (MP4, VP9 track). */
  video: string
  /** Which control produced the result. */
  control: TransferControl
}

export type TransferInput = {
  /** Content video: base64, data URI, or public HTTP(S) URL. */
  reference: string
  /** Optional reference video whose style/format to copy (URL or data URI). */
  style?: string
  /** Which transfer control to apply. Defaults to `seg` (cheap structural look). */
  control?: TransferControl
  /** Optional text steering, e.g. "make it feel like a 90s music video". */
  prompt?: string
}

const ENDPOINT =
  process.env.NVIDIA_COSMOS_URL ?? 'https://ai.api.nvidia.com/v1/cosmos/nvidia/cosmos3-nano'

function mediaRef(value: string): string {
  return value
}

/**
 * Build the Cosmos3 `video2video` request. We default to a single supplied
 * control (`seg`) so the call is cheap and deterministic; `edge`/`blur` can be
 * derived from `input_reference` instead, which costs an extra pass but needs no
 * style reference.
 */
function buildBody(input: TransferInput): Record<string, unknown> {
  const control: TransferControl = input.control ?? 'seg'

  const transfer: Record<string, unknown> = { edge: false, blur: false }
  if (control === 'edge') transfer.edge = true
  else if (control === 'blur') transfer.blur = true
  else if (control === 'seg') transfer.seg = { video: mediaRef(input.style ?? input.reference) }
  else transfer.wsm = { video: mediaRef(input.style ?? input.reference) }

  return {
    model_mode: 'video2video',
    input_reference: mediaRef(input.reference),
    prompt: input.prompt ?? null,
    resolution: '480',
    num_frames: 25,
    transfer,
  }
}

export async function transferVideo(input: TransferInput): Promise<TransferResult> {
  const key = process.env.NVIDIA_API_KEY
  if (!key) throw new Error('NVIDIA_API_KEY is not configured')

  const res = await fetch(ENDPOINT, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${key}`,
      accept: 'application/json',
    },
    body: JSON.stringify(buildBody(input)),
  })

  if (!res.ok) {
    throw new Error(`Cosmos3 ${res.status}: ${await res.text()}`)
  }

  const json = (await res.json()) as { b64_video?: string }
  if (!json.b64_video) throw new Error('Cosmos3 returned no video')

  return {
    video: `data:video/mp4;base64,${json.b64_video}`,
    control: input.control ?? 'seg',
  }
}
