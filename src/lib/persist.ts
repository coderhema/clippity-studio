/**
 * Local, durable storage for the edit room (IndexedDB).
 *
 * Clips (including the uploaded video Blobs), the finished edit and its Blob,
 * the prompt and the agent trail are written here as they change, so a reload,
 * a tab crash or a phone locking the screen does not throw the edit away.
 * Everything stays on this device — nothing is uploaded by this module.
 */

const DB_NAME = 'clippity-room'
const DB_VERSION = 1
const CLIPS = 'clips'
const META = 'meta'
const RESULT = 'result'
const META_KEY = 'room'
const RESULT_KEY = 'latest'

export type StoredClip = {
  id: number
  kind: 'file' | 'youtube' | 'link'
  /** Remote addresses only; uploaded files live in `blob`. */
  value: string
  name: string
  duration?: number
  blob?: Blob
}

export type StoredRoom = {
  clipOrder: number[]
  activeId: number | null
  text: string
  styleSlug: string | null
  /** `url` is deliberately omitted for local results (object URLs die with the page). */
  job: Record<string, unknown> | null
  steps: unknown[]
}

/** Rehydrated file clips keep their bytes under the same signature, so they aren't rewritten. */
const sigOf = (clip: StoredClip): string =>
  clip.kind === 'file' && clip.blob ? `file:${clip.name}:${clip.blob.size}:${clip.duration ?? ''}` : `${clip.kind}:${clip.value}`

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') return reject(new Error('IndexedDB unavailable'))
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(CLIPS)) db.createObjectStore(CLIPS)
      if (!db.objectStoreNames.contains(META)) db.createObjectStore(META)
      if (!db.objectStoreNames.contains(RESULT)) db.createObjectStore(RESULT)
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error ?? new Error('IndexedDB open failed'))
    req.onblocked = () => reject(new Error('IndexedDB blocked'))
  })
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB write failed'))
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB write aborted'))
  })
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error ?? new Error('IndexedDB read failed'))
  })
}

let dbPromise: Promise<IDBDatabase> | null = null

function db(): Promise<IDBDatabase> {
  dbPromise ??= openDb().catch((err) => {
    dbPromise = null
    throw err
  })
  return dbPromise
}

/** Ask the browser not to evict the room under storage pressure (best effort). */
export function requestDurableStorage(): void {
  try {
    void navigator.storage?.persist?.().catch(() => {})
  } catch {
    // ignore — persistence is a hint, not a requirement
  }
}

export type RoomSnapshot = {
  room: StoredRoom | null
  clips: StoredClip[]
  resultBlob: Blob | null
}

export async function loadRoom(): Promise<RoomSnapshot> {
  try {
    const conn = await db()
    const tx = conn.transaction([META, CLIPS, RESULT], 'readonly')
    const [room, clips, resultBlob] = await Promise.all([
      request<StoredRoom | undefined>(tx.objectStore(META).get(META_KEY)),
      request<StoredClip[]>(tx.objectStore(CLIPS).getAll()),
      request<Blob | undefined>(tx.objectStore(RESULT).get(RESULT_KEY)),
    ])
    return { room: room ?? null, clips: clips ?? [], resultBlob: resultBlob ?? null }
  } catch {
    return { room: null, clips: [], resultBlob: null }
  }
}

/** Write the small room record (order, prompt, style, job meta, steps). */
export async function saveRoom(room: StoredRoom): Promise<boolean> {
  try {
    const conn = await db()
    const tx = conn.transaction(META, 'readwrite')
    tx.objectStore(META).put(room, META_KEY)
    await done(tx)
    return true
  } catch {
    return false
  }
}

/**
 * Sync the clips store with the current list: write changed clips, drop the
 * ones that were removed. Unchanged clips (same signature) are not rewritten,
 * so reordering or trimming costs nothing.
 */
export async function saveClips(clips: StoredClip[], signatures: Map<number, string>): Promise<boolean> {
  try {
    const conn = await db()
    const tx = conn.transaction(CLIPS, 'readwrite')
    const store = tx.objectStore(CLIPS)
    const keys = (await request<IDBValidKey[]>(store.getAllKeys())).map(Number)
    for (const key of keys) {
      if (!signatures.has(key)) store.delete(key)
    }
    for (const clip of clips) {
      const sig = signatures.get(clip.id)!
      if (lastSignatures.get(clip.id) === sig) continue
      store.put(clip, clip.id)
    }
    await done(tx)
    for (const key of lastSignatures.keys()) {
      if (!signatures.has(key)) lastSignatures.delete(key)
    }
    for (const [id, sig] of signatures) lastSignatures.set(id, sig)
    return true
  } catch {
    return false
  }
}

/** Signatures of what is already in the clips store (per page load). */
const lastSignatures = new Map<number, string>()

/** Forget what was written (used when the room is cleared or rehydrated). */
export function resetClipSignatures(): void {
  lastSignatures.clear()
}

/** Record that these clips are already stored (after rehydrating, so they aren't rewritten). */
export function markSynced(clips: StoredClip[]): void {
  lastSignatures.clear()
  for (const clip of clips) lastSignatures.set(clip.id, sigOf(clip))
}

export async function saveResultBlob(blob: Blob | null): Promise<boolean> {
  try {
    const conn = await db()
    const tx = conn.transaction(RESULT, 'readwrite')
    if (blob) tx.objectStore(RESULT).put(blob, RESULT_KEY)
    else tx.objectStore(RESULT).delete(RESULT_KEY)
    await done(tx)
    return true
  } catch {
    return false
  }
}

export async function clearRoom(): Promise<void> {
  try {
    const conn = await db()
    const tx = conn.transaction([META, CLIPS, RESULT], 'readwrite')
    tx.objectStore(META).clear()
    tx.objectStore(CLIPS).clear()
    tx.objectStore(RESULT).clear()
    await done(tx)
    lastSignatures.clear()
  } catch {
    // nothing stored, or storage unavailable
  }
}
