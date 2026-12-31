// Shared mutable client state singleton & domain constants for Warm Service Studio (Website 2).

export const state = {
  definition: null,
  me: null,
  credits: null,
  billing: null,
  billingModalTab: 'wallet', // 'wallet' | 'team' | 'pricing'
  billingHighlightPlanId: null,
  billingUnlockContext: null,
  selectedOrgId: null,
  orgUsage: null,
  projects: [],
  projectQuota: null, // { activeCount, archivedCount, maxActiveProjects, exempt }
  operatorProjects: [],
  projectDrawerTab: 'mine', // 'mine' | 'inbox'
  projectDrawerSearch: '',
  projectDrawerStatusFilter: 'all', // 'all' | 'active' | 'delivered' | 'completed'
  vaultProfiles: [],
  vaultItems: [],
  selectedVaultProfileId: '',
  // Separation of persistent Chief Agent chat thread vs right-hand Canvas preview project:
  // activeProjectId stays synced with chatProjectId for legacy chat/composer/SSE callers.
  chatProjectId: null,
  chatProject: null,
  previewProjectId: null,
  previewProject: null,
  previewFiles: [],
  previewFolders: [],
  previewExternalRefs: [],
  previewTrashCount: 0,
  previewArtifacts: [],
  previewArtifactCounts: null,
  previewArtifactConfig: null,
  artifactFreshDot: false,
  a3PopoverOpen: false,
  previewAnnotations: [],
  previewMasterDoc: null,
  previewShowArchived: false,
  previewUpdatedProjectIds: {}, // { [projectId]: timestampMs }
  previewLimitError: null, // { activeCount, archivedCount, maxActiveProjects, message } | null
  activeProjectId: null,
  projectSwitchingId: null,
  activeProject: null,
  activeFiles: [],
  sharedSpaces: { studioFiles: [], customerFiles: [] },
  studioDrawerTab: 'project', // 'project' | 'shared'
  spaceActiveFolder: 'all', // 'all' | 'deliverables' | 'inputs' | 'working' | 'shared_customer' | 'shared_studio'
  spaceSidebarCollapsed: false,
  uploadingFiles: [], // [{ localId, name, bytes, status: 'uploading' | 'done' | 'error', area, errorMessage }]
  events: [],
  annotations: [],
  lastSeq: 0,
  hasOlderEvents: false,
  oldestLoadedSeq: null,
  closeSse: null,
  sseStatus: 'idle', // 'idle' | 'connecting' | 'connected' | 'reconnecting'
  sseCatchingUp: false,
  composerPendingFiles: [],
  stagedFilesByProject: {}, // { [projectId]: Array<{ id, filename, bytes, area }> }
  dismissedStagedAnnotationIdsByProject: {}, // { [projectId]: string[] }
  stagedPreviewOpen: false,
  failedMessages: [], // [{ localId, projectId, body, format, attachments, quote, idempotencyKey, errorMessage, retrying, isVoice }]
  activeQuote: null, // { fileId, filename, sectionTitle, selectedText, spaceScope, previewProjectId?, previewProjectTitle?, moduleId? }
  canvasOpen: false,
  activeCanvasFileId: null,
  canvasActivities: [],
  composerMode: 'text', // 'text' | 'voice'
  collaborationMode: 'teamwork', // 'teamwork' | 'swarm'
  awaitingFrontdesk: false,
  coordinatorReceiptState: null, // { stage, summary, specialistCount, waveId, replyToSeq, startedAt, updatedAt }
  liveOpsExpanded: false,
  studioStatus: null,
  usageSummary: null,
  welcomeCategory: 'all',
  launchingTemplateId: null,
  layer: 'storefront', // 'storefront' | 'workroom'
  viewMode: 'welcome', // 'welcome' | 'workroom' | 'quick-upload' | 'oidc-gate'
  toastTimer: null,

  // ---- XuZhang V5 Shared Foundation State (additive, zero breakage to existing keys) ----
  // Dual-space navigation state
  activeSpace: 'repo', // 'repo' | 'personal'
  personalSpaceFiles: [],
  personalSpaceGroups: [],
  personalSpaceLooseFiles: [],
  personalSpaceTotalBytes: 0,
  personalSpaceUploadErrors: [],
  railCollapsed: false,
  railSearchQuery: '',
  treeSelectedIds: new Set(),
  treeSelectionAnchorId: null,
  treeEditingNodeKey: null,

  // Left 60% canvas & preview state
  activeLeftTab: 'brief', // 'brief' | 'doc' | 'swarm' | 'file' | 'versions' | 'delivery'
  activeReadme: null,
  a4ZoomMode: 'fit', // 'fit' | 'manual' | '100'
  a4ZoomScale: 1.0,
  marginNotesVisible: true,
  activePreviewFile: null,
  activeVersionDiff: null,
  lastCanvasFocus: null,

  // Right 40% persistent single-conversation stream & dock state
  s2dProcessRowsById: {},
  s2dProcessRowOrder: [],
  s2dTurnTracesById: {},
  queuedMessages: [],
  inlineRatingState: 'hidden', // 'hidden' | 'ask' | 'followup' | 'thanks'
  inlineRatingScore: null, // 1 | 2 | 3 | 4 | 5 | null
  inlineRatingTrigger: null, // 'milestone_idle' | 'delivery_closeout' | 'manual' | null
  sseConnectionState: 'connected', // 'connected' | 'reconnecting' | 'offline'
  sseReconnectAttempt: 0,
  sseReconnectNextRetryAt: null,
  sseRecoveredAt: null,
  runtimeBuildHash: null,
  availableUpdateBuildHash: null,
  backgroundTasks: [], // Array<{ taskId, primitive: 'swarm'|'teamwork'|'agent'|'cron', name, model, actionVerb, state, startedAt, updatedAt, clickable, swarm? }>
  swarmBoardState: null,
  crossProjectNotifications: [],
  pendingDecisions: null, // null before fetch (fallback-derived from open cards in state.events), or Array<{ cardId, projectId, projectTitle, cardType, title, summary, seq, createdAt }>
}

