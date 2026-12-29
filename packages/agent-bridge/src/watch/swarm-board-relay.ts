// Public facade barrel for Antigravity Native Swarm Board Relay,
// Teamwork Subagent Milestone Emitter, and Live Turn Activity Relay.
// Implementations live in cohesive single-responsibility modules under `./swarm-relay/`.

export {
  extractFileHintsFromToolOutput,
  extractSafeCustomerBasename,
  mapCliActionToAgentEvent,
  mapCliThoughtToAgentEvent,
  sanitizeCliTelemetryField,
  sanitizeCliThoughtText,
  translateToolCallToCliAction,
  type SanitizedCliThought,
  type TranslatedCliAction,
} from './cli-stream-telemetry.ts'

export {
  BackgroundTasksTracker,
  ProcessLifecycleReducer,
  buildSwarmBoardLivePayload,
  extractSubagentActionHintsFromOutput,
  formatHonestModelDisplayName,
  mapBackgroundTasksToAgentEvent,
  mapBackgroundTasksToStudioStatus,
  mapProcessEventToAgentEvent,
  mapSwarmLivePostToAgentEvent,
  mapSwarmLiveSnapshotToAgentEvent,
  mapToolCallToShortActionVerb,
  normalizeCliToolName,
  resolveProcessEventKind,
  resolveRuntimePrimitive,
  sanitizeHonestTaskName,
  translateToolCallToProcessLifecycle,
  unwrapMcpToolCall,
} from './live-process-telemetry.ts'

export {
  TurnTraceCompactor,
  classifyTurnTraceKind,
  compactTurnTraceRows,
  computeTurnTraceStats,
  isSuppressedTraceTool,
  mapTurnTraceToAgentEvent,
  sanitizeSingleLineThoughtExcerpt,
  serializeTurnTracePayload,
  type TurnTraceDisplayRow,
  type TurnTraceRowKind,
  type TurnTraceRowStatus,
  type TurnTraceSourceEntry,
  type TurnTraceStats,
  type TurnTraceWirePayload,
} from './turn-trace-compactor.ts'

export type {
  EmitTeamworkSubagentMilestonesOptions,
  LiveTurnActivityRelayOptions,
  SwarmBoardPost,
  SwarmBoardPostTag,
  SwarmBoardRelayEvent,
  SwarmBoardRelayOptions,
  SwarmBoardRelayPollResult,
  SwarmBoardRelayStats,
  SwarmBoardSnapshot,
  SwarmBoardTeamEventSink,
  SwarmRosterMember,
  SwarmRosterMemberState,
  SwarmThreadProgress,
  ToolActivityStep,
} from './swarm-relay/types.ts'

export {
  classifySwarmPostTag,
  extractSwarmMentions,
  formatSwarmAgentLabel,
  isPureEnglishInternalText,
  normalizeHarshInternalRoleLabel,
  truncateAtCleanBoundary,
  getAgySwarmDir,
  sanitizeSwarmPostText,
} from './swarm-relay/post-sanitizer.ts'

export {
  mapSwarmPostToAgentEvent,
  mapSwarmSnapshotToStudioStatus,
  parseSwarmRoster,
  parseSwarmThreads,
} from './swarm-relay/board-parser.ts'

export { SwarmBoardRelay } from './swarm-relay/board-relay.ts'

export {
  emitTeamworkSubagentMilestones,
  translateToolCallToCustomerLabel,
} from './swarm-relay/teamwork-milestones.ts'

export { LiveTurnActivityRelay } from './swarm-relay/live-turn-relay.ts'
