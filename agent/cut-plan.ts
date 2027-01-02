/**
 * Turn a plain-English edit request into timestamped cut segments, across one
 * or more source clips, with optional per-scene style effects.
 *
 * Two layers: a deterministic parser that understands timestamps, relative
 * windows ("first 10 seconds", "last 5s"), clip references ("clip 2",
 * "@clip2", "the second clip") and effect names ("with VHS", "@fisheye"), and
 * an optional LLM pass (NVIDIA, same gateway the style suggester uses) for
 * looser wording. Model output is validated, clamped and capped before it is
 * ever handed to ffmpeg.
 */

import { STYLES } from './styles.js'

export type CutTransition = 'dissolve' | 'whip' | 'flash' | 'fade'
export type Segment = {
  source: number
  start: number
  end: number
  effect?: string
  /** Playback speed multiplier, 0.25–4 (0.5 = slow motion, 2 = fast forward). */
  speed?: number
  reverse?: boolean
  /** How the segment enters the edit. */
  transition?: CutTransition
}
/** A clipping style from the Pinecone library, recalled for an instruction. */
export type StyleRecipe = { slug: string; name: string; summary: string; edit?: string; recipe?: string; tags?: string[]; score?: number }
export type ReferenceCuts = { duration: number; cuts: number[] }
export type PlanOptions = { recipes?: StyleRecipe[]; reference?: ReferenceCuts }
export type CutPlan = { segments: Segment[]; source: 'parser' | 'model' | 'reference'; error?: string; cuts?: number[] }
export type SourceInfo = { duration: number; name?: string }

const MAX_SEGMENTS = 8
const MAX_REFERENCE_SEGMENTS = 16
const MIN_SEGMENT = 0.25
const DEFAULT_WINDOW = 10
const TRANSITIONS: CutTransition[] = ['dissolve', 'whip', 'flash', 'fade']

const TS = String.raw`\d{1,2}(?::\d{1,2}){1,2}(?:\.\d+)?|\d+(?:\.\d+)?\s*(?:s|sec|secs|seconds?)\b`

const ALIASES: Record<string, string[]> = {
  vhs: ['vhs tape', 'vhs effect', 'vhs', 'vcr', 'found footage', 'found-tape', 'home video', '90s', '1990s'],
  'aspect-ratio-switch': ['aspect ratio switch', 'aspect-ratio-switch', 'aspect ratio', 'aspect-ratio', 'cinema bars', 'cinematic bars', 'letterbox', 'letterboxed', 'widescreen', 'bars'],
  fisheye: ['fisheye lens', 'fisheye', 'fish eye', 'fish-eye', 'lens distortion'],
  kaleidoscope: ['kaleidoscope effect', 'kaleidoscope', 'kaleidoscopic', 'kaleido', 'mirrored', 'mirror effect', 'mirror'],
  'slit-scan': ['slit scan effect', 'slit-scan', 'slit scan', 'slitscan', 'glitch effect', 'glitch'],
  wigglegram: ['wigglegram', 'wiggle gram', 'wiggle', 'wobble', '3d wobble', '3d photo'],
  morphing: ['morphing effect', 'morphing', 'morph', 'dreamy blur'],
  trip: ['trip effect', 'trip look', 'trippy', 'trip', 'acid', 'hue drift', 'color drift', 'colour drift', 'echo trails'],
  void: ['black and white', 'black & white', 'grayscale', 'greyscale', 'monochrome', 'noir', 'b&w', 'void'],
  'punch-in': ['punch in', 'punch-in', 'punchin', 'snap zoom', 'quick zoom', 'zoom in', 'zoom-in', 'push in'],
  shake: ['camera shake', 'shake effect', 'shake', 'shaky cam', 'handheld', 'handheld shake', 'jitter'],
}

const LOOKUP = new Map<string, string>()
for (const style of STYLES) {
  LOOKUP.set(style.slug.toLowerCase(), style.slug)
  LOOKUP.set(style.name.toLowerCase(), style.slug)
}
for (const [slug, aliases] of Object.entries(ALIASES)) {
  LOOKUP.set(slug.toLowerCase(), slug)
  for (const alias of aliases) LOOKUP.set(alias, slug)
}

/** Map a style name, slug or alias ("VHS", "fish eye", "slit-scan") to its slug. */
export function normalizeEffect(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const key = raw.trim().toLowerCase().replace(/^@/, '').replace(/\s+/g, ' ')
  if (!key) return undefined
  return LOOKUP.get(key) ?? LOOKUP.get(key.replace(/[\s_]+/g, '-')) ?? LOOKUP.get(key.replace(/-/g, ' '))
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const EFFECT_PATTERNS = Object.entries(ALIASES).flatMap(([slug, aliases]) =>
  [...new Set([slug, ...aliases])].map((alias) => ({
    slug,
    re: new RegExp(String.raw`(?<![\w-])${escapeRe(alias).replace(/\s+/g, '[\\s-]+')}(?![\w-])`, 'gi'),
  })),
)

type EffectHit = { slug: string; start: number; end: number }

function findEffects(text: string): EffectHit[] {
  const hits: EffectHit[] = []
  for (const { slug, re } of EFFECT_PATTERNS) {
    re.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = re.exec(text))) {
      const start = m.index
      const end = start + m[0].length
      const before = text.slice(Math.max(0, start - 18), start).toLowerCase()
      if (!/\b(?:no|not|without|skip|remove|drop|avoid|except|instead of|other than)\s+(?:any\s+|the\s+|a\s+)?$/.test(before)) {
        hits.push({ slug, start, end })
      }
      if (m[0].length === 0) re.lastIndex += 1
    }
  }
  hits.sort((a, b) => a.start - b.start || b.end - b.start - (a.end - a.start))
  const kept: EffectHit[] = []
  for (const hit of hits) {
    if (kept.some((k) => hit.start < k.end && hit.end > k.start)) continue
    kept.push(hit)
  }
  return kept.sort((a, b) => a.start - b.start)
}

