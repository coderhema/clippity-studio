/**
 * Giphy connector: search, trending and translate for GIFs and stickers.
 *
 * The editor model or the parser turns "add a gif of fire" into an overlay
 * term; this connector finds a real animated asset for that term and
 * downloads it so ffmpeg can composite it onto the scene. GIFs are prefetched
 * as MP4 (small, opaque) and stickers as GIF (keeps the transparent cutout).
 *
 * Uses `GIPHY_API_KEY` when set, and falls back to Giphy's public beta key
 * so overlays work without any setup. All calls time out quickly and never
 * throw into the render path — the caller degrades to no overlay.
 */

import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export type GiphyKind = 'gif' | 'sticker'

export type GiphyItem = {
  id: string
  title: string
  kind: GiphyKind
  /** Giphy page for attribution. */
  page: string
  /** Original animated GIF (alpha for stickers). */
  gif: string
  /** H.264 MP4 of the same animation (opaque). */
  mp4?: string
  /** Small still preview image. */
  still?: string
  width: number
  height: number
}

export type OverlayAsset = {
  path: string
  format: 'mp4' | 'gif'
  id: string
  title: string
  kind: GiphyKind
  page: string
}

const API = 'https://api.giphy.com/v1'
const PUBLIC_KEY = 'Gc7131jiJuvI7IdN0HZ1D7nh0ow5BU6g'
const API_TIMEOUT_MS = 12000
const MEDIA_TIMEOUT_MS = 25000
const MAX_MEDIA_BYTES = 24 * 1024 * 1024
const CACHE_MS = 10 * 60 * 1000
const MEDIA_HOST = /^https:\/\/(?:media\d*|i)\.giphy\.com\//
const ID_RE = /^[A-Za-z0-9]{1,64}$/

function apiKey(): string {
  return (process.env.GIPHY_API_KEY || '').trim() || PUBLIC_KEY
}

/** True when Giphy can be queried (always, thanks to the public beta key). */
export function giphyEnabled(): boolean {
  return Boolean(apiKey())
}

type RawImage = { url?: unknown; mp4?: unknown; width?: unknown; height?: unknown }
type RawGif = { id?: unknown; title?: unknown; url?: unknown; images?: Record<string, RawImage | undefined> }

function media(value: unknown): string | undefined {
  return typeof value === 'string' && MEDIA_HOST.test(value) ? value : undefined
}

function pixel(value: unknown): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : 0
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0
}

function pick(raw: RawGif | null | undefined, kind: GiphyKind): GiphyItem | null {
  if (!raw || typeof raw.id !== 'string' || !ID_RE.test(raw.id) || !raw.images) return null
  const images = raw.images
  const original = images.original ?? images.downsized_large ?? images.fixed_height ?? images.downsized
  const gif = media(original?.url)
  if (!original || !gif) return null
  const mp4 = media(original.mp4) ?? media(images.downsized?.mp4) ?? media(images.fixed_height?.mp4)
  const still = media(images.fixed_width?.url) ?? media(images.downsized_still?.url) ?? media(images.fixed_height_still?.url) ?? media(images.original_still?.url)
  const width = pixel(original.width) || pixel(images.fixed_height?.width) || 480
  const height = pixel(original.height) || pixel(images.fixed_height?.height) || 480
  const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : 'Giphy'
  const page = typeof raw.url === 'string' && /^https:\/\/(?:www\.)?giphy\.com\//.test(raw.url) ? raw.url : `https://giphy.com/gifs/${raw.id}`
  return { id: raw.id, title, kind, page, gif, ...(mp4 ? { mp4 } : {}), ...(still ? { still } : {}), width, height }
}

type CacheEntry = { at: number; items: GiphyItem[] }
const CACHE = new Map<string, CacheEntry>()
const BY_ID = new Map<string, { at: number; raw: RawGif }>()

async function getJson(url: string): Promise<{ data?: unknown }> {
  const res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(API_TIMEOUT_MS) })
  if (!res.ok) throw new Error(`Giphy API ${res.status}`)
  return (await res.json()) as { data?: unknown }
}

async function cached(key: string, load: () => Promise<GiphyItem[]>): Promise<GiphyItem[]> {
  const hit = CACHE.get(key)
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.items
  const items = await load()
  if (CACHE.size > 120) CACHE.clear()
  CACHE.set(key, { at: Date.now(), items })
  for (const item of items) rememberRaw(item.id, undefined)
  return items
}

function rememberRaw(id: string, raw: RawGif | undefined) {
  if (raw) {
    if (BY_ID.size > 400) BY_ID.clear()
    BY_ID.set(id, { at: Date.now(), raw })
  }
}

function collect(data: unknown, kind: GiphyKind): GiphyItem[] {
  if (!Array.isArray(data)) return []
  const out: GiphyItem[] = []
  for (const raw of data as RawGif[]) {
    const item = pick(raw, kind)
    if (!item) continue
    rememberRaw(item.id, raw)
    out.push(item)
  }
  return out
}

/** Search Giphy for GIFs or stickers. */
export function searchGifs(query: string, options: { kind?: GiphyKind; limit?: number } = {}): Promise<GiphyItem[]> {
  const kind = options.kind === 'sticker' ? 'sticker' : 'gif'
  const q = query.trim().slice(0, 60)
  const limit = Math.max(1, Math.min(24, Math.trunc(options.limit ?? 12)))
  if (!q) return Promise.resolve([])
  const key = `${kind}|search|${q.toLowerCase()}|${limit}`
  return cached(key, async () => {
    const path = kind === 'sticker' ? 'stickers/search' : 'gifs/search'
    const url = `${API}/${path}?api_key=${encodeURIComponent(apiKey())}&q=${encodeURIComponent(q)}&limit=${limit}&rating=pg-13&lang=en`
    const json = await getJson(url)
    return collect(json.data, kind)
  })
}

