import { STYLES } from '../styles.js'
import type { StyleRecipe } from '../cut-plan.js'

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
 *   PINECONE_STYLES_NAMESPACE  default `clippity-styles` (the clipping-style library)
 *   PINECONE_EMBED_MODEL default `llama-text-embed-v2`
 *   PINECONE_EMBED_DIM   default `1024`
 *   PINECONE_MIN_SCORE   default `0.3` (cosine; matching prompts score ~0.43+)
 *   PINECONE_TIMEOUT_MS  default `10000`
 */

const BASE = (process.env.PINECONE_BASE_URL || '').replace(/\/$/, '')
const INDEX = process.env.PINECONE_INDEX || 'chit'
const NAMESPACE = process.env.PINECONE_NAMESPACE || 'clippity-memory'
const STYLES_NAMESPACE = process.env.PINECONE_STYLES_NAMESPACE || 'clippity-styles'
const RECIPE_MIN_SCORE = Number(process.env.PINECONE_RECIPE_MIN_SCORE || 0.25)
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

/**
 * The clipping-style library. Every catalogued look (STYLES) is a joinable
 * picture grade, and the motion effects + technique recipes are the editing
 * moves the agent knows how to carry out
 * ("cut on the beat", "B-roll intercut", "whip-pan recap", ...). They live in
 * the `clippity-styles` Pinecone namespace as embedded passages so a loose
 * request recalls the closest techniques for the planner.
 */
