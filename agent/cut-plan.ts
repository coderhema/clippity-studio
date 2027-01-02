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

export type CutTransition =
  | 'dissolve'
  | 'whip'
  | 'flash'
  | 'fade'
  | 'slideleft'
  | 'slideright'
  | 'slideup'
  | 'slidedown'
  | 'smoothleft'
  | 'smoothright'
  | 'circleopen'
  | 'circleclose'
  | 'radial'
  | 'pixelize'
  | 'zoomin'
  | 'hblur'
  | 'squeezeh'
  | 'squeezev'
  | 'diagtl'
  | 'hlwind'
  | 'coverleft'
  | 'revealright'
  | 'wipeleft'
  | 'wiperight'
  | 'wipeup'
  | 'wipedown'
  | 'fadeblack'
  | 'fadewhite'
  | 'circlecrop'
  | 'rectcrop'
  | 'distance'
  | 'fadegrays'
  | 'fadefast'
  | 'fadeslow'
  | 'smoothup'
  | 'smoothdown'
  | 'vertopen'
  | 'vertclose'
  | 'horzopen'
  | 'horzclose'
  | 'diagtr'
  | 'diagbl'
  | 'diagbr'
  | 'hlslice'
  | 'hrslice'
  | 'vuslice'
  | 'vdslice'
  | 'wipetl'
  | 'wipetr'
  | 'wipebl'
  | 'wipebr'
  | 'hrwind'
  | 'vuwind'
  | 'vdwind'
  | 'coverright'
  | 'coverup'
  | 'coverdown'
  | 'revealleft'
  | 'revealup'
  | 'revealdown'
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
  /** GIF / sticker overlay composited over this scene: a short Giphy search term. */
  overlay?: string
  overlayKind?: 'gif' | 'sticker'
  overlayPosition?: 'br' | 'bl' | 'tr' | 'tl' | 'center'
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
const TRANSITIONS: CutTransition[] = [
  'dissolve',
  'whip',
  'flash',
  'fade',
  'slideleft',
  'slideright',
  'slideup',
  'slidedown',
  'smoothleft',
  'smoothright',
  'circleopen',
  'circleclose',
  'radial',
  'pixelize',
  'zoomin',
  'hblur',
  'squeezeh',
  'squeezev',
  'diagtl',
  'hlwind',
  'coverleft',
  'revealright',
  'wipeleft',
  'wiperight',
  'wipeup',
  'wipedown',
  'fadeblack',
  'fadewhite',
  'circlecrop',
  'rectcrop',
  'distance',
  'fadegrays',
  'fadefast',
  'fadeslow',
  'smoothup',
  'smoothdown',
  'vertopen',
  'vertclose',
  'horzopen',
  'horzclose',
  'diagtr',
  'diagbl',
  'diagbr',
  'hlslice',
  'hrslice',
  'vuslice',
  'vdslice',
  'wipetl',
  'wipetr',
  'wipebl',
  'wipebr',
  'hrwind',
  'vuwind',
  'vdwind',
  'coverright',
  'coverup',
  'coverdown',
  'revealleft',
  'revealup',
  'revealdown',
]

const TS = String.raw`\d{1,2}(?::\d{1,2}){1,2}(?:\.\d+)?|\d+(?:\.\d+)?\s*(?:s|sec|secs|seconds?)\b`

