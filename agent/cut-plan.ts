/**
 * Turn a plain-English edit request into timestamped cut segments.
 *
 * Two layers: a deterministic timestamp parser that understands the common
 * phrasings ("cut 0:05-0:12", "keep from 1:00 to 1:30", "first 10 seconds",
 * "cut out 0:10-0:15"), and an optional LLM pass (NVIDIA, same gateway the
 * style suggester uses) for looser wording. The LLM result is validated and
 * clamped to the source duration before it is ever handed to ffmpeg.
 */

export type Segment = { start: number; end: number }
export type CutPlan = { segments: Segment[]; source: 'parser' | 'model' }

const MAX_SEGMENTS = 8
const MIN_SEGMENT = 0.25

const TS = String.raw`\d{1,2}(?::\d{1,2}){1,2}(?:\.\d+)?|\d+(?:\.\d+)?\s*(?:s|sec|secs|seconds?)\b`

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

type Range = { start: number; end: number; drop?: boolean }

function tidy(ranges: Range[], duration: number): Segment[] {
  const cap = duration > 0 ? duration : Number.POSITIVE_INFINITY
  const out: Segment[] = []
  for (const r of ranges) {
    const start = Math.max(0, Math.min(r.start, cap))
    const end = Math.max(0, Math.min(r.end, cap))
    if (end - start < MIN_SEGMENT) continue
    out.push({ start: Math.round(start * 1000) / 1000, end: Math.round(end * 1000) / 1000 })
  }
  return out.slice(0, MAX_SEGMENTS)
}

/** Ranges to drop ("cut out 0:10-0:15") become the gaps to keep. */
function invert(drops: Segment[], duration: number): Segment[] {
  if (!(duration > 0)) return []
  const sorted = [...drops].sort((a, b) => a.start - b.start)
  const keep: Segment[] = []
  let cursor = 0
  for (const d of sorted) {
    if (d.start - cursor >= MIN_SEGMENT) keep.push({ start: cursor, end: d.start })
    cursor = Math.max(cursor, d.end)
  }
  if (duration - cursor >= MIN_SEGMENT) keep.push({ start: cursor, end: duration })
  return keep
}

/**
 * Deterministic parse. Returns [] when the text has no timestamps we trust.
 * Handles: "0:05-0:12", "from 0:05 to 0:12", "between 1:00 and 1:20",
 * "cut out 0:10-0:15" (drops), "first 10 seconds", "last 5s", a lone
 * timestamp as a start point ("from 1:30" -> 1:30 to end, "at 0:12" -> 12s
 * window), and a bare "cut at 0:12 to 0:20".
 */