export const RECIPES: StyleRecipe[] = [
  ...STYLES.map((s) => ({
    slug: s.slug,
    name: s.name,
    summary: s.summary,
    edit: s.edit,
    recipe: s.edit,
    tags: s.tags,
  })),
  {
    slug: 'punch-in',
    name: 'Punch-in',
    summary: 'Snap zoom for emphasis',
    edit: 'Add a quick zoom-in on the scene to land a reaction or a line.',
    recipe:
      'Apply effect "punch-in" to the segment that carries the line or reaction: a quick 10% snap zoom over the first 24 frames that then holds for the rest of the scene.',
    tags: ['zoom', 'snap', 'emphasis', 'reaction', 'reaction shot', 'zoom in', 'punch in'],
  },
  {
    slug: 'shake',
    name: 'Camera shake',
    summary: 'Handheld jitter',
    edit: 'Add handheld shake to the scene for energy and chaos.',
    recipe:
      'Apply effect "shake" to the segment: an organic handheld camera wobble (sinusoidal crop jitter) that makes a static shot feel shot-from-the-hip, good for action, drops, comedic beats and chaos.',
    tags: ['handheld', 'shaky', 'jitter', 'chaos', 'energy', 'action', 'impact'],
  },
  {
    slug: 'montage',
    name: 'Montage / highlight reel',
    summary: 'Fast round-robin of short cuts',
    edit: 'Cut several short punchy beats from across the clips and join them at a fast pace.',
    recipe:
      'Build a montage: 6–8 short segments of 0.8–1.5s each taken round-robin from the available clips, cycling effects and transitions, played at 1.5x for a trailer-highlight pace.',
    tags: ['montage', 'highlight', 'highlight reel', 'supercut', 'trailer', 'recap', 'compilation', 'sizzle', 'fast', 'punchy'],
  },
  {
    slug: 'b-roll',
    name: 'B-roll intercut',
    summary: 'Cut away to supporting footage and back',
    edit: 'Intercut supporting footage over the main clip, then return to the main line.',
    recipe:
      'B-roll intercut: keep the main clip as the spine (A-roll), cut away to 1.5–3s stretches of the other clips as illustrative B-roll, then return to the A-roll; use a short dissolve or hard cut back.',
    tags: ['b-roll', 'broll', 'b roll', 'cutaway', 'cut away', 'intercut', 'supporting', 'footage', 'illustrate'],
  },
  {
    slug: 'jump-cut',
    name: 'Jump cut',
    summary: 'Tighten a talking take',
    edit: 'Cut out pauses and dead air mid-sentence to tighten the take.',
    recipe:
      'Jump-cut tightening: drop short middle stretches (pauses, ums, dead air) from a talking-head take and hard-cut the remaining pieces together, keeping the jump abrupt for rhythm and energy.',
    tags: ['jump', 'jump cut', 'tighten', 'talking head', 'talking-head', 'pause', 'dead air', 'podcast', 'vlog', 'fast talk'],
  },
  {
    slug: 'slow-mo',
    name: 'Slow-mo drop',
    summary: 'Drop into slow motion on the payoff',
    edit: 'Slow the payoff moment to half speed (or slower) and speed back up after.',
    recipe:
      'Slow-motion drop: keep the build at normal speed, then set "speed": 0.5 (or 0.35 for drama) on the payoff segment — the impact, reveal, jump or reaction — and return to 1x or 2x afterwards.',
    tags: ['slow', 'slow motion', 'slow-mo', 'slowmo', 'slow it down', 'half speed', 'dramatic', 'payoff', 'impact'],
  },
  {
    slug: 'speed-up',
    name: 'Fast forward',
    summary: 'Speed through the setup',
    edit: 'Play the travel or setup at 2x–4x to get to the good part.',
    recipe:
      'Speed ramp up: set "speed": 2–4 on the setup, travel or travel-montage segments to compress time, then drop back to 1x for the point of the story.',
    tags: ['speed up', 'fast forward', 'timelapse', 'time lapse', '2x', 'faster', 'compress', 'setup', 'travel'],
  },
  {
    slug: 'reverse',
    name: 'Reverse',
    summary: 'Play the moment backwards',
    edit: 'Rewind the scene for a rewind or reveal effect.',
    recipe: 'Set "reverse": true on the segment to play it backwards — good for rewind reveals, before/after tricks and comedic rewinds.',
    tags: ['reverse', 'backwards', 'rewind', 'backward', 'undo'],
  },
  {
    slug: 'dissolve',
    name: 'Cross dissolve',
    summary: 'Soft blend between scenes',
    edit: 'Blend scenes softly with a short cross dissolve.',
    recipe: 'Set "transition": "dissolve" on the segment that enters the new scene: a 0.4s crossfade overlapping both picture and audio.',
    tags: ['dissolve', 'crossfade', 'cross fade', 'blend', 'soft', 'smooth', 'gentle', 'dreamy'],
  },
  {
    slug: 'whip-pan',
    name: 'Whip pan',
    summary: 'Fast swish transition',
    edit: 'Snap between scenes with a fast whip pan.',
    recipe: 'Set "transition": "whip" on the entering segment: a fast 0.2s horizontal swish that blurs one scene into the next, energetic and rhythmic.',
    tags: ['whip', 'whip pan', 'swish', 'swoosh', 'fast transition', 'snappy', 'energy'],
  },
  {
    slug: 'flash-cut',
    name: 'Flash cut',
    summary: 'White flash between beats',
    edit: 'Hit the beat with a white flash cut.',
    recipe: 'Set "transition": "flash" on the entering segment: a quick white flash at the cut, syncs with a beat or drum hit.',
    tags: ['flash', 'white flash', 'flash cut', 'strobe', 'light leak', 'beat', 'drum', 'hit'],
  },
  {
    slug: 'fade',
    name: 'Fade through black',
    summary: 'Dip to black for a chapter break',
    edit: 'Fade out to black and back in for a pause or chapter break.',
    recipe: 'Set "transition": "fade" on the entering segment: a 0.25s dip through black, used for an intro, outro, tonal shift or emotional pause.',
    tags: ['fade', 'dip to black', 'fade out', 'fade in', 'black', 'chapter', 'intro', 'outro', 'ending'],
  },
  {
    slug: 'beat-sync',
    name: 'Beat-synced cuts',
    summary: 'Cut on the music rhythm',
    edit: 'Cut on the beat with tight rhythmic segments.',
    recipe:
      'Beat-synced edit: cut every 1–2 beats of the track (roughly 0.8–2s segments), lock each cut to a strong beat, alternate clips and add punch-in or flash on the accents.',
    tags: ['beat', 'beat sync', 'beat-synced', 'music', 'rhythm', 'tempo', 'on the beat', 'dance', 'track'],
  },
  {
    slug: 'hook',
    name: 'Hook / cold open',
    summary: 'Lead with the strongest moment',
    edit: 'Open with the most arresting 2–3 seconds, then continue.',
    recipe:
      'Hook-first structure: make segment 1 the single most arresting 2–3 seconds from anywhere in the footage (the climax or punchline), then cut to the full story from the start.',
    tags: ['hook', 'opening', 'cold open', 'intro', 'teaser', 'start strong', 'first'], 
  },
  {
    slug: 'l-cut',
    name: 'L-cut / J-cut',
    summary: 'Audio leads or trails the picture',
    edit: 'Let the next scene’s audio start before the picture cuts, or hold the last frame over the new sound.',
    recipe:
      'Audio overlap: keep a sliver of the next clip before the cut (J-cut, audio leads) or extend the previous clip’s tail under the next picture (L-cut) by overlapping the two segments with a short dissolve.',
    tags: ['l-cut', 'j-cut', 'audio', 'lead', 'trail', 'overlap', 'conversation', 'interview', 'dialogue', 'natural'],
  },
  {
    slug: 'trailer',
    name: 'Cinematic trailer',
    summary: 'Slow build, hard hits, title beat',
    edit: 'Build slowly, then hit fast cuts with flashes and open bars for the payoff.',
    recipe:
      'Trailer structure: start with 3–5s of calm establishing footage, then tighten to 0.6–1.2s hits with flash cuts, punch-ins and aspect-ratio-switch on the final beat for a cinematic reveal.',
    tags: ['trailer', 'cinematic', 'epic', 'build', 'reveal', 'dramatic', 'movie', 'film', 'teaser'],
  },
  {
    slug: 'vertical',
    name: 'Vertical reframe',
    summary: 'Cut for 9:16 and square feeds',
    edit: 'Pick the most centred action so the clip works vertically.',
    recipe:
      'Vertical reframe: choose segments where the subject sits near the centre of frame and keep them short (1–3s) so the action survives a 9:16 or 1:1 crop.',
    tags: ['vertical', '9:16', 'square', 'tiktok', 'reels', 'shorts', 'portrait', 'reframe'],
  },
  {
    slug: 'freeze-frame',
    name: 'Freeze frame',
    summary: 'Hold one frame still',
    edit: 'Freeze the picture on the scene’s most striking frame, then let time start again.',
    recipe:
      'Apply effect "freeze-frame" to the segment: the first frame is cloned into a still that holds for the whole segment, good for a comedic stop, a punchline or a “wait a second” beat. Follow it with a moving scene so the contrast lands.',
    tags: ['freeze frame', 'freeze-frame', 'freeze', 'frozen', 'still', 'hold', 'pause', 'stop', 'comedy'],
  },
  {
    slug: 'flicker',
    name: 'Flicker',
    summary: 'Unstable lamp brightness',
    edit: 'Make the scene flicker like a failing bulb or projectors on the blink.',
    recipe: 'Apply effect "flicker" to the segment: frame-by-frame brightness pulses like a failing lamp, good for horror, vintage projection, club scenes, glitches and haunted moments.',
    tags: ['flicker', 'flickering', 'lamp', 'bulb', 'light', 'horror', 'unstable', 'projector', 'glitch'],
  },
  {
    slug: 'zoom-pulse',
    name: 'Zoom pulse',
    summary: 'Breathing zoom in and out',
    edit: 'Make the shot breathe with a slow pulsing zoom.',
    recipe: 'Apply effect "zoom-pulse" to the segment: the frame slowly pushes in and out in a sine wave, giving a heartbeat, breathing feel for music drops, suspense and ambient moments.',
    tags: ['zoom pulse', 'zoom-pulse', 'pulse', 'pulsing', 'breathing', 'heartbeat', 'throb', 'rhythmic zoom'],
  },
  {
    slug: 'match-cut',
    name: 'Match cut',
    summary: 'Cut between matching shapes or actions',
    edit: 'Cut from one clip to another where the shape, colour or motion lines up.',
    recipe:
      'Match cut: choose an end range in clip A and the start of the next segment in clip B whose silhouettes, colour or direction of motion line up, and join them with a hard cut so the two shots read as one continuous action. A very short dissolve can soften the join if requested.',
    tags: ['match cut', 'match-cut', 'match', 'parallel', 'mirror', 'continuity', 'graphic match', 'shape'],
  },
  {
    slug: 'smash-cut',
    name: 'Smash cut',
    summary: 'Abrupt shock cut into chaos or calm',
    edit: 'Jolt the viewer with a sudden hard cut from quiet to loud (or loud to quiet).',
    recipe: 'Smash cut: place a plain hard cut directly between two opposite-energy segments — a calm moment into the loudest hit (or the reverse) — and add a flash or zoom-pulse on the entering beat for maximum shock.',
    tags: ['smash cut', 'smash-cut', 'abrupt', 'shock', 'jarring', 'sudden', 'jolt', 'hard cut', 'contrast'],
  },
  {
    slug: 'cross-cut',
    name: 'Cross-cutting',
    summary: 'Alternate between two scenes happening at once',
    edit: 'Interleave short stretches of two clips to suggest parallel action.',
    recipe: 'Cross-cutting: alternate 1–2.5s segments from clip A and clip B in an A-B-A-B pattern, shortening the segments toward the climax so the two threads seem to race toward each other. Use hard cuts, or whip/flash on the switches for urgency.',
    tags: ['cross cut', 'cross-cut', 'crosscut', 'cross cutting', 'parallel', 'intercut', 'alternate', 'meanwhile', 'interleave'],
  },
  {
    slug: 'speed-ramp',
    name: 'Speed ramp',
    summary: 'Fast burst into slow-motion payoff',
    edit: 'Rush through the setup at 2x and drop into slow motion on the highlight.',
    recipe: 'Speed ramp: split the action into three adjacent segments — a 1.5–2.5x fast burst, then 0.4–0.5x slow motion on the peak moment, then back to 1x — and hard-cut between them; add "shake" or "punch-in" on the slow beat for impact.',
    tags: ['speed ramp', 'speed-ramp', 'ramp', 'ramping', 'fast to slow', 'slow to fast', 'adrenaline', 'action', 'sport'],
  },
  {
    slug: 'whip-transition-set',
    name: 'Whip-transition set',
    summary: 'Chain whip pans, flashes and zooms',
    edit: 'Link scenes with a run of fast energetic transitions instead of soft dissolves.',
    recipe:
      'Energetic transition chain: set "transition": "whip" on quick moving cuts, "flash" on beat hits and "zoomin" or "circleopen" on reveals; keep each segment short (0.8–2s) so the transitions overlap the rhythm.',
    tags: ['whip pan', 'whip transition', 'energetic', 'snappy', 'fast transitions', 'swish', 'zoom transition', 'circle open'],
  },
  {
    slug: 'wipe-set',
    name: 'Wipe transition set',
    summary: 'Shaped, directional and geometric wipes',
    edit: 'Use a shaped wipe — circle, rectangle, blinds, slice or corner wipe — to travel between scenes.',
    recipe:
      'Shaped wipes: "circlecrop"/"rectcrop" reveal through a growing shape; "hlslice"/"hrslice"/"vuslice"/"vdslice" sweep in stripes; "hlwind"/"hrwind"/"vuwind"/"vdwind" open like blinds; "wipetl"/"wipetr"/"wipebl"/"wipebr" wipe diagonally from each corner; "smoothup"/"smoothdown"/"vertopen"/"horzopen" glide or split open. Set the chosen slug as "transition" on the entering segment.',
    tags: ['wipe', 'circle crop', 'rect crop', 'blinds', 'slice', 'corner wipe', 'shape wipe', 'reveal', 'split'],
  },
  {
    slug: 'fade-set',
    name: 'Fade set',
    summary: 'Quick, slow, grey and white fades',
    edit: 'Choose the pace and colour of a fade — snap, slow, to grey, to white or through black.',
    recipe:
      'Fade palette: "fadefast" (0.25s snap), "fadeslow" (0.7s gentle), "fadegrays" (through grey), "fadeblack" (through black), "fadewhite" (through white). Set as "transition" on the entering segment; slow fades suit endings and time passing, fast ones suit punchy beats.',
    tags: ['fade', 'fade to grey', 'fade to gray', 'quick fade', 'slow fade', 'fade to white', 'fade through black', 'dissolve'],
  },
]

