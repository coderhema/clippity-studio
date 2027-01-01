import { STYLES, type Style } from '../styles.js'

/**
 * Sprites connector adapter for an OpenAI-compatible chat API.
 *
 * On a Sprite, the `OPENAI_API_KEY` value is supplied by the connector you
 * attach (e.g. a Sprites connector bound to an OpenAI key). The secret never
 * lives on the Sprite: the connector injects it as an environment variable the
 * Sprite can read, but not see. So never log it and never ship it.
 *
 * This adapter is intentionally self-contained (no SDK). It:
 *   - POSTs a chat-completion request to the OpenAI-compatible endpoint,
 *   - asks the model to return a JSON array of 1–3 style slugs from the
 *     catalogue, in order of fit,
 *   - maps those slugs back to the full `Style` objects the UI expects.
 *
 * When no key is configured, or the model is unreachable, it falls back to the
 * deterministic local matcher so the endpoint keeps answering.
 */
import { rankLocal } from '../rank.js'

export type Connector = (prompt: string) => Promise<Style[]>

const MODEL = process.env.OPENAI_MODEL ?? 'gpt-4o-mini'
const ENDPOINT = process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1'

const CACHE = new Map<string, Promise<Style[]>>()

function call(prompt: string): Promise<Style[]> {
  const key = process.env.OPENAI_API_KEY
  if (!key) throw new Error('OPENAI_API_KEY is not configured')

  const catalogue = STYLES.map((s) => `${s.slug}: ${s.summary}`).join('\n')
  const body = {
    model: MODEL,
    temperature: 0.2,
    response_format: { type: 'json_object' },
    messages: [
      {
        role: 'system',
        content:
          'You recommend edit styles for a user who described the feeling of a video clip. ' +
          `Choose the most fitting slugs from this catalogue (return 1–3, most fitting first):\n${catalogue}\n\n` +
          'Reply with ONLY a JSON object shaped {"slugs": ["a","b"]} using slugs from the list above.',
      },
      { role: 'user', content: prompt },
    ],
  }

  return fetch(`${ENDPOINT}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${key}`,
    },
    body: JSON.stringify(body),
  })
    .then(async (res) => {
      if (!res.ok) throw new Error(`OpenAI API ${res.status}: ${await res.text()}`)
      return res.json() as Promise<{ choices?: { message?: { content?: string } }[] }>
    })
    .then((json) => {
      const raw = json.choices?.[0]?.message?.content ?? ''
      const parsed = JSON.parse(raw) as { slugs?: unknown }
      const slugs = Array.isArray(parsed.slugs) ? (parsed.slugs as string[]) : []
      const bySlug = new Map(STYLES.map((s) => [s.slug, s]))
      return slugs
        .map((slug) => bySlug.get(slug))
        .filter((s): s is Style => Boolean(s))
        .slice(0, 3)
    })
}

export const openai: Connector = (prompt) => {
  const key = prompt.trim().toLowerCase()
  const cached = CACHE.get(key)
  if (cached) return cached

  const job = call(prompt).catch(() => rankLocal(prompt))
  if (CACHE.size > 200) CACHE.clear()
  CACHE.set(key, job)
  return job
}
