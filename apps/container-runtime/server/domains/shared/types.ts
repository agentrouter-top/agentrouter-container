import { createHash } from 'node:crypto'
import type { EventEmitter } from 'node:events'
import path from 'node:path'
import type { Pool, PoolClient } from 'pg'
import type {
  AnnotationPreset,
  ArtifactKind,
  ArtifactSseUpsertedPayload,
  BillingAccountType,
  BillingMemberRole,
  BillingMemberStatus,
  BillingMode,
  BillingSubscription,
  BridgeExternalRefFileDescriptor,
  CardResponseAction,
  ContainerDefinition,
  CreditAccount,
  CreditHold,
  CreditLedgerEntry,
  DelegationLevel,
  DeliveryReleaseMode,
  EventPayload,
  LaneQuotaAccountSnapshot,
  LaneQuotaPolicy,
  LaneQuotaPolicySource,
  MonthlyPlanDefinition,
  PlanCatalogEntry,
  PlanLaneQuotaPolicyPatch,
  Project,
  ProjectAnnotation,
  ProjectArtifactView,
  ProjectEvent,
  ProjectUsageSummary,
  RuntimeEntitlementsSummary,
  SandboxArea,
  SandboxFile,
  StarterTemplateSeed,
  StudioStatusSummary,
  UsageQuotaPolicy,
  WorkspaceAccess,
} from '@agentrouter-top/container-protocol'
import { SafeRelativePathSchema } from '@agentrouter-top/container-protocol'
import type {
  AiAccessGateMode,
  ApprovalCallbackConfig,
  ExecutionMode,
  SignalIntakeConfig,
} from '../../config.ts'
import { HttpError } from '../../errors.ts'
import type { SandboxStorage } from '../../storage.ts'
import type { BillingAuthority } from '../billing/billing-authority.ts'
import type { EntitlementsService } from '../billing/entitlements-service.ts'
import type { WalletActiveLeaseTotals } from '../billing/lane-quota-engine.ts'
import type { LaneQuotaPolicyOverride } from '../billing/lane-quota-policy.ts'
import type { WatchLeasesDomain } from '../handoff/watch-leases-repo.ts'

export interface CreditStatusResult {
  account: CreditAccount
  holds: CreditHold[]
  ledger: CreditLedgerEntry[]
}

export interface ProjectAccessContext {
  subject: string
  isOperator: boolean
  isGuest: boolean
  isExplicitOperator?: boolean
}

export interface ProjectAccessRow {
  id: string
  containerId: string
  subject: string
  billingAccountId: string | null
  title: string
  kind: import('@agentrouter-top/container-protocol').ProjectKind
  status: import('@agentrouter-top/container-protocol').ProjectStatus
  deliveryReleaseMode: DeliveryReleaseMode
  studioStatus: StudioStatusSummary | null
  intakeData: Record<string, unknown>
  lastEventSeq: number
  purgedAt: string | null
}

export const MANUAL_RELEASE_HIDDEN_EVENT_KINDS = new Set<string>([
  'team_activity',
  'agent_challenge',
  'agent_handoff',
  'canvas_activity',
  'subagent_tree',
  'coordinator_receipt',
  'turn_status',
])

export function shouldHideWorkingArea(
  project: Pick<Project, 'deliveryReleaseMode'>,
  expectedSubject?: string | ProjectAccessContext,
): boolean {
  if (project.deliveryReleaseMode !== 'manual_release') return false
  if (expectedSubject === undefined) return false
  if (typeof expectedSubject === 'object' && expectedSubject.isExplicitOperator) {
    return false
  }
  return true
}

export interface OperatorProjectSummary extends Project {
  customerDisplayName: string
  customerUsername: string | null
  inputsCount: number
  workingCount: number
  deliverablesCount: number
  fileCounts: {
    inputs: number
    working: number
    deliverables: number
  }
}

export interface SignalIntakeResponse {
  status: number
  body: Record<string, unknown>
}

export interface BillingAccountRow {
  id: string
  type: BillingAccountType
  name: string
  ownerSubject: string
  walletSubject: string
  storeAccountId?: string | null
  autoPlatformOverflow?: boolean
  laneQuotaOverride?: Record<string, unknown> | null
  createdAt: string
  updatedAt: string
}

