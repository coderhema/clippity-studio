import type { Style } from './styles'

/**
 * Thin client for the Clippity agent endpoint.
 *
 * The endpoint answers `POST /suggest` with `{ "styles": Style[] }` and, when a
 * NVIDIA key is attached, `POST /transfer` with a styled MP4 (data URI). When no
 * endpoint is configured (local dev, static preview) suggestions fall back to
 * the in-browser keyword matcher so the UI always responds.
 */
import { suggestStyles } from './styles'

export type TransferResult = {
  video: string
  control: 'edge' | 'blur' | 'seg' | 'wsm'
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
 * Copy a reference video's style/format onto a content video via NVIDIA Cosmos3.
 *
 * `reference` is the content (base64 data URI or public URL). `style` is the
 * optional style reference; when omitted, `seg` is derived from the reference.
 * Throws on failure — the caller decides how to surface it (no silent fallback
 * for a billable GPU call).
 */
export async function transferVideo(input: {
  reference: string
  style?: string
  prompt?: string
  control?: TransferResult['control']
}): Promise<TransferResult> {
  const base = agentUrl()
  const res = await fetch(`${base}/transfer`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`transfer ${res.status}: ${text}`)
  }
  return (await res.json()) as TransferResult
}
