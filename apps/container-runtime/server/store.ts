// Thin backward-compatible ContainerStore facade composing cohesive domain repositories under `./domains/*`.
// Zero callers or tests break; all domain logic is cleanly isolated into <=750-line modules.
import { AsyncLocalStorage } from 'node:async_hooks'
import { EventEmitter } from 'node:events'
import type { Pool, PoolClient } from 'pg'
import {
  DEFAULT_FALLBACK_ANNOTATION_PRESETS,
  type AnnotationPreset,
  type BillingAuthorityMode,
  type BillingMode,
  type ContainerDefinition,
  type DelegationLevel,
  type DeliveryReleaseMode,
  type EventPayload,
  type MonthlyPlanDefinition,
  type PlanCatalogEntry,
  type PlanLaneQuotaPolicyPatch,
  type Project,
  type ProjectAnnotation,
  type ProjectEvent,
  type ProjectUsageSummary,
  type RuntimeEntitlementsSummary,
  type StudioStatusSummary,
  type UsageQuotaPolicy,
  type WorkspaceAccess,
} from '@agentrouter-top/container-protocol'
import type {
  AiAccessGateMode,
  ApprovalCallbackConfig,
  AuthMode,
  ExecutionMode,
  SignalIntakeConfig,
  StoreBillingConfig,
} from './config.ts'
import { HttpError } from './errors.ts'
import type { SandboxStorage } from './storage.ts'
import { ArtifactSharesDomain } from './domains/artifacts/artifact-shares-repo.ts'
import { ArtifactsDomain } from './domains/artifacts/artifacts-repo.ts'
import { LocalAuthDomain } from './domains/auth/local-auth-repo.ts'
import { BillingAccountsDomain } from './domains/billing/accounts-repo.ts'
import { createBillingAuthority, type BillingAuthority } from './domains/billing/billing-authority.ts'
import { BillingDebitOutboxService } from './domains/billing/billing-debit-outbox.ts'
import { PlatformStoreClient } from './domains/billing/platform-store-client.ts'
import { DualPoolLeasesDomain } from './domains/billing/dual-pool-leases-repo.ts'
import { EntitlementsService, type RuntimeEntitlementsConfig } from './domains/billing/entitlements-service.ts'
import { resolveEffectiveLaneQuotaPolicy, type LaneQuotaPolicyOverride } from './domains/billing/lane-quota-policy.ts'
import { OrgSubscriptionsDomain } from './domains/billing/org-subscriptions-repo.ts'
import { UsageGuardsDomain } from './domains/billing/usage-guards-repo.ts'
import { UsageReconcileDomain } from './domains/billing/usage-reconcile-repo.ts'
import { UsageReportDomain } from './domains/billing/usage-report-repo.ts'
import { WalletHoldsDomain } from './domains/billing/wallet-holds-repo.ts'
import { WalletDomain } from './domains/billing/wallet-repo.ts'
import { HandoffDomain } from './domains/handoff/handoff-repo.ts'
import { WatchLeasesDomain } from './domains/handoff/watch-leases-repo.ts'
import { MeetingsDomain } from './domains/meetings/meetings-repo.ts'
import { OperatorControlPlaneFacade } from './domains/operator/index.ts'
import { AnnotationsDomain } from './domains/projects/annotations-repo.ts'
import { CardsDomain } from './domains/projects/cards-repo.ts'
import { EventsDomain } from './domains/projects/events-repo.ts'
import { ProjectLifecycleDomain } from './domains/projects/lifecycle-checkout-repo.ts'
import { OperatorReleaseDomain } from './domains/projects/operator-release-repo.ts'
import { ProjectsDomain } from './domains/projects/projects-repo.ts'
import { enrichProjectRowsQuery, mapProject } from './domains/shared/mappers.ts'
import { TrafficDomain } from './domains/shared/traffic-repo.ts'
import type {
  CreditStatusResult,
  ExecutorPresenceInput,
  ProjectAccessContext,
  ProjectBillingOverlay,
  SignalIntakeResponse,
  StoreDomainContext,
} from './domains/shared/types.ts'
import { ApprovalCallbacksDomain } from './domains/signals/approval-callbacks-repo.ts'
import { SignalsIntakeDomain } from './domains/signals/signals-intake-repo.ts'
import { CloudTextDomain } from './domains/spaces/cloud-text-repo.ts'
import { ExternalRefsDomain } from './domains/spaces/external-refs-repo.ts'
import { MasterDocCompilerDomain } from './domains/spaces/master-doc-compiler.ts'
import { SandboxFilesDomain } from './domains/spaces/sandbox-files-repo.ts'
import { SharedSpacesDomain } from './domains/spaces/shared-spaces-repo.ts'
import { TreeCrudDomain } from './domains/spaces/tree-crud-repo.ts'
import { TreeTrashDomain } from './domains/spaces/tree-trash-repo.ts'
import { VaultDomain } from './domains/vault/vault-repo.ts'

export type { CreditStatusResult, ProjectAccessContext, SignalIntakeResponse }

export class ContainerStore {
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
  readonly laneQuotaEnvOverride: LaneQuotaPolicyOverride | null
  readonly executorAffinityGraceMs: number
  readonly executorOnlineTtlMs: number
  readonly strictLeaseFencing: boolean
  readonly minClaimHeadroomPct: number
  readonly quotaYieldDeltaPct: number
  readonly affinityMinHeadroomPct: number
  readonly watchWorkerRoutingTtlMs: number
  readonly eventsBus = new EventEmitter()

  private onBusinessMutation?: () => void
  private readonly traffic: TrafficDomain
  private readonly authDomain: LocalAuthDomain
  private readonly walletDomain: WalletDomain
  private readonly walletHoldsDomain: WalletHoldsDomain
  private readonly accountsDomain: BillingAccountsDomain
  private readonly entitlementsService: EntitlementsService
  readonly platformStoreClient: PlatformStoreClient | null
  readonly billingDebitOutbox: BillingDebitOutboxService
  readonly billingAuthority: BillingAuthority
  private readonly orgSubsDomain: OrgSubscriptionsDomain
  private readonly pendingCustomerMessageMeta = new AsyncLocalStorage<Record<string, unknown>>()
  private readonly usageGuardsDomain: UsageGuardsDomain
  private readonly usageReportDomain: UsageReportDomain
  private readonly usageReconcileDomain: UsageReconcileDomain
  private readonly dualPoolLeasesDomain: DualPoolLeasesDomain
  private readonly vaultDomain: VaultDomain
  private readonly handoffDomain: HandoffDomain
  readonly watchLeases: WatchLeasesDomain
  private readonly projectsDomain: ProjectsDomain
  private readonly operatorReleaseDomain: OperatorReleaseDomain
  private readonly eventsDomain: EventsDomain
  private readonly cardsDomain: CardsDomain
  private readonly lifecycleDomain: ProjectLifecycleDomain
  private readonly annotationsDomain: AnnotationsDomain
  private readonly sandboxFilesDomain: SandboxFilesDomain
  private readonly cloudTextDomain: CloudTextDomain
  readonly cloudText: CloudTextDomain
  private readonly masterDocDomain: MasterDocCompilerDomain
  private readonly sharedSpacesDomain: SharedSpacesDomain
  readonly treeCrud: TreeCrudDomain
  readonly treeTrash: TreeTrashDomain
  readonly externalRefs: ExternalRefsDomain
  readonly operator: OperatorControlPlaneFacade
  readonly artifacts: ArtifactsDomain
  readonly artifactShares: ArtifactSharesDomain
  readonly meetings: MeetingsDomain
  private readonly signalsIntakeDomain: SignalsIntakeDomain
  private readonly approvalCallbacksDomain: ApprovalCallbacksDomain