export interface ProjectBillingOverlay {
  billingMode?: BillingMode
  payerType?: BillingAccountType
  payerAccountId?: string | null
  payerName?: string | null
  monthlyPassTokensTotal?: number | null
  monthlyPassTokensUsed?: number
  monthlyPassPlanLabel?: string | null
  memberMonthlyTokenLimit?: number | null
  memberMonthlyTokensUsed?: number
  availableBalanceCredits?: number
  allowWalletDraw?: boolean
  pools?: LaneQuotaAccountSnapshot['pools']
  autoReleaseSubjects?: ReadonlySet<string>
  laneQuotaOverride?: unknown
  laneQuotaPolicy?: LaneQuotaPolicy
  laneQuotaSource?: LaneQuotaPolicySource
  activeLeases?: WalletActiveLeaseTotals
  runtimeEntitlements?: RuntimeEntitlementsSummary | null
}

export interface ResolvedProjectBillingContext {
  account: BillingAccountRow
  walletSubject: string
  subscription: BillingSubscription | null
  matchedPlan: MonthlyPlanDefinition | null
  memberRole: BillingMemberRole
  memberStatus: BillingMemberStatus
  memberMonthlyTokenLimit: number | null
  memberMonthlyTokensUsed: number
  periodKey: string
}

export interface ExecutorPresenceInput {
  executorId: string
  activeRuns?: number
  maxConcurrent?: number
  status?: 'online' | 'draining' | 'offline'
  pid?: number
}

export interface SoftAffinityCheckResult {
  allowed: boolean
  preferredExecutorId: string | null
  retryAfterMs?: number
  reason?: string
}

/**
 * Typed hub shared across domain repositories composed by `ContainerStore`.
 * Keeps every domain module focused, independently testable, and free of circular class inheritance.
 */
export interface StoreDomainContext {
  readonly pool: Pool
  readonly storage: SandboxStorage
  readonly container: ContainerDefinition
  readonly autoGrantStarterCredits: boolean
  readonly aiAccessGateMode: AiAccessGateMode
  readonly executionMode: ExecutionMode
  readonly signalIntakeConfig: SignalIntakeConfig
  readonly approvalCallbackConfig: ApprovalCallbackConfig
  readonly delegationLevelOverride: DelegationLevel | null
  readonly deliveryReleaseMode: DeliveryReleaseMode
  readonly autoReleaseSubjects: ReadonlySet<string>
  readonly maxActiveProjectsPerAccount: number
  readonly operatorSubjects: readonly string[]
  readonly executorAffinityGraceMs: number
  readonly executorOnlineTtlMs: number
  readonly strictLeaseFencing?: boolean
  readonly minClaimHeadroomPct?: number
  readonly quotaYieldDeltaPct?: number
  readonly affinityMinHeadroomPct?: number
  readonly watchWorkerRoutingTtlMs?: number
  readonly watchLeases?: WatchLeasesDomain
  readonly eventsBus: EventEmitter

  emitBusinessMutation(): void
  getWorkspaceAccess(): WorkspaceAccess
  getEffectiveDelegationLevel(): DelegationLevel
  requireProjectAccess(
    project: { subject: string },
    expectedAccess?: string | ProjectAccessContext,
  ): string
  assertOperatorWorkspaceCreateAccess(subjectOrAccess: string | ProjectAccessContext): string
  telemetryBaseDimensions(): Record<string, unknown>

  notifyProject(projectId: string, event: ProjectEvent): void
  notifyStudioStatus(projectId: string, studioStatus: StudioStatusSummary): void
  notifyUsageStatus(projectId: string, usageSummary: ProjectUsageSummary): void
  notifyAnnotation(projectId: string, annotation: ProjectAnnotation): void

  getAnnotationPresets(): AnnotationPreset[]
  getUsageQuotaPolicy(): UsageQuotaPolicy | null
  readonly laneQuotaEnvOverride: LaneQuotaPolicyOverride | null
  resolveLaneQuotaPolicy(
    accountOverride?: unknown,
    planMeta?: {
      activePlanId?: string | null
      activePlanLaneQuotaPolicy?: PlanLaneQuotaPolicyPatch | Record<string, unknown> | null
    },
  ): {
    policy: LaneQuotaPolicy
    source: LaneQuotaPolicySource
  }
  findPlanCatalogEntry?(planId: string): PlanCatalogEntry | null
  readonly billingAuthority?: BillingAuthority
  readonly entitlementsService?: EntitlementsService
  resolveRuntimeEntitlementsForSubject?(input: {
    subject: string
    billingAccountId?: string | null
    laneQuotaPolicy?: LaneQuotaPolicy | null
    queryable?: Pool | PoolClient
  }): Promise<RuntimeEntitlementsSummary>
  getActiveLeaseTotalsByWalletTx(
    queryable: Pool | PoolClient,
    walletSubjects: readonly string[],
  ): Promise<Map<string, WalletActiveLeaseTotals>>
  settleWorkerDispatchLeaseTx(
    client: PoolClient,
    projectId: string,
    dispatchId: string,
  ): Promise<boolean>
  getBillingMode(): BillingMode
  getMonthlyPlans(): MonthlyPlanDefinition[]
  findMonthlyPlan(planId: string): MonthlyPlanDefinition | null
  mapProjectRow(
    row: Record<string, unknown>,
    availableBalanceCredits?: number,
    overlay?: ProjectBillingOverlay,
  ): Project
  enrichProjectRows(
    rows: Record<string, unknown>[],
    queryable?: Pool | PoolClient,
    balanceOverrides?: Map<string, number>,
  ): Promise<Project[]>