const RECIPE_BY_SLUG = new Map(RECIPES.map((r) => [r.slug, r]))

function recipeText(r: StyleRecipe): string {
  return [r.name, r.summary, r.recipe || r.edit || '', ...(r.tags ?? [])].join(' — ')
}

/** Keyword recall over the local catalogue; used when Pinecone is off or cold. */
export function localRecipes(text: string, topK = 5): StyleRecipe[] {
  const lower = text.toLowerCase()
  const words = new Set(lower.split(/[^a-z0-9:/-]+/).filter((w) => w.length > 2))
  const scored: StyleRecipe[] = []
  for (const r of RECIPES) {
    let score = 0
    for (const tag of r.tags ?? []) {
      if (tag.length <= 2) continue
      if (tag.includes(' ') ? lower.includes(tag) : words.has(tag)) score += 2
      else if (tag.includes(' ') && words.has(tag.split(' ')[0])) score += 0.5
    }
    for (const field of [r.name, r.summary]) {
      for (const w of field.toLowerCase().split(/[^a-z0-9]+/)) {
        if (w.length > 2 && words.has(w)) score += 0.5
      }
    }
    if (score > 0) scored.push({ ...r, score: Math.round(score * 100) / 100 })
  }
  return scored.sort((a, b) => (b.score ?? 0) - (a.score ?? 0)).slice(0, topK)
}