  constructor(options: {
    pool: Pool
    storage: SandboxStorage
    container: ContainerDefinition
    autoGrantStarterCredits?: boolean
    aiAccessGateMode?: AiAccessGateMode
    executionMode?: ExecutionMode
    signalIntake?: SignalIntakeConfig
    approvalCallback?: ApprovalCallbackConfig
    delegationLevelOverride?: DelegationLevel | null
    deliveryReleaseMode?: DeliveryReleaseMode
    autoReleaseSubjects?: ReadonlySet<string> | readonly string[]
    maxActiveProjectsPerAccount?: number
    entitlementsConfig?: RuntimeEntitlementsConfig | null
    billingAuthorityMode?: BillingAuthorityMode
    authMode?: AuthMode
    storeBilling?: StoreBillingConfig
    platformStoreClient?: PlatformStoreClient | null
    containerAppId?: string
    trialFingerprintSalt?: string
    env?: Record<string, string | undefined>
    laneQuotaEnvOverride?: LaneQuotaPolicyOverride | null
    operatorSubjects?: readonly string[]
    executorAffinityGraceMs?: number
    executorOnlineTtlMs?: number
    strictLeaseFencing?: boolean
    minClaimHeadroomPct?: number
    quotaYieldDeltaPct?: number
    affinityMinHeadroomPct?: number
    watchWorkerRoutingTtlMs?: number
    onBusinessMutation?: () => void
  }) {
    this.pool = options.pool
    this.storage = options.storage
    this.container = options.container
    this.autoGrantStarterCredits = Boolean(options.autoGrantStarterCredits)
    this.aiAccessGateMode = options.aiAccessGateMode ?? 'open'
    this.executionMode = options.executionMode ?? 'local_bridge'
    this.onBusinessMutation = options.onBusinessMutation
    this.signalIntakeConfig = options.signalIntake ?? {
      webhookSecret: null,
      replayWindowSeconds: 300,
      defaultOwnerSubject: options.container.eventCatalog?.defaultOwnerSubject ?? 'ops_operator',
    }
    this.approvalCallbackConfig = options.approvalCallback ?? {
      mode: 'none',
      url: null,
      secret: null,
      storeOperatorToken: null,
      timeoutMs: 10_000,
      pollIntervalMs: 2_000,
    }
    this.delegationLevelOverride = options.delegationLevelOverride ?? null
    this.deliveryReleaseMode = options.deliveryReleaseMode ?? 'auto'
    this.autoReleaseSubjects =
      options.autoReleaseSubjects instanceof Set
        ? new Set(options.autoReleaseSubjects)
        : new Set(options.autoReleaseSubjects ?? [])
    this.maxActiveProjectsPerAccount = Math.max(
      0,
      Math.floor(options.maxActiveProjectsPerAccount ?? 0),
    )
    this.operatorSubjects = [...(options.operatorSubjects ?? [])]
    this.laneQuotaEnvOverride = options.laneQuotaEnvOverride ?? null
    this.executorAffinityGraceMs = options.executorAffinityGraceMs ?? 4_000
    this.executorOnlineTtlMs = options.executorOnlineTtlMs ?? 90_000
    this.strictLeaseFencing = options.strictLeaseFencing ?? false
    this.minClaimHeadroomPct = options.minClaimHeadroomPct ?? 10
    this.quotaYieldDeltaPct = options.quotaYieldDeltaPct ?? 15
    this.affinityMinHeadroomPct = options.affinityMinHeadroomPct ?? 15
    this.watchWorkerRoutingTtlMs = options.watchWorkerRoutingTtlMs ?? 45_000
    this.eventsBus.setMaxListeners(200)

    this.traffic = new TrafficDomain(this.pool)

    const ctx: StoreDomainContext = {
      pool: this.pool,
      storage: this.storage,
      container: this.container,
      autoGrantStarterCredits: this.autoGrantStarterCredits,
      aiAccessGateMode: this.aiAccessGateMode,
      executionMode: this.executionMode,
      signalIntakeConfig: this.signalIntakeConfig,
      approvalCallbackConfig: this.approvalCallbackConfig,
      delegationLevelOverride: this.delegationLevelOverride,
      deliveryReleaseMode: this.deliveryReleaseMode,
      autoReleaseSubjects: this.autoReleaseSubjects,
      maxActiveProjectsPerAccount: this.maxActiveProjectsPerAccount,
      operatorSubjects: this.operatorSubjects,
      executorAffinityGraceMs: this.executorAffinityGraceMs,
      executorOnlineTtlMs: this.executorOnlineTtlMs,
      strictLeaseFencing: this.strictLeaseFencing,
      minClaimHeadroomPct: this.minClaimHeadroomPct,
      quotaYieldDeltaPct: this.quotaYieldDeltaPct,
      affinityMinHeadroomPct: this.affinityMinHeadroomPct,
      watchWorkerRoutingTtlMs: this.watchWorkerRoutingTtlMs,
      eventsBus: this.eventsBus,

      emitBusinessMutation: () => this.emitBusinessMutation(),
      getWorkspaceAccess: () => this.getWorkspaceAccess(),
      getEffectiveDelegationLevel: () => this.getEffectiveDelegationLevel(),
      requireProjectAccess: (project, expectedAccess) =>
        this.requireProjectAccess(project, expectedAccess),
      assertOperatorWorkspaceCreateAccess: (subjectOrAccess) =>
        this.assertOperatorWorkspaceCreateAccess(subjectOrAccess),
      telemetryBaseDimensions: () => this.telemetryBaseDimensions(),

      notifyProject: (projectId, event) => this.notifyProject(projectId, event),
      notifyStudioStatus: (projectId, status) => this.notifyStudioStatus(projectId, status),
      notifyUsageStatus: (projectId, summary) => this.notifyUsageStatus(projectId, summary),
      notifyAnnotation: (projectId, ann) => this.notifyAnnotation(projectId, ann),

      getAnnotationPresets: () => this.getAnnotationPresets(),
      getUsageQuotaPolicy: () => this.getUsageQuotaPolicy(),
      laneQuotaEnvOverride: this.laneQuotaEnvOverride,
      resolveLaneQuotaPolicy: (accountOverride, planMeta) => this.resolveLaneQuotaPolicy(accountOverride, planMeta),
      findPlanCatalogEntry: (planId) => this.findPlanCatalogEntry(planId),
      resolveRuntimeEntitlementsForSubject: (inp) => this.resolveRuntimeEntitlementsForSubject(inp),
      getActiveLeaseTotalsByWalletTx: (q, ws) => this.dualPoolLeasesDomain.getActiveLeaseTotalsByWalletTx(q, ws),
      settleWorkerDispatchLeaseTx: (c, pid, did) => this.dualPoolLeasesDomain.settleWorkerDispatchLeaseTx(c, pid, did),
      getBillingMode: () => this.getBillingMode(),
      getMonthlyPlans: () => this.getMonthlyPlans(),
      findMonthlyPlan: (planId) => this.findMonthlyPlan(planId),
      mapProjectRow: (row, availableBalanceCredits, overlay) =>
        this.mapProjectRow(row, availableBalanceCredits, overlay),
      enrichProjectRows: (rows, queryable, balanceOverrides) =>
        this.enrichProjectRows(rows, queryable, balanceOverrides),

      flushTrafficWrites: () => this.traffic.flushTrafficWrites(),
      ensureCreditAccountTx: (client, subject) =>
        this.walletDomain.ensureCreditAccountTx(client, subject),
      applyCreditDepositTx: (client, subject, type, amount, reason, idemKey, meta) =>
        this.walletDomain.applyCreditDepositTx(client, subject, type, amount, reason, idemKey, meta),
      chargeCreditsTx: (client, input) => this.walletHoldsDomain.chargeCreditsTx(client, input),
      holdCreditsTx: (client, input) => this.walletHoldsDomain.holdCreditsTx(client, input),
      settleHoldTx: (client, holdId, expectedProjectId, reason, idemKey) =>
        this.walletHoldsDomain.settleHoldTx(client, holdId, expectedProjectId, reason, idemKey),
      releaseHoldTx: (client, holdId, reason, idemKey) =>
        this.walletHoldsDomain.releaseHoldTx(client, holdId, reason, idemKey),
      getCreditStatusForWalletSubject: (walletSubject) =>
        this.accountsDomain.getCreditStatusForWalletSubject(walletSubject),

      ensurePersonalBillingAccount: (subject, displayName, opts) =>
        this.accountsDomain.ensurePersonalBillingAccount(subject, displayName, opts),
      ensurePersonalBillingAccountTx: (client, subject, displayName, opts) =>
        this.accountsDomain.ensurePersonalBillingAccountTx(client, subject, displayName, opts),
      getActiveSubscriptionTx: (client, billingAccountId, forUpdate) =>
        this.accountsDomain.getActiveSubscriptionTx(client, billingAccountId, forUpdate),
      resolveActiveBillingAccountTx: (client, subject, displayName, opts) =>
        this.accountsDomain.resolveActiveBillingAccountTx(client, subject, displayName, opts),
      resolveProjectBillingContextTx: (client, projRow, opts) =>
        this.accountsDomain.resolveProjectBillingContextTx(client, projRow, opts),
      buildBillingOverlayFromContext: (bCtx, overrides) =>
        this.accountsDomain.buildBillingOverlayFromContext(bCtx, overrides),

      reconcileBlockedProjectsForSubject: (subject) =>
        this.usageReconcileDomain.reconcileBlockedProjectsForSubject(subject),
      reconcileBlockedProjectsForBillingAccount: (billingAccountId) =>
        this.usageReconcileDomain.reconcileBlockedProjectsForBillingAccount(billingAccountId),
      reconcileBlockedProjectsForMember: (billingAccountId, memberSubject) =>
        this.usageReconcileDomain.reconcileBlockedProjectsForMember(
          billingAccountId,
          memberSubject,
        ),
      markProjectBlockedInsufficientCredits: (projectId) =>
        this.usageGuardsDomain.markProjectBlockedInsufficientCredits(projectId),
      markProjectBlockedMemberLimit: (projectId) =>
        this.usageGuardsDomain.markProjectBlockedMemberLimit(projectId),
      assertProjectQuotaAllowsExecutionTx: (client, projRow, subject) =>
        this.usageGuardsDomain.assertProjectQuotaAllowsExecutionTx(client, projRow, subject),

      getProjectOrThrow: (projectId, expectedSubject) =>
        this.projectsDomain.getProjectOrThrow(projectId, expectedSubject),
      getProjectAccessRowOrThrow: (projectId, expectedSubject) =>
        this.projectsDomain.getProjectAccessRowOrThrow(projectId, expectedSubject),
      listProjectFiles: (projectId, expectedSubject) =>
        this.sandboxFilesDomain.listProjectFiles(projectId, expectedSubject),
      getFileForDownload: (projectId, fileId, expectedSubject) =>
        this.sandboxFilesDomain.getFileForDownload(projectId, fileId, expectedSubject),
      uploadFile: (input) => this.uploadFile(input),

      appendEventTx: (client, projectId, actor, payload, idempotencyKey) =>
        this.eventsDomain.appendEventTx(client, projectId, actor, payload, idempotencyKey),

      recordExecutorPresenceTx: (client, input) =>
        this.handoffDomain.recordExecutorPresenceTx(client, input),
      evaluateSoftAffinityTx: (client, project, claimingExecutorId) =>
        this.handoffDomain.evaluateSoftAffinityTx(client, project, claimingExecutorId),
      refreshDeterministicHandoffSummaryTx: (client, projectId, latestSeq, executorId) =>
        this.handoffDomain.refreshDeterministicHandoffSummaryTx(client, projectId, latestSeq, executorId),
      listBridgeExternalRefDescriptors: (projectId) =>
        this.externalRefs.listBridgeExternalRefDescriptors(projectId),
      findMountedExternalRefFileById: (projectId, fileId) =>
        this.externalRefs.findMountedExternalRefFileById(projectId, fileId),
      syncPublishedDeliverablesTx: (c, inp) => this.artifacts.syncPublishedDeliverablesTx(c, inp),
      emitArtifactUpsertedPayloads: (p) => this.artifacts.emitUpsertedPayloads(p),
      touchArtifactsForFileVersionTx: (c, pid, fid) => this.artifacts.touchArtifactsForFileVersionTx(c, pid, fid),
      syncArtifactsOnFilesRenamedOrMovedTx: (c, pid, ch) => this.artifacts.syncArtifactsOnFilesRenamedOrMovedTx(c, pid, ch),
      notifyArtifactsForFiles: (pid, fids, r) => this.artifacts.notifyArtifactsForFiles(pid, fids, r),
      notifyArtifactsArchivedForFiles: (pid, fids, r) => this.artifacts.notifyArtifactsArchivedForFiles(pid, fids, r),
    }

    this.authDomain = new LocalAuthDomain(ctx)
    this.walletDomain = new WalletDomain(ctx)
    this.walletHoldsDomain = new WalletHoldsDomain(ctx)
    this.accountsDomain = new BillingAccountsDomain(ctx)
    this.entitlementsService = new EntitlementsService({
      pool: this.pool,
      container: this.container,
      entitlementsConfig: options.entitlementsConfig,
      operatorSubjects: this.operatorSubjects,
      maxActiveProjectsPerAccount: this.maxActiveProjectsPerAccount,
    })
    const billingMode = options.billingAuthorityMode ?? 'standalone'
    const sb = options.storeBilling
    this.platformStoreClient = options.platformStoreClient !== undefined
      ? options.platformStoreClient
      : billingMode !== 'standalone' && sb?.baseUrl && sb?.appSecret
        ? new PlatformStoreClient({
            baseUrl: sb.baseUrl, appId: sb.appId || options.containerAppId || this.container.id, appSecret: sb.appSecret,
            checkoutOrigin: sb.checkoutOrigin, allowWalletDraw: sb.allowWalletDraw, snapshotCacheTtlMs: sb.snapshotCacheTtlMs, debitTimeoutMs: sb.debitTimeoutMs, snapshotTimeoutMs: sb.snapshotTimeoutMs,
          })
        : null
    this.billingDebitOutbox = new BillingDebitOutboxService({
      pool: this.pool, storeClient: this.platformStoreClient, enabled: billingMode !== 'standalone',
      pollIntervalMs: sb?.outboxPollIntervalMs, eventsBus: this.eventsBus,
    })
    this.billingAuthority = createBillingAuthority({
      pool: this.pool, appId: sb?.appId || options.containerAppId || this.container.id, mode: billingMode,
      entitlementsService: this.entitlementsService, planCatalog: this.entitlementsService.getPlanCatalog(),
      usageQuotaPolicy: () => this.getUsageQuotaPolicy(), laneQuotaEnvOverride: this.laneQuotaEnvOverride,
      fingerprintSalt: options.trialFingerprintSalt, env: options.env, storeClient: this.platformStoreClient,
      debitOutbox: this.billingDebitOutbox, autoLinkOidcSubjects: options.authMode === 'oidc',
      storeTierMetersEnabled: sb?.tierMetersEnabled,
      allowWalletDraw: sb?.allowWalletDraw,
    })
    ;(ctx as { billingAuthority?: BillingAuthority }).billingAuthority = this.billingAuthority
    ;(ctx as { entitlementsService?: EntitlementsService }).entitlementsService = this.entitlementsService
    if (this.billingAuthority.mode !== 'standalone') {
      this.entitlementsService.setActivePlanResolver((inp) => this.hydrateActivePlanOverride(inp))
    }
    this.orgSubsDomain = new OrgSubscriptionsDomain(ctx)
    this.usageGuardsDomain = new UsageGuardsDomain(ctx)
    this.usageReportDomain = new UsageReportDomain(ctx)
    this.usageReconcileDomain = new UsageReconcileDomain(ctx)
    this.dualPoolLeasesDomain = new DualPoolLeasesDomain(ctx)
    this.vaultDomain = new VaultDomain(ctx)
    this.watchLeases = new WatchLeasesDomain(ctx)
    ;(ctx as { watchLeases?: WatchLeasesDomain }).watchLeases = this.watchLeases
    this.handoffDomain = new HandoffDomain(ctx)
    this.projectsDomain = new ProjectsDomain(ctx)
    this.operatorReleaseDomain = new OperatorReleaseDomain(ctx)
    this.eventsDomain = new EventsDomain(ctx)
    const origAppendEventTx = this.eventsDomain.appendEventTx.bind(this.eventsDomain)
    this.eventsDomain.appendEventTx = (client, projectId, actor, payload, idempotencyKey) => {
      const extraMeta = this.pendingCustomerMessageMeta.getStore()
      if (extraMeta && actor.role === 'customer' && payload.kind === 'text') {
        const mergedPayload: EventPayload = {
          ...payload,
          meta: { ...(payload.meta ?? {}), ...extraMeta },
        }
        return origAppendEventTx(client, projectId, actor, mergedPayload, idempotencyKey)
      }
      return origAppendEventTx(client, projectId, actor, payload, idempotencyKey)
    }
    this.cardsDomain = new CardsDomain(ctx)
    this.lifecycleDomain = new ProjectLifecycleDomain(ctx)
    this.annotationsDomain = new AnnotationsDomain(ctx)
    this.sandboxFilesDomain = new SandboxFilesDomain(ctx)
    this.cloudTextDomain = new CloudTextDomain(ctx)
    this.cloudText = this.cloudTextDomain
    this.masterDocDomain = new MasterDocCompilerDomain(ctx)
    this.sharedSpacesDomain = new SharedSpacesDomain(ctx)
    this.treeCrud = new TreeCrudDomain(ctx)
    this.treeTrash = new TreeTrashDomain(ctx)
    this.externalRefs = new ExternalRefsDomain(ctx)
    this.operator = new OperatorControlPlaneFacade(ctx, this.entitlementsService)
    this.artifacts = new ArtifactsDomain(ctx)
    this.artifactShares = new ArtifactSharesDomain(ctx, this.artifacts)
    this.meetings = new MeetingsDomain({
      ctx,
      dualPoolLeases: this.dualPoolLeasesDomain,
      treeCrud: this.treeCrud,
      onPostCustomerMessage: (...a) => this.postCustomerMessage(...a),
    })
    this.signalsIntakeDomain = new SignalsIntakeDomain(ctx)
    this.approvalCallbacksDomain = new ApprovalCallbacksDomain(ctx)
  }

