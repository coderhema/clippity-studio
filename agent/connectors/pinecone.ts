import { STYLES } from '../styles.js'

/**
 * Pinecone style memory over the Sprites connector gateway.
 *
 * When a visitor picks a style for a prompt we store `prompt -> slugs` as a
 * 1024-dim passage embedding. On the next suggestion we embed the new prompt
 * as a query, ask Pinecone for the nearest picks, and let `agent.ts` boost
 * those styles ahead of the chat model's answer. The model still fills the
 * rest of the deck, and memory failing never breaks a suggestion.
 *
 * Routes used (the connector only allows a subset of Pinecone's API):
 *   POST {base}/embed
 *   POST {base}/indexes/{index}/vectors/upsert
 *   POST {base}/indexes/{index}/query
 *
 * Env:
 *   PINECONE_BASE_URL    gateway base (required; memory is off without it)
 *   PINECONE_INDEX       default `chit` (dense, cosine, 1024)
 *   PINECONE_NAMESPACE   default `clippity-memory` (keeps other data untouched)
 *   PINECONE_EMBED_MODEL default `llama-text-embed-v2`
 *   PINECONE_EMBED_DIM   default `1024`
 *   PINECONE_MIN_SCORE   default `0.3` (cosine; matching prompts score ~0.43+)
 *   PINECONE_TIMEOUT_MS  default `10000`
 */

const BASE = (process.env.PINECONE_BASE_URL || '').replace(/\/$/, '')
const INDEX = process.env.PINECONE_INDEX || 'chit'
const NAMESPACE = process.env.PINECONE_NAMESPACE || 'clippity-memory'
const EMBED_MODEL = process.env.PINECONE_EMBED_MODEL || 'llama-text-embed-v2'
const EMBED_DIM = Number(process.env.PINECONE_EMBED_DIM || 1024)
const MIN_SCORE = Number(process.env.PINECONE_MIN_SCORE || 0.3)
// Generous enough to absorb a cold embedding call on the gateway
const TIMEOUT_MS = Number(process.env.PINECONE_TIMEOUT_MS || 10000)

const API_VERSION = '2026-10'
const VALID_SLUGS = new Set(STYLES.map((s) => s.slug))
const MAX_PROMPT_CHARS = 2000

export function memoryEnabled(): boolean {
  return Boolean(BASE)
}

type EmbedInputType = 'query' | 'passage'

async function request<T>(path: string, body: unknown): Promise<T> {
  if (!BASE) throw new Error('PINECONE_BASE_URL is not configured')
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-pinecone-api-version': API_VERSION,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  if (!res.ok) {
    const detail = await res.text().catch(() => '')
    throw new Error(`Pinecone gateway ${res.status} on ${path}: ${detail.slice(0, 300)}`)
  }
  return (await res.json()) as T
}

export async function embed(texts: string[], inputType: EmbedInputType): Promise<number[][]> {
  const json = await request<{ data?: { values?: number[] }[] }>('/embed', {
    model: EMBED_MODEL,
    inputs: texts.map((text) => ({ text })),
    parameters: { dimension: EMBED_DIM, input_type: inputType },
  })
  const vectors = (json.data ?? []).map((d) => d.values).filter((v): v is number[] => Array.isArray(v))
  if (vectors.length !== texts.length) {
    throw new Error(`Pinecone embed returned ${vectors.length} vectors for ${texts.length} inputs`)
  }
  return vectors
}

export type RememberInput = { prompt: string; slugs: string[] }

/** Store a prompt -> picked styles mapping. Returns false when memory is off or the input is empty. */
export async function remember(input: RememberInput): Promise<boolean> {
  if (!memoryEnabled()) return false
  const prompt = input.prompt.trim().slice(0, MAX_PROMPT_CHARS)
  const slugs = [...new Set(input.slugs.filter((s) => VALID_SLUGS.has(s)))]
  if (!prompt || slugs.length === 0) return false

  const [values] = await embed([prompt], 'passage')
  await request(`/indexes/${encodeURIComponent(INDEX)}/vectors/upsert`, {
    namespace: NAMESPACE,
    vectors: [
      {
        id: crypto.randomUUID(),
        values,
        metadata: { kind: 'clippity-pick', prompt, slugs, ts: Date.now() },
      },
    ],
  })
  return true
}

export type Recall = { slug: string; score: number }

/** Previously picked styles closest to this prompt, strongest first. Empty when memory is off. */
export async function recall(prompt: string, topK = 5): Promise<Recall[]> {
  if (!memoryEnabled()) return []
  const text = prompt.trim().slice(0, MAX_PROMPT_CHARS)
  if (!text) return []

  const [vector] = await embed([text], 'query')
  const json = await request<{ matches?: { score?: number; metadata?: { slugs?: unknown } }[] }>(
    `/indexes/${encodeURIComponent(INDEX)}/query`,
    { vector, topK, namespace: NAMESPACE, includeMetadata: true, includeValues: false },
  )

  const totals = new Map<string, number>()
  for (const match of json.matches ?? []) {
    const score = typeof match.score === 'number' ? match.score : 0
    if (score < MIN_SCORE) continue
    const slugs = Array.isArray(match.metadata?.slugs) ? match.metadata.slugs : []
    for (const slug of slugs) {
      if (typeof slug !== 'string' || !VALID_SLUGS.has(slug)) continue
      totals.set(slug, (totals.get(slug) ?? 0) + score)
    }
  }

  return [...totals.entries()]
    .map(([slug, score]) => ({ slug, score }))
    .sort((a, b) => b.score - a.score)
}