const ALIASES: Record<string, string[]> = {
  vhs: ['vhs tape', 'vhs effect', 'vhs', 'vcr', 'found footage', 'found-tape', 'home video', '90s', '1990s'],
  'aspect-ratio-switch': ['aspect ratio switch', 'aspect-ratio-switch', 'aspect ratio', 'aspect-ratio', 'cinema bars', 'cinematic bars', 'letterbox', 'letterboxed', 'widescreen', 'bars'],
  fisheye: ['fisheye lens', 'fisheye', 'fish eye', 'fish-eye', 'lens distortion'],
  kaleidoscope: ['kaleidoscope effect', 'kaleidoscope', 'kaleidoscopic', 'kaleido', 'mirrored', 'mirror effect', 'mirror'],
  'slit-scan': ['slit scan effect', 'slit-scan', 'slit scan', 'slitscan', 'slit effect'],
  wigglegram: ['wigglegram', 'wiggle gram', 'wiggle', 'wobble', '3d wobble', '3d photo'],
  morphing: ['morphing effect', 'morphing', 'morph', 'dreamy blur'],
  trip: ['trip effect', 'trip look', 'trippy', 'trip', 'acid', 'hue drift', 'color drift', 'colour drift', 'echo trails'],
  void: ['black and white', 'black & white', 'grayscale', 'greyscale', 'monochrome', 'noir', 'b&w', 'void'],
  'punch-in': ['punch in', 'punch-in', 'punchin', 'snap zoom', 'quick zoom', 'zoom in', 'zoom-in', 'push in'],
  shake: ['camera shake', 'shake effect', 'shake', 'shaky cam', 'handheld', 'handheld shake', 'jitter'],
  glitch: ['glitch effect', 'glitchy', 'glitch', 'rgb split', 'rgb shift', 'datamosh', 'digital noise', 'screen tearing', 'corrupted signal'],
  film: ['vintage film', 'film grain', 'film look', 'sepia tone', 'sepia', 'super 8', 'super8', '8mm', '8 mm', 'old movie', 'silent film', 'home movie', 'film'],
  golden: ['golden hour', 'warm tones', 'warm tone', 'warm grade', 'sunset look', 'sun-kissed', 'sun kissed', 'sunset glow', 'golden'],
  dream: ['dream glow', 'dreamy glow', 'dreamy', 'dream', 'soft glow', 'hazy', 'ethereal', 'romantic haze'],
  'night-vision': ['night vision', 'night-vision', 'nightvision', 'green night', 'spy cam', 'security camera', 'military green', 'nvg'],
  thermal: ['thermal camera', 'thermal vision', 'heat camera', 'heat vision', 'infrared camera', 'infrared', 'predator vision', 'false color', 'thermal'],
  pixelate: ['pixelate effect', 'pixelate', 'pixelated', 'pixelation', 'pixel art', '8-bit', '8bit', '8 bit', 'mosaic', 'low res', 'low-res', 'blocky', 'retro game', 'arcade game'],
  sketch: ['pencil sketch', 'pencil drawing', 'pencil', 'sketch', 'line art', 'lineart', 'hand drawn', 'hand-drawn', 'comic book', 'cartoon', 'comic', 'illustration', 'doodle', 'drawing'],
  neon: ['neon edges', 'neon outline', 'neon lines', 'neon glow', 'glowing edges', 'cyberpunk', 'neon'],
  spin: ['spin effect', 'spinning', 'spin', 'rotating frame', 'rotate', 'rotation', 'barrel roll', 'dizzy', 'twirl'],
  zoom: ['slow zoom', 'ken burns', 'kenburns', 'slow push in', 'creeping zoom', 'documentary zoom', 'dolly in', 'slow pull in'],
  bloom: ['bloom effect', 'bloom', 'blooming light', 'halation', 'soft bloom', 'highlight bloom', 'glowing highlights'],
  vivid: ['vivid', 'vivid colors', 'vivid colours', 'vivid color', 'vivid colour', 'sharpen', 'sharpened', 'crisp', 'clarity', 'vibrance', 'punchy colors', 'punchy colours'],
  'teal-orange': ['teal and orange', 'teal & orange', 'teal-orange', 'teal orange', 'orange and teal', 'blockbuster look', 'blockbuster grade', 'hollywood grade', 'cinematic grade', 'cinematic color grade', 'cinematic colour grade', 'color grade', 'colour grade'],
  duotone: ['duotone effect', 'duotone', 'two-tone', 'two tone', 'gradient map', 'duotone print', 'risograph'],
  posterize: ['posterize effect', 'posterize', 'posterized', 'posterise', 'posterized look', 'color banding', 'colour banding', 'quantize', 'banded colors', 'banded colours'],
  emboss: ['emboss effect', 'embossed', 'emboss', 'relief', 'carved metal', 'stamped metal', 'chrome relief'],
  'chroma-shift': ['chromatic aberration', 'chroma shift', 'chroma-shift', 'chromashift', 'color fringing', 'colour fringing', 'anamorphic fringe', 'rgb fringe', 'lens fringe', 'prism fringe'],
  arctic: ['arctic', 'arctic grade', 'cold blue', 'cold grade', 'icy blue', 'ice cold', 'icy', 'winter grade', 'freezing', 'snowy', 'frozen blue'],
  matte: ['matte film', 'matte look', 'matte grade', 'faded film', 'faded look', 'faded blacks', 'muted colors', 'muted colours', 'pastel look', 'pastel grade', 'dusty film', 'analog film', 'analogue film'],
  negative: ['negative effect', 'negative', 'inverted colors', 'inverted colours', 'invert colors', 'invert colours', 'invert', 'inverted', 'color negative', 'colour negative', 'x-ray', 'xray'],
  vignette: ['vignette effect', 'vignette', 'dark edges', 'darkened edges', 'dark corners', 'lens vignette', 'spotlight effect'],
  'freeze-frame': ['freeze frame', 'freeze-frame', 'freezeframe', 'freeze the frame', 'frame freeze', 'still frame', 'hold frame', 'frozen frame', 'freeze'],
  flicker: ['light flicker', 'flicker effect', 'flickering', 'flicker', 'flickering lights', 'unstable light', 'lamp flicker', 'dying light'],
  'zoom-pulse': ['zoom pulse', 'zoom-pulse', 'pulsing zoom', 'pulse zoom', 'breathing zoom', 'zoom throb', 'zoom breathe', 'pulse effect'],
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
      const after = text.slice(end, end + 24).toLowerCase()
      const bare = m[0].toLowerCase() === slug
      const asTransition =
        (slug === 'zoom' && bare && /^\s*(?:transition|cut|into\s+(?:the\s+)?next|to\s+(?:the\s+)?next)/.test(after)) ||
        (slug === 'pixelate' && bare && /^\s*(?:transition|wipe|cut)\b/.test(after))
      if (!asTransition && !/\b(?:no|not|without|skip|remove|drop|avoid|except|instead of|other than)\s+(?:any\s+|the\s+|a\s+)?$/.test(before)) {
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

const TRANSITION_HINTS: [RegExp, CutTransition][] = [
  [/whip|swish|swoosh/, 'whip'],
  [/circle\s*-?\s*(?:open|in)|iris\s*in|iris\s*open/, 'circleopen'],
  [/circle\s*-?\s*(?:close|out)|iris\s*out|iris\s*close/, 'circleclose'],
  [/circle\s*-?\s*crop|circular\s+(?:crop|reveal)|circlecrop/, 'circlecrop'],
  [/rect(?:angle|angular)?\s*-?\s*(?:crop|reveal)|rectcrop|box\s+reveal/, 'rectcrop'],
  [/distance\s*(?:wipe|transition)?|distance/, 'distance'],
  [/radial|clock\s*wipe|clockwipe/, 'radial'],
  [/horizontal\s+blinds|hrwind/, 'hrwind'],
  [/vertical\s+blinds|vuwind/, 'vuwind'],
  [/downward\s+blinds|vdwind/, 'vdwind'],
  [/window\s*blinds|venetian|blinds|hlwind/, 'hlwind'],
  [/diag(?:onal)?\s*(?:wipe|transition)?\s*(?:to\s+)?(?:top\s*[- ]?right|upper\s+right|right\s+top)|diagtr/, 'diagtr'],
  [/diag(?:onal)?\s*(?:wipe|transition)?\s*(?:to\s+)?(?:bottom\s*[- ]?left|lower\s+left|left\s+bottom)|diagbl/, 'diagbl'],
  [/diag(?:onal)?\s*(?:wipe|transition)?\s*(?:to\s+)?(?:bottom\s*[- ]?right|lower\s+right|right\s+bottom)|diagbr/, 'diagbr'],
  [/diag/, 'diagtl'],
  [/squeeze\s*h|horizontal\s+squeeze|squeezeh/, 'squeezeh'],
  [/squeeze\s*v|vertical\s+squeeze|squeezev|squeeze/, 'squeezev'],
  [/vertical\s+(?:split\s+)?open|open\s+vertically|vertopen/, 'vertopen'],
  [/vertical\s+(?:split\s+)?close|close\s+vertically|vertclose/, 'vertclose'],
  [/horizontal\s+(?:split\s+)?open|open\s+horizontally|horzopen/, 'horzopen'],
  [/horizontal\s+(?:split\s+)?close|close\s+horizontally|horzclose/, 'horzclose'],
  [/slide\s*-?\s*left|slideleft|push\s+left/, 'slideleft'],
  [/slide\s*-?\s*right|slideright|push\s+right/, 'slideright'],
  [/slide\s*-?\s*up|slideup|push\s+up/, 'slideup'],
  [/slide\s*-?\s*down|slidedown|push\s+down/, 'slidedown'],
  [/smooth\s*(?:wipe\s*)?left|smoothleft/, 'smoothleft'],
  [/smooth\s*(?:wipe\s*)?right|smoothright/, 'smoothright'],
  [/smooth\s*(?:wipe\s*)?up|smoothup/, 'smoothup'],
  [/smooth\s*(?:wipe\s*)?down|smoothdown/, 'smoothdown'],
  [/cover\s*-?\s*left|coverleft/, 'coverleft'],
  [/cover\s*-?\s*right|coverright/, 'coverright'],
  [/cover\s*-?\s*up(?:ward)?|coverup/, 'coverup'],
  [/cover\s*-?\s*down(?:ward)?|coverdown/, 'coverdown'],
  [/reveal\s*-?\s*left|revealleft/, 'revealleft'],
  [/reveal\s*-?\s*right|revealright/, 'revealright'],
  [/reveal\s*-?\s*up(?:ward)?|revealup/, 'revealup'],
  [/reveal\s*-?\s*down(?:ward)?|revealdown/, 'revealdown'],
  [/wipe\s*(?:to\s+|from\s+)?(?:the\s+)?top\s*[- ]?left|wipetl|swipe\s+top\s+left/, 'wipetl'],
  [/wipe\s*(?:to\s+|from\s+)?(?:the\s+)?top\s*[- ]?right|wipetr|swipe\s+top\s+right/, 'wipetr'],
  [/wipe\s*(?:to\s+|from\s+)?(?:the\s+)?bottom\s*[- ]?left|wipebl|swipe\s+bottom\s+left/, 'wipebl'],
  [/wipe\s*(?:to\s+|from\s+)?(?:the\s+)?bottom\s*[- ]?right|wipebr|swipe\s+bottom\s+right/, 'wipebr'],
  [/wipe\s*-?\s*left|wipeleft|swipe\s+left/, 'wipeleft'],
  [/wipe\s*-?\s*right|wiperight|swipe\s+right/, 'wiperight'],
  [/wipe\s*-?\s*up|wipeup|swipe\s+up/, 'wipeup'],
  [/wipe\s*-?\s*down|wipedown|swipe\s+down/, 'wipedown'],
  [/left\s*-?\s*slice|slice\s*(?:to\s+)?(?:the\s+)?left|hlslice/, 'hlslice'],
  [/right\s*-?\s*slice|slice\s*(?:to\s+)?(?:the\s+)?right|hrslice/, 'hrslice'],
  [/up\s*-?\s*slice|slice\s*(?:to\s+)?(?:the\s+)?up|vuslice/, 'vuslice'],
  [/down\s*-?\s*slice|slice\s*(?:to\s+)?(?:the\s+)?down|vdslice/, 'vdslice'],
  [/slice\s*(?:wipe|transition|cut)|slice/, 'hlslice'],
  [/pixel(?:ize|ate)|mosaic/, 'pixelize'],
  [/hblur|blur/, 'hblur'],
  [/zoomin|zoom\s*-?\s*in|zoom\s+transition|zoom\s+cut/, 'zoomin'],
  [/quick\s+fade|fast\s+fade|snap\s+fade|fadefast|short\s+fade/, 'fadefast'],
  [/slow\s+fade|long\s+fade|gentle\s+fade|fadeslow/, 'fadeslow'],
  [/fade\s*(?:to|through|into)\s*(?:grey|gray)|fade\s*grays?|fadegrays|grey\s+fade|gray\s+fade/, 'fadegrays'],
  [/fade.?white|white.?fade|fade\s+(?:to|through|into)\s+white/, 'fadewhite'],
  [/fade.?black|fade\s+through\s+black/, 'fadeblack'],
  [/flash|strobe|light\s+leak/, 'flash'],
  [/dissolve|crossfade|cross-fade|soft\s+blend|soft|blend/, 'dissolve'],
  [/fade|dip|black/, 'fade'],
]

function normalizeTransition(raw: unknown): CutTransition | undefined {
  if (typeof raw !== 'string') return undefined
  const key = raw.trim().toLowerCase()
  if (!key) return undefined
  if (TRANSITIONS.includes(key as CutTransition)) return key as CutTransition
  for (const [re, slug] of TRANSITION_HINTS) if (re.test(key)) return slug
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
    const overlay = seg.overlay ? normalizeOverlayTerm(seg.overlay) : undefined
    const overlayKind: 'gif' | 'sticker' = seg.overlayKind === 'sticker' ? 'sticker' : 'gif'
    const overlayPosition = normalizeOverlayPosition(seg.overlayPosition)
    out.push({
      source: seg.source,
      start: round3(start),
      end: round3(end),
      ...(effect ? { effect } : {}),
      ...(speed ? { speed } : {}),
      ...(seg.reverse ? { reverse: true } : {}),
      ...(transition ? { transition } : {}),
      ...(overlay ? { overlay, overlayKind, overlayPosition } : {}),
    })
    if (out.length >= max) break
  }
  return out
}

type OverlayPosition = 'br' | 'bl' | 'tr' | 'tl' | 'center'
type OverlayHit = { term: string; kind: 'gif' | 'sticker'; position: OverlayPosition; start: number; end: number }

/** Trim a raw overlay phrase down to a short Giphy search term. */
function normalizeOverlayTerm(raw: string): string | undefined {
  let t = raw.trim().replace(/^["'`]+|["'`.!?]+$/g, '').replace(/\s+/g, ' ')
  t = t.replace(/^\s*(?:a|an|the|some)\s+/i, '')
  t = t.replace(/(?:\s+(?:please|too|as well|somewhere|now|on|in|at|of|to|with|over|the|a|an|and))+$/i, '')
  t = t.trim().toLowerCase()
  if (!t || t.length < 2 || t.length > 60) return undefined
  if (/^(?:it|this|that|them|these|those|something|anything|stuff|things?|one|here|there|\d.*)$/.test(t)) return undefined
  return t
}

function normalizeOverlayPosition(raw: unknown): OverlayPosition {
  return raw === 'tl' || raw === 'tr' || raw === 'bl' || raw === 'center' ? raw : 'br'
}

function overlayPositionOf(clause: string): OverlayPosition {
  const c = clause.toLowerCase()
  if (/\b(?:top|upper)[\s-]*(?:to\s+)?left\b/.test(c)) return 'tl'
  if (/\b(?:top|upper)[\s-]*(?:to\s+)?right\b/.test(c)) return 'tr'
  if (/\b(?:bottom|lower)[\s-]*(?:to\s+)?left\b/.test(c)) return 'bl'
  if (/\b(?:in\s+the\s+)?(?:cent(?:er|re)|middle)(?:\s+of\s+(?:the\s+)?(?:screen|frame|video|clip))?\b/.test(c)) return 'center'
  return 'br'
}

/**
 * Find GIF / sticker overlay requests ("add a gif of fire in the top right",
 * "sticker of a cat", "giphy party parrot"). The term is a short phrase that
 * Giphy is searched with; position and sticker-ness come from the wording.
 */
function findOverlays(text: string): OverlayHit[] {
  const hits: OverlayHit[] = []
  const re = /\b(?:giphy(?:\s+(?:gif|sticker))?|reaction\s+(?:gif|sticker)|gifs?|stickers?|memes?|emojis?)\b(?:\s+(?:of|showing|with|for|saying|says|that\s+says|from|about))?\s*([^,;.\n]+)/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    const start = m.index
    const keyword = m[0].slice(0, m[0].length - m[1].length)
    const end = start + m[0].length
    const before = text.slice(Math.max(0, start - 24), start).toLowerCase()
    if (/\b(?:no|not|without|skip|remove|dropping|avoid|except|instead of|other than)\s+(?:any\s+|the\s+|a\s+|an\s+)?$/.test(before)) continue
    let raw = m[1]
    // stop the term before a second overlay request in the same clause
    raw = raw.replace(/\s+and\s+(?:also\s+|then\s+)?(?:add\s+|put\s+|show\s+|another\s+|a\s+|an\s+|the\s+)*(?:giphy\b|gifs?\b|stickers?\b|memes?\b|emojis?\b).*$/i, '')
    // stop the term before the scene it is meant for
    // an effect or look named after the GIF ("a gif of confetti and vhs") is not part of the search term
    const effects = findEffects(text)
    for (const e of effects) {
      if (e.start <= start) continue
      const cut = e.start - (start + m[0].length - m[1].length)
      if (cut <= 0 || cut > raw.length) continue
      if (/\b(?:and|with|plus|then|also|in)\s+(?:a\s+|an\s+|the\s+|some\s+)?$/i.test(raw.slice(0, cut))) raw = raw.slice(0, cut)
    }
    raw = raw.replace(/\s+(?:to|onto|on|over|for|across)\s+(?:clip\s*\d|the\s+(?:whole\s+|entire\s+)?(?:clip|video|scene|shot|montage|edit|b-?roll|intro|outro|opening|ending|first|last|thing)|it\b|everything|all\s+(?:clips|videos|scenes)|both\b|every\s*(?:clip|scene|shot)?).*$/i, '')
    raw = raw.replace(/\s+(?:at|from|starting\s+(?:at|from))\s+\d+:\d+.*$/i, '')
    // position phrases are not part of the search term
    raw = raw.replace(/\s+(?:in|at|on|to)\s+(?:the\s+)?(?:top|bottom|upper|lower)[\s-]*(?:left|right)?(?:\s+(?:hand\s+)?corner)?\b.*$/i, '')
    raw = raw.replace(/\s+(?:in|at|on|to)\s+(?:the\s+)?(?:left|right)(?:\s+(?:hand\s+)?(?:side|corner))?\b.*$/i, '')
    raw = raw.replace(/\s+(?:in|at|on|to)\s+(?:the\s+)?(?:cent(?:er|re)|middle)(?:\s+of\s+(?:the\s+)?(?:screen|frame|video|clip))?\b.*$/i, '')
    raw = raw.replace(/\s+(?:in\s+)?(?:top|bottom)[\s-]*(?:left|right)\b.*$/i, '')
    raw = raw.replace(/\s+(?:for|during|throughout|until)\s+(?:the\s+)?(?:\d+(?:\.\d+)?\s*(?:s|sec|secs|seconds?|m|mins?|minutes?)|whole|entire|full)\b.*$/i, '')
    raw = raw.replace(/\s+(?:full[\s-]*screen|covering\s+the\s+(?:whole\s+)?(?:screen|frame)|appearing|showing\s+up|popping\s+up)\b.*$/i, '')
    const term = normalizeOverlayTerm(raw)
    if (!term) continue
    const isSticker = /sticker|cut-?out|transparent|no\s+background/i.test(keyword) || /\bstickers?\b|\bcut-?out\b|\btransparent\b/i.test(text)
    hits.push({ term, kind: isSticker ? 'sticker' : 'gif', position: overlayPositionOf(text), start, end })
  }
  return hits.sort((a, b) => a.start - b.start)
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
  // "slow zoom", "slow push in", "slow dolly" name a look, not a playback speed.
  const slow = SLOW_RE.test(clause) && !/\bslow\s+(?:zoom|push|dolly|pull)\b/i.test(clause)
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

/**
 * Transition wanted before/into the segments of a clause ("dissolve", "whip pan",
 * "white flash", "dip to black", "slide left", "circle open", "zoom into the next").
 * The patterns are deliberately tied to transition wording so a look such as
 * "slow zoom" or "sketch" is never mistaken for one.
 */
function findTransition(clause: string): CutTransition | undefined {
  const c = clause.toLowerCase()
  if (/\b(?:whip(?:\s|-)?pan|whip\s+(?:transition|cut|in|into)|swish|swoosh|whip)\b/.test(c)) return 'whip'
  if (/\b(?:circle\s*open|iris\s*(?:open|in)|circle\s*in)\b/.test(c)) return 'circleopen'
  if (/\b(?:circle\s*close|circle\s*out|iris\s*(?:close|out))\b/.test(c)) return 'circleclose'
  if (/\b(?:circle\s*-?\s*crop|circular\s+(?:crop|reveal|wipe)|circlecrop)\b/.test(c)) return 'circlecrop'
  if (/\b(?:rect(?:angle|angular)?\s*-?\s*(?:crop|reveal|wipe)|rectcrop|box\s+reveal)\b/.test(c)) return 'rectcrop'
  if (/\b(?:distance\s+(?:transition|wipe|cut)|distance)\b/.test(c)) return 'distance'
  if (/\b(?:radial\s*(?:wipe|transition|sweep)?|clock\s*wipe)\b/.test(c) && /\b(?:wipe|transition|sweep|clock)\b/.test(c)) return 'radial'
  if (/\b(?:horizontal\s+blinds|blinds\s+(?:to\s+the\s+)?right|hrwind)\b/.test(c)) return 'hrwind'
  if (/\b(?:vertical\s+blinds|upward\s+blinds|blinds\s+up|vuwind)\b/.test(c)) return 'vuwind'
  if (/\b(?:downward\s+blinds|blinds\s+down|vdwind)\b/.test(c)) return 'vdwind'
  if (/\b(?:window\s+blinds|venetian\s+blinds|blinds?\s+(?:transition|wipe))\b/.test(c)) return 'hlwind'
  if (/\bdiag(?:onal)?\s*(?:wipe|transition)?\s*(?:to\s+the\s+)?(?:top\s*[- ]?right|upper\s+right|right\s+top)\b|\bdiagtr\b/.test(c)) return 'diagtr'
  if (/\bdiag(?:onal)?\s*(?:wipe|transition)?\s*(?:to\s+the\s+)?(?:bottom\s*[- ]?left|lower\s+left|left\s+bottom)\b|\bdiagbl\b/.test(c)) return 'diagbl'
  if (/\bdiag(?:onal)?\s*(?:wipe|transition)?\s*(?:to\s+the\s+)?(?:bottom\s*[- ]?right|lower\s+right|right\s+bottom)\b|\bdiagbr\b/.test(c)) return 'diagbr'
  if (/\bdiagonal(?:\s+(?:wipe|transition))?\b/.test(c)) return 'diagtl'
  if (/\b(?:vertical\s+(?:split\s+)?open|open\s+vertically|vertopen)\b/.test(c)) return 'vertopen'
  if (/\b(?:vertical\s+(?:split\s+)?close|close\s+vertically|vertclose)\b/.test(c)) return 'vertclose'
  if (/\b(?:horizontal\s+(?:split\s+)?open|open\s+horizontally|horzopen)\b/.test(c)) return 'horzopen'
  if (/\b(?:horizontal\s+(?:split\s+)?close|close\s+horizontally|horzclose)\b/.test(c)) return 'horzclose'
  if (/\bsqueeze\s+(?:the\s+)?(?:frame\s+|picture\s+)?horizontally\b|\bsqueezeh\b/.test(c)) return 'squeezeh'
  if (/\bsqueeze\s+(?:the\s+)?(?:frame\s+|picture\s+)?vertically\b|\bsqueezev\b/.test(c)) return 'squeezev'
  if (/\bslide\s+(?:transition\s+)?(?:to\s+the\s+|from\s+the\s+)?left\b|\bslideleft\b/.test(c)) return 'slideleft'
  if (/\bslide\s+(?:transition\s+)?(?:to\s+the\s+|from\s+the\s+)?right\b|\bslideright\b/.test(c)) return 'slideright'
  if (/\bslide\s+(?:transition\s+)?(?:up|upward|to\s+the\s+top)\b|\bslideup\b/.test(c)) return 'slideup'
  if (/\bslide\s+(?:transition\s+)?(?:down|downward|to\s+the\s+bottom)\b|\bslidedown\b/.test(c)) return 'slidedown'
  if (/\bpush(?:es|ing)?\s+(?:the\s+)?(?:transition\s+|video\s+|clip\s+|frame\s+)?(?:to\s+the\s+)?left\b/.test(c)) return 'slideleft'
  if (/\bpush(?:es|ing)?\s+(?:the\s+)?(?:transition\s+|video\s+|clip\s+|frame\s+)?(?:to\s+the\s+)?right\b/.test(c)) return 'slideright'
  if (/\bsmooth\s+wipe\s+left\b|\bsmoothleft\b/.test(c)) return 'smoothleft'
  if (/\bsmooth\s+wipe\s+right\b|\bsmoothright\b/.test(c)) return 'smoothright'
  if (/\bsmooth\s+(?:wipe\s+)?up\b|\bsmoothup\b/.test(c)) return 'smoothup'
  if (/\bsmooth\s+(?:wipe\s+)?down\b|\bsmoothdown\b/.test(c)) return 'smoothdown'
  if (/\bcover\s+(?:transition\s+)?left\b|\bcoverleft\b/.test(c)) return 'coverleft'
  if (/\bcover\s+(?:transition\s+)?right\b|\bcoverright\b/.test(c)) return 'coverright'
  if (/\bcover\s+(?:transition\s+)?up(?:ward)?\b|\bcoverup\b/.test(c)) return 'coverup'
  if (/\bcover\s+(?:transition\s+)?down(?:ward)?\b|\bcoverdown\b/.test(c)) return 'coverdown'
  if (/\breveal\s+(?:transition\s+)?left\b|\brevealleft\b/.test(c)) return 'revealleft'
  if (/\breveal\s+(?:transition\s+)?right\b|\brevealright\b/.test(c)) return 'revealright'
  if (/\breveal\s+(?:transition\s+)?up(?:ward)?\b|\brevealup\b/.test(c)) return 'revealup'
  if (/\breveal\s+(?:transition\s+)?down(?:ward)?\b|\brevealdown\b/.test(c)) return 'revealdown'
  if (/\b(?:wipe|swipe)\s+(?:transition\s+)?(?:to\s+|from\s+)?(?:the\s+)?top\s*[- ]?left\b|\bwipetl\b/.test(c)) return 'wipetl'
  if (/\b(?:wipe|swipe)\s+(?:transition\s+)?(?:to\s+|from\s+)?(?:the\s+)?top\s*[- ]?right\b|\bwipetr\b/.test(c)) return 'wipetr'
  if (/\b(?:wipe|swipe)\s+(?:transition\s+)?(?:to\s+|from\s+)?(?:the\s+)?bottom\s*[- ]?left\b|\bwipebl\b/.test(c)) return 'wipebl'
  if (/\b(?:wipe|swipe)\s+(?:transition\s+)?(?:to\s+|from\s+)?(?:the\s+)?bottom\s*[- ]?right\b|\bwipebr\b/.test(c)) return 'wipebr'
  if (/\bslice\s+(?:transition\s+)?(?:to\s+)?(?:the\s+)?left\b|\bleft\s*-?\s*slice\b|\bhlslice\b/.test(c)) return 'hlslice'
  if (/\bslice\s+(?:transition\s+)?(?:to\s+)?(?:the\s+)?right\b|\bright\s*-?\s*slice\b|\bhrslice\b/.test(c)) return 'hrslice'
  if (/\bslice\s+(?:transition\s+)?(?:to\s+)?(?:the\s+)?up(?:ward)?\b|\bup\s*-?\s*slice\b|\bvuslice\b/.test(c)) return 'vuslice'
  if (/\bslice\s+(?:transition\s+)?(?:to\s+)?(?:the\s+)?down(?:ward)?\b|\bdown\s*-?\s*slice\b|\bvdslice\b/.test(c)) return 'vdslice'
  if (/\b(?:slice\s+(?:wipe|transition|cut)|slice|swipe\s+slice)\b/.test(c)) return 'hlslice'
  if (/\bwipe\s+(?:transition\s+)?(?:to\s+the\s+|from\s+the\s+)?left\b|\bwipeleft\b|\bswipe\s+left\b/.test(c)) return 'wipeleft'
  if (/\bwipe\s+(?:transition\s+)?(?:to\s+the\s+|from\s+the\s+)?right\b|\bwiperight\b|\bswipe\s+right\b/.test(c)) return 'wiperight'
  if (/\bwipe\s+(?:transition\s+)?(?:up|upward|to\s+the\s+top)\b|\bwipeup\b|\bswipe\s+up\b/.test(c)) return 'wipeup'
  if (/\bwipe\s+(?:transition\s+)?(?:down|downward|to\s+the\s+bottom)\b|\bwipedown\b|\bswipe\s+down\b/.test(c)) return 'wipedown'
  if (/\b(?:wipe\s+transition|wipe\s+cut|wipe\s+into)\b/.test(c)) return 'wipeleft'
  if (/\b(?:pixel(?:ize|ate)[ds]?\s+(?:transition|wipe|cut)|pixel\s+wipe|mosaic\s+(?:transition|wipe))\b/.test(c)) return 'pixelize'
  if (/\bblur\s+(?:transition|cut|wipe)\b|\bhblur\b/.test(c)) return 'hblur'
  if (/\b(?:zoom\s+(?:transition|cut|into\s+(?:the\s+)?next(?:\s+(?:clip|scene|shot))?|to\s+(?:the\s+)?next)|zoomin)\b/.test(c)) return 'zoomin'
  if (/\b(?:fade\s*(?:to|through|into)\s*white|white\s*fade|fadewhite)\b/.test(c)) return 'fadewhite'
  if (/\b(?:fade\s+through\s+black|fadeblack)\b/.test(c)) return 'fadeblack'
  if (/\b(?:fade\s*(?:to|through|into)\s*(?:grey|gray)|(?:grey|gray)\s+fade|fadegrays?)\b/.test(c)) return 'fadegrays'
  if (/\b(?:quick\s+fade|fast\s+fade|snap\s+fade|short\s+fade|fadefast)\b/.test(c)) return 'fadefast'
  if (/\b(?:slow\s+fade|long\s+fade|gentle\s+fade|fadeslow)\b/.test(c)) return 'fadeslow'
  if (/\b(?:white\s+flash|flash\s+transition|flash\s+cut|strobe|light\s+leak|flash)\b/.test(c)) return 'flash'
  if (/\b(?:dissolv\w*|cross(?:\s|-)?fade|crossfade|soft\s+blend|blend\s+into|fade\s+into|fade\s+between|fade\s+in\s+from)\b/.test(c)) return 'dissolve'
  if (/\b(?:dip\s+to\s+black|fade\s+to\s+black|fade\s+out|fade\s+in|from\s+black|to\s+black|black\s+fade|fade)\b/.test(c)) return 'fade'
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

type OverlaySpec = { overlay?: string; overlayKind?: 'gif' | 'sticker'; overlayPosition?: OverlayPosition }
type Motion = { speed?: number; reverse?: boolean; transition?: CutTransition }
type Op =
  | ({ type: 'keep'; source: number; start: number; end: number; effect?: string } & Motion & OverlaySpec)
  | ({ type: 'drop'; source: number; ranges: { start: number; end: number }[]; effect?: string } & OverlaySpec)
  | ({ type: 'effect'; targets: number[] | 'all'; effect?: string; explicit: boolean } & Motion & OverlaySpec)

/** Shape a resolved overlay hit into segment fields (empty when there is none). */
function overlayFields(hit: { term: string; kind: 'gif' | 'sticker'; position: OverlayPosition } | undefined): OverlaySpec {
  return hit ? { overlay: hit.term, overlayKind: hit.kind, overlayPosition: hit.position } : {}
}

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
  const wholeClipOnly = mentionsReference && !extractRanges(raw).length && !findEffects(raw).length && !findOverlays(raw).length && !findMotion(raw).speed && !findMotion(raw).reverse && !findTransition(raw)
  const montage = /\b(?:montage|highlight\s+reel|supercut|trailer|recap|compilation|sizzle\s+reel)\b/i.test(raw)
  if (montage && !clauses.some((c) => extractRanges(c).length > 0)) {
    const targets = clauses.flatMap((c) => findTargets(c, sources.length).filter((h) => h.source >= 0).map((h) => h.source))
    const pool = [...new Set(targets.length ? targets : sources.map((_, i) => i))].filter((i) => sources[i].duration >= MIN_SEGMENT)
    if (pool.length > 0) {
      const effects = clauses.flatMap((c) => findEffects(c))
      const motion: Motion = { ...clauses.map((c) => findMotion(c)).reduce((a, b) => ({ ...a, ...b }), {}), transition: clauses.map((c) => findTransition(c)).find(Boolean) }
      const overlay = findOverlays(raw)[0]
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
            ...overlayFields(overlay),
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
    const overlays = findOverlays(clause)
    const overlayAt = (pos: number, last: number) =>
      overlays.length === 0 ? undefined : overlays.length === 1 ? overlays[0] : nearest(overlays, pos, last) ?? overlays[0]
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
      const drops = new Map<string, { source: number; effect?: string; ranges: { start: number; end: number }[]; overlay?: OverlayHit }>()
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
        const ov = overlayAt(r.pos, r.last)
        if (r.drop) {
          const key = `${source}|${effect ?? ''}`
          const group = drops.get(key) ?? { source, effect, ranges: [] }
          group.ranges.push({ start, end })
          if (ov && !group.overlay) group.overlay = ov
          drops.set(key, group)
        } else {
          ops.push({ type: 'keep', source, start, end, effect, ...motion, ...overlayFields(ov) })
        }
      }
      for (const group of drops.values()) ops.push({ type: 'drop', source: group.source, ranges: group.ranges, effect: group.effect, ...overlayFields(group.overlay) })
    } else if (hits.length > 0 || effects.length > 0 || overlays.length > 0 || motion.speed !== undefined || motion.reverse || motion.transition) {
      const hasMotion = motion.speed !== undefined || motion.reverse || motion.transition !== undefined
      const hasOverlay = overlays.length > 0
      if (allTarget) {
        ops.push({ type: 'effect', targets: 'all', effect: effects.at(-1)?.slug, explicit: true, ...motion, ...overlayFields(overlays.at(-1)) })
      } else if (concrete.length === 0) {
        if (effects.length > 0 || hasMotion || hasOverlay) {
          const fallbackAll = !hadExplicit && ops.length === 0
          ops.push({
            type: 'effect',
            targets: fallbackAll ? 'all' : [currentSource],
            effect: effects.at(-1)?.slug,
            explicit: false,
            ...motion,
            ...overlayFields(overlays.at(-1)),
          })
        }
      } else if (effects.length <= 1) {
        const seen = new Set<number>()
        for (const t of concrete) {
          if (seen.has(t.source)) continue
          seen.add(t.source)
          // "clip 1 with vhs and a gif of fire, clip 2..." — the overlay goes with the clip it follows or precedes.
          const ov = hasOverlay ? overlayAt(t.end, t.end) : undefined
          ops.push({ type: 'effect', targets: [t.source], effect: effects[0]?.slug, explicit: true, ...motion, ...overlayFields(ov) })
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
          const ov = hasOverlay ? overlayAt(t.end, t.end) : undefined
          ops.push({ type: 'effect', targets: [t.source], effect: assigned.get(t.source), explicit: true, ...motion, ...overlayFields(ov) })
        }
      }
    }

    if (concrete.length) {
      currentSource = concrete[concrete.length - 1].source
      sawExplicitTarget = true
    }
  }

  if (ops.length === 0 || (wholeClipOnly && ops.every((op) => op.type === 'effect' && op.effect === undefined && op.speed === undefined && !op.reverse && op.transition === undefined && op.overlay === undefined))) {
    if (sources.length > 1 && JOIN.test(raw)) return keepAll(sources)
    return null
  }

  const out: Segment[] = []
  const pending = new Map<number, { effect?: string; explicit: boolean } & Motion & OverlaySpec>()
  const fullOrder: number[] = []
  const motionOf = (m: Motion & OverlaySpec): Motion & OverlaySpec => ({
    ...(m.speed !== undefined ? { speed: m.speed } : {}),
    ...(m.reverse ? { reverse: true } : {}),
    ...(m.transition ? { transition: m.transition } : {}),
    ...(m.overlay ? { overlay: m.overlay, overlayKind: m.overlayKind ?? 'gif', overlayPosition: m.overlayPosition ?? 'br' } : {}),
  })
  const setPending = (source: number, effect: string | undefined, explicit: boolean, motion: Motion & OverlaySpec) => {
    const cur = pending.get(source)
    if (cur) {
      if (effect !== undefined) cur.effect = effect
      if (motion.speed !== undefined) cur.speed = motion.speed
      if (motion.reverse) cur.reverse = true
      if (motion.transition) cur.transition = motion.transition
      if (motion.overlay !== undefined) {
        cur.overlay = motion.overlay
        cur.overlayKind = motion.overlayKind ?? 'gif'
        cur.overlayPosition = motion.overlayPosition ?? 'br'
      }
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
        ...(op.overlay ?? pendingMotion?.overlay
          ? {
              overlay: op.overlay ?? pendingMotion?.overlay,
              overlayKind: op.overlayKind ?? pendingMotion?.overlayKind ?? 'gif',
              overlayPosition: op.overlayPosition ?? pendingMotion?.overlayPosition ?? 'br',
            }
          : {}),
      })
    } else if (op.type === 'drop') {
      const dur = sources[op.source].duration
      if (!(dur > 0)) continue
      const drops = op.ranges
        .map((r) => ({ start: Math.max(0, Math.min(r.start, dur)), end: Math.max(0, Math.min(r.end, dur)) }))
        .filter((r) => r.end - r.start >= MIN_SEGMENT)
      const carry = pending.get(op.source)
      const effect = op.effect ?? carry?.effect
      const overlay = op.overlay ?? carry?.overlay
      const overlayKind = op.overlayKind ?? carry?.overlayKind ?? 'gif'
      const overlayPosition = op.overlayPosition ?? carry?.overlayPosition ?? 'br'
      for (const r of invert(drops, dur)) out.push({ source: op.source, start: r.start, end: r.end, effect, ...(overlay ? { overlay, overlayKind, overlayPosition } : {}) })
    } else {
      const targets = op.targets === 'all' ? sources.map((_, i) => i) : op.targets
      for (const t of targets) setPending(t, op.effect, op.explicit, op)
      const touches = (s: Segment) => op.targets === 'all' || op.targets.includes(s.source)
      if (op.effect !== undefined) for (const s of out) if (touches(s)) s.effect = op.effect
      if (op.overlay !== undefined) {
        for (const s of out) {
          if (!touches(s)) continue
          s.overlay = op.overlay
          s.overlayKind = op.overlayKind ?? 'gif'
          s.overlayPosition = op.overlayPosition ?? 'br'
        }
      }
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
      out.push({
        source,
        start: 0,
        end: dur,
        effect: entry.effect,
        speed: entry.speed,
        reverse: entry.reverse,
        transition: entry.transition,
        ...(entry.overlay ? { overlay: entry.overlay, overlayKind: entry.overlayKind ?? 'gif', overlayPosition: entry.overlayPosition ?? 'br' } : {}),
      })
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

const STYLE_HELP = [...STYLES.map((s) => `${s.slug} (${s.name})`), 'punch-in (quick snap zoom)', 'shake (handheld camera jitter)', 'freeze-frame (hold one frame still)', 'flicker (unstable lamp brightness)', 'zoom-pulse (breathing push in and out)'].join(', ')

const TRANSITION_HELP = TRANSITIONS.join('|')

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
  '- transitions (set on the segment that ENTERS with it): "dissolve"/"crossfade"/"blend" -> "dissolve"; "whip pan"/"swish" -> "whip"; "dip to black"/"fade out"/"fade in" -> "fade"; "white flash"/"flash cut" -> "flash"; "slide left/right/up/down" or "push the transition left" -> "slideleft"/"slideright"/"slideup"/"slidedown"; "smooth wipe left/right/up/down" or "glide left/right/up/down" -> "smoothleft"/"smoothright"/"smoothup"/"smoothdown"; "circle open"/"circle close"/"iris in"/"iris out" -> "circleopen"/"circleclose"; "circle crop"/"circular reveal" -> "circlecrop"; "rect crop"/"rectangular reveal"/"box reveal" -> "rectcrop"; "distance transition" -> "distance"; "radial wipe"/"clock wipe" -> "radial"; "pixelate transition"/"pixel wipe" -> "pixelize"; "zoom transition"/"zoom into the next clip" -> "zoomin"; "blur transition" -> "hblur"; "squeeze horizontally/vertically" -> "squeezeh"/"squeezev"; "vertical open/close" -> "vertopen"/"vertclose"; "horizontal open/close" -> "horzopen"/"horzclose"; "diagonal wipe" -> "diagtl"; "diagonal top right"/"bottom left"/"bottom right" -> "diagtr"/"diagbl"/"diagbr"; "window blinds"/"horizontal blinds" -> "hlwind"; "blinds right/up/down" -> "hrwind"/"vuwind"/"vdwind"; "slice left/right/up/down"/"slice wipe" -> "hlslice"/"hrslice"/"vuslice"/"vdslice"; "cover left/right/up/down" -> "coverleft"/"coverright"/"coverup"/"coverdown"; "reveal left/right/up/down" -> "revealleft"/"revealright"/"revealup"/"revealdown"; "wipe left/right/up/down" -> "wipeleft"/"wiperight"/"wipeup"/"wipedown"; "wipe top-left"/"top-right"/"bottom-left"/"bottom-right" (corner wipes) -> "wipetl"/"wipetr"/"wipebl"/"wipebr"; "fade to white" -> "fadewhite"; "fade through black" -> "fadeblack"; "fade to grey/gray" -> "fadegrays"; "quick fade"/"snap fade" -> "fadefast"; "slow fade"/"long fade" -> "fadeslow". Omit or null for a hard cut.',
  '- looks and colour grades (set "effect"): ' + STYLES.map((s) => '"' + s.name + '"/"' + s.slug + '"').join(', ') + '; "punch-in"/"snap zoom", "shake"/"handheld", "freeze-frame", "flicker" and "zoom-pulse"/"breathing zoom". A look can differ per scene: give different scenes different slugs when the user asks for it.',
  '- effects apply only to the scene(s) the user names; when they ask for a montage or B-roll use several looks for variety.',
  '- punch-in / snap zoom: effect "punch-in". Handheld / camera shake: effect "shake". Freeze on a frame / hold a still: "freeze-frame". Flickering lamp / unstable light: "flicker". Pulsing or breathing zoom: "zoom-pulse". "bloom" gives glowing highlights/halation, "vivid" gives extra crisp clarity, "teal-orange" is the blockbuster colour grade, "duotone" a two-colour print, "posterize" hard colour bands, "emboss" carved metal relief, "chroma-shift" lens colour fringing, "arctic" a cold blue grade, "matte" faded film blacks, "negative" inverted colours and "vignette" darkens the edges.',
  '- more cutting terms: match cut (cut between two similar shapes/actions, pick ranges where the subject matches), smash cut (hard abrupt cut for shock), cutaway (brief cut to another clip or detail, like a one-shot B-roll), cross-cutting (alternate between two clips to show them happening at once), cut on action (end a range right as a movement starts or lands), eyeline match, beat-synced / beat-matched cut (align cuts to evenly spaced beats, e.g. every 0.5s or 1s), speed ramp (a quick burst at 2x followed by 0.5x slow motion), whip-pan transition (use "whip"), reel / highlight / trailer / teaser (short punchy cuts with looks and transitions), cold open / hook (a short striking first cut before the main story), callback / bookend (repeat the first range at the end).',
  '- intro / hook / opening: the first segment; outro / ending / payoff: the last segment. "highlight reel" / "trailer": short punchy segments with effects and transitions.',
  '- vertical / 9:16 / square reframe: keep the most central stretch; colour grade / look: choose the closest style slug.',
  '- GIF / sticker overlays: "add a gif of fire", "giphy party parrot", "sticker of a cat", "reaction gif", "meme of ...", "emoji". Set "overlay" to a SHORT Giphy search phrase (2-4 words, e.g. "fire", "party parrot", "mind blown", "cat typing") and "overlayKind" to "sticker" for a transparent cutout or "gif" for a rectangular GIF. "overlayPosition" is "tr", "tl", "bl", "center" or "br" (default bottom-right). Overlays usually sit on the scene(s) the user names, or the whole edit for a montage; a "full screen" GIF covers the frame. Leave "overlay": null when no GIF, sticker, meme or emoji is requested.',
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
    `Reply with ONLY JSON: {"segments":[{"source":<clip number starting at 1>,"start":<seconds>,"end":<seconds>,"effect":"<style slug or null>","speed":<number or null>,"reverse":<true or null>,"transition":"<${TRANSITION_HELP}|null>","overlay":"<short Giphy search term, or null>","overlayKind":"<gif|sticker|null>","overlayPosition":"<br|bl|tr|tl|center|null>"}]} ` +
    `— the parts to KEEP, in playing order, at most ${maxSegments} segments in total, each at least ${MIN_SEGMENT}s. ` +
    'Use seconds (numbers) for start and end. "source" is the clip number (1 for the first clip). ' +
    `Optional "effect" is one of these slugs, or null for no effect: ${STYLE_HELP}. ` +
    'Optional "speed" is 0.25-4 (omit for normal). "reverse": true plays that range backwards. "transition" is how that segment enters. ' +
    'Optional "overlay" is a short Giphy search term for a GIF or sticker composited over that scene (null when none is wanted); "overlayKind" is "gif" or "sticker"; "overlayPosition" is "br", "bl", "tr", "tl" or "center". ' +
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
      overlay?: unknown
      overlayKind?: unknown
      overlayPosition?: unknown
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
    const overlay = typeof r.overlay === 'string' && r.overlay.trim() && r.overlay.trim().toLowerCase() !== 'null' ? normalizeOverlayTerm(r.overlay) : undefined
    const overlayKind: 'gif' | 'sticker' = r.overlayKind === 'sticker' ? 'sticker' : 'gif'
    const overlayPosition = normalizeOverlayPosition(typeof r.overlayPosition === 'string' ? r.overlayPosition.trim().toLowerCase() : undefined)
    clean.push({
      source,
      start,
      end,
      ...(effect ? { effect } : {}),
      ...(speed ? { speed } : {}),
      ...(reverse ? { reverse: true } : {}),
      ...(transition ? { transition } : {}),
      ...(overlay ? { overlay, overlayKind, overlayPosition } : {}),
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
  const overlay = findOverlays(instruction)[0]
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
          ...overlayFields(overlay),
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