export function parseCutInstruction(text: string, duration: number): { segments: Segment[]; mode: 'keep' | 'drop' } | null {
  const raw = text.replace(/[\u2013\u2014]/g, '-').replace(/\s+/g, ' ')
  const rangeRe = new RegExp(String.raw`(${TS})\s*(?:-|to|until|through|thru|->|=>)\s*(${TS})`, 'gi')
  const ranges: Range[] = []
  let m: RegExpExecArray | null
  while ((m = rangeRe.exec(raw))) {
    const a = stampSeconds(m[1])
    const b = stampSeconds(m[2])
    if (a === null || b === null) continue
    const [start, end] = a <= b ? [a, b] : [b, a]
    if (end - start < MIN_SEGMENT) continue
    // look at the clause just before the range to tell keep vs cut out
    const before = raw.slice(Math.max(0, m.index - 28), m.index).toLowerCase()
    const drop = /\b(cut out|remove|delete|drop|skip|trim out|take out|without|exclude)\b[^.]*$/.test(before)
    ranges.push({ start, end, drop })
  }
  const dropMode = ranges.some((r) => r.drop)
  if (ranges.length) {
    const clean = ranges.map(({ start, end }) => ({ start, end }))
    if (dropMode) {
      const drops = tidy(clean, duration)
      return { segments: dropMode && duration > 0 ? invert(drops, duration) : [], mode: 'drop' }
    }
    return { segments: tidy(clean, duration), mode: 'keep' }
  }

  const lower = raw.toLowerCase()
  const first = lower.match(/\bfirst\s+(\d+(?:\.\d+)?)\s*(s|sec|secs|seconds?|m|min|mins|minutes?)\b/)
  if (first) {
    const n = Number(first[1]) * (/^m/.test(first[2]) ? 60 : 1)
    const end = duration > 0 ? Math.min(duration, n) : n
    return { segments: tidy([{ start: 0, end }], duration), mode: 'keep' }
  }
  const last = lower.match(/\blast\s+(\d+(?:\.\d+)?)\s*(s|sec|secs|seconds?|m|min|mins|minutes?)\b/)
  if (last && duration > 0) {
    const n = Number(last[1]) * (/^m/.test(last[2]) ? 60 : 1)
    return { segments: tidy([{ start: duration - n, end: duration }], duration), mode: 'keep' }
  }
  const from = lower.match(new RegExp(String.raw`\b(?:from|after|starting at|starts? at)\s+(${TS})`))
  if (from) {
    const start = stampSeconds(from[1])
    if (start !== null) {
      const end = duration > 0 ? Math.min(duration, start + 10) : start + 10
      return { segments: tidy([{ start, end }], duration), mode: 'keep' }
    }
  }
  return null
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

async function askModel(instruction: string, duration: number): Promise<Segment[]> {
  const target = nvidiaTarget()
  if (!target) return []
  const fmt = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`
  const body = {
    model: MODEL,
    temperature: 0.1,
    max_tokens: 400,
    stream: false,
    chat_template_kwargs: { enable_thinking: false },
    messages: [
      {
        role: 'system',
        content:
          'You turn a video editing request into exact cut ranges. The source is ' +
          `${Math.round(duration)} seconds long (${fmt(duration)}). ` +
          'Reply with ONLY JSON: {"segments":[{"start":<seconds>,"end":<seconds>}]} — the parts of the source to KEEP, in playing order, ' +
          `at most ${MAX_SEGMENTS} segments, each at least ${MIN_SEGMENT}s. Use seconds (numbers), not strings. ` +
          'If the user says to remove or cut out a range, return the parts before and after it. ' +
          'If the user names no specific time, choose the most interesting continuous stretch (up to 15 seconds).',
      },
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
    const r = row as { start?: unknown; end?: unknown }
    const start = typeof r.start === 'number' ? r.start : typeof r.start === 'string' ? stampSeconds(r.start) : null
    const end = typeof r.end === 'number' ? r.end : typeof r.end === 'string' ? stampSeconds(r.end) : null
    if (start === null || end === null || !Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue
    clean.push({ start, end })
  }
  return tidy(clean, duration)
}

/** Resolve an instruction into keep-segments, clamped to `duration`. */
export async function planCut(instruction: string, duration: number): Promise<CutPlan> {
  const parsed = parseCutInstruction(instruction, duration)
  // A model pass only helps when the text is not plainly timestamped; a clear
  // "0:05-0:12" should never be second-guessed. For drop ranges keep ours too.
  if (parsed && parsed.mode === 'keep') return { segments: parsed.segments, source: 'parser' }
  if (cutModelEnabled()) {
    try {
      const fromModel = await askModel(instruction, duration)
      if (fromModel.length) {
        if (parsed && parsed.mode === 'drop' && parsed.segments.length) return { segments: parsed.segments, source: 'parser' }
        return { segments: fromModel, source: 'model' }
      }
    } catch (err) {
      console.error('cut model failed, using parser:', err instanceof Error ? err.message : err)
    }
  }
  if (parsed) return { segments: parsed.segments, source: 'parser' }
  return { segments: [], source: 'parser' }
}
