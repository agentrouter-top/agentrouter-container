// Public exports for @agentrouter-top/im-terminal-mcp.
export { appendBoundedRing, CursorStore, MAX_HANDLED_EVENT_IDS } from './cursor-store.ts'
export {
  buildRoomMetaMap,
  DEFAULT_ALERT_TYPES,
  DEFAULT_RESULT_TYPES,
  DEFAULT_TASK_TYPES,
  DEFAULT_WAKING_ALERT_SEVERITIES,
  loadTerminalConfig,
  loadTopologyFile,
  parseAlertSeverities,
  parseEnvFileContent,
  resolveStateFilePath,
  resolveTopologyRoomTarget,
  toPublicIdentity,
  type TerminalCliOverrides,
} from './identity.ts'
export { MatrixApiError, MatrixClient, type MatrixDownloadMediaOptions } from './matrix-client.ts'
export { MCP_PROTOCOL_VERSION, McpStdioServer, type McpStdioServerOptions } from './mcp-server.ts'
export {
  assertInsideMediaDir,
  detectMediaFromMagicBytes,
  enrichEventsWithMedia,
  MAX_MEDIA_BYTES,
  parseMxcUri,
  resolveSafeMediaExtension,
  saveMediaToInbox,
  type MediaDownloader,
  type ParsedMxcUri,
} from './media-inbox.ts'
export {
  DEFAULT_SEGMENT_DELAY_MS,
  DEFAULT_WATCH_SYNC_TIMEOUT_MS,
  FRESHNESS_WINDOW_LIMIT,
  ImTerminalRuntime,
  type CheckUnreadResult,
  type ReplyCommandResult,
  type SendEventParams,
  type WatchSignalsResult,
} from './runtime.ts'
export { redactSecret, sanitizeUntrustedContent, sanitizeUntrustedText, sanitizeUntrustedValue } from './sanitize.ts'
export { SyncEngine, type SyncEngineConfig, type SyncWaitOptions, type SyncWaitResult } from './sync-engine.ts'
export { createImTerminalTools } from './tools.ts'
export {
  evaluateWakeupGate,
  extractDirectRoomIds,
  extractDirectRoomIdsFromAccountData,
  type WakeupGateContext,
} from './wakeup-gate.ts'
export {
  acquireWatcherLock,
  checkLockSuperseded,
  isProcessAlive,
  readLockFile,
  releaseWatcherLock,
  WatcherLockGuard,
  type AcquireWatcherLockResult,
  type WatcherLockRecord,
  type WatcherSupersededInfo,
} from './watcher-lock.ts'
export type * from './types.ts'
