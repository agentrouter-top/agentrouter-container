// Per-path serialized mutex + cross-process atomic lockfile (`O_CREAT | O_EXCL`) for Facts Ledger RMW.
import { mkdir, open, stat, unlink } from 'node:fs/promises'
import path from 'node:path'
import { resolveSafeSandboxFile } from '../doc-assembler.ts'

const LOCK_STALE_MS = 30_000
const LOCK_TIMEOUT_MS = 15_000

const inProcessLedgerLocks = new Map<string, Promise<void>>()

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function acquireLockfile(lockPath: string): Promise<() => Promise<void>> {
  const deadline = Date.now() + LOCK_TIMEOUT_MS
  await mkdir(path.dirname(lockPath), { recursive: true })

  while (true) {
    try {
      const fh = await open(lockPath, 'wx')
      try {
        await fh.writeFile(
          JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() }),
          'utf8',
        )
      } finally {
        await fh.close()
      }
      return async () => {
        await unlink(lockPath).catch(() => {})
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code !== 'EEXIST') throw err
      try {
        const st = await stat(lockPath)
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          await unlink(lockPath).catch(() => {})
          continue
        }
      } catch {
        continue
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring facts-ledger lock (${lockPath})`)
      }
      await sleepMs(8 + Math.floor(Math.random() * 12))
    }
  }
}

/** Serialize read-modify-write persistence per ledger path (in-process mutex + cross-process lockfile). */
export async function withFactsLedgerLock<T>(
  sandboxDir: string,
  ledgerPath: string,
  fn: () => Promise<T>,
): Promise<T> {
  const root = path.resolve(sandboxDir)
  const { absPath } = await resolveSafeSandboxFile(root, ledgerPath)
  const key = path.normalize(absPath)

  const prev = inProcessLedgerLocks.get(key) ?? Promise.resolve()
  let releaseMutex!: () => void
  const current = new Promise<void>((resolve) => {
    releaseMutex = resolve
  })
  const tail = prev.then(() => current)
  inProcessLedgerLocks.set(key, tail)

  await prev
  try {
    const releaseFileLock = await acquireLockfile(`${absPath}.lock`)
    try {
      return await fn()
    } finally {
      await releaseFileLock()
    }
  } finally {
    releaseMutex()
    if (inProcessLedgerLocks.get(key) === tail) {
      inProcessLedgerLocks.delete(key)
    }
  }
}
