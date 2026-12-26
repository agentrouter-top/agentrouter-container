// Cross-platform atomic drain signaling for Zero-Drop Drain-then-Swap Watch rolling upgrades.
// Uses per-PID (`watch-drain.<pid>.json`) or global (`watch-drain.json`) marker files in AR_WORK_DIR
// so Windows and POSIX hosts can drain an old Watch daemon cleanly without SIGTERM-killing active turns.
import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { renameWithRetry } from './state.ts'

export const DEFAULT_DRAIN_MAX_WAIT_MS = 15 * 60_000
export const DRAIN_POLL_INTERVAL_MS = 500
export const GLOBAL_DRAIN_MARKER_FILENAME = 'watch-drain.json'
export const DEFAULT_STALE_DRAIN_TTL_BUFFER_MS = 60_000
export const DEFAULT_STARTUP_MARKER_GRACE_MS = 5_000
const PER_PID_DRAIN_MARKER_REGEX = /^watch-drain\.(\d+)\.json$/i
const DOT_PER_PID_DRAIN_MARKER_REGEX = /^\.ar-watch-drain\.(\d+)$/i

export interface DrainMarker {
  version: 1
  targetPid: number | 'all'
  requestedAt: string
  requestedAtMs: number
  reason?: string
  maxWaitMs?: number
  requestedByPid?: number
  acknowledgedAt?: string
  activeProjectIds?: string[]
  markerPath?: string
}

export interface WriteDrainMarkerOptions {
  targetPid?: number | 'all'
  reason?: string
  maxWaitMs?: number
  requestedAtMs?: number
  acknowledgedAt?: string
  activeProjectIds?: string[]
}

export function getDrainMarkerPath(workDir: string, pid: number): string {
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`Invalid PID for drain marker: ${pid}`)
  }
  return path.join(workDir, `watch-drain.${pid}.json`)
}

export function getDotDrainMarkerPath(workDir: string, pid: number): string {
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`Invalid PID for drain marker: ${pid}`)
  }
  return path.join(workDir, `.ar-watch-drain.${pid}`)
}

export function getGlobalDrainMarkerPath(workDir: string): string {
  return path.join(workDir, GLOBAL_DRAIN_MARKER_FILENAME)
}

export function isPerPidDrainMarkerPath(markerPath: string): boolean {
  const base = path.basename(markerPath)
  return PER_PID_DRAIN_MARKER_REGEX.test(base) || DOT_PER_PID_DRAIN_MARKER_REGEX.test(base)
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    // EPERM indicates the process exists under another privilege level
    return code === 'EPERM'
  }
}