  // ---- Core Store Primitives & Shared Access Helpers ----------------------------------------------------

  setBusinessMutationHook(fn: () => void): void {
    this.onBusinessMutation = fn
  }

  private emitBusinessMutation(): void {
    try {
      this.onBusinessMutation?.()
    } catch {
      // fail-open
    }
  }

  getWorkspaceAccess(): WorkspaceAccess {
    return this.container.spacePolicy?.workspaceAccess ?? 'subject_only'
  }

  getEffectiveDelegationLevel(): DelegationLevel {
    return (
      this.delegationLevelOverride ??
      this.container.gatePolicy?.delegationLevel ??
      'approval_always'
    )
  }

  requireProjectAccess(
    project: { subject: string },
    expectedAccess?: string | ProjectAccessContext,
  ): string {
    if (!expectedAccess) return project.subject
    if (typeof expectedAccess === 'object' && expectedAccess.isExplicitOperator) {
      return expectedAccess.subject
    }
    const workspaceAccess = this.getWorkspaceAccess()
    if (workspaceAccess === 'operator_shared') {
      if (typeof expectedAccess === 'string') {
        if (expectedAccess.startsWith('gst_')) {
          throw new HttpError(
            403,
            'operator_auth_required',
            'Authenticated operator account required; anonymous guests cannot access operational workspaces',
          )
        }
        return expectedAccess
      }
      if (
        !expectedAccess.isOperator ||
        expectedAccess.isGuest ||
        expectedAccess.subject.startsWith('gst_')
      ) {
        throw new HttpError(
          403,
          'operator_auth_required',
          'Authenticated operator account required; anonymous guests cannot access operational workspaces',
        )
      }
      return expectedAccess.subject
    }
    const expectedSubject =
      typeof expectedAccess === 'string' ? expectedAccess : expectedAccess.subject
    if (project.subject !== expectedSubject) {
      throw new HttpError(403, 'forbidden', 'Project belongs to a different subject')
    }
    return expectedSubject
  }

