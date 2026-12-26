// Cross-platform atomic drain signaling for Zero-Drop Drain-then-Swap Watch rolling upgrades.
// Uses per-PID (`watch-drain.<pid>.json`) or global (`watch-drain.json`) marker files in AR_WORK_DIR
// so Windows and POSIX hosts can drain an old Watch daemon cleanly without SIGTERM-killing active turns.
import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { renameWithRetry } from './state.ts'

export const DEFAULT_DRAIN_MAX_WAIT_MS = 15 * 60_000
export const DRAIN_POLL_INTERVAL_MS = 500
export const GLOBAL_DRAIN_MARKER_FILENAME = 'watch-drain.json'
const PER_PID_DRAIN_MARKER_REGEX = /^watch-drain\.(\d+)\.json$/i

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

export function getGlobalDrainMarkerPath(workDir: string): string {
  return path.join(workDir, GLOBAL_DRAIN_MARKER_FILENAME)
}

export function isPerPidDrainMarkerPath(markerPath: string): boolean {
  return PER_PID_DRAIN_MARKER_REGEX.test(path.basename(markerPath))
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
      // No per-PID marker present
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
 * Discover project IDs actively being finished by OTHER alive draining Watch processes sharing
 * the same `workDir`, so a newly started overlapping Watch leaves those in-flight projects alone
 * while immediately serving all other projects with zero downtime.
 */
export async function listActiveDrainingProjects(
  workDir: string,
  currentPid: number,
  isAliveFn: (pid: number) => boolean = isProcessAlive,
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
      for (const projectId of marker.activeProjectIds) {
        active.add(projectId)
      }
    } catch {
      // Ignore transient read race while the draining daemon updates or removes its marker
    }
  }

  return active
}
