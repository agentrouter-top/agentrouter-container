// Generic In-Memory Business Container Server (Product 1 Reference Runtime + Test Harness).
// Zero external dependencies (pure Node `node:http` + `node:crypto` + `@agentrouter-top/container-protocol`).
// Implements BOTH:
//   - Customer API (`/api/container/v1/...`) with `X-Subject` tenant isolation
//   - Agent Bridge Protocol (`ABP v1`, `/api/bridge/v1/...`) with scoped Bearer token auth + real SSE
//   - Atomic credit wallet & ledger (`¥1 = 100 credits`: grant, topup, hold, settle, release)
//   - Project sandbox file storage (SHA-256) & Customer Vault with 1-click proposal commits
import { createHash, randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { hasLikelyFileExtension } from './path-safety.ts'
import {
  ABP_PROTOCOL_VERSION,
  ArchiveProjectArtifactInputSchema,
  BridgeAgentProfileResponseSchema,
  BridgePromoteSpaceFileRequestSchema,
  BridgeSpaceOrganizeRequestSchema,
  ClaimProjectRequestSchema,
  ContainerDefinitionSchema,
  CreateAnnotationBatchRequestSchema,
  CreateAnnotationRequestSchema,
  CreateProjectInputSchema,
  CreateVaultProfileInputSchema,
  DeliverableVersionModeSchema,
  DEFAULT_FALLBACK_ANNOTATION_PRESETS,
  GrantProjectQuotaRequestSchema,
  HeartbeatRequestSchema,
  ListAnnotationsQuerySchema,
  ListProjectArtifactsQuerySchema,
  PLATFORM_CAPABILITY_CATALOG,
  PostAgentEventInputSchema,
  ProjectKindSchema,
  PromoteProjectInputSchema,
  ProposeVaultRequestSchema,
  PublishDeliverablesRequestSchema,
  ReleaseProjectRequestSchema,
  ReportProjectUsageRequestSchema,
  ResolveAnnotationsRequestSchema,
  RespondCardRequestSchema,
  SafeRelativePathSchema,
  SandboxAreaSchema,
  StudioStatusSummarySchema,
  TopUpCreditsRequestSchema,
  UnlockUploadRequestSchema,
  UpdateAnnotationRequestSchema,
  UpdateCollaborationModeInputSchema,
  UpdateStudioStatusRequestSchema,
  UpsertProjectArtifactInputSchema,
  UpsertVaultItemInputSchema,
  assembleDirectoryIndex,
  buildDirectoryIndexSignaturePayload,
  classifyArtifactPreviewKind,
  computeBillableTokens,
  evaluateUsageQuotaState,
  inferArtifactKindForFile,
  isProjectQuotaBlocked,
  resolveArtifactSubstrateConfig,
  type ArtifactCounts,
  type BridgeAgentProfileResponse,
  type CapabilityCatalog,
  type CardResponseAction,
  type ContainerDefinition,
  type CreditAccount,
  type CreditHold,
  type CreditLedgerEntry,
  type DeliverableFileRef,
  type DeliveryReleaseMode,
  type DirectoryIndex,
  type EventLane,
  type IndexableProjectFile,
  type InteractiveCard,
  type LifecycleBucket,
  type PaymentStatus,
  type Project,
  type ProjectAnnotation,
  type ProjectArtifact,
  type ProjectArtifactView,
  type ProjectEvent,
  type ProjectKind,
  type ProjectQuotaStatus,
  type ProjectStatus,
  type ProjectUsageHistoryItem,
  type ProjectUsageSummary,
  type SandboxFile,
  type SharedSpaceScope,
  type SpaceFile,
  type UsageQuotaPolicy,
  type UsageReportStep,
  type VaultItem,
  type VaultProfile,
  type WorkflowMode,
} from '@agentrouter-top/container-protocol'

export const DEFAULT_GENERIC_CONTAINER: ContainerDefinition = ContainerDefinitionSchema.parse({
  id: 'generic-workspace-v1',
  version: '1.0.0',
  name: 'Generic Business Container',
  description: 'Domain-agnostic Product 1 container with frontdoor, sandbox, collab channel, and credit billing.',
  branding: {
    title: 'Business Container',
    locale: 'en-US',
  },
  primitives: [
    { id: 'frontdoor', enabled: true, tier: 'starter', config: {} },
    { id: 'sandbox_storage', enabled: true, tier: 'standard', config: {} },
    { id: 'collab_channel', enabled: true, tier: 'standard', config: {} },
    { id: 'billing_credits', enabled: true, tier: 'standard', config: {} },
    { id: 'model_compute', enabled: false, tier: 'payg', config: {} },
  ],
  intake: {
    fields: [],
    vaultMount: { enabled: true, profileType: 'default', label: 'Vault', required: false },
  },
  stages: [],
  pricingPolicy: {
    currency: 'CNY',
    creditsPerYuan: 100,
    holdOnApprovalGate: true,
    settleOnDeliverablePublish: true,
    starterGrantCredits: 0,
    tiers: [],
  },
})

export interface MockContainerServerOptions {
  container?: ContainerDefinition
  catalog?: CapabilityCatalog
  bridgeToken?: string
  agentProfile?: Partial<BridgeAgentProfileResponse> | null
  deliveryReleaseMode?: DeliveryReleaseMode
}

interface StoredFile {
  meta: SandboxFile
  bytes: Uint8Array
}

interface StoredSpaceFile {
  meta: SpaceFile
  bytes: Uint8Array
}

interface CardRecord {
  cardId: string
  projectId: string
  card: InteractiveCard
  status: 'open' | 'responded' | 'expired' | 'superseded'
}

interface ProjectUsageTracker {
  quotaStatus: ProjectQuotaStatus
  inputTokens: number
  cacheReadTokens: number
  outputTokens: number
  billableTokens: number
  turnCount: number
  bonusTokens: number
  overageUnitsBilled: number
  overageCreditsCharged: number
  warnedAt: string | null
  overageStartedAt: string | null
  blockedAt: string | null
  updatedAt: string | null
  subagentRunsCount: number
  seenSubagentConversations: Set<string>
  conversationWatermarks: Map<string, number>
  reportsByIdem: Map<
    string,
    {
      appliedSteps: number
      deltaBillableTokens: number
      chargedCredits: number
      ledgerEntry: CreditLedgerEntry | null
    }
  >
  history: ProjectUsageHistoryItem[]
}

const MOCK_AI_TRIGGERING_ACTIONS = new Set<CardResponseAction>([
  'approve',
  'submit',
  'request_revision',
  'request_changes',
])

class HttpFailure extends Error {
  readonly status: number
  readonly code: string
  readonly details?: Record<string, unknown>

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message)
    this.status = status
    this.code = code
    this.details = details
  }
}

export class InMemoryContainerServer {
  readonly container: ContainerDefinition
  readonly catalog: CapabilityCatalog
  readonly bridgeToken: string
  readonly defaultDeliveryReleaseMode: DeliveryReleaseMode
  private readonly agentProfileOverride: Partial<BridgeAgentProfileResponse> | null

  private server: Server | null = null
  private baseUrlValue: string | null = null
  private readonly projects = new Map<string, Project>()
  private readonly files = new Map<string, StoredFile>()
  private readonly spaceFiles = new Map<string, StoredSpaceFile>()
  private readonly eventsByProject = new Map<string, ProjectEvent[]>()
  private readonly annotations = new Map<string, ProjectAnnotation>()
  private readonly artifacts = new Map<string, ProjectArtifact>()
  private readonly cardsById = new Map<string, CardRecord>()
  private readonly idempotentEvents = new Map<string, ProjectEvent>()
  private readonly vaultProfiles = new Map<string, VaultProfile>()
  private readonly vaultItems = new Map<string, VaultItem>()
  private readonly creditAccounts = new Map<string, CreditAccount>()
  private readonly creditHolds = new Map<string, CreditHold>()
  private readonly creditLedger: CreditLedgerEntry[] = []
  private readonly ledgerByIdempotency = new Map<string, CreditLedgerEntry>()
  private readonly sseSubscribers = new Map<string, Set<ServerResponse>>()
  private readonly usageTrackers = new Map<string, ProjectUsageTracker>()
  private readonly quotaGrantIdempotency = new Set<string>()

  constructor(options: MockContainerServerOptions = {}) {
    this.container = options.container ?? DEFAULT_GENERIC_CONTAINER
    this.catalog = options.catalog ?? PLATFORM_CAPABILITY_CATALOG
    this.bridgeToken = options.bridgeToken ?? 'ar_brg_test_token'
    this.defaultDeliveryReleaseMode = options.deliveryReleaseMode ?? 'auto'
    this.agentProfileOverride = options.agentProfile ?? null
  }

  setProjectReleaseMode(projectId: string, mode: DeliveryReleaseMode): Project {
    const project = this.projects.get(projectId)
    if (!project) {
      throw new Error(`Project not found in InMemoryContainerServer: ${projectId}`)
    }
    project.deliveryReleaseMode = mode
    project.updatedAt = nowIso()
    return project
  }

  get baseUrl(): string {
    if (!this.baseUrlValue) {
      throw new Error('InMemoryContainerServer is not started yet')
    }
    return this.baseUrlValue
  }

