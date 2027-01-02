/**
 * Box media storage over the Sprites connector gateway (or a direct token).
 *
 * Finished edits are uploaded into a `clippity` folder in Box. The connector
 * gateway only exposes a subset of the Box API (list folders, create folders,
 * upload, get file, download content) and refuses shared-link creation, so
 * through the gateway the result is stored and handed back as a Box web link.
 * With a direct Box token (`BOX_TOKEN`) a shared link is also created.
 *
 * Every call is best-effort: when Box is not connected (or refuses a route)
 * the cut still succeeds and the caller gets `BOX_SETUP_URL` instead.
 *
 * Env:
 *   BOX_GATEWAY_URL   Sprites gateway base, e.g.
 *                     https://api.sprites.dev/v1/gateway/box/<id>
 *   BOX_TOKEN         direct Box access token (local development)
 *   BOX_API_URL       default https://api.box.com
 *   BOX_WEB_URL       default https://app.box.com
 *   BOX_FOLDER_ID     parent folder id, default `0` (All Files root)
 *   BOX_FOLDER_NAME   folder created/found under the parent, default `clippity`
 *   BOX_TIMEOUT_MS    default `30000`
 *   BOX_SETUP_URL     where the UI sends visitors to connect Box
 */

export type BoxFile = {
  id: string
  name: string
  /** Open shared link when a direct token allowed creating one. */
  sharedUrl?: string
  /** Human-openable Box web link for the stored file. */
  openUrl?: string
  /** API content path (needs Box auth; served by the agent's /box proxy). */
  downloadUrl?: string
}

const GATEWAY = (process.env.BOX_GATEWAY_URL || '').replace(/\/+$/, '')
const TOKEN = (process.env.BOX_TOKEN || '').trim()
const API = (process.env.BOX_API_URL || 'https://api.box.com').replace(/\/+$/, '')
const WEB = (process.env.BOX_WEB_URL || 'https://app.box.com').replace(/\/+$/, '')
const PARENT = process.env.BOX_FOLDER_ID || '0'
const FOLDER_NAME = process.env.BOX_FOLDER_NAME || 'clippity'
const TIMEOUT_MS = Number(process.env.BOX_TIMEOUT_MS || 30000)

export const BOX_SETUP_URL =
  process.env.BOX_SETUP_URL ||
  'https://fly.io/dashboard/olugbemi-tolulope/sprites/connectors/new?type=box&sprite=clippity-agent'

/** True when a Sprites gateway or a direct Box token is configured. */
export function boxEnabled(): boolean {
  return Boolean(GATEWAY || TOKEN)
}

type Target = { base: string; uploadBase: string; uploadPath: string; web: string; headers: Record<string, string>; gateway: boolean }

function target(): Target {
  if (TOKEN) {
    return { base: `${API}/api/2.0`, uploadBase: API, uploadPath: '/api/2.0/files/content', web: WEB, headers: { authorization: `Bearer ${TOKEN}` }, gateway: false }
  }
  if (GATEWAY) {
    // The Sprites gateway keeps Box's version prefix on the JSON API but not on uploads.
    return { base: `${GATEWAY.replace(/\/$/, '')}/2.0`, uploadBase: GATEWAY.replace(/\/$/, ''), uploadPath: '/upload/files/content', web: WEB, headers: {}, gateway: true }
  }
  throw new Error('Box is not configured')
}

type Json = Record<string, unknown>

async function errorText(res: Response): Promise<string> {
  const text = await res.text().catch(() => '')
  try {
    const json = JSON.parse(text) as { message?: unknown; error?: unknown }
    const err = json.error
    if (err && typeof err === 'object' && typeof (err as { message?: unknown }).message === 'string') {
      return ((err as { message: string }).message || text).slice(0, 200)
    }
    const message = typeof json.message === 'string' ? json.message : typeof err === 'string' ? err : ''
    if (message) return message.slice(0, 200)
  } catch {
    // not JSON
  }
  return text.slice(0, 200) || res.statusText
}