  // Cross-domain transactional & service primitives
  flushTrafficWrites(): Promise<void>
  ensureCreditAccountTx(client: PoolClient, subject: string): Promise<CreditAccount>
  applyCreditDepositTx(
    client: PoolClient,
    subject: string,
    type: 'grant' | 'topup',
    amountCredits: number,
    reason: string,
    idempotencyKey: string,
    metadata?: Record<string, unknown>,
  ): Promise<{ account: CreditAccount; entry: CreditLedgerEntry }>
  chargeCreditsTx(
    client: PoolClient,
    input: {
      subject: string
      projectId?: string | null
      amountCredits: number
      reason: string
      idempotencyKey: string
      ledgerType?: 'charge' | 'subscription'
      metadata?: Record<string, unknown>
    },
  ): Promise<{ account: CreditAccount; entry: CreditLedgerEntry; deduplicated: boolean }>
  holdCreditsTx(
    client: PoolClient,
    input: {
      subject: string
      projectId: string
      cardId?: string
      amountCredits: number
      reason: string
      idempotencyKey: string
    },
  ): Promise<{ hold: CreditHold; entry: CreditLedgerEntry }>
  settleHoldTx(
    client: PoolClient,
    holdId: string,
    expectedProjectId: string,
    reason: string,
    idempotencyKey: string,
  ): Promise<{ hold: CreditHold; entry: CreditLedgerEntry }>
  releaseHoldTx(
    client: PoolClient,
    holdId: string,
    reason: string,
    idempotencyKey: string,
  ): Promise<{ hold: CreditHold; entry: CreditLedgerEntry }>
  getCreditStatusForWalletSubject(walletSubject: string): Promise<CreditStatusResult>

  ensurePersonalBillingAccount(
    subject: string,
    displayName?: string | null,
    options?: { grantStarter?: boolean; bypassGuestGateCheck?: boolean },
  ): Promise<BillingAccountRow>
  ensurePersonalBillingAccountTx(
    client: PoolClient,
    subject: string,
    displayName?: string | null,
    options?: { grantStarter?: boolean; bypassGuestGateCheck?: boolean },
  ): Promise<BillingAccountRow>
  getActiveSubscriptionTx(
    client: Pool | PoolClient,
    billingAccountId: string,
    forUpdate?: boolean,
  ): Promise<BillingSubscription | null>
  resolveActiveBillingAccountTx(
    client: PoolClient,
    subject: string,
    displayName?: string | null,
    options?: { grantStarter?: boolean },
  ): Promise<{
    account: BillingAccountRow
    memberRole: BillingMemberRole
    memberStatus: BillingMemberStatus
    memberMonthlyTokenLimit: number | null
  }>
  resolveProjectBillingContextTx(
    client: PoolClient,
    projRow: Record<string, unknown>,
    options?: { lockSubscription?: boolean },
  ): Promise<ResolvedProjectBillingContext>
  buildBillingOverlayFromContext(
    ctx: ResolvedProjectBillingContext,
    overrides?: {
      monthlyPassTokensUsed?: number
      memberMonthlyTokensUsed?: number
      availableBalanceCredits?: number
      allowWalletDraw?: boolean
    },
  ): ProjectBillingOverlay

  reconcileBlockedProjectsForSubject(
    subject: string,
  ): Promise<
    Array<{
      projectId: string
      unblocked: boolean
      chargedCredits: number
      usageSummary: ProjectUsageSummary
    }>
  >
  reconcileBlockedProjectsForBillingAccount(
    billingAccountId: string,
  ): Promise<
    Array<{
      projectId: string
      unblocked: boolean
      chargedCredits: number
      usageSummary: ProjectUsageSummary
    }>
  >
  reconcileBlockedProjectsForMember(
    billingAccountId: string,
    memberSubject: string,
  ): Promise<Array<{ projectId: string; usageSummary: ProjectUsageSummary }>>
  markProjectBlockedInsufficientCredits(projectId: string): Promise<void>
  markProjectBlockedMemberLimit(projectId: string): Promise<void>
  assertProjectQuotaAllowsExecutionTx(
    client: PoolClient,
    projRow: Record<string, unknown>,
    subject: string,
  ): Promise<{
    flatRevisionFeeWaived: boolean
    unblockedEvents: ProjectEvent[]
    updatedUsageSummary: ProjectUsageSummary | null
  }>

