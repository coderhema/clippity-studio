/**
 * Box media storage over the Sprites connector gateway (or a direct token).
 *
 * Finished edits are published into a `clippity` folder in Box and handed back
 * as an open shared link, so the media is stored and shareable. Every call is
 * best-effort: when Box is not connected (or the gateway refuses a route) the
 * cut still succeeds and the caller gets `BOX_SETUP_URL` instead of a link.
 *
 * Env:
 *   BOX_GATEWAY_URL   Sprites gateway base, e.g.
 *                     https://api.sprites.dev/v1/gateway/box/<id>
 *   BOX_TOKEN         direct Box access token (local development)
 *   BOX_API_URL       default https://api.box.com
 *   BOX_UPLOAD_URL    default https://upload.box.com
 *   BOX_FOLDER_ID     parent folder id, default `0` (All Files root)
 *   BOX_FOLDER_NAME   folder created/found under the parent, default `clippity`
 *   BOX_TIMEOUT_MS    default `30000`
 *   BOX_SETUP_URL     where the UI sends visitors to connect Box
 */

export type BoxFile = {
  id: string
  name: string
  /** Open shared link when Box returned one. */
  sharedUrl?: string
  downloadUrl?: string
}

const GATEWAY = (process.env.BOX_GATEWAY_URL || '').replace(/\/+$/, '')
const TOKEN = (process.env.BOX_TOKEN || '').trim()
const API = (process.env.BOX_API_URL || 'https://api.box.com').replace(/\/+$/, '')
const UPLOAD = (process.env.BOX_UPLOAD_URL || 'https://upload.box.com').replace(/\/+$/, '')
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

type Target = { base: string; headers: Record<string, string> }

function target(): Target {
  if (TOKEN) return { base: API, headers: { authorization: `Bearer ${TOKEN}` } }
  if (GATEWAY) return { base: GATEWAY, headers: {} }
  throw new Error('Box is not configured')
}

type Json = Record<string, unknown>

async function errorText(res: Response): Promise<string> {
  const text = await res.text().catch(() => '')
  try {
    const json = JSON.parse(text) as { message?: unknown; error?: unknown; code?: unknown }
    const message = typeof json.message === 'string' ? json.message : typeof json.error === 'string' ? json.error : ''
    if (message) return message.slice(0, 200)
  } catch {
    // not JSON
  }
  return text.slice(0, 200) || res.statusText
}

async function api(
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  options: { json?: unknown; base?: string; timeoutMs?: number } = {},
): Promise<{ res: Response; json: Json; text: string }> {
  const { base, headers } = target()
  const init: RequestInit = {
    method,
    headers: {
      ...headers,
      ...(options.json !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    signal: AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS),
  }
  if (options.json !== undefined) init.body = JSON.stringify(options.json)
  const res = await fetch(`${options.base ?? base}${path}`, init)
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

async function findOrCreateFolder(): Promise<string> {
  if (cachedFolder) return cachedFolder
  if (!FOLDER_NAME || FOLDER_NAME === '/') {
    cachedFolder = PARENT
    return PARENT
  }
  const found = await api('GET', `/api/2.0/folders/${encodeURIComponent(PARENT)}/items?fields=id,name,type&limit=1000`)
  if (found.res.ok) {
    const entries = Array.isArray(found.json.entries) ? (found.json.entries as Json[]) : []
    const hit = entries.find((e) => e.type === 'folder' && e.name === FOLDER_NAME && typeof e.id === 'string')
    if (hit) {
      cachedFolder = hit.id as string
      return cachedFolder
    }
  }
  const created = await api('POST', '/api/2.0/folders', { json: { name: FOLDER_NAME, parent: { id: PARENT } } })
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

/** Open shared link for a file, or undefined when Box refuses to create one. */
export async function shareFile(fileId: string): Promise<string | undefined> {
  const { res, json } = await api('PUT', `/api/2.0/files/${encodeURIComponent(fileId)}?fields=shared_link`, {
    json: { shared_link: { access: 'open' } },
  })
  if (!res.ok) return undefined
  const link = json.shared_link as { download_url?: unknown; url?: unknown } | undefined
  if (link && typeof link.download_url === 'string') return link.download_url
  if (link && typeof link.url === 'string') return link.url
  return undefined
}

/**
 * Upload bytes into the clippity folder and create an open shared link.
 * Throws with a readable reason when Box rejects the upload so the caller can
 * report it without failing the edit.
 */
export async function uploadFile(name: string, bytes: Uint8Array, type = 'video/mp4'): Promise<BoxFile> {
  const folder = await findOrCreateFolder().catch(() => PARENT)
  const form = new FormData()
  form.append('attributes', JSON.stringify({ name, parent: { id: folder } }))
  form.append('file', new Blob([bytes], { type }), name)
  // Direct tokens upload to upload.box.com; the gateway fronts api.box.com.
  const bases = TOKEN ? [UPLOAD] : [GATEWAY]
  let lastError = 'Box upload failed'
  for (const base of bases) {
    for (const path of ['/api/2.0/files/content', '/2.0/files/content']) {
      const res = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: target().headers,
        body: form,
        signal: AbortSignal.timeout(Math.max(TIMEOUT_MS, 60000)),
      })
      if (!res.ok) {
        lastError = `Box upload ${res.status}: ${await errorText(res)}`
        continue
      }
      const json = (await res.json().catch(() => ({}))) as { entries?: Json[] }
      const entry = Array.isArray(json.entries) ? json.entries[0] : undefined
      const id = entry && typeof entry.id === 'string' ? entry.id : ''
      if (!id) {
        lastError = 'Box returned no file id'
        continue
      }
      const sharedUrl = await shareFile(id).catch(() => undefined)
      return { id, name, sharedUrl, downloadUrl: `${API}/api/2.0/files/${id}/content` }
    }
  }
  throw new Error(lastError)
}

/** Download a stored file's bytes. */
export async function downloadFile(fileId: string): Promise<Uint8Array> {
  const { base, headers } = target()
  const res = await fetch(`${base}/api/2.0/files/${encodeURIComponent(fileId)}/content`, {
    headers,
    redirect: 'follow',
    signal: AbortSignal.timeout(Math.max(TIMEOUT_MS, 60000)),
  })
  if (!res.ok) throw new Error(`Box download ${res.status}: ${await errorText(res)}`)
  return new Uint8Array(await res.arrayBuffer())
}