const NUM_WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 }
const ORDINALS: Record<string, number> = {
  first: 0,
  second: 1,
  third: 2,
  fourth: 3,
  fifth: 4,
  sixth: 5,
  seventh: 6,
  eighth: 7,
  ninth: 8,
  tenth: 9,
  last: -1,
  '1st': 0,
  '2nd': 1,
  '3rd': 2,
  '4th': 3,
  '5th': 4,
  '6th': 5,
  '7th': 6,
  '8th': 7,
  '9th': 8,
  '10th': 9,
}
const NOUN = '(?:clip|video|source|scene|file|footage)'
const ORDINAL_LIST = Object.keys(ORDINALS).join('|')

type TargetHit = { source: number; start: number; end: number }

function findTargets(text: string, count: number): TargetHit[] {
  const hits: TargetHit[] = []
  let m: RegExpExecArray | null
  const digits = new RegExp(String.raw`(?<![\w-])@?${NOUN}\s*#?\s*(\d+)\b`, 'gi')
  while ((m = digits.exec(text))) {
    const n = Number(m[1])
    if (n >= 1 && n <= count) hits.push({ source: n - 1, start: m.index, end: m.index + m[0].length })
  }
  const words = new RegExp(String.raw`(?<![\w-])@?${NOUN}\s*#?\s*(one|two|three|four|five|six|seven|eight|nine|ten)\b`, 'gi')
  while ((m = words.exec(text))) {
    const n = NUM_WORDS[m[1].toLowerCase()]
    if (n >= 1 && n <= count) hits.push({ source: n - 1, start: m.index, end: m.index + m[0].length })
  }
  const ordinals = new RegExp(String.raw`(?<![\w-])(${ORDINAL_LIST})\s+${NOUN}\b`, 'gi')
  while ((m = ordinals.exec(text))) {
    let idx = ORDINALS[m[1].toLowerCase()]
    if (idx === -1) idx = count - 1
    if (idx >= 0 && idx < count) hits.push({ source: idx, start: m.index, end: m.index + m[0].length })
  }
  const all = /(?<![\w-])(?:all\s+(?:clips|videos|sources|scenes)|both(?:\s+(?:clips|videos|sources|scenes))?|every\s+(?:clip|video|source|scene)|each\s+(?:clip|video|source|scene)|everything|(?:the\s+)?(?:whole|entire)\s+(?:thing|video|clip|edit))\b/gi
  while ((m = all.exec(text))) hits.push({ source: -2, start: m.index, end: m.index + m[0].length })
  hits.sort((a, b) => a.start - b.start || b.end - a.end)
  const kept: TargetHit[] = []
  for (const hit of hits) {
    if (kept.some((k) => hit.start < k.end && hit.end > k.start)) continue
    kept.push(hit)
  }
  return kept
}

function outOfRange(text: string, count: number): number | null {
  let m: RegExpExecArray | null
  const digits = new RegExp(String.raw`(?<![\w-])@?${NOUN}\s*#?\s*(\d+)\b`, 'gi')
  while ((m = digits.exec(text))) {
    const n = Number(m[1])
    if (n < 1 || n > count) return n
  }
  const words = new RegExp(String.raw`(?<![\w-])@?${NOUN}\s*#?\s*(one|two|three|four|five|six|seven|eight|nine|ten)\b`, 'gi')
  while ((m = words.exec(text))) {
    const n = NUM_WORDS[m[1].toLowerCase()]
    if (n > count) return n
  }
  const ordinals = new RegExp(String.raw`(?<![\w-])(${ORDINAL_LIST})\s+${NOUN}\b`, 'gi')
  while ((m = ordinals.exec(text))) {
    let idx = ORDINALS[m[1].toLowerCase()]
    if (idx === -1) idx = count - 1
    if (idx + 1 > count) return idx + 1
  }
  return null
}

type RawRange =
  | { kind: 'abs'; start: number; end: number; pos: number; last: number; drop: boolean }
  | { kind: 'first'; amount: number; pos: number; last: number; drop: boolean }
  | { kind: 'last'; amount: number; pos: number; last: number; drop: boolean }
  | { kind: 'from'; start: number; pos: number; last: number; drop: boolean }
  | { kind: 'toEnd'; start: number; pos: number; last: number; drop: boolean }