  private assertOperatorWorkspaceCreateAccess(subjectOrAccess: string | ProjectAccessContext): string {
    if (this.getWorkspaceAccess() === 'operator_shared') {
      if (typeof subjectOrAccess === 'string') {
        if (subjectOrAccess.startsWith('gst_')) {
          throw new HttpError(
            403,
            'operator_auth_required',
            'Authenticated operator account required; anonymous guests cannot access operational workspaces',
          )
        }
        return subjectOrAccess
      }
      if (
        !subjectOrAccess.isOperator ||
        subjectOrAccess.isGuest ||
        subjectOrAccess.subject.startsWith('gst_')
      ) {
        throw new HttpError(
          403,
          'operator_auth_required',
          'Authenticated operator account required; anonymous guests cannot access operational workspaces',
        )
      }
      return subjectOrAccess.subject
    }
    return typeof subjectOrAccess === 'string' ? subjectOrAccess : subjectOrAccess.subject
  }

  private telemetryBaseDimensions(): Record<string, unknown> {
    return { recipe: this.container.id, executionMode: this.executionMode }
  }

  async syncContainerConfig(): Promise<void> {
    await this.pool.query(
      `INSERT INTO container_config (id, version, definition, updated_at)
       VALUES ($1, $2, $3::jsonb, NOW())
       ON CONFLICT (id) DO UPDATE
       SET version = EXCLUDED.version,
           definition = EXCLUDED.definition,
           updated_at = NOW()`,
      [this.container.id, this.container.version, JSON.stringify(this.container)],
    )
  }

  async checkHealth(): Promise<{ dbOk: boolean; storageOk: boolean }> {
    await this.pool.query('SELECT 1')
    await this.storage.checkAccessible()
    return { dbOk: true, storageOk: true }
  }

  private notifyProject(projectId: string, event: ProjectEvent): void {
    this.eventsBus.emit(`project:${projectId}`, event)
  }