  getProjectOrThrow(
    projectId: string,
    expectedSubject?: string | ProjectAccessContext,
  ): Promise<Project>
  getProjectAccessRowOrThrow(
    projectId: string,
    expectedSubject?: string | ProjectAccessContext,
  ): Promise<ProjectAccessRow>
  listProjectFiles(
    projectId: string,
    expectedSubject?: string | ProjectAccessContext,
  ): Promise<SandboxFile[]>
  getFileForDownload(
    projectId: string,
    fileId: string,
    expectedSubject?: string | ProjectAccessContext,
  ): Promise<{ meta: SandboxFile; bytes: Uint8Array }>
  uploadFile(input: {
    projectId: string
    expectedSubject?: string | ProjectAccessContext
    area: SandboxArea
    relativePath: string
    filename: string
    mimeType: string
    version?: string
    uploadedBy: 'customer' | 'agent'
    data: Uint8Array
    expectedSha256?: string
    allowLockedConsultUpload?: boolean
    maxProjectStorageBytes?: number
  }): Promise<SandboxFile>

  appendEventTx(
    client: PoolClient,
    projectId: string,
    actor: ProjectEvent['actor'],
    payload: EventPayload,
    idempotencyKey?: string,
  ): Promise<{ event: ProjectEvent; deduplicated: boolean }>

  recordExecutorPresenceTx(client: PoolClient, input: ExecutorPresenceInput): Promise<void>
  evaluateSoftAffinityTx(
    client: PoolClient,
    project: Project,
    claimingExecutorId: string,
  ): Promise<SoftAffinityCheckResult>
  refreshDeterministicHandoffSummaryTx(
    client: PoolClient,
    projectId: string,
    latestSeq: number,
    executorId?: string | null,
  ): Promise<void>
  listBridgeExternalRefDescriptors?(projectId: string): Promise<BridgeExternalRefFileDescriptor[]>
  findMountedExternalRefFileById?(
    projectId: string,
    fileId: string,
  ): Promise<{
    refId: string
    mountName: string
    file: {
      id: string
      filename: string
      path: string
      relPathInMount: string
      mimeType: string
      bytes: number
      sha256: string
      storageRelPath: string
      sourceKind: 'personal_space' | 'project'
      sourceProjectId: string | null
    }
  } | null>
  syncPublishedDeliverablesTx?(
    client: PoolClient,
    input: {
      projectId: string
      subject: string
      files: ReadonlyArray<{
        fileId: string
        role?: string
        description?: string
        artifactKind?: ArtifactKind
        artifactTitle?: string
        artifactSummary?: string
        includeInPack?: boolean
      }>
    },
  ): Promise<{
    artifacts: ProjectArtifactView[]
    ssePayloads: ArtifactSseUpsertedPayload[]
  }>
  emitArtifactUpsertedPayloads?(payloads: ReadonlyArray<ArtifactSseUpsertedPayload>): void
  touchArtifactsForFileVersionTx?(client: PoolClient, projectId: string, fileId: string): Promise<boolean>
  syncArtifactsOnFilesRenamedOrMovedTx?(
    client: PoolClient,
    projectId: string,
    changes: ReadonlyArray<{ fileId: string; newFilename?: string }>,
  ): Promise<string[]>
  notifyArtifactsForFiles?(
    projectId: string,
    fileIds: ReadonlyArray<string>,
    reason: 'version_bumped' | 'updated' | 'restored',
  ): Promise<void>
  notifyArtifactsArchivedForFiles?(
    projectId: string,
    fileIds: ReadonlyArray<string>,
    reason: 'trashed' | 'purged',
  ): Promise<void>
}

export const AI_TRIGGERING_CARD_ACTIONS = new Set<CardResponseAction>([
  'approve',
  'submit',
  'request_revision',
  'request_changes',
])

export const DANGEROUS_SPACE_EXTENSIONS = new Set([
  '.exe',
  '.bat',
  '.cmd',
  '.com',
  '.msi',
  '.scr',
  '.vbs',
  '.vbe',
  '.ps1',
  '.psm1',
  '.dll',
  '.so',
  '.dylib',
  '.sh',
  '.bash',
  '.jar',
  '.html',
  '.htm',
  '.xhtml',
  '.svg',
  '.js',
  '.mjs',
  '.cjs',
  '.php',
  '.asp',
  '.aspx',
  '.jsp',
])