function isDrop(clause: string, pos: number): boolean {
  const before = clause.slice(Math.max(0, pos - 36), pos).toLowerCase()
  return /\b(cut out|remove|removing|delete|drop|skip|skipping|trim out|take out|taking out|without|exclude|excluding|omit|get rid of|don'?t include|do not include|not include)\b[^,.;]*$/.test(before)
}

function extractRanges(clause: string): RawRange[] {
  const hits: RawRange[] = []
  const overlaps = (pos: number, last: number) => hits.some((h) => pos < h.last && last > h.pos)
  let m: RegExpExecArray | null
  const abs = new RegExp(String.raw`(?<![\w:])(${TS})\s*(?:-|to|until|through|thru|->|=>)\s*(${TS})(?![\w:])`, 'gi')
  while ((m = abs.exec(clause))) {
    const a = stampSeconds(m[1])
    const b = stampSeconds(m[2])
    if (a === null || b === null) continue
    const [start, end] = a <= b ? [a, b] : [b, a]
    if (end - start < MIN_SEGMENT) continue
    hits.push({ kind: 'abs', start, end, pos: m.index, last: m.index + m[0].length, drop: isDrop(clause, m.index) })
  }
  const toEnd = new RegExp(String.raw`(?<![\w:])(${TS})\s*(?:-|to|until|through)\s*(?:the\s+)?end\b`, 'gi')
  while ((m = toEnd.exec(clause))) {
    const start = stampSeconds(m[1])
    if (start === null) continue
    const pos = m.index
    const last = pos + m[0].length
    if (overlaps(pos, last)) continue
    hits.push({ kind: 'toEnd', start, pos, last, drop: isDrop(clause, pos) })
  }
  const rel = /\b(first|opening|last|final|ending)\s+(\d+(?:\.\d+)?)\s*(s|sec|secs|seconds?|m|min|mins|minutes?)\b/gi
  while ((m = rel.exec(clause))) {
    const pos = m.index
    const last = pos + m[0].length
    if (overlaps(pos, last)) continue
    const amount = Number(m[2]) * (/^m/i.test(m[3]) ? 60 : 1)
    if (!(amount >= MIN_SEGMENT)) continue
    const kind = /^(first|opening)$/i.test(m[1]) ? 'first' : 'last'
    hits.push({ kind, amount, pos, last, drop: isDrop(clause, pos) })
  }
  if (hits.length === 0) {
    const from = new RegExp(String.raw`\b(?:from|after|starting at|starts? at)\s+(${TS})`, 'gi')
    while ((m = from.exec(clause))) {
      const start = stampSeconds(m[1])
      if (start === null) continue
      const pos = m.index
      hits.push({ kind: 'from', start, pos, last: pos + m[0].length, drop: isDrop(clause, pos) })
    }
  }
  hits.sort((a, b) => a.pos - b.pos)
  return hits
}

function nearest<T extends { start: number; end: number }>(items: T[], start: number, end: number): T | undefined {
  let best: T | undefined
  let bestDist = Number.POSITIVE_INFINITY
  for (const item of items) {
    const dist = item.end <= start ? start - item.end : item.start >= end ? item.start - end : 0
    if (dist < bestDist) {
      bestDist = dist
      best = item
    }
  }
  return best
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000
}

function clampSpeed(speed: unknown): number | undefined {
  const n = typeof speed === 'number' ? speed : typeof speed === 'string' ? Number(speed.replace(/[^\d.]/g, '')) : NaN
  if (!Number.isFinite(n) || n <= 0) return undefined
  const clamped = Math.max(0.25, Math.min(4, n))
  return Math.abs(clamped - 1) < 0.01 ? undefined : round3(clamped)
}

function normalizeTransition(raw: unknown): CutTransition | undefined {
  if (typeof raw !== 'string') return undefined
  const key = raw.trim().toLowerCase()
  if (!key) return undefined
  if (TRANSITIONS.includes(key as CutTransition)) return key as CutTransition
  if (/whip|swish|swoosh/.test(key)) return 'whip'
  if (/dissolve|crossfade|cross-fade|soft/.test(key)) return 'dissolve'
  if (/flash|strobe/.test(key)) return 'flash'
  if (/fade|dip|black/.test(key)) return 'fade'
  return undefined
}

function tidy(segments: Segment[], sources: SourceInfo[], max = MAX_SEGMENTS): Segment[] {
  const out: Segment[] = []
  for (const seg of segments) {
    const dur = sources[seg.source]?.duration ?? 0
    const cap = dur > 0 ? dur : Number.POSITIVE_INFINITY
    const start = Math.max(0, Math.min(seg.start, cap))
    const end = Math.max(0, Math.min(seg.end, cap))
    if (!(end - start >= MIN_SEGMENT)) continue
    const effect = seg.effect ? normalizeEffect(seg.effect) : undefined
    const speed = clampSpeed(seg.speed)
    const transition = normalizeTransition(seg.transition)
    out.push({
      source: seg.source,
      start: round3(start),
      end: round3(end),
      ...(effect ? { effect } : {}),
      ...(speed ? { speed } : {}),
      ...(seg.reverse ? { reverse: true } : {}),
      ...(transition ? { transition } : {}),
    })
    if (out.length >= max) break
  }
  return out
}

const SLOW_RE = /\b(?:slow(?:ed)?(?:\s|-)?mo(?:tion)?|slo-?mo|slow(?:ed)?\s+down|slow\s+it\s+down|slow\s+speed|half\s+speed|slow)\b/i
const FAST_RE = /\b(?:speed(?:s|ing|ed)?\s+(?:it\s+)?up|sped\s+up|speed\s+up|fast(?:\s|-)?forward(?:\s+it)?|time(?:\s|-)?lapse|hyperlapse|quicker|faster|double\s+speed|triple\s+speed)\b/i
const REVERSE_RE = /\b(?:reverse[ds]?|in\s+reverse|backwards?|rewind|rewound|play(?:ing|s|ed)?\s+backwards?|flip\s+it\s+back(?:wards)?)\b/i
const SPEED_WORDS: Record<string, number> = { half: 0.5, quarter: 0.25, double: 2, twice: 2, triple: 3, thrice: 3 }

function speedFactor(clause: string): number | undefined {
  const lower = clause.toLowerCase()
  const x = lower.match(/(\d+(?:\.\d+)?)\s*(?:x|×)(?!\w)/) ?? lower.match(/(?:^|\s)x\s*(\d+(?:\.\d+)?)(?!\w)/)
  if (x) {
    const n = Number(x[1])
    if (Number.isFinite(n) && n > 0) return n
  }
  const word = lower.match(/\b(half|quarter|double|twice|triple|thrice)\b(?:\s*(?:the\s+)?(?:speed|slower|faster|pace))?/)
  if (word && (word[0].length > word[1].length || /\b(?:speed|slower|faster|pace)\b/.test(lower))) return SPEED_WORDS[word[1]]
  return undefined
}

/** Playback speed / reversal mentioned in a clause ("slow mo 0.5x", "2x speed", "reversed"). */
function findMotion(clause: string): { speed?: number; reverse?: boolean } {
  const out: { speed?: number; reverse?: boolean } = {}
  const slow = SLOW_RE.test(clause)
  const fast = !slow && FAST_RE.test(clause)
  const f = speedFactor(clause)
  if (slow || fast) {
    if (slow) {
      const factor = f ?? 0.5
      out.speed = clampSpeed(factor > 1 ? 1 / factor : factor) ?? 0.5
    } else {
      out.speed = clampSpeed(f ?? 2) ?? 2
    }
  } else if (f !== undefined) {
    const speed = clampSpeed(f)
    if (speed !== undefined) out.speed = speed
  }
  if (REVERSE_RE.test(clause)) out.reverse = true
  return out
}

/** Transition wanted before/into the segments of a clause ("dissolve", "whip pan", "white flash", "dip to black"). */
function findTransition(clause: string): CutTransition | undefined {
  if (/\b(?:whip(?:\s|-)?pan|whip\s+(?:transition|cut|in|into)|swish|swoosh|whip)\b/i.test(clause)) return 'whip'
  if (/\b(?:dissolv\w*|cross(?:\s|-)?fade|crossfade|soft\s+blend|blend\s+into|fade\s+into|fade\s+between|fade\s+in\s+from)\b/i.test(clause)) return 'dissolve'
  if (/\b(?:white\s+flash|flash\s+transition|flash\s+cut|strobe|light\s+leak|flash)\b/i.test(clause)) return 'flash'
  if (/\b(?:dip\s+to\s+black|fade\s+to\s+black|fade\s+out|fade\s+in|from\s+black|to\s+black|black\s+fade|fade)\b/i.test(clause)) return 'fade'
  return undefined
}

/** Ranges to drop ("cut out 0:10-0:15") become the gaps to keep. */
function invert(drops: { start: number; end: number }[], duration: number): { start: number; end: number }[] {
  if (!(duration > 0)) return []
  const sorted = [...drops].sort((a, b) => a.start - b.start)
  const keep: { start: number; end: number }[] = []
  let cursor = 0
  for (const d of sorted) {
    if (d.start - cursor >= MIN_SEGMENT) keep.push({ start: cursor, end: d.start })
    cursor = Math.max(cursor, d.end)
  }
  if (duration - cursor >= MIN_SEGMENT) keep.push({ start: cursor, end: duration })
  return keep
}

function keepAll(sources: SourceInfo[]): Segment[] {
  const out: Segment[] = []
  sources.forEach((source, i) => {
    if (source.duration >= MIN_SEGMENT) out.push({ source: i, start: 0, end: round3(source.duration) })
  })
  return out.slice(0, MAX_SEGMENTS)
}

function splitClauses(raw: string): string[] {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/[\u2013\u2014]/g, '-')
    .split(/\n+|,+|;+|(?:\.\s+)|(?:,\s*)?\b(?:and\s+then|then|after\s+that|afterwards|followed\s+by)\b/i)
    .map((part) => part.trim())
    .filter(Boolean)
}