/** Trending GIFs or stickers (used for empty queries and as a fallback). */
export function trendingGifs(options: { kind?: GiphyKind; limit?: number } = {}): Promise<GiphyItem[]> {
  const kind = options.kind === 'sticker' ? 'sticker' : 'gif'
  const limit = Math.max(1, Math.min(24, Math.trunc(options.limit ?? 12)))
  const key = `${kind}|trending|${limit}`
  return cached(key, async () => {
    const path = kind === 'sticker' ? 'stickers/trending' : 'gifs/trending'
    const url = `${API}/${path}?api_key=${encodeURIComponent(apiKey())}&limit=${limit}&rating=pg-13`
    const json = await getJson(url)
    return collect(json.data, kind)
  })
}

/** Giphy's best guess for a phrase — translates any words into one animation. */
export async function translateGif(text: string, kind: GiphyKind = 'gif'): Promise<GiphyItem[]> {
  const s = text.trim().slice(0, 60)
  if (!s) return []
  const path = kind === 'sticker' ? 'stickers/translate' : 'gifs/translate'
  const url = `${API}/${path}?api_key=${encodeURIComponent(apiKey())}&s=${encodeURIComponent(s)}&rating=pg-13`
  try {
    const json = await getJson(url)
    return collect([json.data], kind)
  } catch {
    return []
  }
}

/**
 * Find the best animation for an overlay term: search first, then the other
 * kind, then Giphy translate so even odd phrases resolve to something real.
 */
export async function findOverlay(term: string, kind: GiphyKind = 'gif'): Promise<GiphyItem | null> {
  const q = term.trim().slice(0, 60)
  if (!q) return null
  const usable = (item: GiphyItem) => kind === 'sticker' ? Boolean(item.gif) : Boolean(item.mp4 || item.gif)
  let items: GiphyItem[] = []
  try {
    items = await searchGifs(q, { kind, limit: 10 })
  } catch (err) {
    console.error('giphy search failed:', err instanceof Error ? err.message : err)
  }
  const found = items.find(usable)
  if (found) return found
  const other: GiphyKind = kind === 'sticker' ? 'gif' : 'sticker'
  try {
    const cross = await searchGifs(q, { kind: other, limit: 6 })
    const alt = cross.find(usable)
    if (alt) return { ...alt, kind }
  } catch {
    // try translate next
  }
  const translated = await translateGif(q, kind)
  return translated.find(usable) ?? translated[0] ?? null
}

/** Fetch one Giphy item by id (works for GIFs and stickers alike). */
export async function getGif(id: string): Promise<GiphyItem | null> {
  if (!ID_RE.test(id)) return null
  const cachedRaw = BY_ID.get(id)
  if (cachedRaw && Date.now() - cachedRaw.at < CACHE_MS) {
    const hit = pick(cachedRaw.raw, 'gif')
    if (hit) return hit
  }
  const url = `${API}/gifs/${id}?api_key=${encodeURIComponent(apiKey())}`
  try {
    const json = await getJson(url)
    const raw = json.data as RawGif | undefined
    const item = pick(raw, 'gif')
    if (item) rememberRaw(id, raw)
    return item
  } catch {
    return null
  }
}

/**
 * Download a Giphy item into `dir` for use as an ffmpeg overlay input.
 * GIFs become compact MP4s; stickers stay GIFs so their transparency survives.
 */
export async function fetchOverlay(item: GiphyItem, dir: string, name: string): Promise<OverlayAsset> {
  const preferGif = item.kind === 'sticker' || !item.mp4
  const candidates: { url: string; format: 'mp4' | 'gif'; ext: string }[] = preferGif
    ? [{ url: item.gif, format: 'gif', ext: 'gif' }, ...(item.mp4 ? [{ url: item.mp4, format: 'mp4' as const, ext: 'mp4' }] : [])]
    : [{ url: item.mp4 as string, format: 'mp4', ext: 'mp4' }, { url: item.gif, format: 'gif', ext: 'gif' }]
  let lastError: unknown
  for (const candidate of candidates) {
    if (!MEDIA_HOST.test(candidate.url)) continue
    try {
      const res = await fetch(candidate.url, { signal: AbortSignal.timeout(MEDIA_TIMEOUT_MS) })
      if (!res.ok) throw new Error(`Giphy media ${res.status}`)
      const bytes = new Uint8Array(await res.arrayBuffer())
      if (bytes.byteLength === 0) throw new Error('Giphy media was empty')
      if (bytes.byteLength > MAX_MEDIA_BYTES) throw new Error('Giphy media was too large')
      const path = join(dir, `${name}.${candidate.ext}`)
      await writeFile(path, bytes)
      return { path, format: candidate.format, id: item.id, title: item.title, kind: item.kind, page: item.page }
    } catch (err) {
      lastError = err
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Giphy media could not be downloaded')
}

export type StreamedGif = { url: string; contentType: string }

/**
 * Resolve a whitelisted Giphy media URL for the `/gifs/file/:id` proxy.
 * `type` picks the animated original (`gif`), the small MP4 (`mp4`, default)
 * or a still preview (`still`).
 */
export async function gifMedia(id: string, type: 'gif' | 'mp4' | 'still' = 'mp4'): Promise<StreamedGif | null> {
  const item = await getGif(id)
  if (!item) return null
  if (type === 'gif') return { url: item.gif, contentType: 'image/gif' }
  if (type === 'still' && item.still) return { url: item.still, contentType: 'image/webp' }
  if (item.mp4) return { url: item.mp4, contentType: 'video/mp4' }
  return { url: item.gif, contentType: 'image/gif' }
}
