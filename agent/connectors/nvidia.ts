import { STYLES, type Style } from '../styles.js'
import { rankLocal } from '../rank.js'

/**
 * NVIDIA Nemotron Lightning connector for style suggestions.
 *
 * Speaks the NVIDIA NIM OpenAI-compatible chat endpoint and is a drop-in for
 * the OpenAI connector: it turns a free-text ask into an ordered list of style
 * slugs from the catalogue, then maps them back to full `Style` objects.
 *
 * Model: `nvidia/nemotron-3.5-lightning-30b-a3b` — the fastest 30B (3B-active)
 * MoE in NVIDIA's Nemotron family. Lightweight, low latency, ideal for the
 * "which look feels right" step. Auth is a bearer token in `NVIDIA_API_KEY`,
 * supplied by a Sprites connector at runtime (never committed). Falls back to
 * the local matcher on any failure so the endpoint keeps answering.
 */
export type Connector = (prompt: string) => Promise<Style[]>

const MODEL = process.env.NVIDIA_VLM_MODEL || 'nvidia/nemotron-3.5-lightning-30b-a3b'
const ENDPOINT = (process.env.NVIDIA_BASE_URL || 'https://integrate.api.nvidia.com/v1').replace(/\/$/, '')
/**
 * Sprites connector gateway base for the NVIDIA connection, e.g.
 * `https://api.sprites.dev/v1/gateway/custom_api/<connection-id>`.
 * The gateway attaches the stored NVIDIA credential itself, so requests carry
 * no Authorization header and the sprite never sees a key.
 */
const GATEWAY = (process.env.NVIDIA_GATEWAY_URL || '').replace(/\/$/, '')

const CACHE = new Map<string, Promise<Style[]>>()

/** True when a bearer key or a Sprites connector gateway is configured. */
export function nvidiaEnabled(): boolean {
  return Boolean((process.env.NVIDIA_API_KEY || '').trim() || GATEWAY)
}

function target(): { url: string; headers: Record<string, string> } {
  const key = (process.env.NVIDIA_API_KEY || '').trim()
  if (key) {
    return {
      url: `${ENDPOINT}/chat/completions`,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    }
  }
  if (GATEWAY) {
    return {
      url: `${GATEWAY}/v1/chat/completions`,
      headers: { 'content-type': 'application/json' },
    }
  }
  throw new Error('Neither NVIDIA_API_KEY nor NVIDIA_GATEWAY_URL is configured')
}

function call(prompt: string): Promise<Style[]> {
  const { url, headers } = target()

  const catalogue = STYLES.map((s) => `${s.slug}: ${s.summary}`).join('\n')
  const body = {
    model: MODEL,
    temperature: 0.2,
    top_p: 0.95,
    max_tokens: 512,
    stream: false,
    // Nemotron Lightning is a reasoning model; without this it spends the whole
    // token budget on reasoning_content and returns content: null.
    chat_template_kwargs: { enable_thinking: false },
    messages: [
      {
        role: 'system',
        content:
          'You recommend edit styles for a user who described the feeling of a video clip. ' +
          `Choose the most fitting slugs from this catalogue (return 1\u20133, most fitting first):\n${catalogue}\n\n` +
          'Reply with ONLY a JSON object shaped {"slugs": ["a","b"]} using slugs from the list above.',
      },
      { role: 'user', content: prompt },
    ],
  }

  return fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  })
    .then(async (res) => {
      if (!res.ok) throw new Error(`NVIDIA API ${res.status}: ${await res.text()}`)
      return res.json() as Promise<{ choices?: { message?: { content?: string } }[] }>
    })
    .then((json) => {
      const raw = json.choices?.[0]?.message?.content ?? ''
      // The model may wrap the JSON in a code fence; strip it defensively.
      const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim()
      const parsed = JSON.parse(cleaned) as { slugs?: unknown }
      const slugs = Array.isArray(parsed.slugs) ? (parsed.slugs as string[]) : []
      const bySlug = new Map(STYLES.map((s) => [s.slug, s]))
      return slugs
        .map((slug) => bySlug.get(slug))
        .filter((s): s is Style => Boolean(s))
        .slice(0, 3)
    })
}

export const nvidia: Connector = (prompt) => {
  const key = prompt.trim().toLowerCase()
  const cached = CACHE.get(key)
  if (cached) return cached

  const job = call(prompt).catch((err) => {
    // Don't cache a fallback: the next request for this prompt gets a fresh try.
    CACHE.delete(key)
    console.error('nvidia suggest failed, using local matcher:', err instanceof Error ? err.message : err)
    return rankLocal(prompt)
  })
  if (CACHE.size > 200) CACHE.clear()
  CACHE.set(key, job)
  return job
}