  private notifyStudioStatus(projectId: string, studioStatus: StudioStatusSummary): void {
    this.eventsBus.emit(`studio_status:${projectId}`, studioStatus)
  }

  private notifyUsageStatus(projectId: string, usageSummary: ProjectUsageSummary): void {
    this.eventsBus.emit(`usage_status:${projectId}`, usageSummary)
  }

  private notifyAnnotation(projectId: string, annotation: ProjectAnnotation): void {
    this.eventsBus.emit(`annotation:${projectId}`, annotation)
  }

  getAnnotationPresets(): AnnotationPreset[] {
    return this.container.annotationPresets && this.container.annotationPresets.length > 0
      ? this.container.annotationPresets
      : DEFAULT_FALLBACK_ANNOTATION_PRESETS
  }

  private getUsageQuotaPolicy(): UsageQuotaPolicy | null {
    const policy = this.container.pricingPolicy?.usageQuota
    return policy?.enabled ? policy : null
  }
  resolveLaneQuotaPolicy(
    accountOverride?: unknown,
    planMeta?: {
      activePlanId?: string | null
      activePlanLaneQuotaPolicy?: PlanLaneQuotaPolicyPatch | Record<string, unknown> | null
    },
  ) {
    return resolveEffectiveLaneQuotaPolicy({
      usageQuotaPolicy: this.getUsageQuotaPolicy(),
      envOverride: this.laneQuotaEnvOverride,
      activePlanId: planMeta?.activePlanId,
      activePlanLaneQuotaPolicy: planMeta?.activePlanLaneQuotaPolicy,
      accountOverride,
    })
  }
  private getBillingMode(): BillingMode { return this.container.pricingPolicy?.billingMode ?? 'outcome_hybrid' }
  private getMonthlyPlans(): MonthlyPlanDefinition[] { return this.container.pricingPolicy?.monthlyPlans ?? [] }
  private findMonthlyPlan(planId: string): MonthlyPlanDefinition | null { return this.getMonthlyPlans().find((p) => p.id === planId) ?? null }
  findPlanCatalogEntry(planId: string): PlanCatalogEntry | null { return this.entitlementsService.getPlanCatalog().find((p) => p.planId === planId) ?? null }
  private async hydrateActivePlanOverride(input: { subject: string | null; isGuest?: boolean; isExplicitOperator?: boolean; billingAccountId?: string | null; queryable?: Pool | PoolClient }) {
    if (this.billingAuthority.mode === 'standalone' || !input.subject) return undefined
    const snap = await this.billingAuthority.getBillingSnapshot(input.subject, { isGuest: input.isGuest, isExplicitOperator: input.isExplicitOperator, billingAccountId: input.billingAccountId, queryable: input.queryable })
    return snap.activePlan ? { planId: snap.activePlan.planId, planLabel: snap.activePlan.planLabel, tierOrder: snap.activePlan.tierOrder, entitlementsSnapshot: snap.activePlan.entitlementsSnapshot } : null
  }
  async resolveRuntimeEntitlementsForSubject(input: {
    subject: string; isGuest?: boolean; isExplicitOperator?: boolean; billingAccountId?: string | null
    laneQuotaPolicy?: import('@agentrouter-top/container-protocol').LaneQuotaPolicy | null; queryable?: Pool | PoolClient
  }): Promise<RuntimeEntitlementsSummary> {
    const activePlanOverride = await this.hydrateActivePlanOverride(input)
    const resolved = await this.entitlementsService.resolveForSubject({
      subject: input.subject, isGuest: input.isGuest ?? input.subject.startsWith('gst_'),
      isExplicitOperator: input.isExplicitOperator ?? this.operatorSubjects.includes(input.subject),
      billingAccountId: input.billingAccountId, queryable: input.queryable,
      ...(activePlanOverride !== undefined ? { activePlanOverride } : {}),
    })
    return this.entitlementsService.buildRuntimeEntitlementsSummary(resolved, input.laneQuotaPolicy ?? this.resolveLaneQuotaPolicy().policy)
  }

  private mapProjectRow(row: Record<string, unknown>, availableBalanceCredits?: number, overlay?: ProjectBillingOverlay): Project {
    return mapProject(row, this.getUsageQuotaPolicy(), { billingMode: this.getBillingMode(), autoReleaseSubjects: this.autoReleaseSubjects, ...(overlay ?? {}), ...(availableBalanceCredits !== undefined ? { availableBalanceCredits } : {}) })
  }

  private async enrichProjectRows(rows: Record<string, unknown>[], queryable: Pool | PoolClient = this.pool, balanceOverrides?: Map<string, number>): Promise<Project[]> {
    const remoteSnapshotsByKey = this.billingAuthority.mode !== 'standalone' && rows.length > 0
      ? await this.billingAuthority.hydrateSnapshotsForPairs(rows.map((r) => ({ subject: String(r.subject), billingAccountId: r.billing_account_id ? String(r.billing_account_id) : null })), queryable)
      : undefined
    const projects = await enrichProjectRowsQuery({
      rows, queryable, policy: this.getUsageQuotaPolicy(), billingMode: this.getBillingMode(), balanceOverrides,
      autoReleaseSubjects: this.autoReleaseSubjects, laneQuotaEnvOverride: this.laneQuotaEnvOverride, remoteSnapshotsByKey,
      loadActiveLeasesByWallet: (q, ws) => this.dualPoolLeasesDomain.getActiveLeaseTotalsByWalletTx(q, ws),
    })
    const activePlanOverridesByKey = remoteSnapshotsByKey
      ? new Map([...remoteSnapshotsByKey.entries()].map(([k, s]) => [k, s.activePlan ? { planId: s.activePlan.planId, planLabel: s.activePlan.planLabel, tierOrder: s.activePlan.tierOrder, entitlementsSnapshot: s.activePlan.entitlementsSnapshot } : null]))
      : undefined
    return this.entitlementsService.attachRuntimeEntitlementsToProjects(projects, this.resolveLaneQuotaPolicy().policy, queryable, activePlanOverridesByKey)
  }

  // ---- Traffic Metering & Local Account Auth Facade -----------------------------------------------------
  recordProjectTraffic: TrafficDomain['recordProjectTraffic'] = (...a) => this.traffic.recordProjectTraffic(...a)
  recordProjectTrafficAsync: TrafficDomain['recordProjectTrafficAsync'] = (...a) => this.traffic.recordProjectTrafficAsync(...a)
  registerDeferredTrafficFlush: TrafficDomain['registerDeferredTrafficFlush'] = (...a) => this.traffic.registerDeferredTrafficFlush(...a)
  flushTrafficWrites: TrafficDomain['flushTrafficWrites'] = (...a) => this.traffic.flushTrafficWrites(...a)
  getProjectTrafficSummary: TrafficDomain['getProjectTrafficSummary'] = (...a) => this.traffic.getProjectTrafficSummary(...a)
  hasCustomerAccount: LocalAuthDomain['hasCustomerAccount'] = (...a) => this.authDomain.hasCustomerAccount(...a)
  registerLocalAccount: LocalAuthDomain['registerLocalAccount'] = (...a) => this.authDomain.registerLocalAccount(...a)
  loginLocalAccount: LocalAuthDomain['loginLocalAccount'] = (...a) => this.authDomain.loginLocalAccount(...a)