export const NON_CHAT_EVENT_KINDS = new Set([
  'coordinator_receipt',
  'team_activity',
  'tool_activity',
  'cli_thought',
  'cli_action',
  'process_event',
  'canvas_focus',
  'background_tasks',
  'swarm_board_snapshot',
  'swarm_board_post',
  'agent_handoff',
  'agent_challenge',
  'canvas_activity',
  'file_updated',
  'subagent_tree',
])

export const V5_QUEUED_MESSAGES_STORAGE_KEY = 'xuzhang_v5_queued_messages_v1'
export const V5_VALID_SPACES = new Set(['repo', 'personal'])
export const V5_VALID_LEFT_TABS = new Set(['brief', 'doc', 'swarm', 'file', 'versions', 'delivery'])
export const V5_VALID_RATING_STATES = new Set(['hidden', 'ask', 'followup', 'thanks'])
export const V5_VALID_SSE_STATES = new Set(['connected', 'reconnecting', 'offline'])
export const V5_VALID_PRIMITIVES = new Set(['swarm', 'teamwork', 'agent', 'cron'])
export const V5_VALID_PROCESS_KINDS = new Set([
  'thought',
  'read',
  'command',
  'search',
  'write',
  'tool',
  'spawn',
  'message_subagent',
  'wait_subagent',
  'canvas_focus',
  'feedback',
  'cron',
])
export const V5_VALID_PROCESS_STATUSES = new Set(['running', 'done', 'waiting', 'failed'])

export const A4_WIDTH_PX = 794
export const A4_HEIGHT_PX = 1123
export const A4_MIN_SCALE = 0.45
export const A4_MAX_SCALE = 1.25
export const A4_ZOOM_STEP = 0.1
export const A4_MARGIN_COL_WIDTH = 146
export const A4_ROW_GAP = 14
export const A4_DESK_PAD_X = 28