type Motion = { speed?: number; reverse?: boolean; transition?: CutTransition }
type Op =
  | ({ type: 'keep'; source: number; start: number; end: number; effect?: string } & Motion)
  | { type: 'drop'; source: number; ranges: { start: number; end: number }[]; effect?: string }
  | ({ type: 'effect'; targets: number[] | 'all'; effect?: string; explicit: boolean } & Motion)

const JOIN = /\b(?:join|combine|merge|concatenate|concat|stitch|together|both\s+(?:clips|videos)|all\s+(?:clips|videos))\b/i

/**
 * Deterministic parse across one or more clips. Returns null when the text
 * has nothing we can trust (so the model can interpret it), or [] when ranges
 * were understood but none survive. Handles absolute and relative ranges,
 * drops, clip references and per-scene effects.
 */
export function parseMultiCut(text: string, sources: SourceInfo[]): Segment[] | null {
  const raw = text.replace(/\s+/g, ' ').trim()
  if (!raw) return sources.length > 1 ? keepAll(sources) : null
  const ops: Op[] = []
  let currentSource = 0
  let sawExplicitTarget = false
  let carryDrop = false

  const clauses = splitClauses(raw)
  // "make @clip1 look like this https://… match the cuts": when a reference
  // video was analysed the planner matches its rhythm; the parser must not
  // mistake the bare clip mention for a "use the whole of clip 1" instruction.
  const mentionsReference = /https?:\/\/\S+|look\s+like\s+(?:this|that|the\s+(?:reference|example|video))|match(?:es|ing)?\s+(?:the\s+)?(?:cuts|edit|pacing|rhythm)|same\s+(?:cuts|edit|pacing|rhythm)/i.test(raw)
  const wholeClipOnly = mentionsReference && !extractRanges(raw).length && !findEffects(raw).length && !findMotion(raw).speed && !findMotion(raw).reverse && !findTransition(raw)
  const montage = /\b(?:montage|highlight\s+reel|supercut|trailer|recap|compilation|sizzle\s+reel)\b/i.test(raw)
  if (montage && !clauses.some((c) => extractRanges(c).length > 0)) {
    const targets = clauses.flatMap((c) => findTargets(c, sources.length).filter((h) => h.source >= 0).map((h) => h.source))
    const pool = [...new Set(targets.length ? targets : sources.map((_, i) => i))].filter((i) => sources[i].duration >= MIN_SEGMENT)
    if (pool.length > 0) {
      const effects = clauses.flatMap((c) => findEffects(c))
      const motion: Motion = { ...clauses.map((c) => findMotion(c)).reduce((a, b) => ({ ...a, ...b }), {}), transition: clauses.map((c) => findTransition(c)).find(Boolean) }
      const fast = /\b(?:fast|quick|frantic|energetic|beat|trailer|highlight|sizzle)\b/i.test(raw)
      const chunk = fast ? 0.9 : 1.4
      const out: Segment[] = []
      const per = Math.max(1, Math.floor((MAX_SEGMENTS - pool.length) / pool.length) + 1)
      let round = 0
      while (out.length < MAX_SEGMENTS) {
        let added = false
        for (const source of pool) {
          if (out.length >= MAX_SEGMENTS) break
          const dur = sources[source].duration
          const start = Math.min((round * chunk) % Math.max(chunk, dur - chunk), Math.max(0, dur - chunk))
          const end = Math.min(dur, start + chunk)
          if (end - start < MIN_SEGMENT) continue
          const effect = effects.length ? effects[out.length % effects.length].slug : undefined
          out.push({
            source,
            start,
            end,
            ...(effect ? { effect } : {}),
            speed: motion.speed ?? (fast ? 1.5 : undefined),
            ...(motion.reverse ? { reverse: true } : {}),
            ...(motion.transition && out.length > 0 ? { transition: motion.transition } : {}),
          })
          added = true
        }
        round += 1
        if (!added && round > per + 2) break
      }
      if (out.length > 0) return tidy(out, sources)
    }
  }

  for (const clause of clauses) {
    const hits = findTargets(clause, sources.length)
    const effects = findEffects(clause)
    const ranges = extractRanges(clause)
    // "remove 0:05-0:10, 0:20-0:30": a bare follow-up range inherits the drop.
    if (carryDrop && ranges.length > 0 && !ranges.some((r) => r.drop)) {
      for (const r of ranges) r.drop = true
    }
    carryDrop = ranges.length > 0 && ranges.every((r) => r.drop)
    const concrete = hits.filter((h) => h.source >= 0)
    const allTarget = hits.some((h) => h.source === -2)
    const hadExplicit = sawExplicitTarget
    const targetFor = (pos: number, last: number): number => {
      if (hits.length === 0) return currentSource
      if (concrete.length === 1) return concrete[0].source
      if (concrete.length > 1) return nearest(concrete, pos, last)?.source ?? currentSource
      return currentSource
    }

    const motion: Motion = { ...findMotion(clause), transition: findTransition(clause) }

    if (ranges.length > 0) {
      const drops = new Map<string, { source: number; effect?: string; ranges: { start: number; end: number }[] }>()
      for (const r of ranges) {
        const source = Math.max(0, Math.min(sources.length - 1, targetFor(r.pos, r.last)))
        const dur = sources[source].duration > 0 ? sources[source].duration : Number.POSITIVE_INFINITY
        let start: number
        let end: number
        if (r.kind === 'abs') {
          start = r.start
          end = r.end
        } else if (r.kind === 'first') {
          start = 0
          end = Math.min(dur, r.amount)
        } else if (r.kind === 'last') {
          start = Number.isFinite(dur) ? Math.max(0, dur - r.amount) : 0
          end = Number.isFinite(dur) ? dur : r.amount
        } else if (r.kind === 'toEnd') {
          start = r.start
          end = dur
        } else {
          start = r.start
          end = Number.isFinite(dur) ? Math.min(dur, r.start + DEFAULT_WINDOW) : r.start + DEFAULT_WINDOW
        }
        if (!(end - start >= MIN_SEGMENT)) continue
        const effect = effects.length === 0 ? undefined : effects.length === 1 ? effects[0].slug : nearest(effects, r.pos, r.last)?.slug
        if (r.drop) {
          const key = `${source}|${effect ?? ''}`
          const group = drops.get(key) ?? { source, effect, ranges: [] }
          group.ranges.push({ start, end })
          drops.set(key, group)
        } else {
          ops.push({ type: 'keep', source, start, end, effect, ...motion })
        }
      }
      for (const group of drops.values()) ops.push({ type: 'drop', source: group.source, ranges: group.ranges, effect: group.effect })
    } else if (hits.length > 0 || effects.length > 0 || motion.speed !== undefined || motion.reverse || motion.transition) {
      const hasMotion = motion.speed !== undefined || motion.reverse || motion.transition !== undefined
      if (allTarget) {
        ops.push({ type: 'effect', targets: 'all', effect: effects.at(-1)?.slug, explicit: true, ...motion })
      } else if (concrete.length === 0) {
        if (effects.length > 0 || hasMotion) {
          const fallbackAll = !hadExplicit && ops.length === 0
          ops.push({
            type: 'effect',
            targets: fallbackAll ? 'all' : [currentSource],
            effect: effects.at(-1)?.slug,
            explicit: false,
            ...motion,
          })
        }
      } else if (effects.length <= 1) {
        const seen = new Set<number>()
        for (const t of concrete) {
          if (seen.has(t.source)) continue
          seen.add(t.source)
          ops.push({ type: 'effect', targets: [t.source], effect: effects[0]?.slug, explicit: true, ...motion })
        }
      } else {
        const assigned = new Map<number, string>()
        for (const e of effects) {
          // "clip 1 with vhs and clip 2 with fisheye": an effect belongs to the
          // target named just before it, else to the closest one after it.
          const before = concrete.filter((t) => t.end <= e.start)
          const t = before.at(-1) ?? nearest(concrete, e.start, e.end)
          if (t) assigned.set(t.source, e.slug)
        }
        const seen = new Set<number>()
        for (const t of concrete) {
          if (seen.has(t.source)) continue
          seen.add(t.source)
          ops.push({ type: 'effect', targets: [t.source], effect: assigned.get(t.source), explicit: true, ...motion })
        }
      }
    }

    if (concrete.length) {
      currentSource = concrete[concrete.length - 1].source
      sawExplicitTarget = true
    }
  }

  if (ops.length === 0 || (wholeClipOnly && ops.every((op) => op.type === 'effect' && op.effect === undefined && op.speed === undefined && !op.reverse && op.transition === undefined))) {
    if (sources.length > 1 && JOIN.test(raw)) return keepAll(sources)
    return null
  }

  const out: Segment[] = []
  const pending = new Map<number, { effect?: string; explicit: boolean } & Motion>()
  const fullOrder: number[] = []
  const motionOf = (m: Motion): Motion => ({
    ...(m.speed !== undefined ? { speed: m.speed } : {}),
    ...(m.reverse ? { reverse: true } : {}),
    ...(m.transition ? { transition: m.transition } : {}),
  })
  const setPending = (source: number, effect: string | undefined, explicit: boolean, motion: Motion) => {
    const cur = pending.get(source)
    if (cur) {
      if (effect !== undefined) cur.effect = effect
      if (motion.speed !== undefined) cur.speed = motion.speed
      if (motion.reverse) cur.reverse = true
      if (motion.transition) cur.transition = motion.transition
      cur.explicit = cur.explicit || explicit
    } else {
      pending.set(source, { effect, explicit, ...motionOf(motion) })
      fullOrder.push(source)
    }
  }
  for (const op of ops) {
    if (op.type === 'keep') {
      const dur = sources[op.source].duration
      const start = Math.max(0, Math.min(op.start, dur > 0 ? dur : op.start))
      const end = Math.max(0, Math.min(op.end, dur > 0 ? dur : op.end))
      if (end - start < MIN_SEGMENT) continue
      const pendingMotion = pending.get(op.source)
      out.push({
        source: op.source,
        start,
        end,
        effect: op.effect ?? pendingMotion?.effect,
        speed: op.speed ?? pendingMotion?.speed,
        reverse: op.reverse || pendingMotion?.reverse,
        transition: op.transition ?? pendingMotion?.transition,
      })
    } else if (op.type === 'drop') {
      const dur = sources[op.source].duration
      if (!(dur > 0)) continue
      const drops = op.ranges
        .map((r) => ({ start: Math.max(0, Math.min(r.start, dur)), end: Math.max(0, Math.min(r.end, dur)) }))
        .filter((r) => r.end - r.start >= MIN_SEGMENT)
      const effect = op.effect ?? pending.get(op.source)?.effect
      for (const r of invert(drops, dur)) out.push({ source: op.source, start: r.start, end: r.end, effect })
    } else {
      const targets = op.targets === 'all' ? sources.map((_, i) => i) : op.targets
      for (const t of targets) setPending(t, op.effect, op.explicit, op)
      const touches = (s: Segment) => op.targets === 'all' || op.targets.includes(s.source)
      if (op.effect !== undefined) for (const s of out) if (touches(s)) s.effect = op.effect
      if (op.speed !== undefined) for (const s of out) if (touches(s)) s.speed = op.speed
      if (op.reverse) for (const s of out) if (touches(s)) s.reverse = true
      if (op.transition !== undefined) {
        let applied = false
        for (const s of out) {
          if (!touches(s)) continue
          // The transition sits on the first segment of the targeted clip.
          if (!applied) {
            s.transition = op.transition
            applied = true
          }
        }
      }
    }
  }

  const hadRanges = ops.some((op) => op.type === 'keep' || op.type === 'drop')
  for (const source of fullOrder) {
    if (out.some((s) => s.source === source)) continue
    const entry = pending.get(source)!
    if (!entry.explicit && hadRanges) continue
    const dur = sources[source].duration
    if (dur >= MIN_SEGMENT) {
      out.push({ source, start: 0, end: dur, effect: entry.effect, speed: entry.speed, reverse: entry.reverse, transition: entry.transition })
    }
  }

  if (out.length === 0) return []
  return tidy(out, sources)
}

