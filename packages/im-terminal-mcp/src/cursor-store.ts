// Atomic persistence for per-(user_id, device_id) /sync next_batch cursors
// and bounded per-user_id handled event IDs (500-entry ring buffer).
// Auto-migrates legacy coordinator-watch-cursor.json schema losslessly on read.
import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

export const MAX_HANDLED_EVENT_IDS = 500
const LEGACY_UNSCOPED_DEVICE_ID = '__legacy__'

interface StoredDeviceCursor {
  userId: string
  deviceId: string
  nextBatch: string | null
  updatedAt: string
}

interface CursorStoreDocument {
  version: 1
  devices: Record<string, StoredDeviceCursor>
  handledByUser: Record<string, string[]>
  directRoomsByUser: Record<string, string[]>
}

interface LegacyCoordinatorCursorDocument {
  schema_version?: number
  homeserver?: string
  user_id?: string
  device_id?: string | null
  next_batch?: string | null
  direct_room_ids?: unknown
  handled_event_ids?: unknown
  updated_at_utc?: string | null
}

function emptyDocument(): CursorStoreDocument {
  return {
    version: 1,
    devices: {},
    handledByUser: {},
    directRoomsByUser: {},
  }
}

function deviceKey(userId: string, deviceId: string, scope?: string): string {
  const base = `${userId}::${deviceId}`
  return scope ? `${base}::${scope}` : base
}

/**
 * Append event IDs while preserving chronological insertion order and capping
 * to the most recent `maxEntries` unique IDs (bounded ring buffer).
 */
export function appendBoundedRing(
  existing: ReadonlyArray<string>,
  incoming: Iterable<string>,
  maxEntries = MAX_HANDLED_EVENT_IDS,
): string[] {
  const merged: string[] = []
  const seen = new Set<string>()
  for (const raw of existing) {
    const id = typeof raw === 'string' ? raw.trim() : ''
    if (!id || seen.has(id)) continue
    seen.add(id)
    merged.push(id)
  }
  for (const raw of incoming) {
    const id = typeof raw === 'string' ? raw.trim() : ''
    if (!id || seen.has(id)) continue
    seen.add(id)
    merged.push(id)
  }
  if (merged.length > maxEntries) {
    return merged.slice(merged.length - maxEntries)
  }
  return merged
}

function normalizeStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean)
}

function isLegacyCoordinatorCursor(parsed: Record<string, unknown>): boolean {
  return (
    parsed.devices === undefined &&
    typeof parsed.user_id === 'string' &&
    parsed.user_id.trim().length > 0 &&
    (parsed.schema_version === 1 ||
      'next_batch' in parsed ||
      'handled_event_ids' in parsed ||
      'direct_room_ids' in parsed)
  )
}

function migrateLegacyCursorDocument(raw: LegacyCoordinatorCursorDocument): CursorStoreDocument {
  const doc = emptyDocument()
  const userId = String(raw.user_id ?? '').trim()
  if (!userId) return doc

  const rawDeviceId = typeof raw.device_id === 'string' ? raw.device_id.trim() : ''
  const deviceId = rawDeviceId || LEGACY_UNSCOPED_DEVICE_ID
  const nextBatch = typeof raw.next_batch === 'string' && raw.next_batch.trim() ? raw.next_batch.trim() : null
  const updatedAt =
    typeof raw.updated_at_utc === 'string' && raw.updated_at_utc.trim()
      ? raw.updated_at_utc.trim()
      : new Date().toISOString()

  if (nextBatch) {
    doc.devices[deviceKey(userId, deviceId)] = {
      userId,
      deviceId,
      nextBatch,
      updatedAt,
    }
  }

  const handled = appendBoundedRing([], normalizeStringList(raw.handled_event_ids), MAX_HANDLED_EVENT_IDS)
  if (handled.length > 0) {
    doc.handledByUser[userId] = handled
  }

  const directRooms = [...new Set(normalizeStringList(raw.direct_room_ids))].sort()
  if (directRooms.length > 0 || Array.isArray(raw.direct_room_ids)) {
    doc.directRoomsByUser[userId] = directRooms
  }

  return doc
}

async function renameWithWindowsRetry(tmpPath: string, targetPath: string): Promise<void> {
  let lastErr: unknown
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      await rename(tmpPath, targetPath)
      return
    } catch (err) {
      lastErr = err
      const code = (err as NodeJS.ErrnoException)?.code
      if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && attempt < 3) {
        await new Promise((r) => setTimeout(r, 15 * (attempt + 1)))
        continue
      }
      throw err
    }
  }
  throw lastErr
}

export class CursorStore {
  private readonly filePath: string | null
  private readonly maxHandledEntries: number
  private memoryDoc: CursorStoreDocument = emptyDocument()
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(filePath: string | null, options?: { maxHandledEntries?: number }) {
    this.filePath = filePath
    this.maxHandledEntries = Math.max(1, Math.floor(options?.maxHandledEntries ?? MAX_HANDLED_EVENT_IDS))
  }