function parseDrainMarkerContent(
  raw: string,
  markerPath: string,
  fallbackPid?: number,
): DrainMarker | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null

    let targetPid: number | 'all' | null = null
    if (parsed.targetPid === 'all') {
      targetPid = 'all'
    } else if (
      typeof parsed.targetPid === 'number' &&
      Number.isInteger(parsed.targetPid) &&
      parsed.targetPid > 0
    ) {
      targetPid = parsed.targetPid
    } else if (fallbackPid && Number.isInteger(fallbackPid) && fallbackPid > 0) {
      targetPid = fallbackPid
    }
    if (targetPid === null) return null

    let requestedAtMs: number | null = null
    if (typeof parsed.requestedAtMs === 'number' && Number.isFinite(parsed.requestedAtMs)) {
      requestedAtMs = Math.floor(parsed.requestedAtMs)
    } else if (typeof parsed.requestedAt === 'string') {
      const parsedDate = Date.parse(parsed.requestedAt)
      if (Number.isFinite(parsedDate)) {
        requestedAtMs = parsedDate
      }
    }
    if (requestedAtMs === null) {
      requestedAtMs = 0
    }

    const requestedAt =
      typeof parsed.requestedAt === 'string' && parsed.requestedAt.trim()
        ? parsed.requestedAt.trim()
        : new Date(requestedAtMs).toISOString()

    const reason =
      typeof parsed.reason === 'string' && parsed.reason.trim()
        ? parsed.reason.trim()
        : undefined
    const maxWaitMs =
      typeof parsed.maxWaitMs === 'number' &&
      Number.isFinite(parsed.maxWaitMs) &&
      parsed.maxWaitMs >= 0
        ? Math.floor(parsed.maxWaitMs)
        : undefined
    const requestedByPid =
      typeof parsed.requestedByPid === 'number' &&
      Number.isInteger(parsed.requestedByPid) &&
      parsed.requestedByPid > 0
        ? parsed.requestedByPid
        : undefined
    const acknowledgedAt =
      typeof parsed.acknowledgedAt === 'string' && parsed.acknowledgedAt.trim()
        ? parsed.acknowledgedAt.trim()
        : undefined
    const activeProjectIds = Array.isArray(parsed.activeProjectIds)
      ? parsed.activeProjectIds.filter(
          (id): id is string => typeof id === 'string' && id.trim().length > 0,
        )
      : undefined

    return {
      version: 1,
      targetPid,
      requestedAt,
      requestedAtMs,
      ...(reason ? { reason } : {}),
      ...(maxWaitMs !== undefined ? { maxWaitMs } : {}),
      ...(requestedByPid !== undefined ? { requestedByPid } : {}),
      ...(acknowledgedAt ? { acknowledgedAt } : {}),
      ...(activeProjectIds ? { activeProjectIds } : {}),
      markerPath,
    }
  } catch {
    return null
  }
}