/** Parse one timestamp ("1:05", "01:02:03", "12s", "1.5 min") into seconds. */
export function parseStamp(raw: string): number | null {
  const text = raw.trim().toLowerCase()
  if (!text) return null
  const min = text.match(/^(\d+(?:\.\d+)?)\s*(?:m|min|mins|minutes?)$/)
  if (min) return Number(min[1]) * 60
  const sec = text.match(/^(\d+(?:\.\d+)?)\s*(?:s|sec|secs|seconds?)$/)
  if (sec) return Number(sec[1])
  const parts = text.split(':').map(Number)
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return null
  if (parts.length === 2) return parts[0] * 60 + parts[1]
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2]
  return null
}

function stampSeconds(token: string): number | null {
  const t = token.trim().toLowerCase()
  if (t.includes(':')) return parseStamp(t)
  const m = t.match(/^(\d+(?:\.\d+)?)\s*(s|sec|secs|seconds?|m|min|mins|minutes?)$/)
  if (!m) return parseStamp(t)
  const n = Number(m[1])
  return /^m/.test(m[2]) ? n * 60 : n
}

/**
 * Deterministic single-source parse. Returns [] when the text has no
 * timestamps we trust. Handles absolute ranges, drops, "first/last N",
 * "from 1:30" and a lone timestamp as a start point.
 */
