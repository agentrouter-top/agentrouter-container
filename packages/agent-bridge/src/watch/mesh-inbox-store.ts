// Atomic filesystem mutex & cursor persistence helpers for `.ar-mesh-inbox.json` and
// `.ar-watch-mesh-cursor.json`. Extracted from `mesh-inbox.ts` to keep every watch file <= 800L.
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { renameWithRetry } from './state.ts'

export const MESH_INBOX_FILENAME = '.ar-mesh-inbox.json'
export const WATCH_MESH_CURSOR_FILENAME = '.ar-watch-mesh-cursor.json'

export interface WatchMeshCursorState {
  version: 1
  lastSeq: number
  updatedAt: string
}

const meshInboxMutexes = new Map<string, Promise<void>>()

export async function withMeshInboxLock<T>(keyPath: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(keyPath)
  const prev = meshInboxMutexes.get(key) ?? Promise.resolve()
  let release!: () => void
  const chained = prev.then(
    () =>
      new Promise<void>((r) => {
        release = r
      }),
  )
  meshInboxMutexes.set(key, chained)
  await prev
  try {
    return await fn()
  } finally {
    release()
    if (meshInboxMutexes.get(key) === chained) meshInboxMutexes.delete(key)
  }
}

export async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}`
  await writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  await renameWithRetry(tmpPath, filePath)
}

export const getWatchMeshCursorPath = (workDir: string): string =>
  path.join(workDir, WATCH_MESH_CURSOR_FILENAME)

export const getMeshInboxPath = (sandboxDir: string): string =>
  path.join(sandboxDir, MESH_INBOX_FILENAME)

export async function readWatchMeshCursor(workDir: string): Promise<WatchMeshCursorState | null> {
  try {
    const parsed = JSON.parse(await readFile(getWatchMeshCursorPath(workDir), 'utf8')) as Record<
      string,
      unknown
    >
    const lastSeq =
      typeof parsed.lastSeq === 'number' && Number.isInteger(parsed.lastSeq) && parsed.lastSeq >= 0
        ? parsed.lastSeq
        : 0
    return {
      version: 1,
      lastSeq,
      updatedAt:
        typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date(0).toISOString(),
    }
  } catch {
    return null
  }
}

export async function writeWatchMeshCursorAtomic(
  workDir: string,
  lastSeq: number,
  nowMs = Date.now(),
): Promise<WatchMeshCursorState> {
  const cursorPath = getWatchMeshCursorPath(workDir)
  return withMeshInboxLock(cursorPath, async () => {
    const existing = await readWatchMeshCursor(workDir)
    const state: WatchMeshCursorState = {
      version: 1,
      lastSeq: Math.max(existing?.lastSeq ?? 0, Math.max(0, Math.floor(lastSeq))),
      updatedAt: new Date(nowMs).toISOString(),
    }
    await writeJsonAtomic(cursorPath, state)
    return state
  })
}