  async start(port = 0): Promise<string> {
    if (this.server) return this.baseUrl
    this.server = createServer((req, res) => {
      void this.handleRequest(req, res)
    })
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject)
      this.server!.listen(port, '127.0.0.1', () => resolve())
    })
    const addr = this.server.address() as AddressInfo
    this.baseUrlValue = `http://127.0.0.1:${addr.port}`
    return this.baseUrlValue
  }

  async stop(): Promise<void> {
    for (const set of this.sseSubscribers.values()) {
      for (const res of set) {
        try {
          res.end()
        } catch {
          // ignore
        }
      }
      set.clear()
    }
    this.sseSubscribers.clear()
    if (!this.server) return
    const s = this.server
    this.server = null
    this.baseUrlValue = null
    s.closeAllConnections?.()
    await new Promise<void>((resolve) => s.close(() => resolve()))
  }

  // ---- Direct Credit Ledger Primitives (also exposed over HTTP) ------------------------------------------

  getOrCreateCreditAccount(subject: string): CreditAccount {
    let acc = this.creditAccounts.get(subject)
    if (!acc) {
      acc = {
        subject,
        balanceCredits: 0,
        heldCredits: 0,
        currency: 'CNY',
        creditsPerYuan: 100,
        updatedAt: nowIso(),
      }
      this.creditAccounts.set(subject, acc)
    }
    return acc
  }

  private getUsageQuotaPolicy(): UsageQuotaPolicy | null {
    const policy = this.container.pricingPolicy?.usageQuota
    return policy?.enabled ? policy : null
  }

  private getOrCreateUsageTracker(projectId: string): ProjectUsageTracker {
    let tracker = this.usageTrackers.get(projectId)
    if (!tracker) {
      tracker = {
        quotaStatus: 'normal',
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        billableTokens: 0,
        turnCount: 0,
        bonusTokens: 0,
        overageUnitsBilled: 0,
        overageCreditsCharged: 0,
        warnedAt: null,
        overageStartedAt: null,
        blockedAt: null,
        updatedAt: null,
        subagentRunsCount: 0,
        seenSubagentConversations: new Set(),
        conversationWatermarks: new Map(),
        reportsByIdem: new Map(),
        history: [],
      }
      this.usageTrackers.set(projectId, tracker)
    }
    return tracker
  }

  private refreshProjectUsageSummary(
    project: Project,
    availableBalanceCredits?: number,
  ): ProjectUsageSummary | null {
    const policy = this.getUsageQuotaPolicy()
    const tracker = this.getOrCreateUsageTracker(project.id)
    const hasRecorded =
      tracker.billableTokens > 0 ||
      tracker.turnCount > 0 ||
      tracker.bonusTokens > 0 ||
      tracker.quotaStatus !== 'normal'
    if (!policy && !hasRecorded) {
      project.usageSummary = null
      return null
    }
    const summary = evaluateUsageQuotaState({
      policy,
      inputTokens: tracker.inputTokens,
      cacheReadTokens: tracker.cacheReadTokens,
      outputTokens: tracker.outputTokens,
      billableTokens: tracker.billableTokens,
      turnCount: tracker.turnCount,
      bonusTokens: tracker.bonusTokens,
      overageUnitsBilled: tracker.overageUnitsBilled,
      overageCreditsCharged: tracker.overageCreditsCharged,
      availableBalanceCredits,
      persistedQuotaStatus: tracker.quotaStatus,
      warnedAt: tracker.warnedAt,
      overageStartedAt: tracker.overageStartedAt,
      blockedAt: tracker.blockedAt,
      updatedAt: tracker.updatedAt,
      subagentRunsCount: tracker.subagentRunsCount,
    })
    project.usageSummary = summary
    return summary
  }

  private broadcastUsageStatus(projectId: string, usageSummary: ProjectUsageSummary): void {
    const subs = this.sseSubscribers.get(projectId)
    if (!subs) return
    const frame = `event: usage_status\ndata: ${JSON.stringify({ projectId, usageSummary })}\n\n`
    for (const res of subs) {
      try {
        res.write(frame)
      } catch {
        subs.delete(res)
      }
    }
  }

  private broadcastStudioStatus(projectId: string, studioStatus: unknown): void {
    const subs = this.sseSubscribers.get(projectId)
    if (!subs) return
    const frame = `event: studio_status\ndata: ${JSON.stringify({ projectId, studioStatus })}\n\n`
    for (const res of subs) {
      try {
        res.write(frame)
      } catch {
        subs.delete(res)
      }
    }
  }

  private broadcastAnnotationEvent(projectId: string, annotation: ProjectAnnotation): void {
    const subs = this.sseSubscribers.get(projectId)
    if (!subs) return
    const frame = `event: annotation_event\ndata: ${JSON.stringify({ projectId, annotation })}\n\n`
    for (const res of subs) {
      try {
        res.write(frame)
      } catch {
        subs.delete(res)
      }
    }
  }

  grantCredits(
    subject: string,
    amountCredits: number,
    reason: string,
    idempotencyKey = `grant_${randomUUID()}`,
  ): CreditLedgerEntry {
    const entry = this.applyCreditDeposit(subject, 'grant', amountCredits, reason, idempotencyKey)
    this.reconcileBlockedProjectsForSubject(subject)
    return entry
  }

  topUpCredits(
    subject: string,
    amountCredits: number,
    reason: string,
    idempotencyKey: string,
  ): CreditLedgerEntry {
    const entry = this.applyCreditDeposit(subject, 'topup', amountCredits, reason, idempotencyKey)
    this.reconcileBlockedProjectsForSubject(subject)
    return entry
  }

  chargeCredits(
    subject: string,
    projectId: string,
    amountCredits: number,
    reason: string,
    idempotencyKey: string,
    metadata: Record<string, unknown> = {},
  ): CreditLedgerEntry {
    const existing = this.ledgerByIdempotency.get(idempotencyKey)
    if (existing) return existing
    if (!Number.isInteger(amountCredits) || amountCredits <= 0) {
      throw new HttpFailure(400, 'invalid_amount', 'amountCredits must be a positive integer')
    }
    const acc = this.getOrCreateCreditAccount(subject)
    if (acc.balanceCredits < amountCredits) {
      throw new HttpFailure(
        402,
        'insufficient_credits',
        `Insufficient credits: need ${amountCredits}, available ${acc.balanceCredits}`,
        { requiredCredits: amountCredits, availableCredits: acc.balanceCredits },
      )
    }
    acc.balanceCredits -= amountCredits
    acc.updatedAt = nowIso()

    const entry: CreditLedgerEntry = {
      id: `led_${randomUUID().slice(0, 12)}`,
      subject,
      type: 'charge',
      amountCredits,
      balanceAfter: acc.balanceCredits,
      heldAfter: acc.heldCredits,
      projectId,
      idempotencyKey,
      reason,
      metadata,
      createdAt: acc.updatedAt,
    }
    this.creditLedger.push(entry)
    this.ledgerByIdempotency.set(idempotencyKey, entry)
    return entry
  }

  private reconcileBlockedProjectsForSubject(subject: string): void {
    const policy = this.getUsageQuotaPolicy()
    if (!policy || policy.overageMode !== 'metered_overage') return

    const candidates = [...this.projects.values()]
      .filter((p) => {
        if (p.subject !== subject) return false
        if (p.status === 'cancelled' || p.status === 'completed') return false
        return this.getOrCreateUsageTracker(p.id).quotaStatus === 'blocked_insufficient_credits'
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))

    for (const project of candidates) {
      const tracker = this.getOrCreateUsageTracker(project.id)
      const acc = this.getOrCreateCreditAccount(subject)
      const effectiveIncluded = policy.includedTokensPerProject + tracker.bonusTokens
      const overageTokens = Math.max(0, tracker.billableTokens - effectiveIncluded)
      const targetUnits =
        overageTokens > 0 ? Math.ceil(overageTokens / policy.overageUnitTokens) : 0
      const totalDueCredits = targetUnits * policy.overageCreditsPerUnit
      const unpaidBefore = Math.max(0, totalDueCredits - tracker.overageCreditsCharged)
      const chargeNow = Math.min(acc.balanceCredits, unpaidBefore)

      if (chargeNow > 0) {
        this.chargeCredits(
          subject,
          project.id,
          chargeNow,
          `Auto-settle overage arrears on top-up (${project.id})`,
          `reconcile:${project.id}:${tracker.overageCreditsCharged + chargeNow}`,
          { overageTokens, targetUnits, totalDueCredits },
        )
        tracker.overageCreditsCharged += chargeNow
        tracker.overageUnitsBilled = Math.floor(
          tracker.overageCreditsCharged / policy.overageCreditsPerUnit,
        )
      }

      const ts = nowIso()
      tracker.updatedAt = ts
      const evaluated = evaluateUsageQuotaState({
        policy,
        inputTokens: tracker.inputTokens,
        cacheReadTokens: tracker.cacheReadTokens,
        outputTokens: tracker.outputTokens,
        billableTokens: tracker.billableTokens,
        turnCount: tracker.turnCount,
        bonusTokens: tracker.bonusTokens,
        overageUnitsBilled: tracker.overageUnitsBilled,
        overageCreditsCharged: tracker.overageCreditsCharged,
        availableBalanceCredits: acc.balanceCredits,
        persistedQuotaStatus: tracker.quotaStatus,
        warnedAt: tracker.warnedAt,
        overageStartedAt: tracker.overageStartedAt,
        blockedAt: tracker.blockedAt,
        updatedAt: ts,
      })

      if (!evaluated.blocked) {
        tracker.quotaStatus = evaluated.quotaStatus
        tracker.blockedAt = null
        if (evaluated.quotaStatus === 'metered_overage' && !tracker.overageStartedAt) {
          tracker.overageStartedAt = ts
        }
        const summary = this.refreshProjectUsageSummary(project, acc.balanceCredits)!
        this.appendEvent(
          project,
          { role: 'system', id: 'usage-quota' },
          {
            kind: 'milestone',
            stageId: 'quota.unblocked',
            label: '充值到账，项目自动处理已恢复',
            status: 'completed',
            summary:
              chargeNow > 0
                ? `已自动结算待付超额费用（¥${(chargeNow / 100).toFixed(2)}），工作室将继续处理您的项目。`
                : '账户余额已充足，工作室将继续处理您的项目。',
            lane: 'system',
          },
        )
        this.broadcastUsageStatus(project.id, summary)
      } else if (chargeNow > 0) {
        const summary = this.refreshProjectUsageSummary(project, acc.balanceCredits)!
        this.broadcastUsageStatus(project.id, summary)
      }
    }
  }

  private assertQuotaAllowsCustomerExecution(project: Project): { flatRevisionFeeWaived: boolean } {
    const policy = this.getUsageQuotaPolicy()
    if (!policy) return { flatRevisionFeeWaived: false }

    const tracker = this.getOrCreateUsageTracker(project.id)
    const effectiveIncluded = policy.includedTokensPerProject + tracker.bonusTokens
    const hardCap =
      policy.overageMode === 'hard_stop'
        ? effectiveIncluded
        : policy.hardCapTokensPerProject !== undefined
          ? policy.hardCapTokensPerProject + tracker.bonusTokens
          : null

    if (
      tracker.quotaStatus === 'blocked_hard_cap' ||
      (hardCap !== null && tracker.billableTokens >= hardCap)
    ) {
      const summary = this.refreshProjectUsageSummary(project)
      throw new HttpFailure(
        403,
        'project_quota_hard_cap',
        summary?.blockReason ?? '本项目已达到用量上限，已暂停自动处理。',
        { quotaStatus: 'blocked_hard_cap' },
      )
    }

    if (
      policy.overageMode === 'metered_overage' &&
      (tracker.quotaStatus === 'blocked_insufficient_credits' ||
        tracker.quotaStatus === 'metered_overage' ||
        tracker.billableTokens >= effectiveIncluded)
    ) {
      const acc = this.getOrCreateCreditAccount(project.subject)
      const overageTokens = Math.max(0, tracker.billableTokens - effectiveIncluded)
      const targetUnits =
        overageTokens > 0 ? Math.ceil(overageTokens / policy.overageUnitTokens) : 0
      const totalDueCredits = targetUnits * policy.overageCreditsPerUnit
      const unpaidBefore = Math.max(0, totalDueCredits - tracker.overageCreditsCharged)
      const minCredits = policy.minCreditsToContinue ?? policy.overageCreditsPerUnit

      if (tracker.quotaStatus === 'blocked_insufficient_credits') {
        if (acc.balanceCredits >= unpaidBefore + minCredits) {
          if (unpaidBefore > 0) {
            this.chargeCredits(
              project.subject,
              project.id,
              unpaidBefore,
              `Inline settle overage arrears (${project.id})`,
              `inline-settle:${project.id}:${tracker.overageCreditsCharged + unpaidBefore}`,
            )
            tracker.overageCreditsCharged += unpaidBefore
            tracker.overageUnitsBilled = Math.floor(
              tracker.overageCreditsCharged / policy.overageCreditsPerUnit,
            )
          }
          tracker.quotaStatus = 'metered_overage'
          tracker.blockedAt = null
          tracker.updatedAt = nowIso()
          const summary = this.refreshProjectUsageSummary(project, acc.balanceCredits)!
          this.broadcastUsageStatus(project.id, summary)
          return { flatRevisionFeeWaived: Boolean(policy.waiveFlatRevisionFeeInOverage) }
        }
        throw new HttpFailure(
          402,
          'insufficient_credits_for_overage',
          '账户余额不足以继续按量超额计费，请先充值。',
          {
            quotaStatus: 'blocked_insufficient_credits',
            requiredCredits: unpaidBefore + minCredits,
            availableCredits: acc.balanceCredits,
          },
        )
      }

      if (unpaidBefore > 0 || acc.balanceCredits < minCredits) {
        tracker.quotaStatus = 'blocked_insufficient_credits'
        tracker.blockedAt = tracker.blockedAt ?? nowIso()
        tracker.updatedAt = nowIso()
        const summary = this.refreshProjectUsageSummary(project, acc.balanceCredits)!
        this.broadcastUsageStatus(project.id, summary)
        throw new HttpFailure(
          402,
          'insufficient_credits_for_overage',
          '账户余额不足以继续按量超额计费，请先充值。',
          {
            quotaStatus: 'blocked_insufficient_credits',
            requiredCredits: unpaidBefore + minCredits,
            availableCredits: acc.balanceCredits,
          },
        )
      }

      return { flatRevisionFeeWaived: Boolean(policy.waiveFlatRevisionFeeInOverage) }
    }

    return { flatRevisionFeeWaived: false }
  }

  private applyCreditDeposit(
    subject: string,
    type: 'grant' | 'topup',
    amountCredits: number,
    reason: string,
    idempotencyKey: string,
  ): CreditLedgerEntry {
    const existing = this.ledgerByIdempotency.get(idempotencyKey)
    if (existing) return existing
    if (!Number.isInteger(amountCredits) || amountCredits <= 0) {
      throw new HttpFailure(400, 'invalid_amount', 'amountCredits must be a positive integer')
    }
    const acc = this.getOrCreateCreditAccount(subject)
    acc.balanceCredits += amountCredits
    acc.updatedAt = nowIso()

    const entry: CreditLedgerEntry = {
      id: `led_${randomUUID().slice(0, 12)}`,
      subject,
      type,
      amountCredits,
      balanceAfter: acc.balanceCredits,
      heldAfter: acc.heldCredits,
      idempotencyKey,
      reason,
      metadata: {},
      createdAt: acc.updatedAt,
    }
    this.creditLedger.push(entry)
    this.ledgerByIdempotency.set(idempotencyKey, entry)
    return entry
  }

  holdCredits(
    subject: string,
    projectId: string,
    cardId: string | undefined,
    amountCredits: number,
    reason: string,
    idempotencyKey: string,
  ): { hold: CreditHold; entry: CreditLedgerEntry } {
    const existingEntry = this.ledgerByIdempotency.get(idempotencyKey)
    if (existingEntry?.holdId) {
      const existingHold = this.creditHolds.get(existingEntry.holdId)
      if (existingHold) return { hold: existingHold, entry: existingEntry }
    }

    const acc = this.getOrCreateCreditAccount(subject)
    if (acc.balanceCredits < amountCredits) {
      throw new HttpFailure(
        402,
        'insufficient_credits',
        `Insufficient credits: need ${amountCredits}, available ${acc.balanceCredits}`,
        { requiredCredits: amountCredits, availableCredits: acc.balanceCredits },
      )
    }

    const ts = nowIso()
    acc.balanceCredits -= amountCredits
    acc.heldCredits += amountCredits
    acc.updatedAt = ts

    const hold: CreditHold = {
      id: `hld_${randomUUID().slice(0, 12)}`,
      subject,
      projectId,
      cardId,
      amountCredits,
      status: 'held',
      createdAt: ts,
      resolvedAt: null,
    }
    this.creditHolds.set(hold.id, hold)

    const entry: CreditLedgerEntry = {
      id: `led_${randomUUID().slice(0, 12)}`,
      subject,
      type: 'hold',
      amountCredits,
      balanceAfter: acc.balanceCredits,
      heldAfter: acc.heldCredits,
      projectId,
      holdId: hold.id,
      idempotencyKey,
      reason,
      metadata: cardId ? { cardId } : {},
      createdAt: ts,
    }
    this.creditLedger.push(entry)
    this.ledgerByIdempotency.set(idempotencyKey, entry)
    return { hold, entry }
  }

  settleHold(
    holdId: string,
    reason: string,
    idempotencyKey: string,
  ): { hold: CreditHold; entry: CreditLedgerEntry } {
    const existingEntry = this.ledgerByIdempotency.get(idempotencyKey)
    if (existingEntry?.holdId) {
      const existingHold = this.creditHolds.get(existingEntry.holdId)
      if (existingHold) return { hold: existingHold, entry: existingEntry }
    }

    const hold = this.creditHolds.get(holdId)
    if (!hold) {
      throw new HttpFailure(404, 'hold_not_found', `Credit hold not found: ${holdId}`)
    }
    if (hold.status !== 'held') {
      throw new HttpFailure(409, 'hold_already_resolved', `Credit hold ${holdId} is already ${hold.status}`)
    }

    const acc = this.getOrCreateCreditAccount(hold.subject)
    const ts = nowIso()
    acc.heldCredits -= hold.amountCredits
    acc.updatedAt = ts
    hold.status = 'settled'
    hold.resolvedAt = ts

    const entry: CreditLedgerEntry = {
      id: `led_${randomUUID().slice(0, 12)}`,
      subject: hold.subject,
      type: 'settle',
      amountCredits: hold.amountCredits,
      balanceAfter: acc.balanceCredits,
      heldAfter: acc.heldCredits,
      projectId: hold.projectId,
      holdId: hold.id,
      idempotencyKey,
      reason,
      metadata: {},
      createdAt: ts,
    }
    this.creditLedger.push(entry)
    this.ledgerByIdempotency.set(idempotencyKey, entry)
    return { hold, entry }
  }

  releaseHold(
    holdId: string,
    reason: string,
    idempotencyKey: string,
  ): { hold: CreditHold; entry: CreditLedgerEntry } {
    const existingEntry = this.ledgerByIdempotency.get(idempotencyKey)
    if (existingEntry?.holdId) {
      const existingHold = this.creditHolds.get(existingEntry.holdId)
      if (existingHold) return { hold: existingHold, entry: existingEntry }
    }

    const hold = this.creditHolds.get(holdId)
    if (!hold) {
      throw new HttpFailure(404, 'hold_not_found', `Credit hold not found: ${holdId}`)
    }
    if (hold.status !== 'held') {
      throw new HttpFailure(409, 'hold_already_resolved', `Credit hold ${holdId} is already ${hold.status}`)
    }

    const acc = this.getOrCreateCreditAccount(hold.subject)
    const ts = nowIso()
    acc.heldCredits -= hold.amountCredits
    acc.balanceCredits += hold.amountCredits
    acc.updatedAt = ts
    hold.status = 'released'
    hold.resolvedAt = ts

    const entry: CreditLedgerEntry = {
      id: `led_${randomUUID().slice(0, 12)}`,
      subject: hold.subject,
      type: 'release',
      amountCredits: hold.amountCredits,
      balanceAfter: acc.balanceCredits,
      heldAfter: acc.heldCredits,
      projectId: hold.projectId,
      holdId: hold.id,
      idempotencyKey,
      reason,
      metadata: {},
      createdAt: ts,
    }
    this.creditLedger.push(entry)
    this.ledgerByIdempotency.set(idempotencyKey, entry)
    return { hold, entry }
  }

  getCreditStatus(subject: string) {
    return {
      account: this.getOrCreateCreditAccount(subject),
      holds: [...this.creditHolds.values()].filter(h => h.subject === subject),
      ledger: this.creditLedger.filter(l => l.subject === subject),
    }
  }

  // ---- Direct Dual-Layer Space Helpers (also exposed over HTTP) ------------------------------------------

  addSpaceFile(input: {
    scope: SharedSpaceScope
    ownerSubject: string | null
    path: string
    filename?: string
    mimeType?: string
    uploadedBy?: 'customer' | 'agent' | 'admin'
    description?: string
    tags?: string[]
    bytes: Uint8Array
  }): SpaceFile {
    const normalizedPath = SafeRelativePathSchema.parse(input.path)
    const filename = input.filename || normalizedPath.split('/').pop() || 'file'
    const sha256 = createHash('sha256').update(input.bytes).digest('hex')
    const ts = nowIso()
    const meta: SpaceFile = {
      id: `spf_${randomUUID().slice(0, 12)}`,
      scope: input.scope,
      ownerSubject: input.scope === 'shared_studio' ? null : input.ownerSubject,
      path: normalizedPath,
      filename,
      mimeType: input.mimeType ?? 'application/octet-stream',
      sizeBytes: input.bytes.byteLength,
      sha256,
      uploadedBy: input.uploadedBy ?? (input.scope === 'shared_studio' ? 'admin' : 'customer'),
      ...(input.description ? { description: input.description } : {}),
      tags: input.tags ?? [],
      createdAt: ts,
      updatedAt: ts,
    }
    this.spaceFiles.set(meta.id, { meta, bytes: input.bytes })
    return meta
  }

  deleteSpaceFile(fileId: string): boolean {
    return this.spaceFiles.delete(fileId)
  }

  // ---- Event Timeline Helpers ----------------------------------------------------------------------------

  private appendEvent(
    project: Project,
    actor: ProjectEvent['actor'],
    payload: ProjectEvent['payload'],
    idempotencyKey?: string,
  ): { event: ProjectEvent; deduplicated: boolean } {
    if (idempotencyKey) {
      const composite = `${project.id}:${idempotencyKey}`
      const existing = this.idempotentEvents.get(composite)
      if (existing) {
        return { event: existing, deduplicated: true }
      }
    }

    const list = this.eventsByProject.get(project.id) ?? []
    const seq = list.length + 1
    const ts = nowIso()
    const event: ProjectEvent = {
      seq,
      id: `evt_${randomUUID().slice(0, 12)}`,
      projectId: project.id,
      actor,
      createdAt: ts,
      payload,
    }
    list.push(event)
    this.eventsByProject.set(project.id, list)

    project.lastEventSeq = seq
    project.updatedAt = ts

    if (idempotencyKey) {
      this.idempotentEvents.set(`${project.id}:${idempotencyKey}`, event)
    }

    if (payload.kind === 'card') {
      this.cardsById.set(payload.cardId, {
        cardId: payload.cardId,
        projectId: project.id,
        card: payload.card,
        status: payload.status,
      })
    }

    // Push live to SSE subscribers.
    const subs = this.sseSubscribers.get(project.id)
    if (subs) {
      const frame = `id: ${event.seq}\nevent: project_event\ndata: ${JSON.stringify(event)}\n\n`
      for (const res of subs) {
        try {
          res.write(frame)
        } catch {
          subs.delete(res)
        }
      }
    }

    return { event, deduplicated: false }
  }

  // ---- HTTP Request Router -------------------------------------------------------------------------------

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const method = (req.method ?? 'GET').toUpperCase()
      const pathname = url.pathname

      if (pathname.startsWith('/api/bridge/v1')) {
        this.requireBridgeAuth(req)
        await this.routeBridge(method, pathname, url, req, res)
        return
      }

      if (pathname.startsWith('/api/container/v1')) {
        await this.routeCustomer(method, pathname, url, req, res)
        return
      }

      sendJson(res, 404, { error: { code: 'not_found', message: `Route not found: ${method} ${pathname}` } })
    } catch (err) {
      if (err instanceof HttpFailure) {
        sendJson(res, err.status, {
          error: { code: err.code, message: err.message, details: err.details },
        })
        return
      }
      const message = err instanceof Error ? err.message : String(err)
      sendJson(res, 400, { error: { code: 'bad_request', message } })
    }
  }

  private requireBridgeAuth(req: IncomingMessage): void {
    const header = req.headers.authorization ?? ''
    if (header !== `Bearer ${this.bridgeToken}`) {
      throw new HttpFailure(401, 'unauthorized', 'Invalid or missing scoped Bearer token')
    }
  }

  private requireSubject(req: IncomingMessage): string {
    const raw = req.headers['x-subject']
    const subject = Array.isArray(raw) ? raw[0] : raw
    if (!subject || !subject.trim()) {
      throw new HttpFailure(401, 'unauthorized', 'Missing tenant subject header (X-Subject)')
    }
    return subject.trim()
  }

  private getProjectOrThrow(projectId: string, expectedSubject?: string): Project {
    const project = this.projects.get(projectId)
    if (!project) {
      throw new HttpFailure(404, 'project_not_found', `Project not found: ${projectId}`)
    }
    if (expectedSubject && project.subject !== expectedSubject) {
      throw new HttpFailure(403, 'forbidden', 'Project belongs to a different subject')
    }
    return project
  }

  // ---- ABP v1 Bridge Routes ------------------------------------------------------------------------------

  private async routeBridge(
    method: string,
    pathname: string,
    url: URL,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    if (method === 'GET' && pathname === '/api/bridge/v1/catalog') {
      sendJson(res, 200, {
        protocolVersion: ABP_PROTOCOL_VERSION,
        catalog: this.catalog,
        container: this.container,
      })
      return
    }

    if (method === 'GET' && pathname === '/api/bridge/v1/agent-profile') {
      const profile = BridgeAgentProfileResponseSchema.parse({
        recipe: this.container.id,
        executionMode: 'local_bridge',
        coordinatorLabel: this.container.agentProfile?.coordinatorLabel ?? null,
        qaLoopEnabled: this.container.agentProfile?.qaLoopEnabled ?? false,
        ...(this.container.agentProfile?.specialists
          ? { specialists: this.container.agentProfile.specialists }
          : {}),
        ...(this.container.agentProfile?.cliStreamProfile
          ? { cliStreamProfile: this.container.agentProfile.cliStreamProfile }
          : {}),
        updatedAt: nowIso(),
        ...(this.agentProfileOverride ?? {}),
      })
      sendJson(res, 200, profile)
      return
    }

    if (method === 'GET' && pathname === '/api/bridge/v1/projects') {
      const statusParam = url.searchParams.get('status')
      const statuses = statusParam
        ? (statusParam.split(',').filter(Boolean) as ProjectStatus[])
        : null
      const kindParam = url.searchParams.get('kind')
      const kinds = kindParam
        ? (kindParam
            .split(',')
            .map((k) => k.trim())
            .filter(Boolean)
            .map((k) => ProjectKindSchema.parse(k)) as ProjectKind[])
        : null
      const hasPendingWorkRaw = url.searchParams.get('hasPendingWork')
      const hasPendingWorkOnly = hasPendingWorkRaw === '1' || hasPendingWorkRaw === 'true'
      const limit = Number(url.searchParams.get('limit') ?? '50')

      const nonSubstantiveAgentKinds = new Set([
        'coordinator_receipt',
        'team_activity',
        'agent_handoff',
        'agent_challenge',
        'canvas_activity',
        'file_updated',
        'subagent_tree',
        'turn_status',
      ])
      const projectHasPendingWork = (p: Project): boolean => {
        if (
          p.status === 'completed' ||
          p.status === 'cancelled' ||
          p.status === 'draft' ||
          p.deliveryReleaseMode === 'manual_release' ||
          isProjectQuotaBlocked(p)
        ) {
          return false
        }
        const evts = this.eventsByProject.get(p.id) ?? []
        let latestAgentSeq = 0
        for (const e of evts) {
          if (e.actor.role === 'agent' && !nonSubstantiveAgentKinds.has(e.payload.kind)) {
            if (e.seq > latestAgentSeq) latestAgentSeq = e.seq
          }
        }
        return evts.some(
          (e) =>
            e.seq > latestAgentSeq &&
            ((e.actor.role === 'customer' && e.payload.kind !== 'annotation') ||
              (e.actor.role === 'system' && e.payload.kind === 'signal_received')),
        )
      }

      let list = [...this.projects.values()].filter((p) => !p.archivedAt)
      if (statuses && statuses.length > 0) {
        const set = new Set(statuses)
        list = list.filter((p) => set.has(p.status))
      }
      if (kinds && kinds.length > 0) {
        const set = new Set(kinds)
        list = list.filter((p) => set.has(p.kind ?? 'space'))
      }
      if (hasPendingWorkOnly) {
        list = list.filter(projectHasPendingWork)
      }
      list.sort((a, b) => {
        const pa = projectHasPendingWork(a) ? 0 : 1
        const pb = projectHasPendingWork(b) ? 0 : 1
        if (pa !== pb) return pa - pb
        const upd = b.updatedAt.localeCompare(a.updatedAt)
        if (upd !== 0) return upd
        return b.createdAt.localeCompare(a.createdAt)
      })
      sendJson(res, 200, { projects: list.slice(0, Math.max(1, Math.min(100, limit))) })
      return
    }

    const bridgeSpaceContentMatch = pathname.match(/^\/api\/bridge\/v1\/spaces\/files\/([^/]+)\/content$/)
    if (method === 'GET' && bridgeSpaceContentMatch) {
      const fileId = decodeURIComponent(bridgeSpaceContentMatch[1]!)
      const stored = this.spaceFiles.get(fileId)
      if (!stored) {
        throw new HttpFailure(404, 'space_file_not_found', `Shared space file not found: ${fileId}`)
      }
      res.writeHead(200, {
        'Content-Type': stored.meta.mimeType,
        'Content-Length': String(stored.bytes.byteLength),
        'X-Content-Sha256': stored.meta.sha256,
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(stored.meta.filename)}`,
      })
      res.end(Buffer.from(stored.bytes))
      return
    }

    // Match /api/bridge/v1/projects/:projectId/...
    const match = pathname.match(/^\/api\/bridge\/v1\/projects\/([^/]+)(\/.*)?$/)
    if (!match) {
      throw new HttpFailure(404, 'not_found', `Bridge route not found: ${method} ${pathname}`)
    }
    const projectId = decodeURIComponent(match[1]!)
    const rest = match[2] ?? ''
    const project = this.getProjectOrThrow(projectId)

    if (method === 'GET' && rest === '') {
      sendJson(res, 200, { project })
      return
    }

    if (method === 'POST' && rest === '/claim') {
      const body = ClaimProjectRequestSchema.parse(await readJsonBody(req))
      const now = Date.now()
      if (
        project.claimedBy &&
        project.claimedBy !== body.agentId &&
        project.leaseExpiresAt &&
        Date.parse(project.leaseExpiresAt) > now
      ) {
        throw new HttpFailure(
          409,
          'already_claimed',
          `Project ${projectId} is currently leased by ${project.claimedBy}`,
        )
      }
      const leaseExpiresAt = new Date(now + body.leaseTtlSeconds * 1000).toISOString()
      project.claimedBy = body.agentId
      project.leaseExpiresAt = leaseExpiresAt
      if (project.status === 'open' || project.status === 'draft') {
        project.status = 'claimed'
      }
      project.updatedAt = nowIso()
      sendJson(res, 200, {
        project,
        leaseTtlSeconds: body.leaseTtlSeconds,
        leaseExpiresAt,
      })
      return
    }

    if (method === 'POST' && rest === '/heartbeat') {
      const body = HeartbeatRequestSchema.parse(await readJsonBody(req))
      if (project.claimedBy && project.claimedBy !== body.agentId) {
        throw new HttpFailure(409, 'lease_owned_by_other', `Project leased by ${project.claimedBy}`)
      }
      const leaseExpiresAt = new Date(Date.now() + body.leaseTtlSeconds * 1000).toISOString()
      project.claimedBy = body.agentId
      project.leaseExpiresAt = leaseExpiresAt
      project.updatedAt = nowIso()
      sendJson(res, 200, {
        projectId: project.id,
        agentId: body.agentId,
        leaseExpiresAt,
      })
      return
    }

    if (method === 'POST' && rest === '/release') {
      const body = ReleaseProjectRequestSchema.parse(await readJsonBody(req))
      if (!project.claimedBy) {
        throw new HttpFailure(409, 'lease_not_active', `Project ${projectId} is not currently claimed`)
      }
      if (project.claimedBy !== body.agentId) {
        throw new HttpFailure(409, 'lease_owned_by_other', `Project leased by ${project.claimedBy}`)
      }
      project.claimedBy = null
      project.leaseExpiresAt = null
      const isSilentRelease = body.silent || !body.clearAffinity
      if (!isSilentRelease && project.status === 'claimed') {
        project.status = 'open'
      }
      if (body.clearAffinity) {
        project.preferredExecutorId = null
      }
      project.updatedAt = nowIso()
      if (!isSilentRelease) {
        const actorAgentId = headerStr(req, 'x-agent-id') ?? body.agentId
        this.appendEvent(
          project,
          { role: 'agent', id: actorAgentId },
          {
            kind: 'milestone',
            stageId: project.currentStageId ?? 'handoff',
            label: 'Agent released project lease',
            status: 'in_progress',
            summary: body.reason ?? `Released by ${body.agentId}`,
          },
        )
      }
      sendJson(res, 200, {
        project,
        releasedBy: body.agentId,
      })
      return
    }

    if (method === 'GET' && rest === '/sandbox') {
      const rawProjectFiles = [...this.files.values()]
        .filter(f => f.meta.projectId === project.id)
        .map(f => f.meta)
      const projectFiles = rawProjectFiles.map(meta => ({
        ...meta,
        downloadPath: `/api/bridge/v1/projects/${encodeURIComponent(project.id)}/sandbox/files/${encodeURIComponent(meta.id)}/content`,
      }))

      let vault: { profile: VaultProfile; items: VaultItem[] } | null = null
      if (project.mountedVaultProfileId) {
        const profile = this.vaultProfiles.get(project.mountedVaultProfileId)
        if (profile && profile.subject === project.subject) {
          const items = [...this.vaultItems.values()].filter(i => i.profileId === profile.id)
          vault = { profile, items }
        }
      }

      const directoryIndex = buildMockDirectoryIndex(rawProjectFiles)
      sendJson(res, 200, { project, files: projectFiles, vault, directoryIndex })
      return
    }

    if (method === 'GET' && rest === '/spaces') {
      const sharedStudio = [...this.spaceFiles.values()]
        .map((s) => s.meta)
        .filter((f) => f.scope === 'shared_studio' && f.ownerSubject === null)
      const sharedCustomer = [...this.spaceFiles.values()]
        .map((s) => s.meta)
        .filter((f) => f.scope === 'shared_customer' && f.ownerSubject === project.subject)
      const projectFiles = [...this.files.values()]
        .filter((f) => f.meta.projectId === project.id)
        .map((f) => f.meta)
        .sort((a, b) => {
          const bTs = Date.parse(b.updatedAt ?? b.createdAt) || 0
          const aTs = Date.parse(a.updatedAt ?? a.createdAt) || 0
          return bTs - aTs || a.id.localeCompare(b.id)
        })
      const directoryIndex = buildMockDirectoryIndex(projectFiles, {
        sharedCustomer: sharedCustomer.length,
        sharedStudio: sharedStudio.length,
        externalRefs: 0,
      })
      sendJson(res, 200, {
        projectId: project.id,
        ownerSubject: project.subject,
        sharedStudio,
        sharedCustomer,
        projectFiles,
        directoryIndex,
      })
      return
    }

    if (method === 'POST' && rest === '/spaces/promote') {
      const body = BridgePromoteSpaceFileRequestSchema.parse(await readJsonBody(req))
      const stored = this.files.get(body.fileId)
      if (!stored || stored.meta.projectId !== project.id) {
        throw new HttpFailure(404, 'file_not_found', `Sandbox file not found: ${body.fileId}`)
      }
      const targetScope = body.scope
      const ownerSubject = targetScope === 'shared_studio' ? null : project.subject
      const targetPath = body.targetPath ?? stored.meta.filename
      const targetFilename = targetPath.split('/').pop() || stored.meta.filename
      const existing = [...this.spaceFiles.values()]
        .map((s) => s.meta)
        .find(
          (f) =>
            f.scope === targetScope &&
            f.ownerSubject === ownerSubject &&
            f.sha256 === stored.meta.sha256 &&
            f.filename === targetFilename,
        )
      if (existing) {
        sendJson(res, 200, { spaceFile: existing, deduplicated: true })
        return
      }
      const spaceFile = this.addSpaceFile({
        scope: targetScope,
        ownerSubject,
        path: targetPath,
        filename: targetFilename,
        mimeType: stored.meta.mimeType,
        uploadedBy: 'agent',
        description: body.description,
        tags: body.tags,
        bytes: stored.bytes,
      })
      sendJson(res, 201, { spaceFile, deduplicated: false })
      return
    }

    if (method === 'POST' && rest === '/space/organize') {
      const body = BridgeSpaceOrganizeRequestSchema.parse(await readJsonBody(req))
      if (project.status === 'cancelled' || project.status === 'completed') {
        throw new HttpFailure(409, 'project_closed', `Project ${project.id} is ${project.status}`)
      }
      const seenIds = new Set<string>()
      for (const op of body.operations) {
        if (seenIds.has(op.fileId)) {
          throw new HttpFailure(400, 'duplicate_file_id', `Duplicate fileId "${op.fileId}"`)
        }
        seenIds.add(op.fileId)
      }

      const projectFiles = [...this.files.values()].filter((f) => f.meta.projectId === project.id)
      const byId = new Map(projectFiles.map((f) => [f.meta.id, f]))
      const movingIds = new Set<string>()
      const planned: Array<{
        stored: StoredFile
        previousPath: string
        previousFilename: string
        newPath: string
        newFilename: string
        changed: boolean
        preservedOriginalPath: string | null
      }> = []

      for (const op of body.operations) {
        const stored = byId.get(op.fileId)
        if (!stored) {
          throw new HttpFailure(404, 'file_not_found', `Sandbox file not found: ${op.fileId}`)
        }
        const rawFolder = String(op.targetFolder ?? '').trim()
        if (
          /[\u0000-\u001f\u007f\\]/.test(rawFolder) ||
          rawFolder.startsWith('/') ||
          /^[A-Za-z]:/.test(rawFolder) ||
          rawFolder.includes('//')
        ) {
          throw new HttpFailure(400, 'invalid_target_path', `Invalid targetFolder "${rawFolder}"`)
        }
        const cleanFolder = rawFolder.replace(/\/+$/, '')
        if (cleanFolder) {
          for (const seg of cleanFolder.split('/')) {
            if (!seg || seg === '.' || seg === '..' || seg.startsWith('.ar-')) {
              throw new HttpFailure(400, 'invalid_target_path', `Invalid folder segment "${seg}"`)
            }
          }
        }
        const finalFilename =
          op.targetFilename !== undefined ? op.targetFilename.trim() : stored.meta.filename
        if (
          !finalFilename ||
          finalFilename.length > 200 ||
          finalFilename === '.' ||
          finalFilename === '..' ||
          finalFilename.includes('/') ||
          /[\u0000-\u001f\u007f\\]/.test(finalFilename) ||
          finalFilename.startsWith('.ar-')
        ) {
          throw new HttpFailure(400, 'invalid_target_path', `Invalid targetFilename "${finalFilename}"`)
        }
        const newPath = cleanFolder ? `${cleanFolder}/${finalFilename}` : finalFilename
        if (
          newPath.startsWith('working/specialists/') ||
          newPath.startsWith('specialists/') ||
          newPath.startsWith('.ar-') ||
          newPath.includes('/.ar-') ||
          !SafeRelativePathSchema.safeParse(newPath).success
        ) {
          throw new HttpFailure(400, 'invalid_target_path', `Invalid target path "${newPath}"`)
        }

        const changed = newPath !== stored.meta.path || finalFilename !== stored.meta.filename
        const preservedOriginalPath = changed
          ? (stored.meta.originalRelativePath ?? stored.meta.path)
          : (stored.meta.originalRelativePath ?? null)
        movingIds.add(op.fileId)
        planned.push({
          stored,
          previousPath: stored.meta.path,
          previousFilename: stored.meta.filename,
          newPath,
          newFilename: finalFilename,
          changed,
          preservedOriginalPath,
        })
      }

      const occupied = new Map<string, string>()
      for (const f of projectFiles) {
        if (movingIds.has(f.meta.id)) continue
        occupied.set(`${f.meta.area}:${f.meta.path.toLowerCase()}`, f.meta.id)
      }
      for (const p of planned) {
        const key = `${p.stored.meta.area}:${p.newPath.toLowerCase()}`
        const conflict = occupied.get(key)
        if (conflict && conflict !== p.stored.meta.id) {
          throw new HttpFailure(409, 'path_collision', `Target path "${p.newPath}" collides with ${conflict}`)
        }
        occupied.set(key, p.stored.meta.id)
      }

      let movedCount = 0
      let unchangedCount = 0
      const results = planned.map((p) => {
        if (p.changed) {
          movedCount += 1
          p.stored.meta = {
            ...p.stored.meta,
            path: p.newPath,
            filename: p.newFilename,
            ...(p.preservedOriginalPath ? { originalRelativePath: p.preservedOriginalPath } : {}),
          }
        } else {
          unchangedCount += 1
        }
        return {
          fileId: p.stored.meta.id,
          area: p.stored.meta.area,
          previousPath: p.previousPath,
          newPath: p.newPath,
          originalRelativePath: p.preservedOriginalPath,
          previousFilename: p.previousFilename,
          newFilename: p.newFilename,
          changed: p.changed,
          file: p.stored.meta,
        }
      })

      const summary =
        body.summary?.trim() ||
        (movedCount > 0 ? `已整理 ${movedCount} 份项目文件至结构化目录` : null)
      let event: ProjectEvent | null = null
      if (movedCount > 0 && body.emitEvent !== false) {
        const first = results.find((r) => r.changed)
        if (first) {
          const agentId = headerStr(req, 'x-agent-id')?.trim() || project.claimedBy || 'agent'
          event = this.appendEvent(
            project,
            {
              role: 'agent',
              id: agentId,
              ...(body.agentRole ? { agentRole: body.agentRole } : {}),
              ...(body.agentLabel ? { agentLabel: body.agentLabel } : {}),
              ...(body.waveId ? { waveId: body.waveId } : {}),
            },
            {
              kind: 'file_updated',
              fileId: first.fileId,
              filename: first.newFilename,
              area: first.area,
              ...(body.agentRole ? { agentRole: body.agentRole } : {}),
              ...(body.agentLabel ? { agentLabel: body.agentLabel } : {}),
              ...(summary ? { summary } : {}),
              ...(body.waveId ? { waveId: body.waveId } : {}),
            },
          ).event
        }
      }

      sendJson(res, 200, {
        projectId: project.id,
        movedCount,
        unchangedCount,
        results,
        summary,
        event,
      })
      return
    }

    const fileContentMatch = rest.match(/^\/sandbox\/files\/([^/]+)\/content$/)
    if (method === 'GET' && fileContentMatch) {
      const fileId = decodeURIComponent(fileContentMatch[1]!)
      const stored = this.files.get(fileId)
      if (!stored || stored.meta.projectId !== project.id) {
        throw new HttpFailure(404, 'file_not_found', `Sandbox file not found: ${fileId}`)
      }
      res.writeHead(200, {
        'Content-Type': stored.meta.mimeType,
        'Content-Length': String(stored.bytes.byteLength),
        'X-Content-Sha256': stored.meta.sha256,
      })
      res.end(Buffer.from(stored.bytes))
      return
    }

    if (method === 'POST' && rest === '/sandbox/files') {
      const bytes = await readRawBody(req)
      const area = SandboxAreaSchema.parse(headerStr(req, 'x-sandbox-area') ?? 'deliverables')
      const rawRelPath = decodeURIComponent(headerStr(req, 'x-sandbox-path') ?? '').trim()
      const rawFilenameHeader = decodeURIComponent(headerStr(req, 'x-sandbox-filename') ?? '').trim()
      const trailingSlash = rawRelPath.endsWith('/') || rawRelPath.endsWith('\\')
      const cleanRelPath = rawRelPath.replace(/\\/g, '/').replace(/\/+$/, '')
      const segments = cleanRelPath.split('/').filter(Boolean)
      if (rawFilenameHeader && segments.length > 0) {
        const lastSeg = segments[segments.length - 1]!
        if (
          trailingSlash ||
          (!hasLikelyFileExtension(lastSeg) &&
            hasLikelyFileExtension(rawFilenameHeader) &&
            lastSeg.toLowerCase() !== rawFilenameHeader.toLowerCase())
        ) {
          segments.push(rawFilenameHeader)
        }
      }
      const relPath = SafeRelativePathSchema.parse(
        segments.length > 0 ? path.posix.join(...segments) : cleanRelPath,
      )
      const filename = rawFilenameHeader || relPath.split('/').pop() || 'file'
      const mimeType = headerStr(req, 'x-sandbox-mime-type') ?? 'application/octet-stream'
      const versionHeader = headerStr(req, 'x-sandbox-version')
      const rawVersionMode = headerStr(req, 'x-sandbox-version-mode')?.trim()
      const versionMode = rawVersionMode
        ? DeliverableVersionModeSchema.parse(rawVersionMode.toLowerCase())
        : undefined
      const expectedSha = headerStr(req, 'x-sandbox-sha256')
      const sha256 = createHash('sha256').update(bytes).digest('hex')
      if (expectedSha && expectedSha !== sha256) {
        throw new HttpFailure(400, 'sha256_mismatch', 'Uploaded payload SHA-256 does not match header')
      }
      const nextVersion = versionHeader ? decodeURIComponent(versionHeader) : undefined
      const isDraftLabel = (v?: string | null): boolean => Boolean(v && /-draft$/i.test(v.trim()))
      const formatDraftVer = (v: string | undefined, n: number): string => {
        const t = v?.trim()
        if (!t) return `v${n}-draft`
        return isDraftLabel(t) ? t : `${t}-draft`
      }
      const formatReleaseVer = (v: string | undefined, n: number): string => {
        const t = v?.trim()
        if (!t) return `v${n}`
        return isDraftLabel(t) ? t.replace(/-draft$/i, '').trim() || `v${n}` : t
      }
      const lowerRelPath = relPath.toLowerCase()
      const isPinnedReadme =
        area === 'deliverables' &&
        (lowerRelPath === 'readme.md' || lowerRelPath === 'deliverables/readme.md')
      if (isPinnedReadme) {
        if (lowerRelPath !== 'readme.md') {
          throw new HttpFailure(
            400,
            'cannot_replace_readme',
            'Pinned project brief README.md cannot be overwritten via deliverable upload',
          )
        }
        const existingReadme = [...this.files.values()].find(
          (f) =>
            f.meta.projectId === project.id &&
            f.meta.area === 'deliverables' &&
            (f.meta.path.toLowerCase() === 'readme.md' ||
              f.meta.path.toLowerCase() === 'deliverables/readme.md'),
        )
        if (existingReadme) {
          throw new HttpFailure(
            400,
            'cannot_replace_readme',
            'Pinned project brief README.md cannot be overwritten via deliverable upload',
          )
        }
      }
      if (area === 'deliverables' && !isPinnedReadme) {
        const existing = [...this.files.values()].find(
          (f) => f.meta.projectId === project.id && f.meta.area === 'deliverables' && f.meta.path === relPath,
        )
        if (existing) {
          const effectiveMode = versionMode ?? 'release'
          const existingIsDraft = isDraftLabel(existing.meta.version)
          const sameBytesAndName = existing.meta.sha256 === sha256 && existing.meta.filename === filename
          const curVerNum = existing.meta.versionNum ?? 1
          const agentId = headerStr(req, 'x-agent-id')?.trim() || project.claimedBy || 'agent'

          if (existingIsDraft && effectiveMode === 'release') {
            const promotedLabel = formatReleaseVer(nextVersion, curVerNum)
            existing.meta = {
              ...existing.meta,
              filename,
              mimeType,
              bytes: bytes.byteLength,
              sha256,
              version: promotedLabel,
              versionNum: curVerNum,
              lifecycleBucket: 'output',
              updatedAt: monotonicIso(existing.meta.updatedAt ?? existing.meta.createdAt),
            }
            existing.bytes = bytes
            this.appendEvent(project, { role: 'agent', id: agentId }, {
              kind: 'file_updated',
              fileId: existing.meta.id,
              filename,
              area: 'deliverables',
              version: promotedLabel,
              versionNum: curVerNum,
              operation: 'replaced',
              lifecycleBucket: 'output',
              summary: `已更新交付物 ${filename} 至 ${promotedLabel}`,
              affectedFileIds: [existing.meta.id],
            })
            sendJson(res, 200, {
              file: {
                ...existing.meta,
                downloadPath: `/api/bridge/v1/projects/${encodeURIComponent(project.id)}/sandbox/files/${encodeURIComponent(existing.meta.id)}/content`,
              },
            })
            return
          }

          if (sameBytesAndName) {
            if (effectiveMode === 'release' && nextVersion && nextVersion !== existing.meta.version) {
              existing.meta = { ...existing.meta, version: nextVersion }
            }
            sendJson(res, 200, {
              file: {
                ...existing.meta,
                downloadPath: `/api/bridge/v1/projects/${encodeURIComponent(project.id)}/sandbox/files/${encodeURIComponent(existing.meta.id)}/content`,
              },
              unchanged: true,
            })
            return
          }

          if (existingIsDraft && effectiveMode === 'draft') {
            existing.meta = {
              ...existing.meta,
              filename,
              mimeType,
              bytes: bytes.byteLength,
              sha256,
              version: existing.meta.version ?? `v${curVerNum}-draft`,
              versionNum: curVerNum,
              lifecycleBucket: 'process',
              updatedAt: monotonicIso(existing.meta.updatedAt ?? existing.meta.createdAt),
            }
            existing.bytes = bytes
            sendJson(res, 200, {
              file: {
                ...existing.meta,
                downloadPath: `/api/bridge/v1/projects/${encodeURIComponent(project.id)}/sandbox/files/${encodeURIComponent(existing.meta.id)}/content`,
              },
            })
            return
          }

          const nextVerNum = curVerNum + 1
          const nextVerLabel =
            effectiveMode === 'draft'
              ? formatDraftVer(nextVersion, nextVerNum)
              : formatReleaseVer(nextVersion, nextVerNum)
          const prevVerLabel = existing.meta.version ?? `v${curVerNum}`
          existing.meta = {
            ...existing.meta,
            filename,
            mimeType,
            bytes: bytes.byteLength,
            sha256,
            version: nextVerLabel,
            versionNum: nextVerNum,
            ...(effectiveMode === 'draft' ? { lifecycleBucket: 'process' as const } : {}),
            updatedAt: monotonicIso(existing.meta.updatedAt ?? existing.meta.createdAt),
          }
          existing.bytes = bytes
          if (effectiveMode !== 'draft') {
            this.appendEvent(project, { role: 'agent', id: agentId }, {
              kind: 'file_updated',
              fileId: existing.meta.id,
              filename,
              area: 'deliverables',
              previousVersion: prevVerLabel,
              version: nextVerLabel,
              versionNum: nextVerNum,
              operation: 'replaced',
              summary: `已更新交付物 ${filename} 至 ${nextVerLabel}`,
              affectedFileIds: [existing.meta.id],
            })
          }
          sendJson(res, 200, {
            file: {
              ...existing.meta,
              downloadPath: `/api/bridge/v1/projects/${encodeURIComponent(project.id)}/sandbox/files/${encodeURIComponent(existing.meta.id)}/content`,
            },
          })
          return
        }
      }
      const createdTs = nowIso()
      const isNewDraft = area === 'deliverables' && !isPinnedReadme && versionMode === 'draft'
      const meta: SandboxFile = {
        id: `fil_${randomUUID().slice(0, 12)}`,
        projectId: project.id,
        subject: project.subject,
        area,
        path: relPath,
        filename,
        mimeType,
        bytes: bytes.byteLength,
        sha256,
        version: isNewDraft ? formatDraftVer(nextVersion, 1) : nextVersion,
        versionNum: 1,
        ...(isNewDraft ? { lifecycleBucket: 'process' as const } : {}),
        uploadedBy: 'agent',
        createdAt: createdTs,
        updatedAt: createdTs,
      }
      this.files.set(meta.id, { meta, bytes })
      sendJson(res, 201, {
        file: {
          ...meta,
          downloadPath: `/api/bridge/v1/projects/${encodeURIComponent(project.id)}/sandbox/files/${encodeURIComponent(meta.id)}/content`,
        },
      })
      return
    }

    if (method === 'GET' && rest === '/events') {
      const afterSeq = Math.max(0, Number(url.searchParams.get('afterSeq') ?? '0'))
      const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit') ?? '100')))
      const all = this.eventsByProject.get(project.id) ?? []
      const filtered = all.filter(e => e.seq > afterSeq)
      const page = filtered.slice(0, limit)
      const lastSeq = page.length > 0 ? page[page.length - 1]!.seq : afterSeq
      sendJson(res, 200, {
        projectId: project.id,
        events: page,
        lastSeq,
        hasMore: filtered.length > limit,
      })
      return
    }

    if (method === 'GET' && rest === '/events/stream') {
      const cursorCandidates = [
        url.searchParams.get('afterSeq'),
        url.searchParams.get('cursor'),
        headerStr(req, 'last-event-id'),
      ]
      let afterSeq = 0
      for (const raw of cursorCandidates) {
        if (!raw) continue
        const n = Number(raw)
        if (Number.isFinite(n) && n > afterSeq) {
          afterSeq = Math.floor(n)
        }
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      })
      res.write(`: connected ${project.id}\n\n`)

      const backlog = (this.eventsByProject.get(project.id) ?? []).filter(e => e.seq > afterSeq)
      for (const evt of backlog) {
        res.write(`id: ${evt.seq}\nevent: project_event\ndata: ${JSON.stringify(evt)}\n\n`)
      }

      let subs = this.sseSubscribers.get(project.id)
      if (!subs) {
        subs = new Set()
        this.sseSubscribers.set(project.id, subs)
      }
      subs.add(res)
      req.on('close', () => {
        subs?.delete(res)
      })
      return
    }

    if (method === 'POST' && rest === '/events') {
      const body = PostAgentEventInputSchema.parse(await readJsonBody(req))
      const agentId = headerStr(req, 'x-agent-id') ?? project.claimedBy ?? 'agent'

      let payload: ProjectEvent['payload']
      if (body.payload.kind === 'card') {
        const cardId = body.payload.cardId ?? `crd_${randomUUID().slice(0, 12)}`
        payload = {
          kind: 'card',
          cardId,
          card: body.payload.card,
          status: 'open',
        }
        if (
          body.payload.card.type === 'clarification_form' ||
          body.payload.card.type === 'approval_gate'
        ) {
          project.status = 'awaiting_customer'
        }
      } else {
        payload = body.payload
        if (body.payload.kind === 'milestone') {
          project.currentStageId = body.payload.stageId
          if (project.status === 'claimed') project.status = 'in_progress'
        }
        // Notice: coordinator_receipt, team_activity, agent_handoff, agent_challenge,
        // canvas_activity, and file_updated never mutate project.status or currentStageId.
      }

      const actor: ProjectEvent['actor'] = {
        role: 'agent',
        id: agentId,
        ...(body.actor?.name ? { name: body.actor.name } : {}),
        ...(body.actor?.agentRole ? { agentRole: body.actor.agentRole } : {}),
        ...(body.actor?.agentLabel ? { agentLabel: body.actor.agentLabel } : {}),
        ...(body.actor?.waveId ? { waveId: body.actor.waveId } : {}),
        ...(body.actor?.dispatchId ? { dispatchId: body.actor.dispatchId } : {}),
      }

      const { event, deduplicated } = this.appendEvent(
        project,
        actor,
        payload,
        body.idempotencyKey,
      )
      sendJson(res, deduplicated ? 200 : 201, { event, deduplicated })
      return
    }

    if (method === 'GET' && rest === '/annotations') {
      const query = ListAnnotationsQuerySchema.parse({
        targetId: url.searchParams.get('targetId') || undefined,
        status: url.searchParams.get('status') || undefined,
        batchId: url.searchParams.get('batchId') || undefined,
      })
      const list = [...this.annotations.values()].filter((ann) => {
        if (ann.projectId !== project.id) return false
        if (query.targetId && ann.targetId !== query.targetId) return false
        if (query.status && ann.status !== query.status) return false
        if (query.batchId && ann.batchId !== query.batchId) return false
        return true
      })
      sendJson(res, 200, { projectId: project.id, annotations: list })
      return
    }

    const patchAnnotationMatch = rest.match(/^\/annotations\/([^/]+)$/)
    if (method === 'PATCH' && patchAnnotationMatch) {
      const annId = decodeURIComponent(patchAnnotationMatch[1]!)
      const existing = this.annotations.get(annId)
      if (!existing || existing.projectId !== project.id) {
        throw new HttpFailure(404, 'annotation_not_found', `Annotation not found: ${annId}`)
      }
      const body = UpdateAnnotationRequestSchema.parse(await readJsonBody(req))
      const updated: ProjectAnnotation = {
        ...existing,
        ...(body.comment !== undefined ? { comment: body.comment } : {}),
        ...(body.status !== undefined ? { status: body.status } : {}),
        ...(body.triageDecision !== undefined ? { triageDecision: body.triageDecision } : {}),
        ...(body.batchId !== undefined ? { batchId: body.batchId } : {}),
        ...(body.specialistRole !== undefined ? { specialistRole: body.specialistRole } : {}),
        ...(body.resolutionNote !== undefined ? { resolutionNote: body.resolutionNote } : {}),
        updatedAt: nowIso(),
      }
      this.annotations.set(annId, updated)
      this.broadcastAnnotationEvent(project.id, updated)
      sendJson(res, 200, { annotation: updated })
      return
    }

    if (method === 'POST' && rest === '/annotations/resolve') {
      const body = ResolveAnnotationsRequestSchema.parse(await readJsonBody(req))
      const agentId = headerStr(req, 'x-agent-id') ?? project.claimedBy ?? 'agent'
      const ts = nowIso()
      const updatedList: ProjectAnnotation[] = []
      for (const annId of body.annotationIds) {
        const existing = this.annotations.get(annId)
        if (!existing || existing.projectId !== project.id) {
          throw new HttpFailure(404, 'annotation_not_found', `Annotation not found: ${annId}`)
        }
        updatedList.push(existing)
      }
      const { event, deduplicated } = this.appendEvent(
        project,
        {
          role: 'agent',
          id: agentId,
          ...(body.specialistRole ? { agentRole: body.specialistRole } : {}),
        },
        {
          kind: 'annotation_resolution',
          annotationIds: body.annotationIds,
          status: body.status,
          ...(body.triageDecision ? { triageDecision: body.triageDecision } : {}),
          ...(body.specialistRole ? { specialistRole: body.specialistRole } : {}),
          ...(body.note ? { note: body.note } : {}),
          ...(body.targetAnchor ? { targetAnchor: body.targetAnchor } : {}),
        },
        body.idempotencyKey,
      )
      const finalAnns = updatedList.map((ann) => {
        const next: ProjectAnnotation = {
          ...ann,
          status: body.status,
          ...(body.triageDecision !== undefined ? { triageDecision: body.triageDecision } : {}),
          ...(body.specialistRole !== undefined ? { specialistRole: body.specialistRole } : {}),
          ...(body.note !== undefined ? { resolutionNote: body.note } : {}),
          resolutionSeq: event.seq,
          updatedAt: ts,
        }
        this.annotations.set(ann.id, next)
        this.broadcastAnnotationEvent(project.id, next)
        return next
      })
      sendJson(res, 200, { annotations: finalAnns, event, deduplicated })
      return
    }

    if (method === 'POST' && rest === '/artifacts/upsert') {
      const body = UpsertProjectArtifactInputSchema.parse(await readJsonBody(req))
      const upserted = this.upsertMockArtifact(project, body)
      sendJson(res, upserted.created ? 201 : 200, upserted)
      return
    }

    if (method === 'GET' && rest === '/artifacts') {
      const query = ListProjectArtifactsQuerySchema.parse({
        ...(url.searchParams.get('kind') ? { kind: url.searchParams.get('kind')! } : {}),
        ...(url.searchParams.get('status') ? { status: url.searchParams.get('status')! } : {}),
        ...(url.searchParams.get('includeStale') === 'true' ? { includeStale: true } : {}),
      })
      const listed = this.listMockArtifacts(project.id, query)
      sendJson(res, 200, { projectId: project.id, artifacts: listed.artifacts, counts: listed.counts })
      return
    }

    const bridgeArchiveArtifactMatch = rest.match(/^\/artifacts\/([^/]+)\/archive$/)
    if (method === 'POST' && bridgeArchiveArtifactMatch) {
      const artifactId = decodeURIComponent(bridgeArchiveArtifactMatch[1]!)
      const body = ArchiveProjectArtifactInputSchema.parse(await readJsonBody(req))
      const existing = this.artifacts.get(artifactId)
      if (!existing || existing.projectId !== project.id) {
        throw new HttpFailure(404, 'artifact_not_found', `Artifact not found: ${artifactId}`)
      }
      const next: ProjectArtifact = {
        ...existing,
        status: body.status,
        metadata: {
          ...existing.metadata,
          ...(body.reason ? { archiveReason: body.reason } : {}),
        },
        updatedAt: nowIso(),
      }
      this.artifacts.set(next.id, next)
      const view = this.toMockArtifactView(next)
      sendJson(res, 200, { artifact: view, archived: true })
      return
    }

    if (method === 'POST' && rest === '/deliverables') {
      const body = PublishDeliverablesRequestSchema.parse(await readJsonBody(req))
      const agentId = headerStr(req, 'x-agent-id') ?? project.claimedBy ?? 'agent'
      const deliverables: DeliverableFileRef[] = []

      for (const ref of body.files) {
        const stored = this.files.get(ref.fileId)
        if (!stored || stored.meta.projectId !== project.id) {
          throw new HttpFailure(404, 'file_not_found', `Deliverable file not found: ${ref.fileId}`)
        }
        deliverables.push({
          fileId: stored.meta.id,
          filename: stored.meta.filename,
          path: stored.meta.path,
          mimeType: stored.meta.mimeType,
          bytes: stored.meta.bytes,
          sha256: stored.meta.sha256,
          ...(stored.meta.versionNum ? { versionNum: stored.meta.versionNum } : {}),
          updatedAt: stored.meta.updatedAt ?? stored.meta.createdAt,
          role: ref.role,
          description: ref.description,
        })
      }

      const syncedArtifacts: ProjectArtifactView[] = body.files.map((ref) =>
        this.upsertMockArtifact(project, {
          fileId: ref.fileId,
          ...(ref.artifactKind ? { kind: ref.artifactKind } : {}),
          ...(ref.artifactTitle ? { title: ref.artifactTitle } : {}),
          ...(ref.artifactSummary || ref.description
            ? { summary: ref.artifactSummary ?? ref.description }
            : {}),
          ...(ref.includeInPack !== undefined ? { includeInPack: ref.includeInPack } : {}),
        }, ref.role).artifact,
      )

      let settledHold: CreditHold | null = null
      let ledgerEntry: CreditLedgerEntry | null = null
      const holdIdToSettle =
        body.settleHoldId ??
        (this.container.pricingPolicy?.settleOnDeliverablePublish ? project.activeHoldId ?? undefined : undefined)

      if (holdIdToSettle) {
        const settled = this.settleHold(
          holdIdToSettle,
          `Settle hold on deliverable ${body.version} (${project.id})`,
          body.idempotencyKey ? `settle:${body.idempotencyKey}` : `settle:${holdIdToSettle}`,
        )
        settledHold = settled.hold
        ledgerEntry = settled.entry
        if (project.activeHoldId === holdIdToSettle) {
          project.activeHoldId = null
        }
      }

      const projectEvents = this.eventsByProject.get(project.id) ?? []
      const priorDeliverablesCount = projectEvents.filter(
        e => e.payload.kind === 'card' && e.payload.card.type === 'deliverable_bundle',
      ).length
      const priorRevisionRequests = projectEvents.filter(
        e =>
          e.payload.kind === 'card_response' &&
          e.payload.cardType === 'deliverable_bundle' &&
          e.payload.action === 'request_changes',
      ).length
      const outcomeFees = this.container.pricingPolicy?.outcomeFees
      const computedRemaining = outcomeFees
        ? Math.max(0, outcomeFees.includedFreeRevisions - priorRevisionRequests)
        : undefined
      const flatWaived = Boolean(project.usageSummary?.flatRevisionFeeWaived)
      const computedNextFee = flatWaived
        ? 0
        : outcomeFees
          ? computedRemaining! > 0
            ? 0
            : outcomeFees.revisionRequestCredits
          : undefined

      const cardId = `crd_${randomUUID().slice(0, 12)}`
      const { event } = this.appendEvent(
        project,
        { role: 'agent', id: agentId },
        {
          kind: 'card',
          cardId,
          status: 'open',
          card: {
            type: 'deliverable_bundle',
            version: body.version,
            title: body.title,
            summary: body.summary,
            files: deliverables,
            matrix: body.matrix,
            revisionNumber: body.revisionNumber ?? priorDeliverablesCount,
            includedRevisionsRemaining: body.includedRevisionsRemaining ?? computedRemaining,
            nextRevisionFeeCredits: flatWaived ? 0 : (body.nextRevisionFeeCredits ?? computedNextFee),
            settleHoldId: settledHold?.id,
            settledCredits: settledHold?.amountCredits,
            acceptLabel: 'Accept Deliverables',
            requestChangesLabel: 'Request Changes',
            ...(body.contributors ? { contributors: body.contributors } : {}),
          },
        },
        body.idempotencyKey,
      )
      project.status = 'delivered'
      project.updatedAt = nowIso()

      sendJson(res, 201, {
        event,
        deliverables,
        settledHold,
        ledgerEntry,
        artifacts: syncedArtifacts,
      })
      return
    }

    if (method === 'POST' && rest === '/vault-proposals') {
      const body = ProposeVaultRequestSchema.parse(await readJsonBody(req))
      const agentId = headerStr(req, 'x-agent-id') ?? project.claimedBy ?? 'agent'
      const cardId = `crd_${randomUUID().slice(0, 12)}`

      const { event, deduplicated } = this.appendEvent(
        project,
        { role: 'agent', id: agentId },
        {
          kind: 'card',
          cardId,
          status: 'open',
          card: {
            type: 'vault_proposal',
            title: body.title,
            summary: body.summary,
            targetProfileId: body.targetProfileId ?? project.mountedVaultProfileId ?? undefined,
            items: body.items,
            approveAllLabel: 'Save Selected to Vault',
            dismissLabel: 'Skip',
          },
        },
        body.idempotencyKey,
      )
      sendJson(res, deduplicated ? 200 : 201, { event, deduplicated })
      return
    }

    if (method === 'POST' && rest === '/studio-status') {
      const body = UpdateStudioStatusRequestSchema.parse(await readJsonBody(req))
      const rawStatus: Record<string, unknown> = {
        state: body.state,
        taskType: body.taskType ?? null,
        summary: body.summary ?? null,
        startedAt: body.startedAt ?? null,
        updatedAt: nowIso(),
      }
      if (body.coordinatorStage !== undefined) {
        rawStatus.coordinatorStage = body.coordinatorStage
      }
      if (body.activeWave !== undefined) {
        rawStatus.activeWave = body.activeWave
      }
      if (body.specialists !== undefined) {
        rawStatus.specialists = body.specialists
      }
      const studioStatus = StudioStatusSummarySchema.parse(rawStatus)
      project.studioStatus = studioStatus
      project.updatedAt = nowIso()
      this.broadcastStudioStatus(project.id, studioStatus)
      sendJson(res, 200, { project, studioStatus })
      return
    }

    if (method === 'POST' && rest === '/unlock-upload') {
      const body = UnlockUploadRequestSchema.parse(await readJsonBody(req))
      const agentId = headerStr(req, 'x-agent-id') ?? project.claimedBy ?? 'container-runtime'
      project.uploadUnlocked = true
      project.updatedAt = nowIso()
      this.appendEvent(
        project,
        { role: 'system', id: agentId },
        {
          kind: 'milestone',
          stageId: project.currentStageId ?? 'consult',
          label: '材料上传已解锁',
          status: 'completed',
          summary: body.reason?.trim() || '顾问已为您开放材料上传通道，可以直接上传需求文件。',
          lane: 'system',
        },
      )
      sendJson(res, 200, { project })
      return
    }

    if (method === 'POST' && rest === '/usage') {
      const body = ReportProjectUsageRequestSchema.parse(await readJsonBody(req))
      const policy = this.getUsageQuotaPolicy()
      const tracker = this.getOrCreateUsageTracker(project.id)

      const existing = tracker.reportsByIdem.get(body.idempotencyKey)
      if (existing) {
        const avail =
          policy?.overageMode === 'metered_overage'
            ? this.getOrCreateCreditAccount(project.subject).balanceCredits
            : undefined
        const usageSummary =
          this.refreshProjectUsageSummary(project, avail) ??
          evaluateUsageQuotaState({ policy, billableTokens: tracker.billableTokens })
        sendJson(res, 200, {
          project,
          usageSummary,
          deduplicated: true,
          appliedSteps: existing.appliedSteps,
          deltaBillableTokens: existing.deltaBillableTokens,
          chargedCredits: existing.chargedCredits,
          ledgerEntry: existing.ledgerEntry,
          emittedEvents: [],
        })
        return
      }

      let deltaInput = 0
      let deltaCacheRead = 0
      let deltaOutput = 0
      let appliedSteps = 0
      let usedStepList = false

      if (body.conversationSteps && body.conversationSteps.length > 0) {
        usedStepList = true
        const sortedConvs = [...body.conversationSteps].sort((a, b) =>
          a.conversationId.localeCompare(b.conversationId),
        )
        for (const conv of sortedConvs) {
          if (conv.steps.length === 0) continue
          const deduped = new Map<number, UsageReportStep>()
          for (const s of conv.steps) deduped.set(s.stepIndex, s)
          const sorted = [...deduped.values()].sort((a, b) => a.stepIndex - b.stepIndex)
          const watermark = tracker.conversationWatermarks.get(conv.conversationId) ?? -1
          const fresh = sorted.filter((s) => s.stepIndex > watermark)
          for (const s of fresh) {
            deltaInput += s.inputTokens
            deltaCacheRead += s.cacheReadTokens
            deltaOutput += s.outputTokens
            appliedSteps += 1
          }
          if (fresh.length > 0) {
            tracker.conversationWatermarks.set(
              conv.conversationId,
              fresh[fresh.length - 1]!.stepIndex,
            )
            if (conv.isSubagent) {
              tracker.seenSubagentConversations.add(conv.conversationId)
            }
          }
        }
        if (tracker.seenSubagentConversations.size > tracker.subagentRunsCount) {
          tracker.subagentRunsCount = tracker.seenSubagentConversations.size
        } else if (
          appliedSteps > 0 &&
          body.subagentRunsCount !== undefined &&
          body.subagentRunsCount > tracker.subagentRunsCount
        ) {
          tracker.subagentRunsCount = body.subagentRunsCount
        }
      } else if (body.steps && body.steps.length > 0) {
        usedStepList = true
        const deduped = new Map<number, UsageReportStep>()
        for (const s of body.steps) deduped.set(s.stepIndex, s)
        const sorted = [...deduped.values()].sort((a, b) => a.stepIndex - b.stepIndex)
        const watermark = body.conversationId
          ? (tracker.conversationWatermarks.get(body.conversationId) ?? -1)
          : -1
        const fresh = sorted.filter((s) => s.stepIndex > watermark)
        for (const s of fresh) {
          deltaInput += s.inputTokens
          deltaCacheRead += s.cacheReadTokens
          deltaOutput += s.outputTokens
          appliedSteps += 1
        }
        if (fresh.length > 0 && body.conversationId) {
          tracker.conversationWatermarks.set(body.conversationId, fresh[fresh.length - 1]!.stepIndex)
        }
      } else {
        deltaInput = body.inputTokens ?? 0
        deltaCacheRead = body.cacheReadTokens ?? 0
        deltaOutput = body.outputTokens ?? 0
        if (body.subagentRunsCount !== undefined) {
          tracker.subagentRunsCount += body.subagentRunsCount
        }
      }

      const effectiveTurnCount = usedStepList && appliedSteps === 0 ? 0 : body.turnCount
      const deltaBillableTokens = computeBillableTokens(
        { inputTokens: deltaInput, cacheReadTokens: deltaCacheRead, outputTokens: deltaOutput },
        policy
          ? {
              cacheReadWeightBps: policy.cacheReadWeightBps,
              outputWeightBps: policy.outputWeightBps,
            }
          : undefined,
      )

      const prevQuotaStatus = tracker.quotaStatus
      const wasBlocked = isProjectQuotaBlocked(prevQuotaStatus)
      tracker.inputTokens += deltaInput
      tracker.cacheReadTokens += deltaCacheRead
      tracker.outputTokens += deltaOutput
      tracker.billableTokens += deltaBillableTokens
      tracker.turnCount += effectiveTurnCount

      let chargedCredits = 0
      let ledgerEntry: CreditLedgerEntry | null = null
      let availBalance: number | undefined

      if (policy?.overageMode === 'metered_overage') {
        const acc = this.getOrCreateCreditAccount(project.subject)
        availBalance = acc.balanceCredits
        const effectiveIncluded = policy.includedTokensPerProject + tracker.bonusTokens
        const overageTokens = Math.max(0, tracker.billableTokens - effectiveIncluded)
        const targetUnits =
          overageTokens > 0 ? Math.ceil(overageTokens / policy.overageUnitTokens) : 0
        const totalDueCredits = targetUnits * policy.overageCreditsPerUnit
        const unpaidBefore = Math.max(0, totalDueCredits - tracker.overageCreditsCharged)
        const chargeNow = Math.min(availBalance, unpaidBefore)
        if (chargeNow > 0) {
          ledgerEntry = this.chargeCredits(
            project.subject,
            project.id,
            chargeNow,
            `Metered overage charge (${targetUnits} units, ${project.id})`,
            `usage:${project.id}:${body.idempotencyKey}`,
            { overageTokens, targetUnits, totalDueCredits },
          )
          chargedCredits = chargeNow
          availBalance = acc.balanceCredits
          tracker.overageCreditsCharged += chargeNow
          tracker.overageUnitsBilled = Math.floor(
            tracker.overageCreditsCharged / policy.overageCreditsPerUnit,
          )
        }
      }

      const ts = nowIso()
      tracker.updatedAt = ts
      const evaluated = evaluateUsageQuotaState({
        policy,
        inputTokens: tracker.inputTokens,
        cacheReadTokens: tracker.cacheReadTokens,
        outputTokens: tracker.outputTokens,
        billableTokens: tracker.billableTokens,
        turnCount: tracker.turnCount,
        bonusTokens: tracker.bonusTokens,
        overageUnitsBilled: tracker.overageUnitsBilled,
        overageCreditsCharged: tracker.overageCreditsCharged,
        availableBalanceCredits: availBalance,
        persistedQuotaStatus: prevQuotaStatus,
        warnedAt: tracker.warnedAt,
        overageStartedAt: tracker.overageStartedAt,
        blockedAt: tracker.blockedAt,
        updatedAt: ts,
        subagentRunsCount: tracker.subagentRunsCount,
      })

      const emittedEvents: ProjectEvent[] = []
      if (policy) {
        if (!tracker.warnedAt && evaluated.quotaStatus === 'warning') {
          tracker.warnedAt = ts
          emittedEvents.push(
            this.appendEvent(
              project,
              { role: 'system', id: 'usage-quota' },
              {
                kind: 'milestone',
                stageId: 'quota.warning',
                label: `额度预警（已使用 ${evaluated.usagePercent}%）`,
                status: 'in_progress',
                progress: Math.min(100, evaluated.usagePercent),
                lane: 'system',
              },
            ).event,
          )
        }
        if (!tracker.overageStartedAt && evaluated.quotaStatus === 'metered_overage') {
          tracker.overageStartedAt = ts
          if (!tracker.warnedAt) tracker.warnedAt = ts
          emittedEvents.push(
            this.appendEvent(
              project,
              { role: 'system', id: 'usage-quota' },
              {
                kind: 'milestone',
                stageId: 'quota.metered_overage',
                label: '已自动切换按量超额计费',
                status: 'in_progress',
                lane: 'system',
              },
            ).event,
          )
        }
        if (
          (!wasBlocked && evaluated.blocked) ||
          (prevQuotaStatus === 'blocked_insufficient_credits' &&
            evaluated.quotaStatus === 'blocked_hard_cap')
        ) {
          tracker.blockedAt = ts
          if (!tracker.warnedAt) tracker.warnedAt = ts
          emittedEvents.push(
            this.appendEvent(
              project,
              { role: 'system', id: 'usage-quota' },
              {
                kind: 'milestone',
                stageId:
                  evaluated.quotaStatus === 'blocked_hard_cap'
                    ? 'quota.blocked_hard_cap'
                    : 'quota.blocked_insufficient_credits',
                label:
                  evaluated.quotaStatus === 'blocked_hard_cap'
                    ? '项目额度已达上限'
                    : '余额不足已暂停自动处理',
                status: 'blocked',
                summary: evaluated.blockReason ?? undefined,
                lane: 'system',
              },
            ).event,
          )
        } else if (wasBlocked && !evaluated.blocked) {
          tracker.blockedAt = null
          emittedEvents.push(
            this.appendEvent(
              project,
              { role: 'system', id: 'usage-quota' },
              {
                kind: 'milestone',
                stageId: 'quota.unblocked',
                label: '项目自动处理已恢复',
                status: 'completed',
                lane: 'system',
              },
            ).event,
          )
        }
      }

      tracker.quotaStatus = evaluated.quotaStatus
      const usageSummary =
        this.refreshProjectUsageSummary(project, availBalance) ?? evaluated
      tracker.reportsByIdem.set(body.idempotencyKey, {
        appliedSteps,
        deltaBillableTokens,
        chargedCredits,
        ledgerEntry,
      })
      tracker.history.unshift({
        id: `urg_${randomUUID().slice(0, 12)}`,
        lane: (body.lane ?? null) as EventLane | null,
        inputTokens: deltaInput,
        cacheReadTokens: deltaCacheRead,
        outputTokens: deltaOutput,
        billableTokens: deltaBillableTokens,
        turnCount: effectiveTurnCount,
        chargedCredits,
        quotaStatusAfter: evaluated.quotaStatus,
        createdAt: ts,
      })
      this.broadcastUsageStatus(project.id, usageSummary)

      sendJson(res, 201, {
        project,
        usageSummary,
        deduplicated: false,
        appliedSteps,
        deltaBillableTokens,
        chargedCredits,
        ledgerEntry,
        emittedEvents,
      })
      return
    }

    throw new HttpFailure(404, 'not_found', `Bridge route not found: ${method} ${pathname}`)
  }

  // ---- Companion Customer Container Routes ---------------------------------------------------------------

  private async routeCustomer(
    method: string,
    pathname: string,
    _url: URL,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    if (method === 'GET' && pathname === '/api/container/v1/definition') {
      sendJson(res, 200, { container: this.container, catalog: this.catalog })
      return
    }

    const quotaGrantMatch = pathname.match(/^\/api\/container\/v1\/projects\/([^/]+)\/quota-grant$/)
    if (method === 'POST' && quotaGrantMatch) {
      this.requireBridgeAuth(req)
      const projectId = decodeURIComponent(quotaGrantMatch[1]!)
      const project = this.getProjectOrThrow(projectId)
      const body = GrantProjectQuotaRequestSchema.parse(await readJsonBody(req))
      const policy = this.getUsageQuotaPolicy()
      const tracker = this.getOrCreateUsageTracker(project.id)
      const avail =
        policy?.overageMode === 'metered_overage'
          ? this.getOrCreateCreditAccount(project.subject).balanceCredits
          : undefined

      const idem = body.idempotencyKey ? `${project.id}:${body.idempotencyKey}` : null
      if (idem && this.quotaGrantIdempotency.has(idem)) {
        const usageSummary =
          this.refreshProjectUsageSummary(project, avail) ??
          evaluateUsageQuotaState({ policy, billableTokens: tracker.billableTokens })
        sendJson(res, 200, {
          project,
          usageSummary,
          grantedBonusTokens: 0,
          unblocked: false,
          emittedEvents: [],
        })
        return
      }
      if (idem) this.quotaGrantIdempotency.add(idem)

      const wasBlocked = isProjectQuotaBlocked(tracker.quotaStatus)
      tracker.bonusTokens += body.bonusTokens
      const ts = nowIso()
      tracker.updatedAt = ts
      const evaluated = evaluateUsageQuotaState({
        policy,
        inputTokens: tracker.inputTokens,
        cacheReadTokens: tracker.cacheReadTokens,
        outputTokens: tracker.outputTokens,
        billableTokens: tracker.billableTokens,
        turnCount: tracker.turnCount,
        bonusTokens: tracker.bonusTokens,
        overageUnitsBilled: tracker.overageUnitsBilled,
        overageCreditsCharged: tracker.overageCreditsCharged,
        availableBalanceCredits: avail,
        persistedQuotaStatus: tracker.quotaStatus,
        warnedAt: tracker.warnedAt,
        overageStartedAt: tracker.overageStartedAt,
        blockedAt: tracker.blockedAt,
        updatedAt: ts,
      })
      const unblocked = wasBlocked && !evaluated.blocked
      tracker.quotaStatus = evaluated.quotaStatus
      tracker.blockedAt = evaluated.blocked ? (tracker.blockedAt ?? ts) : null
      const usageSummary = this.refreshProjectUsageSummary(project, avail) ?? evaluated
      const { event } = this.appendEvent(
        project,
        { role: 'system', id: 'usage-quota' },
        {
          kind: 'milestone',
          stageId: unblocked ? 'quota.unblocked' : 'quota.bonus_granted',
          label: unblocked ? '已扩容并恢复自动处理' : '项目额度已扩容',
          status: 'completed',
          summary: body.reason,
          lane: 'system',
        },
      )
      this.broadcastUsageStatus(project.id, usageSummary)
      sendJson(res, 200, {
        project,
        usageSummary,
        grantedBonusTokens: body.bonusTokens,
        unblocked,
        emittedEvents: [event],
      })
      return
    }

    const subject = this.requireSubject(req)

    if (method === 'GET' && pathname === '/api/container/v1/credits') {
      sendJson(res, 200, this.getCreditStatus(subject))
      return
    }

    if (method === 'POST' && pathname === '/api/container/v1/credits/topup') {
      const body = TopUpCreditsRequestSchema.parse(await readJsonBody(req))
      const entry = this.topUpCredits(subject, body.amountCredits, body.reason, body.idempotencyKey)
      sendJson(res, 201, { account: this.getOrCreateCreditAccount(subject), entry })
      return
    }

    if (method === 'GET' && pathname === '/api/container/v1/vault/profiles') {
      const profiles = [...this.vaultProfiles.values()].filter(p => p.subject === subject)
      sendJson(res, 200, { profiles })
      return
    }

    if (method === 'POST' && pathname === '/api/container/v1/vault/profiles') {
      const body = CreateVaultProfileInputSchema.parse(await readJsonBody(req))
      const ts = nowIso()
      const profile: VaultProfile = {
        id: `vpf_${randomUUID().slice(0, 12)}`,
        subject,
        containerId: this.container.id,
        profileType: body.profileType,
        name: body.name,
        description: body.description,
        metadata: body.metadata,
        createdAt: ts,
        updatedAt: ts,
      }
      this.vaultProfiles.set(profile.id, profile)
      sendJson(res, 201, { profile })
      return
    }

    const vaultProfileMatch = pathname.match(/^\/api\/container\/v1\/vault\/profiles\/([^/]+)(\/items)?$/)
    if (vaultProfileMatch) {
      const profileId = decodeURIComponent(vaultProfileMatch[1]!)
      const isItems = vaultProfileMatch[2] === '/items'
      const profile = this.vaultProfiles.get(profileId)
      if (!profile) throw new HttpFailure(404, 'vault_profile_not_found', `Vault profile not found: ${profileId}`)
      if (profile.subject !== subject) throw new HttpFailure(403, 'forbidden', 'Vault profile belongs to another subject')

      if (method === 'GET' && !isItems) {
        const items = [...this.vaultItems.values()].filter(i => i.profileId === profileId)
        sendJson(res, 200, { profile, items })
        return
      }
      if (method === 'POST' && isItems) {
        const body = UpsertVaultItemInputSchema.parse(await readJsonBody(req))
        const ts = nowIso()
        const item: VaultItem = {
          id: `vit_${randomUUID().slice(0, 12)}`,
          profileId,
          subject,
          category: body.category,
          title: body.title,
          summary: body.summary,
          content: body.content,
          fileIds: body.fileIds,
          tags: body.tags,
          verified: true,
          expiresAt: body.expiresAt ?? null,
          createdAt: ts,
          updatedAt: ts,
        }
        this.vaultItems.set(item.id, item)
        sendJson(res, 201, { item })
        return
      }
    }

    if ((method === 'POST' || method === 'GET') && pathname === '/api/container/v1/spaces/main') {
      const existing = [...this.projects.values()].find(
        (p) =>
          p.subject === subject &&
          p.kind === 'main' &&
          !p.archivedAt &&
          p.status !== 'cancelled',
      )
      if (existing) {
        sendJson(res, 200, { project: existing, created: false })
        return
      }
      const ts = nowIso()
      const project: Project = {
        id: `prj_${randomUUID().slice(0, 12)}`,
        containerId: this.container.id,
        subject,
        title: '主助理',
        kind: 'main',
        status: 'open',
        workflowMode: 'direct',
        collaborationMode: 'autonomous',
        deliveryReleaseMode: this.defaultDeliveryReleaseMode,
        paymentStatus: 'unpaid',
        uploadUnlocked: true,
        studioStatus: null,
        usageSummary: null,
        currentStageId: this.container.stages[0]?.id ?? null,
        intakeData: { entry: 'blank_project', kind: 'main' },
        mountedVaultProfileId: null,
        claimedBy: null,
        leaseExpiresAt: null,
        activeHoldId: null,
        lastEventSeq: 0,
        createdAt: ts,
        updatedAt: ts,
      }
      this.refreshProjectUsageSummary(project)
      this.projects.set(project.id, project)
      this.eventsByProject.set(project.id, [])
      sendJson(res, 200, { project, created: true })
      return
    }

    if (method === 'GET' && pathname === '/api/container/v1/projects') {
      const list = [...this.projects.values()].filter(p => p.subject === subject)
      sendJson(res, 200, { projects: list })
      return
    }

    if (method === 'POST' && pathname === '/api/container/v1/projects') {
      const body = CreateProjectInputSchema.parse(await readJsonBody(req))
      if (body.mountedVaultProfileId) {
        const vp = this.vaultProfiles.get(body.mountedVaultProfileId)
        if (!vp || vp.subject !== subject) {
          throw new HttpFailure(403, 'invalid_vault_profile', 'Mounted vault profile does not exist or is not owned by subject')
        }
      }
      const ts = nowIso()
      const workflowMode: WorkflowMode = body.workflowMode ?? 'direct'
      const paymentStatus: PaymentStatus = 'unpaid'
      const uploadUnlocked = workflowMode === 'direct'
      const projectId = `prj_${randomUUID().slice(0, 12)}`
      const tpl = body.starterTemplate ?? null

      let starterFile: SandboxFile | null = null
      let openingEvent: ProjectEvent | null = null
      let mergedIntakeData: Record<string, unknown> = { ...body.intakeData }

      if (tpl) {
        const safeVersion = (tpl.versionLabel || 'v0.1').trim()
        if (
          !safeVersion ||
          safeVersion === '.' ||
          safeVersion === '..' ||
          !/^[a-zA-Z0-9._-]{1,32}$/.test(safeVersion) ||
          safeVersion.includes('..')
        ) {
          throw new HttpFailure(400, 'invalid_version_label', 'Starter template versionLabel contains unsafe characters')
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
          throw new HttpFailure(400, 'invalid_filename', 'Starter template filename contains unsafe characters')
        }
        const hasExt = /\.[a-zA-Z0-9]+$/.test(rawFilename)
        const safeFilename = hasExt ? rawFilename : `${rawFilename}.md`
        const relPath = SafeRelativePathSchema.parse(`${safeVersion}/${safeFilename}`)
        const bytes = new Uint8Array(Buffer.from(tpl.contentMarkdown, 'utf8'))
        const sha256 = createHash('sha256').update(bytes).digest('hex')
        const fileId = `fil_${randomUUID().slice(0, 12)}`
        starterFile = {
          id: fileId,
          projectId,
          subject,
          area: 'deliverables',
          path: relPath,
          filename: safeFilename,
          mimeType: 'text/markdown; charset=utf-8',
          bytes: bytes.byteLength,
          sha256,
          version: safeVersion,
          uploadedBy: 'agent',
          createdAt: ts,
        }
        this.files.set(fileId, { meta: starterFile, bytes })
        mergedIntakeData = {
          ...mergedIntakeData,
          templateId: tpl.templateId,
          templateTitle: tpl.templateTitle,
          starterTemplateFileId: fileId,
          starterTemplateFilename: safeFilename,
          starterTemplatePath: `deliverables/${relPath}`,
          starterTemplateVersion: safeVersion,
        }
      }

      const project: Project = {
        id: projectId,
        containerId: this.container.id,
        subject,
        title: body.title,
        kind: body.kind,
        status: 'open',
        workflowMode,
        collaborationMode: body.collaborationMode ?? 'autonomous',
        deliveryReleaseMode: body.deliveryReleaseMode ?? this.defaultDeliveryReleaseMode,
        paymentStatus,
        uploadUnlocked,
        studioStatus: null,
        usageSummary: null,
        currentStageId: workflowMode === 'consult' ? 'consult' : (this.container.stages[0]?.id ?? null),
        intakeData: mergedIntakeData,
        mountedVaultProfileId: body.mountedVaultProfileId ?? null,
        claimedBy: null,
        leaseExpiresAt: null,
        activeHoldId: null,
        lastEventSeq: 0,
        createdAt: ts,
        updatedAt: ts,
      }
      this.refreshProjectUsageSummary(project)
      this.projects.set(project.id, project)
      this.eventsByProject.set(project.id, [])

      if (tpl && starterFile) {
        const appended = this.appendEvent(
          project,
          { role: 'agent', id: 'template_guide', name: '专属顾问' },
          {
            kind: 'text',
            body: tpl.openingMessage,
            format: 'markdown',
            attachments: [],
            lane: 'frontdesk',
            meta: {
              templateId: tpl.templateId,
              starterFileId: starterFile.id,
              starterFilename: starterFile.filename,
              versionLabel: starterFile.version ?? 'v0.1',
            },
          },
        )
        openingEvent = appended.event
      }

      sendJson(
        res,
        201,
        starterFile ? { project, starterFile, openingEvent } : { project },
      )
      return
    }

    const projectPromoteMatch = pathname.match(
      /^\/api\/container\/v1\/projects\/([^/]+)\/promote$/,
    )
    if (method === 'POST' && projectPromoteMatch) {
      const projectId = decodeURIComponent(projectPromoteMatch[1]!)
      const project = this.getProjectOrThrow(projectId, subject)
      if (project.kind === 'main') {
        throw new HttpFailure(
          400,
          'main_assistant_protected',
          'Main assistant cannot be promoted to a space',
        )
      }
      const rawBody = await readJsonBody(req).catch(() => ({}))
      const body = PromoteProjectInputSchema.parse(rawBody ?? {})
      const promoted = project.kind === 'chat'
      if (promoted) {
        project.kind = 'space'
      }
      if (body.title) {
        project.title = body.title
      }
      if (body.description !== undefined) {
        project.intakeData = { ...project.intakeData, description: body.description }
      }
      project.updatedAt = nowIso()
      sendJson(res, 200, { project, promoted })
      return
    }

    const projectCollabModeMatch = pathname.match(
      /^\/api\/container\/v1\/projects\/([^/]+)\/collaboration-mode$/,
    )
    if (method === 'PATCH' && projectCollabModeMatch) {
      const projectId = decodeURIComponent(projectCollabModeMatch[1]!)
      const project = this.getProjectOrThrow(projectId, subject)
      const body = UpdateCollaborationModeInputSchema.parse(await readJsonBody(req))
      project.collaborationMode = body.mode
      project.updatedAt = nowIso()
      sendJson(res, 200, { project, collaborationMode: body.mode })
      return
    }

    const projectUsageMatch = pathname.match(/^\/api\/container\/v1\/projects\/([^/]+)\/usage$/)
    if (method === 'GET' && projectUsageMatch) {
      const projectId = decodeURIComponent(projectUsageMatch[1]!)
      const project = this.getProjectOrThrow(projectId, subject)
      const policy = this.getUsageQuotaPolicy()
      const avail =
        policy?.overageMode === 'metered_overage'
          ? this.getOrCreateCreditAccount(subject).balanceCredits
          : undefined
      const tracker = this.getOrCreateUsageTracker(project.id)
      const usageSummary =
        this.refreshProjectUsageSummary(project, avail) ??
        evaluateUsageQuotaState({ policy, billableTokens: tracker.billableTokens })
      sendJson(res, 200, {
        projectId: project.id,
        usageSummary,
        history: tracker.history.slice(0, 50),
      })
      return
    }

    const projectFileMatch = pathname.match(/^\/api\/container\/v1\/projects\/([^/]+)\/files$/)
    if (method === 'POST' && projectFileMatch) {
      const projectId = decodeURIComponent(projectFileMatch[1]!)
      const project = this.getProjectOrThrow(projectId, subject)
      this.assertQuotaAllowsCustomerExecution(project)
      const bytes = await readRawBody(req)
      const relPath = SafeRelativePathSchema.parse(
        decodeURIComponent(headerStr(req, 'x-sandbox-path') ?? 'input.bin'),
      )
      const filename = decodeURIComponent(headerStr(req, 'x-sandbox-filename') ?? relPath.split('/').pop() ?? 'input.bin')
      const mimeType = headerStr(req, 'x-sandbox-mime-type') ?? 'application/octet-stream'
      const sha256 = createHash('sha256').update(bytes).digest('hex')
      const meta: SandboxFile = {
        id: `fil_${randomUUID().slice(0, 12)}`,
        projectId: project.id,
        subject,
        area: 'inputs',
        path: relPath,
        filename,
        mimeType,
        bytes: bytes.byteLength,
        sha256,
        uploadedBy: 'customer',
        createdAt: nowIso(),
      }
      this.files.set(meta.id, { meta, bytes })
      sendJson(res, 201, { file: meta })
      return
    }

    const projectEventsMatch = pathname.match(/^\/api\/container\/v1\/projects\/([^/]+)\/events$/)
    if (method === 'POST' && projectEventsMatch) {
      const projectId = decodeURIComponent(projectEventsMatch[1]!)
      const project = this.getProjectOrThrow(projectId, subject)
      if (project.status === 'cancelled' || project.status === 'completed') {
        throw new HttpFailure(409, 'project_closed', `Project ${projectId} is already ${project.status}`)
      }
      this.assertQuotaAllowsCustomerExecution(project)
      const raw = (await readJsonBody(req)) as {
        body?: unknown
        format?: unknown
        attachments?: unknown
        idempotencyKey?: unknown
      }
      const attachments = Array.isArray(raw.attachments) ? raw.attachments : []
      const trimmedBody = typeof raw.body === 'string' ? raw.body.trim() : ''
      if (!trimmedBody && attachments.length === 0) {
        throw new HttpFailure(400, 'invalid_message', 'Message body must be a non-empty string')
      }
      const format = raw.format === 'markdown' ? 'markdown' : 'plain'
      const idempotencyKey =
        typeof raw.idempotencyKey === 'string' && raw.idempotencyKey.trim()
          ? raw.idempotencyKey.trim()
          : undefined
      if (project.status === 'awaiting_customer') {
        project.status = 'in_progress'
      }
      const { event, deduplicated } = this.appendEvent(
        project,
        { role: 'customer', id: subject },
        {
          kind: 'text',
          body: trimmedBody || '[语音消息]',
          format,
          attachments,
        },
        idempotencyKey,
      )
      sendJson(res, deduplicated ? 200 : 201, { event, deduplicated })
      return
    }

    const projectAnnotationsMatch = pathname.match(/^\/api\/container\/v1\/projects\/([^/]+)\/annotations$/)
    if (projectAnnotationsMatch) {
      const projectId = decodeURIComponent(projectAnnotationsMatch[1]!)
      const project = this.getProjectOrThrow(projectId, subject)
      if (method === 'GET') {
        const list = [...this.annotations.values()].filter((ann) => ann.projectId === project.id)
        sendJson(res, 200, { projectId: project.id, annotations: list })
        return
      }
      if (method === 'POST') {
        const body = CreateAnnotationRequestSchema.parse(await readJsonBody(req))
        const presets =
          this.container.annotationPresets.length > 0
            ? this.container.annotationPresets
            : DEFAULT_FALLBACK_ANNOTATION_PRESETS
        const preset = presets.find((p) => p.id === body.presetId) ?? presets[0]!
        const ts = nowIso()
        const annId = `ann_${randomUUID().slice(0, 12)}`
        const { event } = this.appendEvent(
          project,
          { role: 'customer', id: subject },
          {
            kind: 'annotation',
            annotationId: annId,
            presetId: preset.id,
            presetLabel: preset.label,
            intent: preset.intent,
            status: 'open',
            anchor: body.anchor,
            comment: body.comment ?? null,
          },
        )
        const ann: ProjectAnnotation = {
          id: annId,
          projectId: project.id,
          targetKind: body.anchor.targetKind,
          targetId: body.anchor.targetId,
          anchor: body.anchor,
          presetId: preset.id,
          presetLabel: preset.label,
          intent: preset.intent,
          comment: body.comment ?? null,
          status: 'open',
          batchId: null,
          triageDecision: null,
          specialistRole: null,
          createdBy: { role: 'customer', id: subject },
          eventSeq: event.seq,
          resolutionSeq: null,
          resolutionNote: null,
          metadata: body.metadata ?? {},
          createdAt: ts,
          updatedAt: ts,
        }
        this.annotations.set(ann.id, ann)
        this.broadcastAnnotationEvent(project.id, ann)
        sendJson(res, 201, { annotation: ann, event })
        return
      }
    }

    const projectAnnBatchMatch = pathname.match(/^\/api\/container\/v1\/projects\/([^/]+)\/annotations\/batch$/)
    if (method === 'POST' && projectAnnBatchMatch) {
      const projectId = decodeURIComponent(projectAnnBatchMatch[1]!)
      const project = this.getProjectOrThrow(projectId, subject)
      const body = CreateAnnotationBatchRequestSchema.parse(await readJsonBody(req))
      const presets =
        this.container.annotationPresets.length > 0
          ? this.container.annotationPresets
          : DEFAULT_FALLBACK_ANNOTATION_PRESETS
      const batchId = `bat_${randomUUID().slice(0, 12)}`
      const ts = nowIso()
      const created: ProjectAnnotation[] = []
      const nextSeqBase = (this.eventsByProject.get(project.id) ?? []).length + 1
      for (const item of body.items) {
        const preset = presets.find((p) => p.id === item.presetId) ?? presets[0]!
        const ann: ProjectAnnotation = {
          id: `ann_${randomUUID().slice(0, 12)}`,
          projectId: project.id,
          targetKind: item.anchor.targetKind,
          targetId: item.anchor.targetId,
          anchor: item.anchor,
          presetId: preset.id,
          presetLabel: preset.label,
          intent: preset.intent,
          comment: item.comment ?? null,
          status: 'open',
          batchId,
          triageDecision: null,
          specialistRole: null,
          createdBy: { role: 'customer', id: subject },
          eventSeq: nextSeqBase,
          resolutionSeq: null,
          resolutionNote: null,
          metadata: item.metadata ?? {},
          createdAt: ts,
          updatedAt: ts,
        }
        this.annotations.set(ann.id, ann)
        created.push(ann)
      }
      const { event } = this.appendEvent(
        project,
        { role: 'customer', id: subject },
        {
          kind: 'annotation_batch',
          batchId,
          annotationIds: created.map((a) => a.id),
          summary: body.summary,
        },
      )
      for (const ann of created) {
        ann.eventSeq = event.seq
        this.broadcastAnnotationEvent(project.id, ann)
      }
      sendJson(res, 201, { batchId, annotations: created, event })
      return
    }

    const respondMatch = pathname.match(/^\/api\/container\/v1\/projects\/([^/]+)\/cards\/([^/]+)\/respond$/)
    if (method === 'POST' && respondMatch) {
      const projectId = decodeURIComponent(respondMatch[1]!)
      const cardId = decodeURIComponent(respondMatch[2]!)
      const project = this.getProjectOrThrow(projectId, subject)
      if (project.status === 'cancelled' || project.status === 'completed') {
        throw new HttpFailure(409, 'project_closed', `Project ${projectId} is already ${project.status}`)
      }
      const cardRec = this.cardsById.get(cardId)
      if (!cardRec || cardRec.projectId !== project.id) {
        throw new HttpFailure(404, 'card_not_found', `Card not found: ${cardId}`)
      }
      const body = RespondCardRequestSchema.parse(await readJsonBody(req))
      const quotaCheck = MOCK_AI_TRIGGERING_ACTIONS.has(body.action)
        ? this.assertQuotaAllowsCustomerExecution(project)
        : { flatRevisionFeeWaived: Boolean(project.usageSummary?.flatRevisionFeeWaived) }

      let creditHold: CreditHold | null = null
      let creditLedgerEntry: CreditLedgerEntry | null = null
      let chargedCredits: number | undefined
      const committedVaultItems: VaultItem[] = []

      if (cardRec.card.type === 'approval_gate') {
        const mustHold = Boolean(
          cardRec.card.quote &&
            cardRec.card.quote.credits > 0 &&
            (cardRec.card.requireCreditHold || project.workflowMode === 'consult'),
        )
        if (body.action === 'approve' && mustHold && cardRec.card.quote) {
          const held = this.holdCredits(
            subject,
            project.id,
            cardId,
            cardRec.card.quote.credits,
            `Hold for approval_gate ${cardId}`,
            body.idempotencyKey ? `hold:${body.idempotencyKey}` : `hold:${cardId}`,
          )
          creditHold = held.hold
          creditLedgerEntry = held.entry
          chargedCredits = cardRec.card.quote.credits
          project.activeHoldId = held.hold.id
          project.uploadUnlocked = true
          project.paymentStatus = 'held'
          project.status = 'in_progress'
        } else if (body.action === 'reject') {
          if (project.activeHoldId) {
            this.releaseHold(project.activeHoldId, `Release hold on reject ${cardId}`, `release:${cardId}`)
            project.activeHoldId = null
          }
          project.status = 'cancelled'
        } else if (body.action === 'approve') {
          project.uploadUnlocked = true
          project.paymentStatus = 'paid'
          project.status = 'in_progress'
        } else {
          project.status = 'in_progress'
        }
      } else if (cardRec.card.type === 'clarification_form') {
        project.status = 'in_progress'
      } else if (cardRec.card.type === 'deliverable_bundle' && body.action === 'accept') {
        if (project.activeHoldId) {
          const settled = this.settleHold(
            project.activeHoldId,
            `Settle remaining hold on acceptance (${project.id})`,
            `settle:accept:${cardId}`,
          )
          creditLedgerEntry = settled.entry
          project.activeHoldId = null
        }
        project.status = 'completed'
      } else if (cardRec.card.type === 'deliverable_bundle' && body.action === 'request_changes') {
        if (!body.comment || !body.comment.trim()) {
          throw new HttpFailure(400, 'revision_comment_required', 'Revision feedback comment is required')
        }
        const projectEvents = this.eventsByProject.get(project.id) ?? []
        const priorRequests = projectEvents.filter(
          e =>
            e.payload.kind === 'card_response' &&
            e.payload.cardType === 'deliverable_bundle' &&
            e.payload.action === 'request_changes',
        ).length
        const outcomeFees = this.container.pricingPolicy?.outcomeFees
        const revisionFee = quotaCheck.flatRevisionFeeWaived
          ? 0
          : outcomeFees
            ? priorRequests < outcomeFees.includedFreeRevisions
              ? 0
              : outcomeFees.revisionRequestCredits
            : 0
        if (body.expectedCredits !== undefined && body.expectedCredits !== revisionFee) {
          throw new HttpFailure(
            409,
            'fee_mismatch',
            `Expected ${body.expectedCredits} credits but authoritative revision fee is ${revisionFee}`,
            { expectedCredits: body.expectedCredits, actualCredits: revisionFee },
          )
        }
        if (revisionFee > 0) {
          if (project.activeHoldId) {
            throw new HttpFailure(409, 'active_hold_exists', 'An unresolved credit hold already exists on this project')
          }
          const held = this.holdCredits(
            subject,
            project.id,
            cardId,
            revisionFee,
            `Escrow hold for revision request on ${cardRec.card.version}`,
            body.idempotencyKey
              ? `hold:${body.idempotencyKey}`
              : `hold:rev:${cardId}:${project.lastEventSeq}`,
          )
          creditHold = held.hold
          creditLedgerEntry = held.entry
          project.activeHoldId = held.hold.id
        }
        chargedCredits = revisionFee
        project.status = 'in_progress'
      } else if (cardRec.card.type === 'vault_proposal' && body.action === 'commit_vault') {
        const selectedIds = new Set(
          body.approvedItemIds && body.approvedItemIds.length > 0
            ? body.approvedItemIds
            : cardRec.card.items.map(i => i.proposalItemId),
        )
        let targetProfileId = cardRec.card.targetProfileId ?? project.mountedVaultProfileId
        if (!targetProfileId || !this.vaultProfiles.has(targetProfileId)) {
          const ts = nowIso()
          const autoProfile: VaultProfile = {
            id: `vpf_${randomUUID().slice(0, 12)}`,
            subject,
            containerId: this.container.id,
            profileType: this.container.vaultSchema?.profileType ?? 'default',
            name: `${subject} Vault`,
            metadata: {},
            createdAt: ts,
            updatedAt: ts,
          }
          this.vaultProfiles.set(autoProfile.id, autoProfile)
          targetProfileId = autoProfile.id
          project.mountedVaultProfileId = autoProfile.id
        }

        const ts = nowIso()
        for (const proposal of cardRec.card.items) {
          if (!selectedIds.has(proposal.proposalItemId)) continue
          const item: VaultItem = {
            id: `vit_${randomUUID().slice(0, 12)}`,
            profileId: targetProfileId,
            subject,
            category: proposal.category,
            title: proposal.title,
            summary: proposal.summary,
            content: proposal.content,
            fileIds: proposal.sourceFileIds,
            tags: proposal.tags,
            verified: true,
            expiresAt: proposal.expiresAt ?? null,
            createdAt: ts,
            updatedAt: ts,
          }
          this.vaultItems.set(item.id, item)
          committedVaultItems.push(item)
        }
      }

      cardRec.status = 'responded'
      const { event } = this.appendEvent(
        project,
        { role: 'customer', id: subject },
        {
          kind: 'card_response',
          cardId,
          cardType: cardRec.card.type,
          action: body.action,
          values: body.values,
          approvedItemIds: body.approvedItemIds,
          attachmentFileIds: body.attachmentFileIds,
          chargedCredits,
          comment: body.comment,
          creditHoldId: creditHold?.id,
          vaultCommitIds: committedVaultItems.length > 0 ? committedVaultItems.map(i => i.id) : undefined,
        },
        body.idempotencyKey,
      )

      sendJson(res, 200, {
        event,
        creditHold,
        creditLedgerEntry,
        committedVaultItems,
      })
      return
    }

    throw new HttpFailure(404, 'not_found', `Customer route not found: ${method} ${pathname}`)
  }

  private toMockArtifactView(art: ProjectArtifact): ProjectArtifactView {
    const stored = this.files.get(art.fileId)
    if (!stored) {
      throw new HttpFailure(404, 'file_not_found', `Sandbox file not found: ${art.fileId}`)
    }
    const meta = stored.meta
    const currentVersionNum = Math.max(1, meta.versionNum ?? 1)
    const effectiveVersionNum =
      art.pinMode === 'pinned_version' && art.pinnedVersionNum
        ? art.pinnedVersionNum
        : currentVersionNum
    const versionLabel =
      art.pinMode === 'pinned_version' && art.pinnedVersionNum
        ? `v${art.pinnedVersionNum}`
        : (meta.version ?? `v${currentVersionNum}`)
    return {
      ...art,
      fileState: 'available',
      filename: meta.filename,
      path: meta.path,
      area: meta.area,
      lifecycleBucket: meta.lifecycleBucket ?? null,
      mimeType: meta.mimeType,
      bytes: meta.bytes,
      sha256: meta.sha256,
      previewKind: classifyArtifactPreviewKind(meta.filename, meta.mimeType),
      currentVersionNum,
      effectiveVersionNum,
      versionLabel,
      versionCount: Math.max(currentVersionNum, meta.versionCount ?? 1),
      activeShareCount: 0,
      hasActiveShare: false,
    }
  }

  private upsertMockArtifact(
    project: Project,
    body: ReturnType<typeof UpsertProjectArtifactInputSchema.parse>,
    roleHint?: string,
  ): { artifact: ProjectArtifactView; created: boolean } {
    const config = resolveArtifactSubstrateConfig(this.container.artifactSubstrate)
    let existing = body.artifactId ? this.artifacts.get(body.artifactId) : undefined
    if (body.artifactId && (!existing || existing.projectId !== project.id)) {
      throw new HttpFailure(404, 'artifact_not_found', `Artifact not found: ${body.artifactId}`)
    }
    const targetFileId = body.fileId ?? existing?.fileId ?? ''
    const stored = this.files.get(targetFileId)
    if (!stored || stored.meta.projectId !== project.id) {
      throw new HttpFailure(404, 'file_not_found', `Sandbox file not found: ${targetFileId}`)
    }
    if (!existing) {
      existing = [...this.artifacts.values()].find(
        (a) => a.projectId === project.id && a.fileId === targetFileId && a.status === 'active',
      )
    }

    const inferred = inferArtifactKindForFile(
      {
        filename: stored.meta.filename,
        path: stored.meta.path,
        mimeType: stored.meta.mimeType,
        lifecycleBucket: stored.meta.lifecycleBucket ?? null,
        area: stored.meta.area,
        role: roleHint ?? null,
        explicitKind: body.kind ?? null,
        explicitIncludeInPack: body.includeInPack ?? null,
      },
      config,
    )
    const ts = nowIso()

    if (existing) {
      const nextPinMode = body.pinMode ?? existing.pinMode
      const next: ProjectArtifact = {
        ...existing,
        fileId: targetFileId,
        kind: body.kind ?? existing.kind,
        title: body.title ?? existing.title,
        summary: body.summary ?? existing.summary,
        pinMode: nextPinMode,
        pinnedVersionNum:
          nextPinMode === 'live_head'
            ? null
            : (body.pinnedVersionNum ?? existing.pinnedVersionNum ?? Math.max(1, stored.meta.versionNum ?? 1)),
        includeInPack:
          body.includeInPack !== undefined
            ? body.includeInPack
            : body.kind && body.kind !== existing.kind
              ? inferred.includeInPack
              : existing.includeInPack,
        displayOrder: body.displayOrder ?? existing.displayOrder,
        metadata: { ...existing.metadata, ...(body.metadata ?? {}) },
        updatedAt: ts,
      }
      this.artifacts.set(next.id, next)
      return { artifact: this.toMockArtifactView(next), created: false }
    }

    const pinMode = body.pinMode ?? 'live_head'
    const createdArt: ProjectArtifact = {
      id: `art_${randomUUID().slice(0, 12)}`,
      projectId: project.id,
      subject: project.subject,
      fileId: targetFileId,
      kind: inferred.kind,
      title: body.title ?? stored.meta.filename,
      summary: body.summary ?? '',
      status: 'active',
      pinMode,
      pinnedVersionNum:
        pinMode === 'pinned_version'
          ? (body.pinnedVersionNum ?? Math.max(1, stored.meta.versionNum ?? 1))
          : null,
      includeInPack: inferred.includeInPack,
      displayOrder: body.displayOrder ?? 0,
      createdBy: 'agent',
      metadata: body.metadata ?? {},
      createdAt: ts,
      updatedAt: ts,
    }
    this.artifacts.set(createdArt.id, createdArt)
    return { artifact: this.toMockArtifactView(createdArt), created: true }
  }

  private listMockArtifacts(
    projectId: string,
    query: ReturnType<typeof ListProjectArtifactsQuerySchema.parse>,
  ): { artifacts: ProjectArtifactView[]; counts: ArtifactCounts } {
    const config = resolveArtifactSubstrateConfig(this.container.artifactSubstrate)
    const byKind: Record<string, number> = {}
    for (const c of config.categories) byKind[c.id] = 0

    const allProjectArts = [...this.artifacts.values()].filter((a) => a.projectId === projectId)
    let allActive = 0
    for (const a of allProjectArts) {
      if (a.status === 'active' && this.files.has(a.fileId)) {
        allActive += 1
        byKind[a.kind] = (byKind[a.kind] ?? 0) + 1
      }
    }

    const filtered = allProjectArts
      .filter((a) => {
        if (!this.files.has(a.fileId)) return false
        if (query.status !== 'all' && a.status !== query.status) return false
        if (query.kind && a.kind !== query.kind) return false
        return true
      })
      .sort((a, b) => a.displayOrder - b.displayOrder || b.updatedAt.localeCompare(a.updatedAt))
      .map((a) => this.toMockArtifactView(a))

    return {
      artifacts: filtered,
      counts: { all: allActive, byKind, shared: 0 },
    }
  }
}

function nowIso(): string {
  return new Date().toISOString()
}

function monotonicIso(prev?: string | null): string {
  const nowMs = Date.now()
  const prevMs = prev ? Date.parse(prev) : NaN
  const nextMs = Number.isFinite(prevMs) ? Math.max(nowMs, prevMs + 1) : nowMs
  return new Date(nextMs).toISOString()
}

function headerStr(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name.toLowerCase()]
  if (Array.isArray(value)) return value[0]
  return value
}

async function readRawBody(req: IncomingMessage): Promise<Uint8Array> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
  }
  const combined = Buffer.concat(chunks)
  return new Uint8Array(combined.buffer, combined.byteOffset, combined.byteLength)
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const raw = await readRawBody(req)
  if (raw.byteLength === 0) return {}
  return JSON.parse(Buffer.from(raw).toString('utf8'))
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = Buffer.from(JSON.stringify(payload))
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.byteLength),
  })
  res.end(body)
}

const MOCK_INTERNAL_PROCESS_DIRS = new Set([
  '00-facts', '01-governance', '01-specs', '02-domain', '02-modules', '03-reviews',
  '04-build', 'doc-engineering', 'specialists', 'working-drafts', 'triage', 'scratch', 'tmp', 'logs',
])
const MOCK_CN_BUCKETS: Record<string, LifecycleBucket> = {
  输入材料: 'input',
  过程性材料: 'process',
  输出材料: 'output',
  最终材料: 'final',
}
const MOCK_FINAL_DIRS = new Set(['正式交付', '终稿', '最终版', '签审版', 'final', 'final-delivery'])
const MOCK_FINAL_FILE_RE = /(?:终稿|终版|定稿|签审版|盖章版|正式版|FINAL)/i

function classifyMockBucket(file: IndexableProjectFile): LifecycleBucket | 'pinned_readme' | 'hidden' {
  const mime = String(file.mimeType ?? '').trim().toLowerCase()
  const name = String(file.filename ?? '').trim()
  const clean = String(file.path ?? '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/^(?:inputs|working|deliverables)\//i, '')
    .replace(/\/+$/, '')
  if (mime.startsWith('audio/') || name.startsWith('.ar-') || /^voice\//i.test(clean) || clean.split('/').some((s) => s.startsWith('.ar-'))) {
    return 'hidden'
  }
  if (clean.toLowerCase() === 'readme.md' || (name.toLowerCase() === 'readme.md' && !clean.includes('/'))) {
    return 'pinned_readme'
  }
  if (file.lifecycleBucket) return file.lifecycleBucket
  const seg0 = clean.split('/').filter(Boolean)[0] ?? ''
  if (seg0 && seg0 in MOCK_CN_BUCKETS) return MOCK_CN_BUCKETS[seg0]!
  if (MOCK_INTERNAL_PROCESS_DIRS.has(seg0.toLowerCase())) return 'process'
  if (file.area === 'deliverables') {
    return MOCK_FINAL_DIRS.has(seg0) || MOCK_FINAL_DIRS.has(seg0.toLowerCase()) || MOCK_FINAL_FILE_RE.test(name)
      ? 'final'
      : 'output'
  }
  return file.area === 'working' ? 'process' : 'input'
}

function buildMockDirectoryIndex(
  files: readonly IndexableProjectFile[],
  sharedCounts?: DirectoryIndex['sharedCounts'],
): DirectoryIndex {
  const payload = buildDirectoryIndexSignaturePayload(files)
  const filesSignature = createHash('sha256').update(payload).digest('hex').slice(0, 24)
  return assembleDirectoryIndex({
    files,
    filesSignature,
    classifyBucket: classifyMockBucket,
    sharedCounts,
  })
}