export function parseCutInstruction(text: string, duration: number): { segments: Segment[]; mode: 'keep' | 'drop' } | null {
  const raw = text.replace(/[\u2013\u2014]/g, '-').replace(/\s+/g, ' ')
  const segments = parseMultiCut(raw, [{ duration }])
  if (segments === null) return null
  const lower = raw.toLowerCase()
  const drop = /\b(cut out|remove|removing|delete|drop|skip|trim out|take out|without|exclude|omit|don'?t include|do not include)\b[^.]*\d/.test(lower)
  return { segments, mode: drop && segments.length > 1 ? 'drop' : 'keep' }
}

const MODEL = process.env.NVIDIA_VLM_MODEL || 'nvidia/nemotron-3.5-lightning-30b-a3b'
const ENDPOINT = (process.env.NVIDIA_BASE_URL || 'https://integrate.api.nvidia.com/v1').replace(/\/$/, '')
const GATEWAY = (process.env.NVIDIA_GATEWAY_URL || '').replace(/\/$/, '')

function nvidiaTarget(): { url: string; headers: Record<string, string> } | null {
  const key = (process.env.NVIDIA_API_KEY || '').trim()
  if (key) return { url: `${ENDPOINT}/chat/completions`, headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` } }
  if (GATEWAY) return { url: `${GATEWAY}/v1/chat/completions`, headers: { 'content-type': 'application/json' } }
  return null
}

export function cutModelEnabled(): boolean {
  return Boolean((process.env.NVIDIA_API_KEY || '').trim() || GATEWAY)
}

const STYLE_HELP = [...STYLES.map((s) => `${s.slug} (${s.name})`), 'punch-in (quick snap zoom)', 'shake (handheld camera jitter)'].join(', ')

const EDITING_HELP = [
  'Editing vocabulary you understand:',
  '- b-roll: cut away to another clip or another stretch of footage for a few seconds, then return; "cut to B-roll" uses the other clips, "add B-roll of clip 2" intercuts clip 2.',
  '- jump cut: skip a short middle piece inside the same clip (tighten the take).',
  '- hard cut: a plain cut between ranges (the default).',
  '- L-cut / J-cut: let the audio lead or trail the picture; approximate by overlapping with a short dissolve or keeping a sliver of the other clip before/after.',
  '- montage: several short quick cuts (0.6-1.8s each) across the clips, paced fast.',
  '- pacing / rhythm / "cut on the beat" / "fast-paced" / "slow burn": change average segment length (fast: 0.8-1.8s, medium: 2-4s, slow: 5-10s).',
  '- slow motion / slow-mo / "slow it down" / "0.5x": set "speed" below 1 (0.25-0.75). Speed up / fast-forward / time-lapse / "2x": set "speed" above 1 (1.5-4).',
  '- reverse / backwards / rewind: set "reverse": true.',
  '- transitions (set on the segment that ENTERS with it): "dissolve"/"crossfade" -> "dissolve"; "whip pan"/"swish" -> "whip"; "dip to black"/"fade" -> "fade"; "white flash"/"flash cut" -> "flash". Omit or null for a hard cut.',
  '- punch-in / snap zoom: effect "punch-in". Handheld / camera shake: effect "shake".',
  '- intro / hook / opening: the first segment; outro / ending / payoff: the last segment. "highlight reel" / "trailer": short punchy segments with effects and transitions.',
  '- vertical / 9:16 / square reframe: keep the most central stretch; colour grade / look: choose the closest style slug.',
].join('\n')

function recipeHelp(recipes: StyleRecipe[] | undefined): string {
  if (!recipes || recipes.length === 0) return ''
  const lines = recipes.slice(0, 4).map((r) => `- ${r.slug} (${r.name}): ${r.recipe || r.summary}${r.edit ? ` — ${r.edit}` : ''}`)
  return '\nClipping styles recalled from the style library that fit this request (prefer these when they apply):\n' + lines.join('\n')
}

function modelPrompt(sources: SourceInfo[], maxSegments: number, recipes?: StyleRecipe[], reference?: ReferenceCuts): string {
  const fmt = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`
  const list = sources
    .map((s, i) => `clip ${i + 1}${s.name ? ` "${s.name}"` : ''}: ${Math.round(s.duration)}s (${fmt(s.duration)})`)
    .join('; ')
  const ref = reference
    ? `\nA reference video was analysed: it lasts ${reference.duration.toFixed(1)}s and cuts at ${reference.cuts.map((c) => c.toFixed(2)).join(', ')}s. Match that rhythm proportionally across the available footage: make your segment lengths follow the reference's segment lengths, scaled to the total source length, using hard cuts unless a transition is requested.`
    : ''
  return (
    'You are a video editor who turns a plain-English editing request into exact cut ranges. Available sources, in order: ' +
    `${list}. ` +
    'Reply with ONLY JSON: {"segments":[{"source":<clip number starting at 1>,"start":<seconds>,"end":<seconds>,"effect":"<style slug or null>","speed":<number or null>,"reverse":<true or null>,"transition":"<dissolve|whip|flash|fade or null>"}]} ' +
    `— the parts to KEEP, in playing order, at most ${maxSegments} segments in total, each at least ${MIN_SEGMENT}s. ` +
    'Use seconds (numbers) for start and end. "source" is the clip number (1 for the first clip). ' +
    `Optional "effect" is one of these slugs, or null for no effect: ${STYLE_HELP}. ` +
    'Optional "speed" is 0.25-4 (omit for normal). "reverse": true plays that range backwards. "transition" is how that segment enters. ' +
    'Set an effect, speed or transition only when the user asks for it (or the request clearly calls for it). ' +
    'If the user says to remove or cut out a range, return the parts before and after it. ' +
    'If the user names no specific time for a clip, keep the whole clip (or the most interesting stretch up to 15 seconds). ' +
    'Use the clip numbers rather than the clip names in the "source" field.\n' +
    EDITING_HELP +
    recipeHelp(recipes) +
    ref
  )
}

async function askModel(instruction: string, sources: SourceInfo[], recipes?: StyleRecipe[], reference?: ReferenceCuts): Promise<Segment[]> {
  const target = nvidiaTarget()
  if (!target) return []
  const maxSegments = reference ? MAX_REFERENCE_SEGMENTS : sources.length > 1 ? MAX_SEGMENTS * 2 : MAX_SEGMENTS
  const body = {
    model: MODEL,
    temperature: 0.1,
    max_tokens: 900,
    stream: false,
    chat_template_kwargs: { enable_thinking: false },
    messages: [
      { role: 'system', content: modelPrompt(sources, maxSegments, recipes, reference) },
      { role: 'user', content: instruction },
    ],
  }
  const res = await fetch(target.url, { method: 'POST', headers: target.headers, body: JSON.stringify(body), signal: AbortSignal.timeout(20000) })
  if (!res.ok) throw new Error(`NVIDIA API ${res.status}`)
  const json = (await res.json()) as { choices?: { message?: { content?: string } }[] }
  const raw = (json.choices?.[0]?.message?.content ?? '').replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim()
  const parsed = JSON.parse(raw) as { segments?: unknown }
  const rows = Array.isArray(parsed.segments) ? parsed.segments : []
  const clean: Segment[] = []
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const r = row as {
      source?: unknown
      start?: unknown
      end?: unknown
      effect?: unknown
      clip?: unknown
      speed?: unknown
      reverse?: unknown
      transition?: unknown
    }
    const rawSource = r.source ?? r.clip ?? 1
    let source = typeof rawSource === 'number' ? rawSource : typeof rawSource === 'string' ? Number(rawSource.replace(/[^\d]/g, '')) : 1
    if (!Number.isFinite(source)) source = 1
    source = Math.max(0, Math.min(sources.length - 1, Math.round(source) - 1))
    const start = typeof r.start === 'number' ? r.start : typeof r.start === 'string' ? stampSeconds(r.start) : null
    const end = typeof r.end === 'number' ? r.end : typeof r.end === 'string' ? stampSeconds(r.end) : null
    if (start === null || end === null || !Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue
    const effect = normalizeEffect(r.effect)
    const speed = clampSpeed(r.speed)
    const reverse = r.reverse === true || r.reverse === 'true'
    const transition = normalizeTransition(r.transition)
    clean.push({
      source,
      start,
      end,
      ...(effect ? { effect } : {}),
      ...(speed ? { speed } : {}),
      ...(reverse ? { reverse: true } : {}),
      ...(transition ? { transition } : {}),
    })
  }
  return tidy(clean, sources, maxSegments)
}

/**
 * Deterministically match a reference edit's rhythm: the reference's cut
 * points are scaled onto the total length of the available footage and each
 * source is sliced at the matching boundaries. Clips are consumed in order;
 * when the reference is shorter than the footage, only the equivalent stretch
 * is used.
 */
export function planFromReference(sources: SourceInfo[], reference: ReferenceCuts, instruction = '', recalled: StyleRecipe[] = []): CutPlan {
  const total = sources.reduce((n, s) => n + (s.duration > 0 ? s.duration : 0), 0)
  const refDur = reference.duration > 0 ? reference.duration : 0
  if (sources.length === 0 || !(total > 0) || !(refDur > 0)) return { segments: [], source: 'reference' }
  const refCuts = [...new Set([0, ...reference.cuts.filter((c) => c > 0 && c < refDur).map((c) => round3(c)), round3(refDur)])].sort((a, b) => a - b)
  // Drop micro shot-changes the renderer can't express as separate segments.
  let cuts: number[] = [refCuts[0]]
  for (const c of refCuts.slice(1)) if (c - cuts[cuts.length - 1] >= 0.3) cuts.push(c)
  if (cuts[cuts.length - 1] !== round3(refDur)) cuts[cuts.length - 1] = round3(refDur)
  if (cuts.length < 2) cuts = [0, round3(refDur)]
  const scale = total / refDur
  const boundaries = cuts.map((c) => c * scale)
  const effects = findEffects(instruction)
  const transition = findTransition(instruction)
  const motion = findMotion(instruction)
  const recipes = recalled.map((r) => r.slug).filter((slug) => normalizeEffect(slug) !== undefined)
  // Only borrow a recalled look when the instruction asks for one; "match the cuts" alone is rhythm only.
  const wantsLook = /\b(?:look|style|vibe|aesthetic|feel|like\s+the\s+reference|same\s+(?:look|style|feel))\b/i.test(instruction) && !/\bmatch\s+(?:the\s+)?(?:cuts?|edit|pacing|rhythm)\s*(?:only)?\s*$/i.test(instruction)
  const segments: Segment[] = []
  let source = 0
  let sourceStart = 0
  for (let i = 0; i < boundaries.length - 1 && segments.length < MAX_REFERENCE_SEGMENTS; i++) {
    let need = boundaries[i + 1] - boundaries[i]
    if (!(need >= MIN_SEGMENT)) continue
    let first = true
    while (need >= MIN_SEGMENT && source < sources.length) {
      const dur = sources[source].duration
      const room = dur - sourceStart
      if (!(room >= MIN_SEGMENT)) {
        source += 1
        sourceStart = 0
        continue
      }
      const take = Math.min(need, room)
      if (take >= MIN_SEGMENT) {
        const effect = effects.length
          ? effects[segments.length % effects.length].slug
          : wantsLook && recipes.length
            ? recipes[segments.length % recipes.length]
            : undefined
        segments.push({
          source,
          start: sourceStart,
          end: sourceStart + take,
          ...(effect ? { effect } : {}),
          ...(first ? { transition: i > 0 ? transition : undefined } : {}),
          ...(motion.speed ? { speed: motion.speed } : {}),
          ...(motion.reverse ? { reverse: true } : {}),
        })
      }
      sourceStart += take
      need -= take
      first = false
      if (sourceStart >= dur - 0.001) {
        source += 1
        sourceStart = 0
      }
    }
  }
  return { segments: tidy(segments, sources, MAX_REFERENCE_SEGMENTS), source: 'reference', cuts: cuts.map(round3) }
}

/**
 * Resolve an instruction into keep-segments across one or more clips, clamped
 * to each source's duration. A parser hit with timestamps, clip references,
 * effects, motion or transitions is trusted as-is; a reference video's cuts
 * are matched proportionally; otherwise an LLM pass fills the gaps.
 */
export async function planMultiCut(sources: SourceInfo[], instruction: string, options: PlanOptions = {}): Promise<CutPlan> {
  const text = instruction.trim()
  if (sources.length === 0) return { segments: [], source: 'parser' }
  const invalid = outOfRange(text, sources.length)
  if (invalid !== null) {
    return { segments: [], source: 'parser', error: `There ${sources.length === 1 ? 'is only 1 clip' : `are only ${sources.length} clips`} — clip ${invalid} does not exist.` }
  }
  const parsed = parseMultiCut(text, sources)
  if (parsed && parsed.length > 0) return { segments: parsed, source: 'parser' }
  if (options.reference && options.reference.duration > 0) {
    const matched = planFromReference(sources, options.reference, text, options.recipes ?? [])
    if (matched.segments.length > 0) return matched
  }
  if (cutModelEnabled()) {
    try {
      const fromModel = await askModel(text, sources, options.recipes, options.reference)
      if (fromModel.length) return { segments: fromModel, source: 'model' }
    } catch (err) {
      console.error('cut model failed, using parser:', err instanceof Error ? err.message : err)
    }
  }
  if (parsed !== null) return { segments: parsed, source: 'parser' }
  if (sources.length > 1) return { segments: keepAll(sources), source: 'parser' }
  return { segments: [], source: 'parser' }
}

/** Single-source convenience wrapper. */
export async function planCut(instruction: string, duration: number): Promise<CutPlan> {
  return planMultiCut([{ duration }], instruction)
}