  // ---- Billing, Credits, Orgs, Subscriptions & Usage Quota Facade ---------------------------------------
  getCreditStatus: WalletDomain['getCreditStatus'] = (...args) => this.walletDomain.getCreditStatus(...args)
  grantCredits: WalletDomain['grantCredits'] = (...args) => this.walletDomain.grantCredits(...args)
  topUpCredits: WalletDomain['topUpCredits'] = (...args) => this.walletDomain.topUpCredits(...args)
  createTopUpOrder: WalletDomain['createTopUpOrder'] = (...args) => this.walletDomain.createTopUpOrder(...args)
  getTopUpOrder: WalletDomain['getTopUpOrder'] = (...args) => this.walletDomain.getTopUpOrder(...args)
  completeEpayTopUpOrder: WalletDomain['completeEpayTopUpOrder'] = (...args) => this.walletDomain.completeEpayTopUpOrder(...args)
  ensurePersonalBillingAccount: BillingAccountsDomain['ensurePersonalBillingAccount'] = (...args) => this.accountsDomain.ensurePersonalBillingAccount(...args)
  grantStarterCreditsOnInviteRedemption: BillingAccountsDomain['grantStarterCreditsOnInviteRedemption'] = (...args) => this.accountsDomain.grantStarterCreditsOnInviteRedemption(...args)
  getBillingSummary: BillingAccountsDomain['getBillingSummary'] = (...args) => this.accountsDomain.getBillingSummary(...args)
  resolveTopUpWalletSubject: BillingAccountsDomain['resolveTopUpWalletSubject'] = (...args) => this.accountsDomain.resolveTopUpWalletSubject(...args)
  createOrganization: BillingAccountsDomain['createOrganization'] = (...args) => this.accountsDomain.createOrganization(...args)
  switchBillingContext: BillingAccountsDomain['switchBillingContext'] = (...args) => this.accountsDomain.switchBillingContext(...args)
  setBillingAccountWalletOverflow: BillingAccountsDomain['setBillingAccountWalletOverflow'] = (...args) => this.accountsDomain.setBillingAccountWalletOverflow(...args)
  listOrganizationMembers: OrgSubscriptionsDomain['listOrganizationMembers'] = (...args) => this.orgSubsDomain.listOrganizationMembers(...args)
  addOrganizationMember: OrgSubscriptionsDomain['addOrganizationMember'] = (...args) => this.orgSubsDomain.addOrganizationMember(...args)
  updateOrganizationMember: OrgSubscriptionsDomain['updateOrganizationMember'] = (...args) => this.orgSubsDomain.updateOrganizationMember(...args)
  getOrganizationUsage: OrgSubscriptionsDomain['getOrganizationUsage'] = (...args) => this.orgSubsDomain.getOrganizationUsage(...args)
  topUpOrganization: OrgSubscriptionsDomain['topUpOrganization'] = (...args) => this.orgSubsDomain.topUpOrganization(...args)
  subscribeToMonthlyPlan: OrgSubscriptionsDomain['subscribeToMonthlyPlan'] = (...args) => this.orgSubsDomain.subscribeToMonthlyPlan(...args)

  // ---- Generic Plan Entitlements & Feature-Gate Facade --------------------------------------------------
  getEntitlementPlans: EntitlementsService['getPublicPlans'] = (...a) => this.entitlementsService.getPublicPlans(...a)
  getPlanCatalog: EntitlementsService['getPlanCatalog'] = (...a) => this.entitlementsService.getPlanCatalog(...a)
  getEntitlementDefinitions: EntitlementsService['getDefinitions'] = (...a) => this.entitlementsService.getDefinitions(...a)
  getDefaultEntitlements: EntitlementsService['getDefaultEntitlements'] = (...a) => this.entitlementsService.getDefaultEntitlements(...a)
  resolveAccountEntitlements: EntitlementsService['resolveForSubject'] = async (input) => {
    const activePlanOverride = input.activePlanOverride !== undefined ? input.activePlanOverride : await this.hydrateActivePlanOverride(input)
    return this.entitlementsService.resolveForSubject({ ...input, ...(activePlanOverride !== undefined ? { activePlanOverride } : {}) })
  }
  evaluateAccountEntitlement: EntitlementsService['evaluateForSubject'] = async (input) => {
    const activePlanOverride = input.activePlanOverride !== undefined ? input.activePlanOverride : await this.hydrateActivePlanOverride(input)
    return this.entitlementsService.evaluateForSubject({ ...input, ...(activePlanOverride !== undefined ? { activePlanOverride } : {}) })
  }
  formatEntitlementBlockedMessage: EntitlementsService['formatBlockedMessage'] = (...a) => this.entitlementsService.formatBlockedMessage(...a)
  getBillingSnapshot: BillingAuthority['getBillingSnapshot'] = (...a) => this.billingAuthority.getBillingSnapshot(...a)
  claimTrialGrant: BillingAuthority['claimTrialGrant'] = (...a) => this.billingAuthority.claimTrialGrant(...a)
  recordWechatFingerprintBind: BillingAuthority['recordWechatFingerprintBind'] = (...a) => this.billingAuthority.recordWechatFingerprintBind(...a)
  reportProjectUsage: UsageReportDomain['reportProjectUsage'] = (...args) => this.usageReportDomain.reportProjectUsage(...args)
  reconcileBlockedProjectsForSubject: UsageReconcileDomain['reconcileBlockedProjectsForSubject'] = (...args) => this.usageReconcileDomain.reconcileBlockedProjectsForSubject(...args)
  reconcileBlockedProjectsForBillingAccount: UsageReconcileDomain['reconcileBlockedProjectsForBillingAccount'] = (...args) => this.usageReconcileDomain.reconcileBlockedProjectsForBillingAccount(...args)
  reconcileBlockedProjectsForMember: UsageReconcileDomain['reconcileBlockedProjectsForMember'] = (...args) => this.usageReconcileDomain.reconcileBlockedProjectsForMember(...args)
  grantProjectQuotaBonus: UsageReconcileDomain['grantProjectQuotaBonus'] = (...args) => this.usageReconcileDomain.grantProjectQuotaBonus(...args)
  getProjectUsage: UsageReconcileDomain['getProjectUsage'] = (...args) => this.usageReconcileDomain.getProjectUsage(...args)
  acquireWorkerDispatchLease: DualPoolLeasesDomain['acquireWorkerDispatchLease'] = (...args) => this.dualPoolLeasesDomain.acquireWorkerDispatchLease(...args)
  releaseWorkerDispatchLease: DualPoolLeasesDomain['releaseWorkerDispatchLease'] = (...args) => this.dualPoolLeasesDomain.releaseWorkerDispatchLease(...args)

  // ---- Customer Vault & Handoff Memory Facade -----------------------------------------------------------
  listVaultProfiles: VaultDomain['listVaultProfiles'] = (...a) => this.vaultDomain.listVaultProfiles(...a)
  createVaultProfile: VaultDomain['createVaultProfile'] = (...a) => this.vaultDomain.createVaultProfile(...a)
  getVaultProfileWithItems: VaultDomain['getVaultProfileWithItems'] = (...a) => this.vaultDomain.getVaultProfileWithItems(...a)
  listVaultItems: VaultDomain['listVaultItems'] = (...a) => this.vaultDomain.listVaultItems(...a)
  createVaultItem: VaultDomain['createVaultItem'] = (...a) => this.vaultDomain.createVaultItem(...a)
  recordExecutorHeartbeat: HandoffDomain['recordExecutorHeartbeat'] = (...a) => this.handoffDomain.recordExecutorHeartbeat(...a)
  recordWorkerHeartbeat: WatchLeasesDomain['recordWorkerHeartbeat'] = (...a) => this.watchLeases.recordWorkerHeartbeat(...a)
  listWatchWorkers: WatchLeasesDomain['listRoutingCandidates'] = (...a) => this.watchLeases.listRoutingCandidates(...a)
  selectPreferredWatchWorker: WatchLeasesDomain['selectPreferredWorker'] = (...a) => this.watchLeases.selectPreferredWorker(...a)
  getProjectWatchLease: WatchLeasesDomain['getProjectLease'] = (...a) => this.watchLeases.getProjectLease(...a)
  assertLeaseEpochForMutation: WatchLeasesDomain['assertLeaseEpochForMutation'] = (...a) => this.watchLeases.assertLeaseEpochForMutation(...a)
  recordPassiveExecutorPresence = (input: ExecutorPresenceInput): Promise<void> => this.handoffDomain.recordPassiveExecutorPresence(input)
  getHandoffContext: HandoffDomain['getHandoffContext'] = (...a) => this.handoffDomain.getHandoffContext(...a)
  updateHandoffSummary: HandoffDomain['updateHandoffSummary'] = (...a) => this.handoffDomain.updateHandoffSummary(...a)