export const DANGEROUS_SPACE_MIMES = new Set([
  'text/html',
  'application/xhtml+xml',
  'image/svg+xml',
  'application/javascript',
  'text/javascript',
  'application/x-msdownload',
  'application/x-dosexec',
  'application/x-sh',
])

export function currentBillingPeriodKey(now: Date = new Date()): string {
  const y = now.getUTCFullYear()
  const m = String(now.getUTCMonth() + 1).padStart(2, '0')
  return `${y}-${m}`
}

export function personalBillingAccountIdFor(subject: string): string {
  return `bac_p_${createHash('sha256').update(subject).digest('hex').slice(0, 16)}`
}

export function matchesSubjectPattern(subject: string, pattern: string): boolean {
  if (pattern === '*') return true
  if (pattern.endsWith('*')) {
    return subject.startsWith(pattern.slice(0, -1))
  }
  return subject === pattern
}

export function inferSpaceMimeType(filename: string, rawMime?: string): string {
  const baseMime = (rawMime ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
  if (baseMime && baseMime !== 'application/octet-stream') {
    return rawMime!.trim()
  }
  switch (path.extname(filename).toLowerCase()) {
    case '.md':
    case '.markdown':
      return 'text/markdown; charset=utf-8'
    case '.html':
    case '.htm':
      return 'text/html; charset=utf-8'
    case '.txt':
      return 'text/plain; charset=utf-8'
    case '.pdf':
      return 'application/pdf'
    case '.docx':
      return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    case '.doc':
      return 'application/msword'
    case '.xlsx':
      return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    case '.xls':
      return 'application/vnd.ms-excel'
    case '.pptx':
      return 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
    case '.ppt':
      return 'application/vnd.ms-powerpoint'
    case '.csv':
      return 'text/csv; charset=utf-8'
    case '.json':
      return 'application/json; charset=utf-8'
    case '.zip':
      return 'application/zip'
    case '.png':
      return 'image/png'
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg'
    case '.webp':
      return 'image/webp'
    default:
      return baseMime || 'application/octet-stream'
  }
}

export function sanitizeStarterTemplateSeed(tpl: StarterTemplateSeed): {
  safeVersion: string
  safeFilename: string
  relativePath: string
} {
  const rawVersion = (tpl.versionLabel || 'v0.1').trim()
  if (
    !rawVersion ||
    rawVersion === '.' ||
    rawVersion === '..' ||
    !/^[a-zA-Z0-9._-]{1,32}$/.test(rawVersion) ||
    rawVersion.includes('..')
  ) {
    throw new HttpError(
      400,
      'invalid_version_label',
      'Starter template versionLabel contains unsafe characters',
    )
  }

  const rawFilename = tpl.filename.trim()
  if (
    !rawFilename ||
    rawFilename === '.' ||
    rawFilename === '..' ||
    rawFilename.includes('/') ||
    rawFilename.includes('\\') ||
    rawFilename.includes('\0') ||
    rawFilename.includes('..')
  ) {
    throw new HttpError(
      400,
      'invalid_filename',
      'Starter template filename contains unsafe characters',
    )
  }

  const ext = path.extname(rawFilename).toLowerCase()
  if (ext && ext !== '.md' && ext !== '.markdown' && ext !== '.txt') {
    throw new HttpError(
      400,
      'invalid_template_extension',
      `Starter template filename must be Markdown or plain text, got "${ext}"`,
    )
  }
  const safeFilename = ext ? rawFilename : `${rawFilename}.md`
  const relativePath = SafeRelativePathSchema.parse(`${rawVersion}/${safeFilename}`)
  return { safeVersion: rawVersion, safeFilename, relativePath }
}

export function buildAllowedSpaceExtensionSet(configured?: string[]): Set<string> | null {
  if (!configured || configured.length === 0) return null
  const set = new Set<string>()
  for (const raw of configured) {
    const ext = raw.trim().toLowerCase()
    if (!ext) continue
    const normalized = ext.startsWith('.') ? ext : `.${ext}`
    set.add(normalized)
  }
  if (set.has('.jpg')) set.add('.jpeg')
  if (set.has('.jpeg')) set.add('.jpg')
  if (set.has('.md')) set.add('.markdown')
  if (set.has('.xlsx')) {
    set.add('.xls')
    set.add('.csv')
  }
  if (set.has('.pptx')) set.add('.ppt')
  if (set.has('.png') || set.has('.jpg')) set.add('.webp')
  return set
}