  getFilePath(): string | null {
    return this.filePath
  }

  private normalizeDocument(parsed: unknown): CursorStoreDocument {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return emptyDocument()
    }
    const obj = parsed as Record<string, unknown>
    if (isLegacyCoordinatorCursor(obj)) {
      return migrateLegacyCursorDocument(obj as LegacyCoordinatorCursorDocument)
    }

    const partial = obj as Partial<CursorStoreDocument>
    const handledByUser: Record<string, string[]> = {}
    if (partial.handledByUser && typeof partial.handledByUser === 'object') {
      for (const [uid, ids] of Object.entries(partial.handledByUser)) {
        handledByUser[uid] = appendBoundedRing([], normalizeStringList(ids), this.maxHandledEntries)
      }
    }

    const directRoomsByUser: Record<string, string[]> = {}
    if (partial.directRoomsByUser && typeof partial.directRoomsByUser === 'object') {
      for (const [uid, rooms] of Object.entries(partial.directRoomsByUser)) {
        directRoomsByUser[uid] = [...new Set(normalizeStringList(rooms))].sort()
      }
    }

    return {
      version: 1,
      devices: partial.devices && typeof partial.devices === 'object' ? { ...partial.devices } : {},
      handledByUser,
      directRoomsByUser,
    }
  }

  private async readDocument(): Promise<CursorStoreDocument> {
    if (!this.filePath) {
      return this.memoryDoc
    }
    try {
      const raw = await readFile(this.filePath, 'utf8')
      const parsed: unknown = JSON.parse(raw)
      return this.normalizeDocument(parsed)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT') return emptyDocument()
      throw err
    }
  }

  private async writeDocumentAtomic(doc: CursorStoreDocument): Promise<void> {
    if (!this.filePath) {
      this.memoryDoc = doc
      return
    }
    const dir = path.dirname(this.filePath)
    await mkdir(dir, { recursive: true })
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`
    const payload = `${JSON.stringify(doc, null, 2)}\n`
    try {
      await writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o600 })
      await renameWithWindowsRetry(tmpPath, this.filePath)
    } catch (err) {
      await unlink(tmpPath).catch(() => {})
      throw err
    }
  }

  private async mutate<T>(fn: (doc: CursorStoreDocument) => T): Promise<T> {
    let result!: T
    const run = async (): Promise<void> => {
      const doc = await this.readDocument()
      result = fn(doc)
      await this.writeDocumentAtomic(doc)
    }
    const next = this.writeQueue.then(run, run)
    this.writeQueue = next.catch(() => {})
    await next
    return result
  }

  async getNextBatch(userId: string, deviceId: string, scope?: string): Promise<string | null> {
    const doc = await this.readDocument()
    const exact = doc.devices[deviceKey(userId, deviceId, scope)]?.nextBatch
    if (exact) return exact
    // Seamless fallback when migrating a legacy coordinator cursor that lacked device_id.
    if (!scope) {
      const legacy = doc.devices[deviceKey(userId, LEGACY_UNSCOPED_DEVICE_ID)]?.nextBatch
      if (legacy) return legacy
    }
    return null
  }

  async setNextBatch(userId: string, deviceId: string, nextBatch: string, scope?: string): Promise<void> {
    await this.mutate((doc) => {
      doc.devices[deviceKey(userId, deviceId, scope)] = {
        userId,
        deviceId,
        nextBatch,
        updatedAt: new Date().toISOString(),
      }
      if (!scope) {
        delete doc.devices[deviceKey(userId, LEGACY_UNSCOPED_DEVICE_ID)]
      }
    })
  }

  async getHandledEventIds(userId: string): Promise<Set<string>> {
    const doc = await this.readDocument()
    return new Set(doc.handledByUser[userId] ?? [])
  }

  async isHandled(userId: string, eventId: string): Promise<boolean> {
    const handled = await this.getHandledEventIds(userId)
    return handled.has(eventId)
  }

  async markHandled(userId: string, eventIds: Iterable<string>): Promise<void> {
    const incoming = [...eventIds].map((id) => id.trim()).filter(Boolean)
    if (incoming.length === 0) return
    await this.mutate((doc) => {
      doc.handledByUser[userId] = appendBoundedRing(
        doc.handledByUser[userId] ?? [],
        incoming,
        this.maxHandledEntries,
      )
    })
  }

  async getDirectRoomIds(userId: string): Promise<Set<string> | null> {
    const doc = await this.readDocument()
    if (!(userId in doc.directRoomsByUser)) return null
    return new Set(doc.directRoomsByUser[userId] ?? [])
  }

  async setDirectRoomIds(userId: string, roomIds: Iterable<string>): Promise<void> {
    const normalized = [...new Set([...roomIds].map((id) => id.trim()).filter(Boolean))].sort()
    await this.mutate((doc) => {
      doc.directRoomsByUser[userId] = normalized
    })
  }
}
