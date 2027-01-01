import { rankLocal } from './rank.js'
import { openai } from './connectors/openai.js'
import { nvidia, nvidiaEnabled } from './connectors/nvidia.js'
import { memoryEnabled, recall } from './connectors/pinecone.js'
import { STYLES, type Style } from './styles.js'

/**
 * The agent's core: turn a free-text ask into an ordered list of styles.
 *
 * The chat model is chosen at boot:
 *   - NVIDIA configured (bearer key or Sprites connector gateway)
 *                            -> NVIDIA Nemotron Lightning (fast, default on Sprite)
 *   - else `OPENAI_API_KEY` -> OpenAI-compatible chat model
 *   - else                   -> local keyword matcher (always-live dev fallback)
 *
 * If Pinecone style memory is configured, styles the visitor previously picked
 * for a similar prompt are boosted to the front and the model fills the rest.
 */
export type Suggest = (prompt: string) => Promise<Style[]>

const BY_SLUG = new Map(STYLES.map((s) => [s.slug, s]))

const MAX_STYLES = 3

function withMemory(base: Suggest): Suggest {
  return async (prompt) => {
    const fromModel = await base(prompt)
    if (!memoryEnabled()) return fromModel

    let recalled: string[] = []
    try {
      recalled = (await recall(prompt)).map((r) => r.slug)
    } catch (err) {
      console.error('style memory recall failed:', err instanceof Error ? err.message : err)
    }

    const merged: Style[] = []
    const seen = new Set<string>()
    for (const slug of [...recalled, ...fromModel.map((s) => s.slug)]) {
      if (seen.has(slug) || merged.length >= MAX_STYLES) continue
      const style = BY_SLUG.get(slug)
      if (!style) continue
      seen.add(slug)
      merged.push(style)
    }
    return merged
  }
}

export function resolveSuggest(): Suggest {
  const base: Suggest = nvidiaEnabled()
    ? nvidia
    : process.env.OPENAI_API_KEY
      ? openai
      : async (prompt) => rankLocal(prompt)
  return withMemory(base)
}
