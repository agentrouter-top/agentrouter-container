// `agentrouter-bridge watch --drain` executor: writes drain marker and optionally waits for daemon exit.
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { isProcessAlive, sleep, writeDrainMarker } from '../watch.ts'
import type { WatchDrainCliConfig, WatchDrainCliResult } from './parse-shared.ts'

export async function executeWatchDrainCli(
  config: WatchDrainCliConfig,
  options: { isAliveFn?: (pid: number) => boolean; pollIntervalMs?: number } = {},
): Promise<WatchDrainCliResult> {
  const startedAt = Date.now()
  let targetPid: number | 'all' | undefined = config.pid

  if (targetPid === undefined) {
    const pidFilePath = path.join(config.workDir, 'watch.pid.json')
    try {
      const raw = await readFile(pidFilePath, 'utf8')
      const parsed = JSON.parse(raw) as Record<string, unknown>
      if (
        typeof parsed.nodePid === 'number' &&
        Number.isInteger(parsed.nodePid) &&
        parsed.nodePid > 0
      ) {
        targetPid = parsed.nodePid
      }
    } catch {
      // handled below
    }
    if (targetPid === undefined) {
      throw new Error(
        `Cannot resolve target Watch PID: pass --pid <pid> or ensure ${pidFilePath} contains a valid nodePid.`,
      )
    }
  }

  const markerPath = await writeDrainMarker(config.workDir, {
    targetPid,
    reason: config.reason ?? 'cli_drain',
    maxWaitMs: config.maxWaitMs ?? config.timeoutMs,
  })

  if (!config.wait || targetPid === 'all') {
    return {
      drained: false,
      signaled: true,
      targetPid,
      markerPath,
      elapsedMs: Math.max(0, Date.now() - startedAt),
    }
  }

  const checkAlive = options.isAliveFn ?? isProcessAlive
  const pollMs = Math.max(20, options.pollIntervalMs ?? 200)
  const deadlineMs = startedAt + Math.max(0, config.timeoutMs)

  while (true) {
    if (!checkAlive(targetPid)) {
      return {
        drained: true,
        signaled: true,
        targetPid,
        markerPath,
        elapsedMs: Math.max(0, Date.now() - startedAt),
      }
    }
    const remainingMs = deadlineMs - Date.now()
    if (remainingMs <= 0) {
      return {
        drained: false,
        signaled: true,
        timedOut: true,
        targetPid,
        markerPath,
        elapsedMs: Math.max(0, Date.now() - startedAt),
      }
    }
    await sleep(Math.min(pollMs, remainingMs))
  }
}