export function libraryEnabled(): boolean {
  return memoryEnabled()
}

type RecipeMatch = {
  score?: number
  metadata?: {
    slug?: unknown
    name?: unknown
    summary?: unknown
    edit?: unknown
    recipe?: unknown
    tags?: unknown
  }
}

function recipeFromMatch(match: RecipeMatch): StyleRecipe | null {
  const slug = typeof match.metadata?.slug === 'string' ? match.metadata.slug : ''
  const base = RECIPE_BY_SLUG.get(slug)
  if (!base) return null
  const tags = Array.isArray(match.metadata?.tags) ? match.metadata.tags.filter((t): t is string => typeof t === 'string') : base.tags
  return { ...base, tags, score: typeof match.score === 'number' ? Math.round(match.score * 1000) / 1000 : undefined }
}

/** Recall the library recipes that fit a plain-English edit request. */
export async function recallRecipes(text: string, topK = 5): Promise<StyleRecipe[]> {
  const prompt = text.trim().slice(0, MAX_PROMPT_CHARS)
  if (!prompt) return []
  if (!memoryEnabled()) return localRecipes(prompt, topK)
  try {
    const [vector] = await embed([prompt], 'query')
    const json = await request<{ matches?: RecipeMatch[] }>(`/indexes/${encodeURIComponent(INDEX)}/query`, {
      vector,
      topK,
      namespace: STYLES_NAMESPACE,
      includeMetadata: true,
      includeValues: false,
    })
    const found = (json.matches ?? [])
      .filter((m) => (typeof m.score === 'number' ? m.score : 0) >= RECIPE_MIN_SCORE)
      .map(recipeFromMatch)
      .filter((r): r is StyleRecipe => r !== null)
    if (found.length > 0) return found
  } catch (err) {
    console.error('style library recall failed:', err instanceof Error ? err.message : err)
  }
  return localRecipes(prompt, topK)
}

