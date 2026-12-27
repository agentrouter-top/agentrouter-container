// Clean `IngestConnector` Plugin Interface & Decoupled Mesh Event Emission Contract.
// Supports:
// - PR-M1: `url_ingest` ('pull' / 'on_demand')
// - PR-M2: `wechat_ilink` ('long_poll')
// - PR-M3: `meeting_asr` ('session_upload')
// - Future: `wecom_app`, `email_drop`, `webhook` ('webhook')
import type {
  ExternalEndpointKind,
  ExternalEndpointStatus,
  ExternalIngestContentKind,
  ExternalIngestTargetKind,
  ExternalIngestWakeupPolicy,
} from '../../../../../packages/container-protocol/src/external-ingest.ts'

export type IngestConnectorMode =
  | 'long_poll'
  | 'webhook'
  | 'pull'
  | 'session_upload'
  | 'on_demand'
  | 'virtual'

/**
 * Internal database-backed endpoint record (contains `encryptedCredentialsJson` & `cursorState`).
 * Strictly server-internal — NEVER serialize directly into HTTP responses!
 */
export interface ExternalEndpointRecord {
  id: string
  ownerSubject: string
  kind: ExternalEndpointKind
  displayName: string
  status: ExternalEndpointStatus
  encryptedCredentialsJson: string | null
  config: Record<string, unknown>
  defaultTargetUri: string | null
  defaultProjectId: string | null
  wakeupPolicy: ExternalIngestWakeupPolicy
  debounceWindowMs: number
  leaseOwner: string | null
  leaseExpiresAt: string | null
  leaseFencingToken: number
  cursorState: Record<string, unknown>
  lastHeartbeatAt: string | null
  lastErrorCode: string | null
  lastErrorAt: string | null
  createdAt: string
  updatedAt: string
}

export interface ActiveLeaseHandle {
  endpointId: string
  leaseOwner: string
  fencingToken: number
  expiresAt: string
  signal: AbortSignal
}

export interface NormalizedIngestItem {
  endpointId: string
  ownerSubject: string
  externalMsgId: string
  contentKind: ExternalIngestContentKind
  filename: string
  mimeType: string
  data: Uint8Array
  explicitProjectId?: string | null
  /** Optional raw inbound text used strictly for deterministic `#项目名` routing prefix matching. */
  routingText?: string
  /** Strictly non-secret metadata (e.g. sourceUrl, extractionStatus). Never store tokens here! */
  rawMeta?: Record<string, unknown>
  /** When true (e.g. interactive `url_ingest`), flushes the batch synchronously instead of waiting for debounce. */
  flushImmediately?: boolean
  /** Optional per-item wakeup policy override (never escalated to `'urgent'`). */
  wakeupPolicyOverride?: 'passive_index' | 'when_idle'
  /** Optional SHA-256 deduplication lookback window in hours for archived items on same endpoint+target. */
  dedupeWithinHours?: number
}

export interface EnqueueExternalItemResult {
  deduplicated: boolean
  dedupeReason?: 'external_msg_id' | 'sha256'
  endpointId: string
  batchId: string
  itemId: string
  targetKind: ExternalIngestTargetKind
  targetProjectId: string | null
  flushed: boolean
  archivedFileId: string | null
  archivedPath: string | null
  meshSignalId: string | null
  directoryIndexSignature: string | null
  sha256: string
  bytes: number
}

export interface PollerRunContext {
  endpoint: ExternalEndpointRecord
  credentials: Record<string, unknown> | null
  lease: ActiveLeaseHandle
  signal: AbortSignal
  enqueueItem: (item: NormalizedIngestItem) => Promise<EnqueueExternalItemResult>
  updateCursorState: (cursorState: Record<string, unknown>) => Promise<void>
  updateCredentials: (credentials: Record<string, unknown>) => Promise<void>
  markReauthRequired: (errorCode: string) => Promise<void>
}

export interface BatchReceiptContext {
  endpoint: ExternalEndpointRecord
  credentials: Record<string, unknown> | null
  batchId: string
  targetKind: ExternalIngestTargetKind
  targetProjectId: string | null
  targetProjectTitle: string | null
  itemCount: number
  kindCounts: Partial<Record<ExternalIngestContentKind, number>>
  archivedPaths: string[]
}

export interface IngestConnector {
  readonly kind: ExternalEndpointKind
  readonly mode: IngestConnectorMode
  /** Optional long-poll loop invoked strictly while the pod holds the DB lease for `endpoint.id`. */
  runPoller?(ctx: PollerRunContext): Promise<void>
  /** Optional best-effort remote presence cleanup on graceful lease release / pause / unbind. */
  onLeaseRelease?(
    endpoint: ExternalEndpointRecord,
    credentials: Record<string, unknown> | null,
  ): Promise<void>
  /** Optional concise 1-line receipt sent after a debounced batch finishes archival. */
  sendBatchReceipt?(ctx: BatchReceiptContext): Promise<{ sent: boolean; errorCode?: string }>
  /** Optional best-effort non-blocking typing indicator fired when waking an Agent to reply. */
  sendTypingIndicator?(ctx: {
    endpoint: ExternalEndpointRecord
    credentials: Record<string, unknown> | null
    status?: 1 | 2
  }): Promise<void>
}

// ---- Decoupled AgentEvents Mesh Emission Callback --------------------------------------------------------

export interface ExternalIngestMeshAttachment {
  kind: 'sandbox_file' | 'space_file'
  fileId: string
  projectId?: string
  relPath: string
  filename: string
  mimeType: string
  bytes: number
  sha256: string
}

/**
 * Zero-prose, aggregate-metadata-only mesh envelope emitted by External Ingest Substrate.
 * Strictly obeys SPEC.md Invariant E: ZERO raw webpage prose, ZERO WeChat message bodies,
 * ZERO external article titles, and ZERO unescaped raw filenames are placed in `title` / `summary`.
 */
export interface ExternalIngestMeshEventInput {
  fromUri: string
  toUri: string
  topic: 'external.ingest.batch' | 'external.endpoint.reauth_required'
  severity: 'info' | 'medium' | 'high'
  title: string
  summary: string
  payload: {
    batchId?: string
    endpointId: string
    sourceKind: ExternalEndpointKind
    targetKind?: ExternalIngestTargetKind
    targetProjectId?: string | null
    archivedFolder?: string
    itemCount?: number
    kindCounts?: Partial<Record<ExternalIngestContentKind, number>>
    routingFallbackReason?: string | null
    errorCode?: string | null
    replyEndpointId?: string | null
    replyChannelKind?: ExternalEndpointKind | null
    canReplyInWechat?: boolean
    routedToPersonalInbox?: boolean
    candidateProjects?: Array<{ projectId: string; title: string }>
    senderUri?: string | null
    conversationId?: string | null
  }
  attachments: ExternalIngestMeshAttachment[]
  wakeupPolicy: ExternalIngestWakeupPolicy
  allowUrgentWakeup?: boolean
  trustLevel: 'untrusted_external'
  ownerSubject: string
  targetProjectId: string | null
  senderUri?: string | null
  conversationId?: string | null
  idempotencyKey: string
}

export type EmitExternalMeshEventFn = (
  event: ExternalIngestMeshEventInput,
) => Promise<{ signalId: string | null; deduplicated?: boolean }>
