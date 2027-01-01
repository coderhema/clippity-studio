import { STYLES, type Style } from './styles.js'

/**
 * Deterministic keyword matcher. Used both as the local fallback and as the
 * reference implementation the connector adapters rely on when no cloud model
 * is configured. It ranks every style by how many of the prompt's words hit the
 * style's tags or name, and returns the top 1–3.
 */
export function rankLocal(prompt: string): Style[] {
  const words = prompt.toLowerCase().match(/[a-z0-9]+/g) ?? []
  return STYLES.map((style) => ({
    style,
    score: words.filter((w) => style.tags.includes(w) || style.name.toLowerCase().split(/[ -]/).includes(w)).length,
  }))
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map((r) => r.style)
}
