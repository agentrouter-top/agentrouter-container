// Durable local spool, atomic cursor, bounded 2k FIFO seen-ids dedup ring,
// per-consumer wait cursors, and single-instance sidecar PID guard.
import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { sanitizeSegment } from '../path-safety.ts'
import {
  PlatformSignalSchema,
  collectRuntimeSecrets,
  scrubPlatformSignal,
  scrubSignalText,
  type PlatformSignal,
  type PlatformSignalSeverity,
} from '../tools-signals.ts'
import { isProcessAlive } from '../watch/drain.ts'
import { renameWithRetry } from '../watch/state.ts'
import {
  DEFAULT_SEEN_IDS_MAX,
  DEFAULT_SPOOL_MAX_BYTES,
  SIDECAR_CURSOR_FILENAME,
  SIDECAR_PID_FILENAME,
  SIDECAR_SEEN_IDS_FILENAME,
  SPOOL_FILENAME,
  SPOOL_PREV_FILENAME,
  WAIT_CURSORS_DIRNAME,
  meetsMinSeverity,
  type SidecarCursorState,
  type SidecarPidFile,
  type SidecarSeenIdsState,
  type SpoolSignalOrigin,
  type SpoolSignalRecord,
  type WaitConsumerCursorState,
} from './types.ts'

/**
 * Resolve the isolated Signal Bus spool directory with ZERO conflict against `agent-bridge watch`.
 * Resolution order (CONTRACT.md Section 3.2 item 5):
 * 1. Explicit `--spool-dir` / `AR_SIGNAL_SPOOL_DIR`
 * 2. `ANTIGRAVITY_EXECUTABLE_DATA_DIR` (Antigravity App Sidecar runtime dir)
 * 3. `PLUGIN_DATA` (Antigravity Plugin persistent data dir)
 * 4. `<workDir>/signals-sidecar` if `--work-dir` was explicitly passed
 * 5. `~/.agentrouter/signals`
 */
export function resolveSignalSpoolDir(
  options: { spoolDir?: string; workDir?: string } = {},
  env: Record<string, string | undefined> = process.env,
): string {
  const explicitSpool = options.spoolDir?.trim() || env.AR_SIGNAL_SPOOL_DIR?.trim()
  if (explicitSpool) return path.resolve(explicitSpool)

  const agyExecDir = env.ANTIGRAVITY_EXECUTABLE_DATA_DIR?.trim()
  if (agyExecDir) return path.resolve(agyExecDir)

  const pluginData = env.PLUGIN_DATA?.trim()
  if (pluginData) return path.resolve(pluginData)

  if (options.workDir?.trim()) {
    return path.join(path.resolve(options.workDir.trim()), 'signals-sidecar')
  }

  return path.join(os.homedir(), '.agentrouter', 'signals')
}

export function getSpoolFilePath(spoolDir: string): string {
  return path.join(spoolDir, SPOOL_FILENAME)
}

export function getSpoolPrevFilePath(spoolDir: string): string {
  return path.join(spoolDir, SPOOL_PREV_FILENAME)
}

export function getSidecarCursorPath(spoolDir: string): string {
  return path.join(spoolDir, SIDECAR_CURSOR_FILENAME)
}

export function getSidecarSeenIdsPath(spoolDir: string): string {
  return path.join(spoolDir, SIDECAR_SEEN_IDS_FILENAME)
}

export function getSidecarPidPath(spoolDir: string): string {
  return path.join(spoolDir, SIDECAR_PID_FILENAME)
}

export function getWaitCursorPath(spoolDir: string, consumerId: string): string {
  const safeId = sanitizeSegment(consumerId.trim() || 'default')
  return path.join(spoolDir, WAIT_CURSORS_DIRNAME, `${safeId}.json`)
}