/**
 * Write (or refresh) every library recipe in the `clippity-styles` namespace
 * under deterministic ids, so seeding is idempotent. Returns the count written.
 */
export async function seedRecipes(): Promise<number> {
  if (!memoryEnabled()) return 0
  const vectors = await embed(RECIPES.map(recipeText), 'passage')
  const list = RECIPES.map((r, i) => ({
    id: `recipe-${r.slug}`,
    values: vectors[i],
    metadata: {
      kind: 'clippity-recipe',
      slug: r.slug,
      name: r.name,
      summary: r.summary,
      edit: r.edit ?? r.summary,
      recipe: r.recipe ?? r.summary,
      tags: r.tags ?? [],
      ts: Date.now(),
    },
  }))
  await request(`/indexes/${encodeURIComponent(INDEX)}/vectors/upsert`, { namespace: STYLES_NAMESPACE, vectors: list })
  return list.length
}

/** Store one new or edited recipe in the library (deterministic id). */
export async function upsertRecipe(recipe: StyleRecipe): Promise<boolean> {
  if (!memoryEnabled() || !recipe.slug) return false
  const [values] = await embed([recipeText(recipe)], 'passage')
  await request(`/indexes/${encodeURIComponent(INDEX)}/vectors/upsert`, {
    namespace: STYLES_NAMESPACE,
    vectors: [
      {
        id: `recipe-${recipe.slug}`,
        values,
        metadata: {
          kind: 'clippity-recipe',
          slug: recipe.slug,
          name: recipe.name,
          summary: recipe.summary,
          edit: recipe.edit ?? recipe.summary,
          recipe: recipe.recipe ?? recipe.summary,
          tags: recipe.tags ?? [],
          ts: Date.now(),
        },
      },
    ],
  })
  return true
}