export async function writeDrainMarker(
  workDir: string,
  options: WriteDrainMarkerOptions = {},
): Promise<string> {
  const targetPid = options.targetPid ?? 'all'
  const targetPath =
    targetPid === 'all'
      ? getGlobalDrainMarkerPath(workDir)
      : getDrainMarkerPath(workDir, targetPid)

  await mkdir(workDir, { recursive: true })
  const requestedAtMs =
    typeof options.requestedAtMs === 'number' && Number.isFinite(options.requestedAtMs)
      ? Math.floor(options.requestedAtMs)
      : Date.now()

  const payload: Omit<DrainMarker, 'markerPath'> = {
    version: 1,
    targetPid,
    requestedAt: new Date(requestedAtMs).toISOString(),
    requestedAtMs,
    ...(options.reason?.trim() ? { reason: options.reason.trim() } : {}),
    ...(typeof options.maxWaitMs === 'number' &&
    Number.isFinite(options.maxWaitMs) &&
    options.maxWaitMs >= 0
      ? { maxWaitMs: Math.floor(options.maxWaitMs) }
      : {}),
    requestedByPid: process.pid,
    ...(options.acknowledgedAt ? { acknowledgedAt: options.acknowledgedAt } : {}),
    ...(options.activeProjectIds ? { activeProjectIds: [...options.activeProjectIds] } : {}),
  }

  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}`
  await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  await renameWithRetry(tmpPath, targetPath)
  return targetPath
}

export async function readMatchingDrainMarker(
  workDir: string,
  pid: number,
  startedAtMs: number,
): Promise<DrainMarker | null> {
  // 1. Direct per-PID marker (`watch-drain.<pid>.json`) always matches this PID
  if (Number.isInteger(pid) && pid > 0) {
    const perPidPath = getDrainMarkerPath(workDir, pid)
    try {
      const raw = await readFile(perPidPath, 'utf8')
      const marker = parseDrainMarkerContent(raw, perPidPath, pid)
      if (marker && (marker.targetPid === pid || marker.targetPid === 'all')) {
        return marker
      }
    } catch {
      // No per-PID JSON marker present
    }

    // 1b. Dotfile per-PID alias (`.ar-watch-drain.<pid>`) — accepts JSON or empty touch file
    const dotPath = getDotDrainMarkerPath(workDir, pid)
    try {
      const raw = await readFile(dotPath, 'utf8')
      const parsed = raw.trim() ? parseDrainMarkerContent(raw, dotPath, pid) : null
      if (parsed && (parsed.targetPid === pid || parsed.targetPid === 'all')) {
        return parsed
      }
      const st = await stat(dotPath)
      const mtimeMs = Math.floor(st.mtimeMs)
      return {
        version: 1,
        targetPid: pid,
        requestedAt: new Date(mtimeMs).toISOString(),
        requestedAtMs: mtimeMs,
        reason: 'dot_drain_marker',
        markerPath: dotPath,
      }
    } catch {
      // No dotfile per-PID marker present
    }
  }

  // 2. Global marker (`watch-drain.json`):
  //    - Matches if `targetPid === pid`
  //    - Or if `targetPid === 'all'` AND `requestedAtMs > startedAtMs`
  //      (strictly greater so a NEW overlapping Watch started right after the marker was written
  //      NEVER mistakenly drains itself!)
  const globalPath = getGlobalDrainMarkerPath(workDir)
  try {
    const raw = await readFile(globalPath, 'utf8')
    const marker = parseDrainMarkerContent(raw, globalPath)
    if (!marker) return null
    if (marker.targetPid === pid) {
      return marker
    }
    if (marker.targetPid === 'all' && marker.requestedAtMs > startedAtMs) {
      return marker
    }
  } catch {
    // No global marker present
  }

  return null
}

/**
 * Remove a per-PID drain marker (`watch-drain.<pid>.json`) after drain completes.
 * Leaves global `watch-drain.json` untouched so any other pre-existing Watch instances can observe it,
 * while newer Watch instances ignore it via the `requestedAtMs > startedAtMs` timestamp guard.
 */
export async function clearDrainMarker(markerPath: string): Promise<void> {
  if (!markerPath || !isPerPidDrainMarkerPath(markerPath)) {
    return
  }
  await rm(markerPath, { force: true }).catch(() => {})
}

/**
 * Clean up stale own per-PID drain markers (`watch-drain.<pid>.json` and `.ar-watch-drain.<pid>`)
 * left behind by a previously crashed process whose PID was recycled by the OS (notably Windows).
 * Only removes markers strictly older than `startedAtMs - graceMs` so fresh intentional triggers
 * created right around startup are preserved.
 */
export async function cleanupStaleOwnDrainMarkers(
  workDir: string,
  pid: number,
  startedAtMs: number,
  graceMs = DEFAULT_STARTUP_MARKER_GRACE_MS,
): Promise<string[]> {
  if (!Number.isInteger(pid) || pid <= 0) return []
  const cutoffMs = startedAtMs - Math.max(0, graceMs)
  const candidates = [getDrainMarkerPath(workDir, pid), getDotDrainMarkerPath(workDir, pid)]
  const removed: string[] = []

  for (const markerPath of candidates) {
    try {
      const st = await stat(markerPath)
      let requestedAtMs = Math.floor(st.mtimeMs)
      try {
        const raw = await readFile(markerPath, 'utf8')
        const parsed = parseDrainMarkerContent(raw, markerPath, pid)
        if (parsed && parsed.requestedAtMs > 0) {
          requestedAtMs = parsed.requestedAtMs
        }
      } catch {
        // Fallback to stat.mtimeMs
      }
      if (requestedAtMs < cutoffMs) {
        await rm(markerPath, { force: true })
        removed.push(markerPath)
      }
    } catch {
      // File does not exist
    }
  }

  return removed
}

export interface PromoteGatePayload {
  version: 1
  targetPid?: number
  promotedAt: string
}

/**
 * Atomically write a standby-to-active promotion gate file (`watch-promote.<nonce>.json`)
 * after Blue has acknowledged drain so standby Green immediately enters active intake.
 */
export async function writePromoteGate(
  gatePath: string,
  targetPid?: number,
): Promise<string> {
  await mkdir(path.dirname(gatePath), { recursive: true })
  const payload: PromoteGatePayload = {
    version: 1,
    ...(typeof targetPid === 'number' && Number.isInteger(targetPid) && targetPid > 0
      ? { targetPid }
      : {}),
    promotedAt: new Date().toISOString(),
  }
  const tmpPath = `${gatePath}.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}`
  await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  await renameWithRetry(tmpPath, gatePath)
  return gatePath
}

/**
 * Attempt to consume a standby promotion gate file. Returns `true` and deletes the gate file
 * when present and targeting `expectedPid` (or unrestricted); returns `false` otherwise.
 */
export async function consumePromoteGate(
  gatePath: string,
  expectedPid?: number,
): Promise<boolean> {
  let raw: string
  try {
    raw = await readFile(gatePath, 'utf8')
  } catch {
    return false
  }
  const trimmed = raw.trim()
  if (!trimmed) return false
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
    if (
      typeof parsed.targetPid === 'number' &&
      Number.isInteger(parsed.targetPid) &&
      parsed.targetPid > 0 &&
      expectedPid !== undefined &&
      parsed.targetPid !== expectedPid
    ) {
      return false
    }
  } catch {
    return false
  }

  await rm(gatePath, { force: true }).catch(() => {})
  return true
}

/**
 * Check whether another alive Watch daemon currently owns `<workDir>/watch.pid.json`.
 * Used by a draining Blue Watch to avoid sending a terminal `status: 'offline'` heartbeat
 * that would clobber the promoted Green Watch's live `bridge_executors` row.
 */
export async function hasOtherLiveWatchOwner(
  workDir: string,
  selfPid: number,
  isAliveFn: (pid: number) => boolean = isProcessAlive,
): Promise<boolean> {
  const pidFilePath = path.join(workDir, 'watch.pid.json')
  try {
    const raw = await readFile(pidFilePath, 'utf8')
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (
      typeof parsed.nodePid === 'number' &&
      Number.isInteger(parsed.nodePid) &&
      parsed.nodePid > 0 &&
      parsed.nodePid !== selfPid
    ) {
      return isAliveFn(parsed.nodePid)
    }
  } catch {
    // No pid file or unreadable
  }
  return false
}

/**
 * Discover project IDs actively being finished by OTHER alive draining Watch processes sharing
 * the same `workDir`, so a newly started overlapping Watch leaves those in-flight projects alone
 * while immediately serving all other projects with zero downtime.
 */
export async function listActiveDrainingProjects(
  workDir: string,
  currentPid: number,
  isAliveFn: (pid: number) => boolean = isProcessAlive,
  nowMs: number = Date.now(),
): Promise<Set<string>> {
  const active = new Set<string>()
  let entries: string[]
  try {
    entries = await readdir(workDir)
  } catch {
    return active
  }

  for (const name of entries) {
    const match = PER_PID_DRAIN_MARKER_REGEX.exec(name)
    if (!match) continue
    const otherPid = Number.parseInt(match[1] ?? '', 10)
    if (!Number.isInteger(otherPid) || otherPid <= 0 || otherPid === currentPid) continue
    if (!isAliveFn(otherPid)) continue

    const markerPath = path.join(workDir, name)
    try {
      const raw = await readFile(markerPath, 'utf8')
      const marker = parseDrainMarkerContent(raw, markerPath, otherPid)
      if (!marker?.activeProjectIds) continue
      const effectiveMaxWaitMs = marker.maxWaitMs ?? DEFAULT_DRAIN_MAX_WAIT_MS
      if (
        marker.requestedAtMs > 0 &&
        nowMs > marker.requestedAtMs + effectiveMaxWaitMs + DEFAULT_STALE_DRAIN_TTL_BUFFER_MS
      ) {
        continue
      }
      for (const projectId of marker.activeProjectIds) {
        active.add(projectId)
      }
    } catch {
      // Ignore transient read race while the draining daemon updates or removes its marker
    }
  }

  return active
}
