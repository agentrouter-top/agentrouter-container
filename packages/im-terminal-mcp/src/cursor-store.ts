// Atomic persistence for per-(user_id, device_id) /sync next_batch cursors
// and per-user_id handled event IDs.
import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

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

export class CursorStore {
  private readonly filePath: string | null
  private memoryDoc: CursorStoreDocument = emptyDocument()
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(filePath: string | null) {
    this.filePath = filePath
  }

  getFilePath(): string | null {
    return this.filePath
  }

  private async readDocument(): Promise<CursorStoreDocument> {
    if (!this.filePath) {
      return this.memoryDoc
    }
    try {
      const raw = await readFile(this.filePath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<CursorStoreDocument>
      return {
        version: 1,
        devices: parsed.devices && typeof parsed.devices === 'object' ? { ...parsed.devices } : {},
        handledByUser:
          parsed.handledByUser && typeof parsed.handledByUser === 'object'
            ? { ...parsed.handledByUser }
            : {},
        directRoomsByUser:
          parsed.directRoomsByUser && typeof parsed.directRoomsByUser === 'object'
            ? { ...parsed.directRoomsByUser }
            : {},
      }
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
      await rename(tmpPath, this.filePath)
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
    return doc.devices[deviceKey(userId, deviceId, scope)]?.nextBatch ?? null
  }

  async setNextBatch(userId: string, deviceId: string, nextBatch: string, scope?: string): Promise<void> {
    await this.mutate((doc) => {
      doc.devices[deviceKey(userId, deviceId, scope)] = {
        userId,
        deviceId,
        nextBatch,
        updatedAt: new Date().toISOString(),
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
      const existing = new Set(doc.handledByUser[userId] ?? [])
      for (const id of incoming) existing.add(id)
      doc.handledByUser[userId] = [...existing]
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