async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}`
  await writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  await renameWithRetry(tmpPath, filePath)
}

/**
 * Bounded FIFO deduplication ring (default 2,000 signal IDs).
 */
export class SidecarSeenIdsRing {
  private readonly maxEntries: number
  private readonly list: string[] = []
  private readonly set = new Set<string>()

  constructor(initialIds: readonly string[] = [], maxEntries = DEFAULT_SEEN_IDS_MAX) {
    this.maxEntries = Math.max(1, Math.floor(maxEntries))
    for (const id of initialIds) {
      this.add(id)
    }
  }

  get size(): number {
    return this.list.length
  }

  has(id: string): boolean {
    return this.set.has(id)
  }

  add(id: string): boolean {
    const trimmed = id.trim()
    if (!trimmed || this.set.has(trimmed)) return false
    this.list.push(trimmed)
    this.set.add(trimmed)
    while (this.list.length > this.maxEntries) {
      const evicted = this.list.shift()
      if (evicted !== undefined) {
        this.set.delete(evicted)
      }
    }
    return true
  }

  toArray(): string[] {
    return [...this.list]
  }
}

export async function readSidecarCursor(spoolDir: string): Promise<SidecarCursorState> {
  const cursorPath = getSidecarCursorPath(spoolDir)
  try {
    const raw = await readFile(cursorPath, 'utf8')
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const lastSeq =
      typeof parsed.lastSeq === 'number' &&
      Number.isInteger(parsed.lastSeq) &&
      parsed.lastSeq >= 0
        ? parsed.lastSeq
        : 0
    const updatedAt =
      typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date(0).toISOString()
    return { version: 1, lastSeq, updatedAt }
  } catch {
    return { version: 1, lastSeq: 0, updatedAt: new Date(0).toISOString() }
  }
}

export async function writeSidecarCursorAtomic(
  spoolDir: string,
  lastSeq: number,
  nowMs = Date.now(),
): Promise<SidecarCursorState> {
  const state: SidecarCursorState = {
    version: 1,
    lastSeq: Math.max(0, Math.floor(lastSeq)),
    updatedAt: new Date(nowMs).toISOString(),
  }
  await writeJsonAtomic(getSidecarCursorPath(spoolDir), state)
  return state
}

export async function readSeenIds(
  spoolDir: string,
  maxEntries = DEFAULT_SEEN_IDS_MAX,
): Promise<SidecarSeenIdsRing> {
  const seenPath = getSidecarSeenIdsPath(spoolDir)
  try {
    const raw = await readFile(seenPath, 'utf8')
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const ids = Array.isArray(parsed.ids)
      ? parsed.ids.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      : []
    return new SidecarSeenIdsRing(ids, maxEntries)
  } catch {
    return new SidecarSeenIdsRing([], maxEntries)
  }
}

export async function writeSeenIdsAtomic(
  spoolDir: string,
  ring: SidecarSeenIdsRing | readonly string[],
  nowMs = Date.now(),
): Promise<SidecarSeenIdsState> {
  const ids = Array.isArray(ring) ? [...ring] : (ring as SidecarSeenIdsRing).toArray()
  const state: SidecarSeenIdsState = {
    version: 1,
    ids,
    updatedAt: new Date(nowMs).toISOString(),
  }
  await writeJsonAtomic(getSidecarSeenIdsPath(spoolDir), state)
  return state
}

export async function readWaitCursor(
  spoolDir: string,
  consumerId: string,
): Promise<WaitConsumerCursorState> {
  const cursorPath = getWaitCursorPath(spoolDir, consumerId)
  try {
    const raw = await readFile(cursorPath, 'utf8')
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const lastSeq =
      typeof parsed.lastSeq === 'number' &&
      Number.isInteger(parsed.lastSeq) &&
      parsed.lastSeq >= 0
        ? parsed.lastSeq
        : 0
    const updatedAt =
      typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date(0).toISOString()
    return {
      version: 1,
      consumerId,
      lastSeq,
      updatedAt,
    }
  } catch {
    return {
      version: 1,
      consumerId,
      lastSeq: 0,
      updatedAt: new Date(0).toISOString(),
    }
  }
}

export async function writeWaitCursorAtomic(
  spoolDir: string,
  consumerId: string,
  lastSeq: number,
  nowMs = Date.now(),
): Promise<WaitConsumerCursorState> {
  const existing = await readWaitCursor(spoolDir, consumerId)
  const state: WaitConsumerCursorState = {
    version: 1,
    consumerId,
    lastSeq: Math.max(existing.lastSeq, Math.max(0, Math.floor(lastSeq))),
    updatedAt: new Date(nowMs).toISOString(),
  }
  await writeJsonAtomic(getWaitCursorPath(spoolDir, consumerId), state)
  return state
}

/**
 * Append one secret-scrubbed NDJSON `SpoolSignalRecord` to `<spoolDir>/spool.jsonl`,
 * auto-rotating to `spool.prev.jsonl` when file size exceeds `maxBytes` (default 10 MB).
 */
export async function appendSpoolRecord(
  spoolDir: string,
  record: {
    signal: PlatformSignal
    origin?: SpoolSignalOrigin
    receivedAt?: string
    alreadySurfacedToHook?: boolean
  },
  options: {
    maxBytes?: number
    secrets?: readonly string[]
  } = {},
): Promise<SpoolSignalRecord> {
  await mkdir(spoolDir, { recursive: true })
  const spoolPath = getSpoolFilePath(spoolDir)
  const prevPath = getSpoolPrevFilePath(spoolDir)
  const maxBytes = options.maxBytes ?? DEFAULT_SPOOL_MAX_BYTES
  const secrets = collectRuntimeSecrets(options.secrets ?? [])

  try {
    const st = await stat(spoolPath)
    if (st.size >= maxBytes && maxBytes > 0) {
      await rm(prevPath, { force: true }).catch(() => {})
      await renameWithRetry(spoolPath, prevPath)
    }
  } catch {
    // spool.jsonl does not exist yet
  }

  const scrubbedSignal = scrubPlatformSignal(record.signal, secrets)
  const entry: SpoolSignalRecord = {
    version: 1,
    receivedAt: record.receivedAt ?? new Date().toISOString(),
    origin: record.origin ?? 'remote_sse',
    ...(record.alreadySurfacedToHook !== undefined
      ? { alreadySurfacedToHook: record.alreadySurfacedToHook }
      : {}),
    untrustedTelemetry: true,
    signal: scrubbedSignal,
  }

  let serialized = JSON.stringify(entry)
  const defenseScrubbed = scrubSignalText(serialized, secrets)
  if (defenseScrubbed !== serialized) {
    try {
      const reparsed = JSON.parse(defenseScrubbed) as SpoolSignalRecord
      serialized = JSON.stringify(reparsed)
    } catch {
      // Keep already field-scrubbed valid JSON if regex hit a JSON escape sequence
    }
  }

  await appendFile(spoolPath, `${serialized}\n`, 'utf8')
  return entry
}

function parseSpoolLine(rawLine: string): SpoolSignalRecord | null {
  const trimmed = rawLine.trim()
  if (!trimmed || !trimmed.startsWith('{')) return null
  let parsed: Record<string, unknown>
  try {
    const val = JSON.parse(trimmed)
    if (!val || typeof val !== 'object' || Array.isArray(val)) return null
    parsed = val as Record<string, unknown>
  } catch {
    return null
  }

  const origin: SpoolSignalOrigin =
    parsed.origin === 'local_hook' ||
    parsed.origin === 'remote_poll' ||
    parsed.origin === 'remote_sse'
      ? parsed.origin
      : 'remote_sse'
  const alreadySurfacedToHook = parsed.alreadySurfacedToHook === true

  // Support standard wrapped SpoolSignalRecord (`{ version: 1, origin, signal: PlatformSignal }`)
  if (parsed.signal && typeof parsed.signal === 'object' && !Array.isArray(parsed.signal)) {
    const signalParsed = PlatformSignalSchema.safeParse(parsed.signal)
    if (!signalParsed.success) return null
    return {
      version: 1,
      receivedAt:
        typeof parsed.receivedAt === 'string'
          ? parsed.receivedAt
          : signalParsed.data.createdAt,
      origin,
      ...(alreadySurfacedToHook ? { alreadySurfacedToHook: true } : {}),
      untrustedTelemetry: true,
      signal: signalParsed.data,
    }
  }

  // Fallback: flat hook or legacy record shape
  const nowIso =
    typeof parsed.createdAt === 'string'
      ? parsed.createdAt
      : typeof parsed.receivedAt === 'string'
        ? parsed.receivedAt
        : new Date().toISOString()
  const candidate = {
    seq: typeof parsed.seq === 'number' && parsed.seq > 0 ? parsed.seq : 1,
    id: typeof parsed.id === 'string' ? parsed.id : '',
    topic: parsed.topic,
    severity: parsed.severity ?? 'info',
    status: parsed.status ?? 'pending',
    source: parsed.source ?? (origin === 'local_hook' ? 'agy_hook' : 'system'),
    projectId: parsed.projectId ?? null,
    threadId: parsed.threadId ?? null,
    subject: parsed.subject ?? null,
    actorRole: parsed.actorRole ?? 'system',
    actorId: parsed.actorId ?? null,
    title: parsed.title ?? String(parsed.topic ?? 'signal'),
    summary: parsed.summary ?? String(parsed.title ?? parsed.topic ?? 'signal'),
    payload:
      parsed.payload && typeof parsed.payload === 'object' && !Array.isArray(parsed.payload)
        ? parsed.payload
        : {},
    untrustedTelemetry: true,
    scrubApplied: Boolean(parsed.scrubApplied),
    idempotencyKey: parsed.idempotencyKey ?? null,
    ackedBy: parsed.ackedBy ?? null,
    ackedAt: parsed.ackedAt ?? null,
    resolvedBy: parsed.resolvedBy ?? null,
    resolvedAt: parsed.resolvedAt ?? null,
    ackNote: parsed.ackNote ?? null,
    createdAt: nowIso,
    updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : nowIso,
  }
  const flatParsed = PlatformSignalSchema.safeParse(candidate)
  if (!flatParsed.success) return null
  return {
    version: 1,
    receivedAt: typeof parsed.receivedAt === 'string' ? parsed.receivedAt : nowIso,
    origin,
    ...(alreadySurfacedToHook ? { alreadySurfacedToHook: true } : {}),
    untrustedTelemetry: true,
    signal: flatParsed.data,
  }
}

export interface ReadSpoolRecordsOptions {
  afterSeq?: number
  topics?: readonly string[]
  minSeverity?: PlatformSignalSeverity
  includeLocalHooks?: boolean
  secrets?: readonly string[]
}

export async function readSpoolRecords(
  spoolDir: string,
  options: ReadSpoolRecordsOptions = {},
): Promise<SpoolSignalRecord[]> {
  const spoolPath = getSpoolFilePath(spoolDir)
  let raw: string
  try {
    raw = await readFile(spoolPath, 'utf8')
  } catch {
    return []
  }

  const afterSeq = options.afterSeq ?? 0
  const topicSet =
    options.topics && options.topics.length > 0
      ? new Set(options.topics.map((t) => t.trim()).filter(Boolean))
      : null
  const includeLocalHooks = Boolean(options.includeLocalHooks)
  const secrets = collectRuntimeSecrets(options.secrets ?? [])

  const matched: SpoolSignalRecord[] = []
  const seenIds = new Set<string>()

  for (const line of raw.split(/\r?\n/)) {
    const rec = parseSpoolLine(line)
    if (!rec) continue
    if (!includeLocalHooks && rec.origin === 'local_hook') continue
    if (rec.signal.seq <= afterSeq) continue
    if (topicSet && !topicSet.has(rec.signal.topic)) continue
    if (!meetsMinSeverity(rec.signal.severity, options.minSeverity)) continue
    if (seenIds.has(rec.signal.id)) continue
    seenIds.add(rec.signal.id)
    matched.push({
      ...rec,
      signal: scrubPlatformSignal(rec.signal, secrets),
    })
  }

  matched.sort((a, b) => a.signal.seq - b.signal.seq)
  return matched
}

export async function readSidecarPid(spoolDir: string): Promise<SidecarPidFile | null> {
  const pidPath = getSidecarPidPath(spoolDir)
  try {
    const raw = await readFile(pidPath, 'utf8')
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (typeof parsed.pid !== 'number' || !Number.isInteger(parsed.pid) || parsed.pid <= 0) {
      return null
    }
    return {
      version: 1,
      pid: parsed.pid,
      startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : new Date(0).toISOString(),
      agentId: typeof parsed.agentId === 'string' ? parsed.agentId : 'sidecar',
      url: typeof parsed.url === 'string' ? parsed.url : '',
      sink:
        parsed.sink === 'agentapi' || parsed.sink === 'agy-print' || parsed.sink === 'spool'
          ? parsed.sink
          : 'spool',
      spoolDir: typeof parsed.spoolDir === 'string' ? parsed.spoolDir : spoolDir,
    }
  } catch {
    return null
  }
}

export async function isSidecarRunning(
  spoolDir: string,
  isAliveFn: (pid: number) => boolean = isProcessAlive,
): Promise<{ running: boolean; pidFile: SidecarPidFile | null }> {
  const pidFile = await readSidecarPid(spoolDir)
  if (!pidFile) return { running: false, pidFile: null }
  return {
    running: isAliveFn(pidFile.pid),
    pidFile,
  }
}

export async function acquireSidecarPidLock(
  spoolDir: string,
  info: Omit<SidecarPidFile, 'version' | 'startedAt' | 'spoolDir'>,
  isAliveFn: (pid: number) => boolean = isProcessAlive,
): Promise<SidecarPidFile> {
  const existing = await isSidecarRunning(spoolDir, isAliveFn)
  if (existing.running && existing.pidFile && existing.pidFile.pid !== info.pid) {
    throw new Error(
      `Another agent-bridge sidecar is already running in ${spoolDir} (pid=${existing.pidFile.pid}, agentId=${existing.pidFile.agentId}).`,
    )
  }

  const record: SidecarPidFile = {
    version: 1,
    pid: info.pid,
    startedAt: new Date().toISOString(),
    agentId: info.agentId,
    url: info.url,
    sink: info.sink,
    spoolDir,
  }
  await writeJsonAtomic(getSidecarPidPath(spoolDir), record)
  return record
}

export async function releaseSidecarPidLock(
  spoolDir: string,
  ownPid = process.pid,
): Promise<void> {
  const pidPath = getSidecarPidPath(spoolDir)
  const existing = await readSidecarPid(spoolDir)
  if (existing && existing.pid !== ownPid) {
    return
  }
  await rm(pidPath, { force: true }).catch(() => {})
}