  // ---- Projects, Events, Cards, Lifecycle & Annotations Facade ------------------------------------------
  listProjectsBySubject: ProjectsDomain['listProjectsBySubject'] = (...a) => this.projectsDomain.listProjectsBySubject(...a)
  listCustomerPendingDecisions: ProjectsDomain['listCustomerPendingDecisions'] = (...a) => this.projectsDomain.listCustomerPendingDecisions(...a)
  listProjectsForAccess: ProjectsDomain['listProjectsForAccess'] = (...a) => this.projectsDomain.listProjectsForAccess(...a)
  getProjectQuotaForAccess: ProjectsDomain['getProjectQuotaForAccess'] = (...a) => this.projectsDomain.getProjectQuotaForAccess(...a)
  archiveProject: ProjectsDomain['archiveProject'] = (...a) => this.billingAuthority.runWithPrefetchedProjectSnapshot(a[0], () => this.projectsDomain.archiveProject(...a))
  unarchiveProject: ProjectsDomain['unarchiveProject'] = (...a) => this.billingAuthority.runWithPrefetchedProjectSnapshot(a[0], () => this.projectsDomain.unarchiveProject(...a))
  listProjectsForOperator: OperatorReleaseDomain['listProjectsForOperator'] = (...a) => this.operatorReleaseDomain.listProjectsForOperator(...a)
  listProjectsForBridge: ProjectsDomain['listProjectsForBridge'] = (...a) => this.projectsDomain.listProjectsForBridge(...a)
  getProjectOrThrow: ProjectsDomain['getProjectOrThrow'] = (...a) => this.projectsDomain.getProjectOrThrow(...a)
  getProjectAccessRowOrThrow: ProjectsDomain['getProjectAccessRowOrThrow'] = (...a) => this.projectsDomain.getProjectAccessRowOrThrow(...a)
  createProject: ProjectsDomain['createProject'] = (...a) => {
    const subj = typeof a[0] === 'string' ? a[0] : a[0].subject
    return this.billingAuthority.runWithPrefetchedSubjectSnapshot(subj, null, () => this.projectsDomain.createProject(...a))
  }
  ensureMainAssistant: ProjectsDomain['ensureMainAssistant'] = (...a) => {
    const subj = typeof a[0] === 'string' ? a[0] : a[0].subject
    return this.billingAuthority.runWithPrefetchedSubjectSnapshot(subj, null, () => this.projectsDomain.ensureMainAssistant(...a))
  }
  promoteProjectToSpace: ProjectsDomain['promoteProjectToSpace'] = (...a) =>
    this.billingAuthority.runWithPrefetchedProjectSnapshot(a[0], () => this.projectsDomain.promoteProjectToSpace(...a))
  updateProjectTitle: ProjectsDomain['updateProjectTitle'] = (...a) => this.projectsDomain.updateProjectTitle(...a)
  updateProjectCollaborationMode: ProjectsDomain['updateProjectCollaborationMode'] = (...a) => this.projectsDomain.updateProjectCollaborationMode(...a)
  updateProjectReleaseMode: OperatorReleaseDomain['updateProjectReleaseMode'] = (...a) => this.operatorReleaseDomain.updateProjectReleaseMode(...a)
  publishOperatorRelease: OperatorReleaseDomain['publishOperatorRelease'] = (...a) => this.operatorReleaseDomain.publishOperatorRelease(...a)
  cloneProjectInputsForOperator: OperatorReleaseDomain['cloneProjectInputs'] = (...a) => this.operatorReleaseDomain.cloneProjectInputs(...a)
  claimProject: ProjectsDomain['claimProject'] = (...a) => this.projectsDomain.claimProject(...a)
  heartbeatProject: ProjectsDomain['heartbeatProject'] = (...a) => this.projectsDomain.heartbeatProject(...a)
  releaseProject: ProjectsDomain['releaseProject'] = (...a) => this.projectsDomain.releaseProject(...a)
  getEvents: EventsDomain['getEvents'] = (...a) => this.eventsDomain.getEvents(...a)
  getHydrationEvents: EventsDomain['getHydrationEvents'] = (...a) => this.eventsDomain.getHydrationEvents(...a)
  postCustomerMessage: EventsDomain['postCustomerMessage'] = (projectId, expectedAccess, actorName, input) => {
    const extraMeta: Record<string, unknown> = {}
    if (input.meta) {
      const reserved = new Set(['previewProjectId', 'moduleId', 'modulePath', 'sectionTitle'])
      for (const [k, v] of Object.entries(input.meta)) { if (!reserved.has(k) && v !== undefined) extraMeta[k] = v }
    }
    const run = () => Object.keys(extraMeta).length > 0
      ? this.pendingCustomerMessageMeta.run(extraMeta, () => this.eventsDomain.postCustomerMessage(projectId, expectedAccess, actorName, input))
      : this.eventsDomain.postCustomerMessage(projectId, expectedAccess, actorName, input)
    return this.billingAuthority.runWithPrefetchedProjectSnapshot(projectId, run)
  }
  postAgentEvent: EventsDomain['postAgentEvent'] = (...a) => this.eventsDomain.postAgentEvent(...a)
  interactWithComponent: EventsDomain['interactWithComponent'] = (...a) => this.eventsDomain.interactWithComponent(...a)
  publishDeliverables: EventsDomain['publishDeliverables'] = (...a) => this.eventsDomain.publishDeliverables(...a)
  proposeVault: EventsDomain['proposeVault'] = (...a) => this.eventsDomain.proposeVault(...a)
  respondToCard: CardsDomain['respondToCard'] = (...a) => this.billingAuthority.runWithPrefetchedProjectSnapshot(a[0], () => this.cardsDomain.respondToCard(...a))
  devSimulatedCheckout: ProjectLifecycleDomain['devSimulatedCheckout'] = (...a) => this.billingAuthority.runWithPrefetchedProjectSnapshot(a[0], () => this.lifecycleDomain.devSimulatedCheckout(...a))
  unlockUpload: ProjectLifecycleDomain['unlockUpload'] = (...a) => this.lifecycleDomain.unlockUpload(...a)
  updateStudioStatus: ProjectLifecycleDomain['updateStudioStatus'] = (...a) => this.lifecycleDomain.updateStudioStatus(...a)
  purgeProject: ProjectLifecycleDomain['purgeProject'] = (...a) => this.lifecycleDomain.purgeProject(...a)
  listAnnotations: AnnotationsDomain['listAnnotations'] = (...a) => this.annotationsDomain.listAnnotations(...a)
  createAnnotation: AnnotationsDomain['createAnnotation'] = (...a) => this.billingAuthority.runWithPrefetchedProjectSnapshot(a[0], () => this.annotationsDomain.createAnnotation(...a))
  createAnnotationBatch: AnnotationsDomain['createAnnotationBatch'] = (...a) => this.billingAuthority.runWithPrefetchedProjectSnapshot(a[0], () => this.annotationsDomain.createAnnotationBatch(...a))
  updateAnnotationAsCustomer: AnnotationsDomain['updateAnnotationAsCustomer'] = (...a) => this.annotationsDomain.updateAnnotationAsCustomer(...a)
  updateAnnotationAsBridge: AnnotationsDomain['updateAnnotationAsBridge'] = (...a) => this.annotationsDomain.updateAnnotationAsBridge(...a)
  resolveAnnotationsAsBridge: AnnotationsDomain['resolveAnnotationsAsBridge'] = (...a) => this.annotationsDomain.resolveAnnotationsAsBridge(...a)

