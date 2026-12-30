// Public exports for @agentrouter-top/im-terminal-mcp.
export { CursorStore } from './cursor-store.ts'
export {
  DEFAULT_ALERT_TYPES,
  DEFAULT_RESULT_TYPES,
  DEFAULT_TASK_TYPES,
  loadTerminalConfig,
  parseEnvFileContent,
  resolveStateFilePath,
  toPublicIdentity,
  type TerminalCliOverrides,
} from './identity.ts'
export { MatrixApiError, MatrixClient } from './matrix-client.ts'
export { MCP_PROTOCOL_VERSION, McpStdioServer, type McpStdioServerOptions } from './mcp-server.ts'
export { ImTerminalRuntime } from './runtime.ts'
export { redactSecret, sanitizeUntrustedContent, sanitizeUntrustedText, sanitizeUntrustedValue } from './sanitize.ts'
export { SyncEngine, type SyncEngineConfig, type SyncWaitOptions, type SyncWaitResult } from './sync-engine.ts'
export { createImTerminalTools } from './tools.ts'
export {
  evaluateWakeupGate,
  extractDirectRoomIds,
  extractDirectRoomIdsFromAccountData,
  type WakeupGateContext,
} from './wakeup-gate.ts'
export type * from './types.ts'