async function api(
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  options: { json?: unknown; timeoutMs?: number } = {},
): Promise<{ res: Response; json: Json; text: string }> {
  const t = target()
  const init: RequestInit = {
    method,
    headers: {
      ...t.headers,
      ...(options.json !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    signal: AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS),
  }
  if (options.json !== undefined) init.body = JSON.stringify(options.json)
  const res = await fetch(`${t.base}${path}`, init)
  const text = await res.text().catch(() => '')
  let json: Json = {}
  try {
    json = text ? (JSON.parse(text) as Json) : {}
  } catch {
    // non-JSON body
  }
  return { res, json, text }
}

function describe(json: Json, text: string, fallback: string): string {
  const message = typeof json.message === 'string' ? json.message : typeof json.error === 'string' ? json.error : ''
  return (message || text || fallback).slice(0, 200)
}

let cachedFolder: string | null = null

/** Find the `clippity` folder under the parent, creating it when missing. */
async function findOrCreateFolder(): Promise<string> {
  if (cachedFolder) return cachedFolder
  if (!FOLDER_NAME || FOLDER_NAME === '/') {
    cachedFolder = PARENT
    return PARENT
  }
  const found = await api('GET', `/folders/${encodeURIComponent(PARENT)}/items?fields=id,name,type&limit=1000`)
  if (found.res.ok) {
    const entries = Array.isArray(found.json.entries) ? (found.json.entries as Json[]) : []
    const hit = entries.find((e) => e.type === 'folder' && e.name === FOLDER_NAME && typeof e.id === 'string')
    if (hit) {
      cachedFolder = hit.id as string
      return cachedFolder
    }
  }
  const created = await api('POST', '/folders', { json: { name: FOLDER_NAME, parent: { id: PARENT } } })
  if (created.res.ok && typeof created.json.id === 'string') {
    cachedFolder = created.json.id
    return cachedFolder
  }
  if (created.res.status === 409) {
    const conflicts = (created.json.context_info as { conflicts?: Json[] } | undefined)?.conflicts
    const id = Array.isArray(conflicts) && typeof conflicts[0]?.id === 'string' ? (conflicts[0].id as string) : ''
    if (id) {
      cachedFolder = id
      return id
    }
  }
  throw new Error(`Box folder ${created.res.status}: ${describe(created.json, created.text, created.res.statusText)}`)
}

/** Open shared link for a file; only possible with a direct token. */
export async function shareFile(fileId: string): Promise<string | undefined> {
  if (!TOKEN) return undefined
  const { res, json } = await api('PUT', `/files/${encodeURIComponent(fileId)}?fields=shared_link`, {
    json: { shared_link: { access: 'open' } },
  })
  if (!res.ok) return undefined
  const link = json.shared_link as { download_url?: unknown; url?: unknown } | undefined
  if (link && typeof link.download_url === 'string') return link.download_url
  if (link && typeof link.url === 'string') return link.url
  return undefined
}

/** Absolute API URL the agent can proxy to stream a stored file. */
export function contentUrl(fileId: string): string {
  const t = target()
  return `${t.base}/files/${encodeURIComponent(fileId)}/content`
}

/** Headers needed to fetch stored content (empty through the gateway). */
export function contentHeaders(): Record<string, string> {
  return target().headers
}

/**
 * Upload bytes into the clippity folder and return its Box identifiers and
 * links. Throws with a readable reason when Box rejects the upload so the
 * caller can report it without failing the edit.
 */
export async function uploadFile(name: string, bytes: Uint8Array, type = 'video/mp4'): Promise<BoxFile> {
  const t = target()
  const folder = await findOrCreateFolder().catch(() => PARENT)
  const form = new FormData()
  // Box and the gateway both require attributes before the file part.
  form.append('attributes', JSON.stringify({ name, parent: { id: folder } }))
  form.append('file', new Blob([bytes], { type }), name)
  const res = await fetch(`${t.uploadBase}${t.uploadPath}`, {
    method: 'POST',
    headers: t.headers,
    body: form,
    signal: AbortSignal.timeout(Math.max(TIMEOUT_MS, 120000)),
  })
  if (!res.ok) {
    throw new Error(`Box upload ${res.status}: ${await errorText(res)}`)
  }
  const json = (await res.json().catch(() => ({}))) as { entries?: Json[] }
  const entry = Array.isArray(json.entries) ? json.entries[0] : undefined
  const id = entry && typeof entry.id === 'string' ? entry.id : ''
  if (!id) throw new Error('Box returned no file id')
  const sharedUrl = await shareFile(id).catch(() => undefined)
  return { id, name, sharedUrl, openUrl: `${t.web}/file/${id}`, downloadUrl: `/box/${id}` }
}

/** Download a stored file's bytes through the configured Box target. */
export async function downloadFile(fileId: string): Promise<{ bytes: Uint8Array; type: string }> {
  const t = target()
  const res = await fetch(contentUrl(fileId), {
    headers: t.headers,
    redirect: 'follow',
    signal: AbortSignal.timeout(Math.max(TIMEOUT_MS, 60000)),
  })
  if (!res.ok) throw new Error(`Box download ${res.status}: ${await errorText(res)}`)
  return { bytes: new Uint8Array(await res.arrayBuffer()), type: res.headers.get('content-type') || 'application/octet-stream' }
}