  // ---- Sandbox Files, Cloud Text Primitives & Dual-Layer Spaces Facade ----------------------------------
  uploadFile: SandboxFilesDomain['uploadFile'] = (...a) => this.billingAuthority.runWithPrefetchedProjectSnapshot(a[0].projectId, () => this.sandboxFilesDomain.uploadFile(...a))
  uploadFileStream: SandboxFilesDomain['uploadFileStream'] = (...a) => this.billingAuthority.runWithPrefetchedProjectSnapshot(a[0].projectId, () => this.sandboxFilesDomain.uploadFileStream(...a))
  instantCheckProjectFiles: SandboxFilesDomain['instantCheckProjectFiles'] = (...a) => this.sandboxFilesDomain.instantCheckProjectFiles(...a)
  createPresignedProjectUpload: SandboxFilesDomain['createPresignedProjectUpload'] = (...a) => this.sandboxFilesDomain.createPresignedProjectUpload(...a)
  completePresignedProjectUpload: SandboxFilesDomain['completePresignedProjectUpload'] = (...a) => this.billingAuthority.runWithPrefetchedProjectSnapshot(a[0].projectId, () => this.sandboxFilesDomain.completePresignedProjectUpload(...a))
  listProjectFiles: SandboxFilesDomain['listProjectFiles'] = (...a) => this.sandboxFilesDomain.listProjectFiles(...a)
  getFileForDownload: SandboxFilesDomain['getFileForDownload'] = (...a) => this.sandboxFilesDomain.getFileForDownload(...a)
  deleteProjectFile: SandboxFilesDomain['deleteProjectFile'] = (...a) => this.sandboxFilesDomain.deleteProjectFile(...a)
  saveWorkingDraftFile: SandboxFilesDomain['saveWorkingDraftFile'] = (...a) => this.billingAuthority.runWithPrefetchedProjectSnapshot(a[0], () => this.sandboxFilesDomain.saveWorkingDraftFile(...a))
  organizeProjectFiles: SandboxFilesDomain['organizeProjectFiles'] = (...a) => this.sandboxFilesDomain.organizeProjectFiles(...a)
  getUnifiedWorkspaceTree = async (expectedAccess: string | ProjectAccessContext, options: { includeArchived?: boolean } = {}) => {
    const subject = typeof expectedAccess === 'string' ? expectedAccess : expectedAccess.subject
    const projects = typeof expectedAccess === 'string'
      ? await this.projectsDomain.listProjectsBySubject(expectedAccess)
      : await this.projectsDomain.listProjectsForAccess(expectedAccess)
    const sharedSpaces = await this.sharedSpacesDomain.listSharedSpaces(subject)
    return this.sandboxFilesDomain.buildUnifiedWorkspaceTree({ projects, sharedSpaces, expectedAccess, includeArchived: options.includeArchived })
  }
  getSandboxManifest: SandboxFilesDomain['getSandboxManifest'] = (...a) => this.sandboxFilesDomain.getSandboxManifest(...a)
  readCloudSpaceTextFile: CloudTextDomain['readCloudSpaceTextFile'] = (...a) => this.cloudTextDomain.readCloudSpaceTextFile(...a)
  writeCloudSpaceTextFile: CloudTextDomain['writeCloudSpaceTextFile'] = (...a) => this.billingAuthority.runWithPrefetchedProjectSnapshot(a[0], () => this.cloudTextDomain.writeCloudSpaceTextFile(...a))
  patchCloudSpaceTextFile: CloudTextDomain['patchCloudSpaceTextFile'] = (...a) => this.billingAuthority.runWithPrefetchedProjectSnapshot(a[0], () => this.cloudTextDomain.patchCloudSpaceTextFile(...a))
  resolveProjectMasterDoc: MasterDocCompilerDomain['resolveProjectMasterDoc'] = (...a) => this.masterDocDomain.resolveProjectMasterDoc(...a)
  compileProjectMasterDoc: MasterDocCompilerDomain['compileProjectMasterDoc'] = (...a) => this.masterDocDomain.compileProjectMasterDoc(...a)
  listSharedSpaces: SharedSpacesDomain['listSharedSpaces'] = (...a) => this.sharedSpacesDomain.listSharedSpaces(...a)
  uploadSpaceFile: SharedSpacesDomain['uploadSpaceFile'] = (...a) => this.sharedSpacesDomain.uploadSpaceFile(...a)
  getSpaceFileForCustomer: SharedSpacesDomain['getSpaceFileForCustomer'] = (...a) => this.sharedSpacesDomain.getSpaceFileForCustomer(...a)
  getSpaceFileForBridge: SharedSpacesDomain['getSpaceFileForBridge'] = (...a) => this.sharedSpacesDomain.getSpaceFileForBridge(...a)
  deleteSpaceFileAsCustomer: SharedSpacesDomain['deleteSpaceFileAsCustomer'] = (...a) => this.sharedSpacesDomain.deleteSpaceFileAsCustomer(...a)
  deleteStudioSpaceFile: SharedSpacesDomain['deleteStudioSpaceFile'] = (...a) => this.sharedSpacesDomain.deleteStudioSpaceFile(...a)
  promoteProjectFileToSharedSpace: SharedSpacesDomain['promoteProjectFileToSharedSpace'] = (...a) => this.sharedSpacesDomain.promoteProjectFileToSharedSpace(...a)
  promoteProjectFileFromBridge: SharedSpacesDomain['promoteProjectFileFromBridge'] = (...a) => this.sharedSpacesDomain.promoteProjectFileFromBridge(...a)
  importSharedFileToProject: SharedSpacesDomain['importSharedFileToProject'] = (...a) => this.sharedSpacesDomain.importSharedFileToProject(...a)
  getProjectSpacesForBridge: SharedSpacesDomain['getProjectSpacesForBridge'] = (...a) => this.sharedSpacesDomain.getProjectSpacesForBridge(...a)

  // ---- Signal Intake & Outbound Approval Callbacks Facade -----------------------------------------------

  ingestSignal: SignalsIntakeDomain['ingestSignal'] = (...a) => this.signalsIntakeDomain.ingestSignal(...a)
  markApprovalCallbackSucceeded: ApprovalCallbacksDomain['markApprovalCallbackSucceeded'] = (...a) => this.approvalCallbacksDomain.markApprovalCallbackSucceeded(...a)
  markApprovalCallbackTerminalFailure: ApprovalCallbacksDomain['markApprovalCallbackTerminalFailure'] = (...a) => this.approvalCallbacksDomain.markApprovalCallbackTerminalFailure(...a)
  recordApprovalReceipt: ApprovalCallbacksDomain['recordApprovalReceipt'] = (...a) => this.approvalCallbacksDomain.recordApprovalReceipt(...a)
}
