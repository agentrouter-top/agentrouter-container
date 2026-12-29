// Throttled progress dispatcher coalescing high-frequency progress frames while
// immediately emitting phase transitions and completion frames, with leak-free cancel().

import { DEFAULT_PROGRESS_THROTTLE_MS } from './constants.js'

export function createThrottledProgressEmitter(
  callback,
  { intervalMs = DEFAULT_PROGRESS_THROTTLE_MS, nowFn = () => Date.now() } = {},
) {
  if (typeof callback !== 'function') {
    return { emit() {}, flush() {}, cancel() {} }
  }
  const safeInterval = Math.max(0, Number(intervalMs) || 0)
  let lastEmitAt = 0
  let lastPhase = null
  let pendingArgs = null
  let timer = null
  let cancelled = false

  const invoke = (args) => {
    if (cancelled) return
    lastEmitAt = nowFn()
    lastPhase = args[0]?.phase ?? null
    pendingArgs = null
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    callback(...args)
  }

  return {
    emit(...args) {
      if (cancelled) return
      const progress = args[0]
      const phase = progress?.phase ?? null
      const isComplete =
        progress &&
        Number(progress.total) > 0 &&
        Number(progress.completed) >= Number(progress.total)
      const now = nowFn()
      const phaseChanged = lastPhase !== null && phase !== lastPhase

      if (
        safeInterval === 0 ||
        lastEmitAt === 0 ||
        phaseChanged ||
        isComplete ||
        now - lastEmitAt >= safeInterval
      ) {
        invoke(args)
        return
      }

      pendingArgs = args
      if (!timer) {
        const waitMs = Math.max(1, safeInterval - (now - lastEmitAt))
        timer = setTimeout(() => {
          timer = null
          if (!cancelled && pendingArgs) {
            invoke(pendingArgs)
          }
        }, waitMs)
      }
    },
    flush() {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      if (!cancelled && pendingArgs) {
        invoke(pendingArgs)
      }
    },
    cancel() {
      cancelled = true
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      pendingArgs = null
    },
  }
}
