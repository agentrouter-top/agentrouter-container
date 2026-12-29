// Thin compatibility barrel re-exporting all 17 CLI activity & V5 S2-D process stream helpers.

export {
  defaultV5ProcessVerb,
  formatCliDuration,
  formatEffortStatsSummary,
  formatProcessDuration,
  formatProcessTimerTenths,
  formatSettledTurnCompactSummary,
  INTERNAL_TELEMETRY_TASK_TYPES,
  normalizeTurnTraceStats,
  sanitizeActivityText,
  V5_PROCESS_KINDS,
  V5_PROCESS_STATUSES,
} from './cli-activity/sanitize-and-format.js'

export {
  createCliDisclosure,
  decodeCliActivity,
  groupCliActivity,
} from './cli-activity/legacy-disclosure.js'

export {
  decodeV5ProcessEvent,
  decodeV5TurnTraceEvent,
} from './cli-activity/v5-process-decode.js'

export {
  createS2dProcessRow,
  patchS2dProcessRow,
} from './cli-activity/v5-process-row.js'
