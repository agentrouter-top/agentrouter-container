import { createHash, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import path from 'node:path'
import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import {
  BridgePromoteSpaceFileRequestSchema,
  BridgeSpacePatchTextRequestSchema,
  BridgeSpaceWriteTextRequestSchema,
  ClaimProjectRequestSchema,
  CreateAnnotationBatchRequestSchema,
  CreateAnnotationRequestSchema,
  CreateProjectInputSchema,
  CreateVaultProfileInputSchema,
  DEFAULT_FALLBACK_ANNOTATION_PRESETS,
  GrantProjectQuotaRequestSchema,
  HeartbeatRequestSchema,
  ListAnnotationsQuerySchema,
  PostAgentEventInputSchema,
  PromoteProjectFileRequestSchema,
  ProposeVaultRequestSchema,
  PublishDeliverablesRequestSchema,
  ReleaseProjectRequestSchema,
  ReportProjectUsageRequestSchema,
  ResolveAnnotationsRequestSchema,
  RespondCardRequestSchema,
  SafeRelativePathSchema,
  SaveDraftFileRequestSchema,
  SharedSpaceScopeSchema,
  StudioStatusSummarySchema,
  TopUpCreditsRequestSchema,
  UnlockUploadRequestSchema,
  UpdateAnnotationRequestSchema,
  UpdateStudioStatusRequestSchema,
  UpsertVaultItemInputSchema,
  computeBillableTokens,
  evaluateUsageQuotaState,
  isProjectQuotaBlocked,
  matchesEventPattern,
  type AnnotationIntent,
  type AnnotationPreset,
  type AnnotationStatus,
  type AnnotationTargetKind,
  type ApprovalStatus,
  type ArtifactAnchor,
  type BillingAccountMember,
  type BillingAccountSummary,
  type BillingAccountType,
  type BillingMemberRole,
  type BillingMemberStatus,
  type BillingMode,
  type BillingSubscription,
  type BridgeProjectSpacesResponse,
  type BridgeSpacePatchTextResponse,
  type BridgeSpaceReadTextResponse,
  type BridgeSpaceWriteTextResponse,
  type CardResponseAction,
  type ContainerDefinition,
  type CreditAccount,
  type CreditHold,
  type CreditLedgerEntry,
  type DelegationLevel,
  type DeliverableFileRef,
  type EventAttachment,
  type EventLane,
  type EventPayload,
  type InteractiveCard,
  type ModelUsageBreakdown,
  type MonthlyPlanDefinition,
  type OrganizationUsageBreakdown,
  type PaymentStatus,
  type Project,
  type ProjectAnnotation,
  type ProjectEvent,
  type ProjectQuotaStatus,
  type ProjectStatus,
  type ProjectTrafficDailyItem,
  type ProjectUsageHistoryItem,
  type ProjectUsageSummary,
  type SandboxArea,
  type SandboxFile,
  type SandboxFileDescriptor,
  type SharedSpaceScope,
  type SharedSpacesSnapshot,
  type SignalEnvelope,
  type SingleRuleWhitelistEntry,
  type SpaceFile,
  type StarterTemplateSeed,
  type StudioStatusSummary,
  type TrafficSummaryResponse,
  type TriageDecision,
  type UsageQuotaPolicy,
  type UsageReportStep,
  type VaultItem,
  type VaultProfile,
  type WorkflowMode,
  type WorkspaceAccess,
} from '@agentrouter-top/container-protocol'
import { isSimulatedLedgerKey } from './access-gate.ts'
import { hashPassword, verifyPassword } from './auth.ts'
import type {
  AiAccessGateMode,
  ApprovalCallbackConfig,
  ExecutionMode,
  SignalIntakeConfig,
} from './config.ts'
import { withTransaction } from './db.ts'
import { HttpError } from './errors.ts'
import {
  FINANCE_STARTER_DATASET,
  prepareFinanceStarterFiles,
  seedFinanceStarterProjectFiles,
  type PreparedFinanceStarterBundle,
} from './recipes/finance-copilot.ts'
import type { SandboxStorage } from './storage.ts'
import { enqueueTelemetryEvent } from './telemetry.ts'

const RegisterLocalAccountSchema = z.object({
  username: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9._-]{2,64}$/, 'username must be 2-64 characters of [a-zA-Z0-9._-]'),
  password: z.string().min(6).max(128),
  name: z.string().trim().min(1).max(128).optional(),
  bindGuest: z.boolean().optional(),
})

const LoginLocalAccountSchema = z.object({
  username: z.string().trim().min(1).max(64),
  password: z.string().min(1).max(128),
})

const CreateOrganizationInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  switchContext: z.boolean().default(true),
})

const SwitchBillingContextInputSchema = z.object({
  billingAccountId: z.string().trim().min(1).max(128),
})

const AddOrganizationMemberInputSchema = z.object({
  subject: z.string().trim().min(1).max(128),
  displayName: z.string().trim().min(1).max(128).optional(),
  role: z.enum(['admin', 'member']).default('member'),
  monthlyTokenLimit: z.number().int().nonnegative().nullable().optional(),
})

const UpdateOrganizationMemberInputSchema = z.object({
  displayName: z.string().trim().min(1).max(128).nullable().optional(),
  role: z.enum(['admin', 'member']).optional(),
  monthlyTokenLimit: z.number().int().nonnegative().nullable().optional(),
  status: z.enum(['active', 'disabled']).optional(),
})

const SubscribeMonthlyPlanInputSchema = z.object({
  planId: z.string().trim().min(1).max(64),
  billingAccountId: z.string().trim().min(1).max(128).optional(),
  simulated: z.boolean().default(false),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
})

const TopUpOrganizationInputSchema = z.object({
  amountCredits: z.number().int().positive(),
  reason: z.string().trim().min(1).max(400).optional(),
  simulated: z.boolean().optional(),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
})

function currentBillingPeriodKey(now: Date = new Date()): string {
  const y = now.getUTCFullYear()
  const m = String(now.getUTCMonth() + 1).padStart(2, '0')
  return `${y}-${m}`
}

function personalBillingAccountIdFor(subject: string): string {
  return `bac_p_${createHash('sha256').update(subject).digest('hex').slice(0, 16)}`
}

interface BillingAccountRow {
  id: string
  type: BillingAccountType
  name: string
  ownerSubject: string
  walletSubject: string
  createdAt: string
  updatedAt: string
}

interface ProjectBillingOverlay {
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
}

interface ResolvedProjectBillingContext {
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

const AI_TRIGGERING_CARD_ACTIONS = new Set<CardResponseAction>([
  'approve',
  'submit',
  'request_revision',
  'request_changes',
])

const DANGEROUS_SPACE_EXTENSIONS = new Set([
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

const DANGEROUS_SPACE_MIMES = new Set([
  'text/html',
  'application/xhtml+xml',
  'image/svg+xml',
  'application/javascript',
  'text/javascript',
  'application/x-msdownload',
  'application/x-dosexec',
  'application/x-sh',
])

function inferSpaceMimeType(filename: string, rawMime?: string): string {
  const baseMime = (rawMime ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
  if (baseMime && baseMime !== 'application/octet-stream') {
    return rawMime!.trim()
  }
  switch (path.extname(filename).toLowerCase()) {
    case '.md':
    case '.markdown':
      return 'text/markdown; charset=utf-8'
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

function sanitizeStarterTemplateSeed(tpl: StarterTemplateSeed): {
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
    throw new HttpError(400, 'invalid_version_label', 'Starter template versionLabel contains unsafe characters')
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
    throw new HttpError(400, 'invalid_filename', 'Starter template filename contains unsafe characters')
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

function buildAllowedSpaceExtensionSet(configured?: string[]): Set<string> | null {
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

export interface CreditStatusResult {
  account: CreditAccount
  holds: CreditHold[]
  ledger: CreditLedgerEntry[]
}

export interface ProjectAccessContext {
  subject: string
  isOperator: boolean
  isGuest: boolean
}

export interface SignalIntakeResponse {
  status: number
  body: Record<string, unknown>
}

const ApprovalReceiptInputSchema = z.object({
  cardId: z.string().min(1).optional(),
  status: z.enum(['callback_sent', 'callback_failed']).default('callback_sent'),
  summary: z.string().max(1000).optional(),
  receiptRef: z.string().max(256).optional(),
  idempotencyKey: z.string().min(1).max(128).optional(),
})

function matchesSubjectPattern(subject: string, pattern: string): boolean {
  if (pattern === '*') return true
  if (pattern.endsWith('*')) {
    return subject.startsWith(pattern.slice(0, -1))
  }
  return subject === pattern
}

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
  readonly eventsBus = new EventEmitter()
  private readonly pendingTrafficWrites = new Set<Promise<void>>()
  private readonly pendingDeferredTrafficFlushes = new Set<() => void>()
  private onBusinessMutation?: () => void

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
    this.eventsBus.setMaxListeners(200)
  }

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
    if (!expectedAccess) {
      return project.subject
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
    const workspaceAccess = this.getWorkspaceAccess()
    if (workspaceAccess === 'operator_shared') {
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
    return {
      recipe: this.container.id,
      executionMode: this.executionMode,
    }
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

  recordProjectTraffic(
    projectId: string,
    delta: {
      bridgeEventsBytesIn?: number
      bridgeEventsBytesOut?: number
      fileBytesIn?: number
      fileBytesOut?: number
    },
  ): void {
    const writePromise = this.recordProjectTrafficAsync(projectId, delta).finally(() => {
      this.pendingTrafficWrites.delete(writePromise)
    })
    this.pendingTrafficWrites.add(writePromise)
  }

  async recordProjectTrafficAsync(
    projectId: string,
    delta: {
      bridgeEventsBytesIn?: number
      bridgeEventsBytesOut?: number
      fileBytesIn?: number
      fileBytesOut?: number
    },
  ): Promise<void> {
    const bridgeEventsBytesIn = Math.max(0, Math.trunc(delta.bridgeEventsBytesIn ?? 0))
    const bridgeEventsBytesOut = Math.max(0, Math.trunc(delta.bridgeEventsBytesOut ?? 0))
    const fileBytesIn = Math.max(0, Math.trunc(delta.fileBytesIn ?? 0))
    const fileBytesOut = Math.max(0, Math.trunc(delta.fileBytesOut ?? 0))
    const trafficBytesIn = bridgeEventsBytesIn + fileBytesIn
    const trafficBytesOut = bridgeEventsBytesOut + fileBytesOut
    if (trafficBytesIn === 0 && trafficBytesOut === 0) return

    try {
      await this.persistProjectTrafficDelta(projectId, {
        bridgeEventsBytesIn,
        bridgeEventsBytesOut,
        fileBytesIn,
        fileBytesOut,
        trafficBytesIn,
        trafficBytesOut,
      })
    } catch {
      // Fail-open: traffic metering must never disrupt requests or shutdown
    }
  }

  private async persistProjectTrafficDelta(
    projectId: string,
    delta: {
      bridgeEventsBytesIn: number
      bridgeEventsBytesOut: number
      fileBytesIn: number
      fileBytesOut: number
      trafficBytesIn: number
      trafficBytesOut: number
    },
  ): Promise<void> {
    const dayUtc = new Date().toISOString().slice(0, 10)
    await withTransaction(this.pool, async (client) => {
      // Canonical lock order: ALWAYS lock/update `projects` BEFORE `project_traffic_daily`,
      // and NEVER mutate `projects.updated_at` on traffic ticks.
      const projRes = await client.query(
        `UPDATE projects
         SET traffic_bytes_in = traffic_bytes_in + $2,
             traffic_bytes_out = traffic_bytes_out + $3
         WHERE id = $1
         RETURNING subject, billing_account_id`,
        [projectId, delta.trafficBytesIn, delta.trafficBytesOut],
      )
      const projRow = projRes.rows[0]
      if (!projRow) return

      await client.query(
        `INSERT INTO project_traffic_daily (
           project_id, day_utc, subject, billing_account_id,
           bridge_events_bytes_in, bridge_events_bytes_out,
           file_bytes_in, file_bytes_out,
           traffic_bytes_in, traffic_bytes_out,
           subagent_runs_count, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 0, NOW())
         ON CONFLICT (project_id, day_utc) DO UPDATE SET
           subject = EXCLUDED.subject,
           billing_account_id = COALESCE(EXCLUDED.billing_account_id, project_traffic_daily.billing_account_id),
           bridge_events_bytes_in = project_traffic_daily.bridge_events_bytes_in + EXCLUDED.bridge_events_bytes_in,
           bridge_events_bytes_out = project_traffic_daily.bridge_events_bytes_out + EXCLUDED.bridge_events_bytes_out,
           file_bytes_in = project_traffic_daily.file_bytes_in + EXCLUDED.file_bytes_in,
           file_bytes_out = project_traffic_daily.file_bytes_out + EXCLUDED.file_bytes_out,
           traffic_bytes_in = project_traffic_daily.traffic_bytes_in + EXCLUDED.traffic_bytes_in,
           traffic_bytes_out = project_traffic_daily.traffic_bytes_out + EXCLUDED.traffic_bytes_out,
           updated_at = NOW()`,
        [
          projectId,
          dayUtc,
          String(projRow.subject),
          projRow.billing_account_id ? String(projRow.billing_account_id) : null,
          delta.bridgeEventsBytesIn,
          delta.bridgeEventsBytesOut,
          delta.fileBytesIn,
          delta.fileBytesOut,
          delta.trafficBytesIn,
          delta.trafficBytesOut,
        ],
      )
    })
  }

  registerDeferredTrafficFlush(fn: () => void): () => void {
    this.pendingDeferredTrafficFlushes.add(fn)
    return () => {
      this.pendingDeferredTrafficFlushes.delete(fn)
    }
  }

  async flushTrafficWrites(): Promise<void> {
    for (const flushFn of [...this.pendingDeferredTrafficFlushes]) {
      try {
        flushFn()
      } catch {
        // fail-open
      }
    }
    while (this.pendingTrafficWrites.size > 0) {
      await Promise.allSettled([...this.pendingTrafficWrites])
    }
  }

  async getProjectTrafficSummary(
    options: { projectId?: string; days?: number } = {},
  ): Promise<TrafficSummaryResponse> {
    await this.flushTrafficWrites()
    const days = Math.max(1, Math.min(365, Math.trunc(options.days ?? 30)))
    const projectId = options.projectId?.trim() || null
    const cutoffDayUtc = new Date(Date.now() - (days - 1) * 86_400_000).toISOString().slice(0, 10)

    const { rows } = projectId
      ? await this.pool.query(
          `SELECT project_id, day_utc, subject, billing_account_id,
                  bridge_events_bytes_in, bridge_events_bytes_out,
                  file_bytes_in, file_bytes_out,
                  traffic_bytes_in, traffic_bytes_out,
                  subagent_runs_count, updated_at
           FROM project_traffic_daily
           WHERE day_utc >= $1 AND project_id = $2
           ORDER BY day_utc DESC, project_id ASC`,
          [cutoffDayUtc, projectId],
        )
      : await this.pool.query(
          `SELECT project_id, day_utc, subject, billing_account_id,
                  bridge_events_bytes_in, bridge_events_bytes_out,
                  file_bytes_in, file_bytes_out,
                  traffic_bytes_in, traffic_bytes_out,
                  subagent_runs_count, updated_at
           FROM project_traffic_daily
           WHERE day_utc >= $1
           ORDER BY day_utc DESC, project_id ASC`,
          [cutoffDayUtc],
        )

    const totals = {
      trafficBytesIn: 0,
      trafficBytesOut: 0,
      bridgeEventsBytesIn: 0,
      bridgeEventsBytesOut: 0,
      fileBytesIn: 0,
      fileBytesOut: 0,
      subagentRunsCount: 0,
    }

    const items: ProjectTrafficDailyItem[] = rows.map((row) => {
      const item: ProjectTrafficDailyItem = {
        projectId: String(row.project_id),
        dayUtc: String(row.day_utc),
        subject: String(row.subject),
        ...(row.billing_account_id ? { billingAccountId: String(row.billing_account_id) } : {}),
        bridgeEventsBytesIn: Number(row.bridge_events_bytes_in ?? 0),
        bridgeEventsBytesOut: Number(row.bridge_events_bytes_out ?? 0),
        fileBytesIn: Number(row.file_bytes_in ?? 0),
        fileBytesOut: Number(row.file_bytes_out ?? 0),
        trafficBytesIn: Number(row.traffic_bytes_in ?? 0),
        trafficBytesOut: Number(row.traffic_bytes_out ?? 0),
        subagentRunsCount: Number(row.subagent_runs_count ?? 0),
        updatedAt: toIso(row.updated_at),
      }
      totals.trafficBytesIn += item.trafficBytesIn
      totals.trafficBytesOut += item.trafficBytesOut
      totals.bridgeEventsBytesIn += item.bridgeEventsBytesIn
      totals.bridgeEventsBytesOut += item.bridgeEventsBytesOut
      totals.fileBytesIn += item.fileBytesIn
      totals.fileBytesOut += item.fileBytesOut
      totals.subagentRunsCount += item.subagentRunsCount
      return item
    })

    return {
      days,
      projectId,
      totals,
      items,
    }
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

  private getBillingMode(): BillingMode {
    return this.container.pricingPolicy?.billingMode ?? 'outcome_hybrid'
  }

  private getMonthlyPlans(): MonthlyPlanDefinition[] {
    return this.container.pricingPolicy?.monthlyPlans ?? []
  }

  private findMonthlyPlan(planId: string): MonthlyPlanDefinition | null {
    return this.getMonthlyPlans().find((p) => p.id === planId) ?? null
  }

  private mapProjectRow(
    row: Record<string, unknown>,
    availableBalanceCredits?: number,
    overlay?: ProjectBillingOverlay,
  ): Project {
    return mapProject(row, this.getUsageQuotaPolicy(), {
      billingMode: this.getBillingMode(),
      ...(overlay ?? {}),
      ...(availableBalanceCredits !== undefined ? { availableBalanceCredits } : {}),
    })
  }

  private async enrichProjectRows(
    rows: Record<string, unknown>[],
    queryable: Pool | PoolClient = this.pool,
    balanceOverrides?: Map<string, number>,
  ): Promise<Project[]> {
    if (rows.length === 0) return []
    const policy = this.getUsageQuotaPolicy()
    const billingMode = this.getBillingMode()
    const periodKey = currentBillingPeriodKey()

    const accountIds = new Set<string>()
    const legacySubjects = new Set<string>()
    for (const r of rows) {
      if (r.billing_account_id) accountIds.add(String(r.billing_account_id))
      else legacySubjects.add(String(r.subject))
    }

    const accountsById = new Map<string, BillingAccountRow>()
    const personalBySubject = new Map<string, BillingAccountRow>()

    if (accountIds.size > 0) {
      const accRes = await queryable.query(
        `SELECT * FROM billing_accounts WHERE id = ANY($1::text[])`,
        [[...accountIds]],
      )
      for (const row of accRes.rows) {
        const mapped = mapBillingAccountRow(row)
        accountsById.set(mapped.id, mapped)
      }
    }
    if (legacySubjects.size > 0) {
      const legRes = await queryable.query(
        `SELECT * FROM billing_accounts WHERE type = 'personal' AND wallet_subject = ANY($1::text[])`,
        [[...legacySubjects]],
      )
      for (const row of legRes.rows) {
        const mapped = mapBillingAccountRow(row)
        accountsById.set(mapped.id, mapped)
        personalBySubject.set(mapped.walletSubject, mapped)
      }
    }

    const allAccountIds = [...accountsById.keys()]
    const activeSubsByAccount = new Map<string, BillingSubscription>()
    if (allAccountIds.length > 0) {
      const subRes = await queryable.query(
        `SELECT DISTINCT ON (billing_account_id) *
         FROM billing_subscriptions
         WHERE billing_account_id = ANY($1::text[])
           AND status = 'active'
           AND period_end > NOW()
         ORDER BY billing_account_id, period_end DESC`,
        [allAccountIds],
      )
      for (const row of subRes.rows) {
        const sub = mapBillingSubscription(row)
        activeSubsByAccount.set(sub.billingAccountId, sub)
      }
    }

    const orgAccountIds = [...accountsById.values()]
      .filter((a) => a.type === 'organization')
      .map((a) => a.id)

    const memberLimits = new Map<string, number | null>()
    const memberUsage = new Map<string, number>()

    if (orgAccountIds.length > 0) {
      const memRes = await queryable.query(
        `SELECT billing_account_id, subject, monthly_token_limit
         FROM billing_account_members
         WHERE billing_account_id = ANY($1::text[])`,
        [orgAccountIds],
      )
      for (const row of memRes.rows) {
        const key = `${String(row.billing_account_id)}::${String(row.subject)}`
        memberLimits.set(
          key,
          row.monthly_token_limit !== null && row.monthly_token_limit !== undefined
            ? Number(row.monthly_token_limit)
            : null,
        )
      }

      const useRes = await queryable.query(
        `SELECT billing_account_id, subject, billable_tokens
         FROM billing_member_period_usage
         WHERE billing_account_id = ANY($1::text[]) AND period_key = $2`,
        [orgAccountIds, periodKey],
      )
      for (const row of useRes.rows) {
        const key = `${String(row.billing_account_id)}::${String(row.subject)}`
        memberUsage.set(key, Number(row.billable_tokens ?? 0))
      }
    }

    const walletBalances = new Map<string, number>()
    if (policy?.overageMode === 'metered_overage') {
      const walletSubjects = new Set<string>()
      for (const r of rows) {
        const acc = r.billing_account_id
          ? accountsById.get(String(r.billing_account_id))
          : personalBySubject.get(String(r.subject))
        walletSubjects.add(acc?.walletSubject ?? String(r.subject))
      }
      if (walletSubjects.size > 0) {
        const balRes = await queryable.query(
          `SELECT subject, balance_credits FROM credit_accounts WHERE subject = ANY($1::text[])`,
          [[...walletSubjects]],
        )
        for (const row of balRes.rows) {
          walletBalances.set(String(row.subject), Number(row.balance_credits ?? 0))
        }
      }
    }

    return rows.map((row) => {
      const subject = String(row.subject)
      const acc = row.billing_account_id
        ? accountsById.get(String(row.billing_account_id))
        : personalBySubject.get(subject)
      const sub = acc ? activeSubsByAccount.get(acc.id) ?? null : null
      const walletSubject = acc?.walletSubject ?? subject
      const memberKey = acc && acc.type === 'organization' ? `${acc.id}::${subject}` : null
      const overlay: ProjectBillingOverlay = {
        billingMode,
        payerType: acc?.type ?? 'personal',
        payerAccountId: acc?.id ?? (row.billing_account_id ? String(row.billing_account_id) : null),
        payerName: acc?.name ?? null,
        monthlyPassTokensTotal: sub ? sub.monthlyTokensTotal : null,
        monthlyPassTokensUsed: sub ? sub.monthlyTokensUsed : 0,
        monthlyPassPlanLabel: sub ? sub.planLabel : null,
        ...(memberKey !== null
          ? {
              memberMonthlyTokenLimit: memberLimits.has(memberKey)
                ? (memberLimits.get(memberKey) ?? null)
                : null,
              memberMonthlyTokensUsed: memberUsage.get(memberKey) ?? 0,
            }
          : {}),
      }

      const overrideBalance = balanceOverrides?.get(String(row.id))
      const liveBalance =
        overrideBalance !== undefined
          ? overrideBalance
          : policy?.overageMode === 'metered_overage' &&
              (policy.includedTokensPerProject === 0 ||
                row.quota_status === 'blocked_insufficient_credits')
            ? (walletBalances.get(walletSubject) ?? 0)
            : undefined

      return this.mapProjectRow(row, liveBalance, overlay)
    })
  }

  // ---- Local Account Auth --------------------------------------------------------------------------------

  async hasCustomerAccount(subject: string): Promise<boolean> {
    const { rows } = await this.pool.query(
      `SELECT 1 FROM customer_accounts WHERE subject = $1 LIMIT 1`,
      [subject],
    )
    return rows.length > 0
  }

  async registerLocalAccount(
    rawBody: unknown,
    guestSubject?: string | null,
  ): Promise<{
    subject: string
    username: string
    name: string
  }> {
    const body = RegisterLocalAccountSchema.parse(rawBody)
    const shouldBindGuest = Boolean(
      guestSubject && guestSubject.startsWith('gst_') && body.bindGuest !== false,
    )
    if (shouldBindGuest && (await this.hasCustomerAccount(guestSubject!))) {
      throw new HttpError(
        409,
        'guest_already_bound',
        'Guest session is already bound to an account',
      )
    }

    const subject = shouldBindGuest ? guestSubject! : `loc_${body.username}`
    const displayName = body.name ?? body.username
    const passwordHash = await hashPassword(body.password)

    try {
      await this.pool.query(
        `INSERT INTO customer_accounts (subject, username, display_name, password_hash, created_at)
         VALUES ($1, $2, $3, $4, NOW())`,
        [subject, body.username, displayName, passwordHash],
      )
    } catch (err) {
      if ((err as { code?: string })?.code === '23505') {
        if (shouldBindGuest && (await this.hasCustomerAccount(guestSubject!))) {
          throw new HttpError(
            409,
            'guest_already_bound',
            'Guest session is already bound to an account',
          )
        }
        throw new HttpError(409, 'username_taken', `Username "${body.username}" is already taken`)
      }
      throw err
    }

    return { subject, username: body.username, name: displayName }
  }

  async loginLocalAccount(rawBody: unknown): Promise<{
    subject: string
    username: string
    name: string
  }> {
    const body = LoginLocalAccountSchema.parse(rawBody)
    const { rows } = await this.pool.query(
      `SELECT subject, username, display_name, password_hash
       FROM customer_accounts
       WHERE username = $1`,
      [body.username],
    )
    const row = rows[0]
    if (!row) {
      throw new HttpError(401, 'invalid_credentials', 'Invalid username or password')
    }
    const ok = await verifyPassword(body.password, String(row.password_hash))
    if (!ok) {
      throw new HttpError(401, 'invalid_credentials', 'Invalid username or password')
    }
    return {
      subject: String(row.subject),
      username: String(row.username),
      name: String(row.display_name),
    }
  }

  // ---- Atomic Credit Wallet & Ledger ---------------------------------------------------------------------

  private async ensureCreditAccountTx(client: PoolClient, subject: string): Promise<CreditAccount> {
    await client.query(
      `INSERT INTO credit_accounts (subject, balance_credits, held_credits, currency, credits_per_yuan, updated_at)
       VALUES ($1, 0, 0, 'CNY', 100, NOW())
       ON CONFLICT (subject) DO NOTHING`,
      [subject],
    )
    const { rows } = await client.query(
      `SELECT * FROM credit_accounts WHERE subject = $1 FOR UPDATE`,
      [subject],
    )
    return mapCreditAccount(rows[0]!)
  }

  async getCreditStatus(subject: string, displayName?: string | null): Promise<CreditStatusResult> {
    if (this.autoGrantStarterCredits) {
      await this.ensurePersonalBillingAccount(subject, displayName)
    } else {
      await this.pool.query(
        `INSERT INTO credit_accounts (subject, balance_credits, held_credits, currency, credits_per_yuan, updated_at)
         VALUES ($1, 0, 0, 'CNY', 100, NOW())
         ON CONFLICT (subject) DO NOTHING`,
        [subject],
      )
    }
    const accRes = await this.pool.query(`SELECT * FROM credit_accounts WHERE subject = $1`, [subject])
    const holdsRes = await this.pool.query(
      `SELECT * FROM credit_holds WHERE subject = $1 ORDER BY created_at DESC`,
      [subject],
    )
    const ledgerRes = await this.pool.query(
      `SELECT * FROM credit_ledger WHERE subject = $1 ORDER BY created_at ASC`,
      [subject],
    )
    return {
      account: mapCreditAccount(accRes.rows[0]!),
      holds: holdsRes.rows.map(mapCreditHold),
      ledger: ledgerRes.rows.map(mapCreditLedgerEntry),
    }
  }

  async grantCredits(input: {
    subject: string
    amountCredits: number
    reason?: string
    idempotencyKey?: string
  }): Promise<{ account: CreditAccount; entry: CreditLedgerEntry }> {
    const subject = input.subject.trim()
    if (!subject) throw new HttpError(400, 'invalid_subject', 'subject is required')
    const deposited = await this.applyCreditDeposit(
      subject,
      'grant',
      input.amountCredits,
      input.reason?.trim() || 'Admin credit grant',
      input.idempotencyKey?.trim() || `grant_${randomUUID()}`,
    )
    const reconciled = await this.reconcileBlockedProjectsForSubject(subject)
    if (reconciled.some((r) => r.chargedCredits > 0)) {
      const accRes = await this.pool.query(`SELECT * FROM credit_accounts WHERE subject = $1`, [
        subject,
      ])
      if (accRes.rows[0]) {
        return { account: mapCreditAccount(accRes.rows[0]), entry: deposited.entry }
      }
    }
    return deposited
  }

  async topUpCredits(
    subject: string,
    rawBody: unknown,
  ): Promise<{ account: CreditAccount; entry: CreditLedgerEntry }> {
    const body = TopUpCreditsRequestSchema.parse(rawBody)
    const deposited = await this.applyCreditDeposit(
      subject,
      'topup',
      body.amountCredits,
      body.reason,
      body.idempotencyKey,
    )
    const reconciled = await this.reconcileBlockedProjectsForSubject(subject)
    if (reconciled.some((r) => r.chargedCredits > 0)) {
      const accRes = await this.pool.query(`SELECT * FROM credit_accounts WHERE subject = $1`, [
        subject,
      ])
      if (accRes.rows[0]) {
        return { account: mapCreditAccount(accRes.rows[0]), entry: deposited.entry }
      }
    }
    return deposited
  }

  private async applyCreditDepositTx(
    client: PoolClient,
    subject: string,
    type: 'grant' | 'topup',
    amountCredits: number,
    reason: string,
    idempotencyKey: string,
    metadata: Record<string, unknown> = {},
  ): Promise<{ account: CreditAccount; entry: CreditLedgerEntry }> {
    const acc = await this.ensureCreditAccountTx(client, subject)
    const existing = await client.query(
      `SELECT * FROM credit_ledger WHERE subject = $1 AND idempotency_key = $2`,
      [subject, idempotencyKey],
    )
    if (existing.rows[0] && existing.rows[0].subject === subject) {
      return { account: acc, entry: mapCreditLedgerEntry(existing.rows[0]) }
    }

    const nextBalance = acc.balanceCredits + amountCredits
    const updatedAccRes = await client.query(
      `UPDATE credit_accounts
       SET balance_credits = $2, updated_at = NOW()
       WHERE subject = $1
       RETURNING *`,
      [subject, nextBalance],
    )
    const updatedAcc = mapCreditAccount(updatedAccRes.rows[0]!)

    const entryId = `led_${randomUUID().slice(0, 12)}`
    const entryRes = await client.query(
      `INSERT INTO credit_ledger (
         id, subject, type, amount_credits, balance_after, held_after,
         idempotency_key, reason, metadata, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, NOW())
       RETURNING *`,
      [
        entryId,
        subject,
        type,
        amountCredits,
        updatedAcc.balanceCredits,
        updatedAcc.heldCredits,
        idempotencyKey,
        reason,
        JSON.stringify(metadata),
      ],
    )
    const entry = mapCreditLedgerEntry(entryRes.rows[0]!)
    const simulated = isSimulatedLedgerKey(idempotencyKey, metadata)
    if (type === 'grant') {
      await enqueueTelemetryEvent(client, {
        idempotencyKey: `ledger:${entry.id}`,
        occurredAt: entry.createdAt,
        eventType: 'custom',
        customerRef: subject,
        revenueFen: 0,
        creditsDelta: amountCredits,
        status: 'grant',
        dimensions: {
          ...this.telemetryBaseDimensions(),
          ledgerType: 'grant',
          livemode: true,
          isSimulated: false,
        },
      })
    } else if (type === 'topup' && !idempotencyKey.startsWith('epay:') && !idempotencyKey.startsWith('devsim:')) {
      await enqueueTelemetryEvent(client, {
        idempotencyKey: `ledger:${entry.id}`,
        occurredAt: entry.createdAt,
        eventType: 'topup.paid',
        customerRef: subject,
        revenueFen: amountCredits,
        creditsDelta: amountCredits,
        status: 'paid',
        dimensions: {
          ...this.telemetryBaseDimensions(),
          source: simulated ? 'simulated_topup' : 'direct_topup',
          livemode: !simulated,
          isSimulated: simulated,
        },
      })
    }
    this.emitBusinessMutation()
    return { account: updatedAcc, entry }
  }

  private async applyCreditDeposit(
    subject: string,
    type: 'grant' | 'topup',
    amountCredits: number,
    reason: string,
    idempotencyKey: string,
  ): Promise<{ account: CreditAccount; entry: CreditLedgerEntry }> {
    if (!Number.isInteger(amountCredits) || amountCredits <= 0) {
      throw new HttpError(400, 'invalid_amount', 'amountCredits must be a positive integer')
    }

    try {
      return await withTransaction(this.pool, (client) =>
        this.applyCreditDepositTx(client, subject, type, amountCredits, reason, idempotencyKey),
      )
    } catch (err) {
      if ((err as { code?: string })?.code === '23505') {
        const existing = await this.pool.query(
          `SELECT * FROM credit_ledger WHERE subject = $1 AND idempotency_key = $2`,
          [subject, idempotencyKey],
        )
        if (existing.rows[0] && existing.rows[0].subject === subject) {
          const accRes = await this.pool.query(
            `SELECT * FROM credit_accounts WHERE subject = $1`,
            [subject],
          )
          if (accRes.rows[0]) {
            return {
              account: mapCreditAccount(accRes.rows[0]),
              entry: mapCreditLedgerEntry(existing.rows[0]),
            }
          }
        }
      }
      throw err
    }
  }

  async createTopUpOrder(input: {
    subject: string
    amountYuan: number
    paymentType: 'alipay' | 'wxpay'
    idempotencyKey?: string
    buildCheckoutUrl: (order: { orderId: string; outTradeNo: string; amountFen: number }) => string
  }): Promise<{
    orderId: string
    outTradeNo: string
    amountCredits: number
    amountFen: number
    status: string
    checkoutUrl: string
  }> {
    const amountFen = Math.round(input.amountYuan * 100)
    if (
      !Number.isSafeInteger(amountFen) ||
      amountFen <= 0 ||
      Math.abs(amountFen - input.amountYuan * 100) > 1e-6
    ) {
      throw new HttpError(
        400,
        'invalid_amount',
        'amountYuan must be a positive amount with at most 2 decimal places',
      )
    }
    const amountCredits = amountFen // ¥1 = 100 fen = 100 credits

    const outTradeNo = input.idempotencyKey
      ? `tr_${createHash('sha256').update(`${input.subject}:${input.idempotencyKey}`).digest('hex').slice(0, 24)}`
      : `tr_${randomUUID().replace(/-/g, '').slice(0, 24)}`

    if (input.idempotencyKey) {
      const existing = await this.pool.query(
        `SELECT * FROM topup_orders WHERE out_trade_no = $1`,
        [outTradeNo],
      )
      if (existing.rows[0] && existing.rows[0].subject === input.subject) {
        const row = existing.rows[0]
        return {
          orderId: String(row.id),
          outTradeNo: String(row.out_trade_no),
          amountCredits: Number(row.amount_credits),
          amountFen: Number(row.amount_fen),
          status: String(row.status),
          checkoutUrl: String(row.desk_url ?? ''),
        }
      }
    }

    const orderId = `ord_${randomUUID().slice(0, 12)}`
    const checkoutUrl = input.buildCheckoutUrl({ orderId, outTradeNo, amountFen })

    await this.pool.query(
      `INSERT INTO topup_orders (
         id, subject, out_trade_no, amount_credits, amount_fen, status, desk_url, created_at
       ) VALUES ($1, $2, $3, $4, $5, 'pending', $6, NOW())`,
      [orderId, input.subject, outTradeNo, amountCredits, amountFen, checkoutUrl],
    )

    return {
      orderId,
      outTradeNo,
      amountCredits,
      amountFen,
      status: 'pending',
      checkoutUrl,
    }
  }

  async getTopUpOrder(
    subject: string,
    orderId: string,
  ): Promise<{
    id: string
    outTradeNo: string
    status: string
    amountCredits: number
    amountFen: number
    createdAt: string
    paidAt: string | null
  }> {
    const { rows } = await this.pool.query(`SELECT * FROM topup_orders WHERE id = $1`, [orderId])
    if (!rows[0]) {
      throw new HttpError(404, 'order_not_found', `Top-up order not found: ${orderId}`)
    }
    const row = rows[0]
    if (row.subject !== subject) {
      throw new HttpError(403, 'forbidden', 'Top-up order belongs to another subject')
    }
    return {
      id: String(row.id),
      outTradeNo: String(row.out_trade_no),
      status: String(row.status),
      amountCredits: Number(row.amount_credits),
      amountFen: Number(row.amount_fen),
      createdAt: toIso(row.created_at),
      paidAt: toIsoOrNull(row.paid_at),
    }
  }

  async completeEpayTopUpOrder(input: {
    outTradeNo: string
    paidFen: number
    tradeNo?: string
  }): Promise<{ orderId: string; alreadyPaid: boolean }> {
    const txRes = await withTransaction(this.pool, async (client) => {
      const { rows } = await client.query(
        `SELECT * FROM topup_orders WHERE out_trade_no = $1 FOR UPDATE`,
        [input.outTradeNo],
      )
      if (!rows[0]) {
        throw new HttpError(404, 'order_not_found', `Top-up order not found: ${input.outTradeNo}`)
      }
      const row = rows[0]
      const expectedFen = Number(row.amount_fen)
      if (expectedFen !== input.paidFen) {
        throw new HttpError(
          400,
          'amount_mismatch',
          `Paid amount (${input.paidFen} fen) does not match order amount (${expectedFen} fen)`,
        )
      }
      if (row.status === 'paid') {
        return { orderId: String(row.id), subject: String(row.subject), alreadyPaid: true }
      }

      await client.query(
        `UPDATE topup_orders SET status = 'paid', paid_at = NOW() WHERE id = $1`,
        [row.id],
      )

      await this.applyCreditDepositTx(
        client,
        String(row.subject),
        'topup',
        Number(row.amount_credits),
        `Epay top-up (${input.outTradeNo})`,
        `epay:${input.outTradeNo}`,
        input.tradeNo ? { tradeNo: input.tradeNo } : {},
      )

      await enqueueTelemetryEvent(client, {
        idempotencyKey: `topup:${String(row.id)}`,
        occurredAt: new Date().toISOString(),
        eventType: 'topup.paid',
        customerRef: String(row.subject),
        revenueFen: Number(row.amount_fen),
        creditsDelta: Number(row.amount_credits),
        status: 'paid',
        dimensions: {
          ...this.telemetryBaseDimensions(),
          outTradeNo: input.outTradeNo,
          ...(input.tradeNo ? { tradeNo: input.tradeNo } : {}),
        },
      })

      return { orderId: String(row.id), subject: String(row.subject), alreadyPaid: false }
    })

    if (!txRes.alreadyPaid) {
      await this.reconcileBlockedProjectsForSubject(txRes.subject)
    }
    return { orderId: txRes.orderId, alreadyPaid: txRes.alreadyPaid }
  }

  private async chargeCreditsTx(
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
  ): Promise<{ account: CreditAccount; entry: CreditLedgerEntry; deduplicated: boolean }> {
    if (!Number.isInteger(input.amountCredits) || input.amountCredits <= 0) {
      throw new HttpError(400, 'invalid_amount', 'amountCredits must be a positive integer')
    }
    const acc = await this.ensureCreditAccountTx(client, input.subject)
    const existing = await client.query(
      `SELECT * FROM credit_ledger WHERE subject = $1 AND idempotency_key = $2`,
      [input.subject, input.idempotencyKey],
    )
    if (existing.rows[0] && existing.rows[0].subject === input.subject) {
      return { account: acc, entry: mapCreditLedgerEntry(existing.rows[0]), deduplicated: true }
    }

    if (acc.balanceCredits < input.amountCredits) {
      throw new HttpError(
        402,
        'insufficient_credits',
        `Insufficient credits: need ${input.amountCredits}, available ${acc.balanceCredits}`,
        { requiredCredits: input.amountCredits, availableCredits: acc.balanceCredits },
      )
    }

    const nextBalance = acc.balanceCredits - input.amountCredits
    const updatedAccRes = await client.query(
      `UPDATE credit_accounts
       SET balance_credits = $2, updated_at = NOW()
       WHERE subject = $1
       RETURNING *`,
      [input.subject, nextBalance],
    )
    const updatedAcc = mapCreditAccount(updatedAccRes.rows[0]!)

    const entryId = `led_${randomUUID().slice(0, 12)}`
    const ledgerType = input.ledgerType ?? 'charge'
    const entryRes = await client.query(
      `INSERT INTO credit_ledger (
         id, subject, type, amount_credits, balance_after, held_after,
         project_id, idempotency_key, reason, metadata, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, NOW())
       RETURNING *`,
      [
        entryId,
        input.subject,
        ledgerType,
        input.amountCredits,
        updatedAcc.balanceCredits,
        updatedAcc.heldCredits,
        input.projectId ?? null,
        input.idempotencyKey,
        input.reason,
        JSON.stringify(input.metadata ?? {}),
      ],
    )
    const entry = mapCreditLedgerEntry(entryRes.rows[0]!)
    if (ledgerType === 'subscription') {
      await enqueueTelemetryEvent(client, {
        idempotencyKey: `ledger:${entry.id}`,
        occurredAt: entry.createdAt,
        eventType: 'custom',
        externalOrderId: input.projectId ?? null,
        customerRef: input.subject,
        revenueFen: 0,
        creditsDelta: -input.amountCredits,
        status: 'subscription',
        dimensions: {
          ...this.telemetryBaseDimensions(),
          ledgerType: 'subscription',
          livemode: true,
          isSimulated: false,
          ...(typeof input.metadata?.planId === 'string' ? { planId: input.metadata.planId } : {}),
        },
      })
    }
    this.emitBusinessMutation()
    return {
      account: updatedAcc,
      entry,
      deduplicated: false,
    }
  }

  private async holdCreditsTx(
    client: PoolClient,
    input: {
      subject: string
      projectId: string
      cardId?: string
      amountCredits: number
      reason: string
      idempotencyKey: string
    },
  ): Promise<{ hold: CreditHold; entry: CreditLedgerEntry }> {
    const acc = await this.ensureCreditAccountTx(client, input.subject)
    const existingLedger = await client.query(
      `SELECT * FROM credit_ledger WHERE subject = $1 AND idempotency_key = $2`,
      [input.subject, input.idempotencyKey],
    )
    if (existingLedger.rows[0]?.hold_id && existingLedger.rows[0].subject === input.subject) {
      const holdRes = await client.query(
        `SELECT * FROM credit_holds WHERE id = $1`,
        [existingLedger.rows[0].hold_id],
      )
      if (holdRes.rows[0]) {
        const existingHold = mapCreditHold(holdRes.rows[0])
        if (existingHold.projectId !== input.projectId) {
          throw new HttpError(
            409,
            'idempotency_key_conflict',
            'Idempotency key already belongs to another project',
          )
        }
        return {
          hold: existingHold,
          entry: mapCreditLedgerEntry(existingLedger.rows[0]),
        }
      }
    }

    if (acc.balanceCredits < input.amountCredits) {
      throw new HttpError(
        402,
        'insufficient_credits',
        `Insufficient credits: need ${input.amountCredits}, available ${acc.balanceCredits}`,
        { requiredCredits: input.amountCredits, availableCredits: acc.balanceCredits },
      )
    }

    const nextBalance = acc.balanceCredits - input.amountCredits
    const nextHeld = acc.heldCredits + input.amountCredits
    await client.query(
      `UPDATE credit_accounts
       SET balance_credits = $2, held_credits = $3, updated_at = NOW()
       WHERE subject = $1`,
      [input.subject, nextBalance, nextHeld],
    )

    const holdId = `hld_${randomUUID().slice(0, 12)}`
    const holdRes = await client.query(
      `INSERT INTO credit_holds (id, subject, project_id, card_id, amount_credits, status, created_at)
       VALUES ($1, $2, $3, $4, $5, 'held', NOW())
       RETURNING *`,
      [holdId, input.subject, input.projectId, input.cardId ?? null, input.amountCredits],
    )

    const entryId = `led_${randomUUID().slice(0, 12)}`
    const entryRes = await client.query(
      `INSERT INTO credit_ledger (
         id, subject, type, amount_credits, balance_after, held_after,
         project_id, hold_id, idempotency_key, reason, metadata, created_at
       ) VALUES ($1, $2, 'hold', $3, $4, $5, $6, $7, $8, $9, $10::jsonb, NOW())
       RETURNING *`,
      [
        entryId,
        input.subject,
        input.amountCredits,
        nextBalance,
        nextHeld,
        input.projectId,
        holdId,
        input.idempotencyKey,
        input.reason,
        JSON.stringify(input.cardId ? { cardId: input.cardId } : {}),
      ],
    )
    const entry = mapCreditLedgerEntry(entryRes.rows[0]!)
    await enqueueTelemetryEvent(client, {
      idempotencyKey: `ledger:${entry.id}`,
      occurredAt: entry.createdAt,
      eventType: 'custom',
      externalOrderId: input.projectId,
      customerRef: input.subject,
      revenueFen: 0,
      creditsDelta: -input.amountCredits,
      status: 'hold',
      dimensions: {
        ...this.telemetryBaseDimensions(),
        ledgerType: 'hold',
        holdId,
        livemode: true,
        isSimulated: false,
      },
    })
    this.emitBusinessMutation()

    return {
      hold: mapCreditHold(holdRes.rows[0]!),
      entry,
    }
  }

  private async settleHoldTx(
    client: PoolClient,
    holdId: string,
    expectedProjectId: string,
    reason: string,
    idempotencyKey: string,
  ): Promise<{ hold: CreditHold; entry: CreditLedgerEntry }> {
    const holdRes = await client.query(
      `SELECT * FROM credit_holds WHERE id = $1 FOR UPDATE`,
      [holdId],
    )
    const holdRow = holdRes.rows[0]
    if (!holdRow) {
      throw new HttpError(404, 'hold_not_found', `Credit hold not found: ${holdId}`)
    }
    const hold = mapCreditHold(holdRow)
    if (hold.projectId !== expectedProjectId) {
      throw new HttpError(
        409,
        'hold_project_mismatch',
        `Credit hold ${holdId} belongs to project ${hold.projectId}, not ${expectedProjectId}`,
      )
    }

    const existingLedger = await client.query(
      `SELECT * FROM credit_ledger WHERE subject = $1 AND idempotency_key = $2`,
      [hold.subject, idempotencyKey],
    )
    if (existingLedger.rows[0]?.hold_id === hold.id && existingLedger.rows[0].subject === hold.subject) {
      return {
        hold,
        entry: mapCreditLedgerEntry(existingLedger.rows[0]),
      }
    }

    if (hold.status !== 'held') {
      throw new HttpError(409, 'hold_already_resolved', `Credit hold ${holdId} is already ${hold.status}`)
    }

    const acc = await this.ensureCreditAccountTx(client, hold.subject)
    const nextHeld = Math.max(0, acc.heldCredits - hold.amountCredits)
    await client.query(
      `UPDATE credit_accounts SET held_credits = $2, updated_at = NOW() WHERE subject = $1`,
      [hold.subject, nextHeld],
    )

    const updatedHoldRes = await client.query(
      `UPDATE credit_holds SET status = 'settled', resolved_at = NOW() WHERE id = $1 RETURNING *`,
      [holdId],
    )

    const entryId = `led_${randomUUID().slice(0, 12)}`
    const entryRes = await client.query(
      `INSERT INTO credit_ledger (
         id, subject, type, amount_credits, balance_after, held_after,
         project_id, hold_id, idempotency_key, reason, metadata, created_at
       ) VALUES ($1, $2, 'settle', $3, $4, $5, $6, $7, $8, $9, '{}'::jsonb, NOW())
       RETURNING *`,
      [
        entryId,
        hold.subject,
        hold.amountCredits,
        acc.balanceCredits,
        nextHeld,
        hold.projectId,
        hold.id,
        idempotencyKey,
        reason,
      ],
    )

    return {
      hold: mapCreditHold(updatedHoldRes.rows[0]!),
      entry: mapCreditLedgerEntry(entryRes.rows[0]!),
    }
  }

  private async releaseHoldTx(
    client: PoolClient,
    holdId: string,
    reason: string,
    idempotencyKey: string,
  ): Promise<{ hold: CreditHold; entry: CreditLedgerEntry }> {
    const holdRes = await client.query(
      `SELECT * FROM credit_holds WHERE id = $1 FOR UPDATE`,
      [holdId],
    )
    const holdRow = holdRes.rows[0]
    if (!holdRow) {
      throw new HttpError(404, 'hold_not_found', `Credit hold not found: ${holdId}`)
    }
    const hold = mapCreditHold(holdRow)

    const existingLedger = await client.query(
      `SELECT * FROM credit_ledger WHERE subject = $1 AND idempotency_key = $2`,
      [hold.subject, idempotencyKey],
    )
    if (existingLedger.rows[0]?.hold_id === hold.id && existingLedger.rows[0].subject === hold.subject) {
      return {
        hold,
        entry: mapCreditLedgerEntry(existingLedger.rows[0]),
      }
    }

    if (hold.status !== 'held') {
      throw new HttpError(409, 'hold_already_resolved', `Credit hold ${holdId} is already ${hold.status}`)
    }

    const acc = await this.ensureCreditAccountTx(client, hold.subject)
    const nextHeld = Math.max(0, acc.heldCredits - hold.amountCredits)
    const nextBalance = acc.balanceCredits + hold.amountCredits
    await client.query(
      `UPDATE credit_accounts
       SET balance_credits = $2, held_credits = $3, updated_at = NOW()
       WHERE subject = $1`,
      [hold.subject, nextBalance, nextHeld],
    )

    const updatedHoldRes = await client.query(
      `UPDATE credit_holds SET status = 'released', resolved_at = NOW() WHERE id = $1 RETURNING *`,
      [holdId],
    )

    const entryId = `led_${randomUUID().slice(0, 12)}`
    const entryRes = await client.query(
      `INSERT INTO credit_ledger (
         id, subject, type, amount_credits, balance_after, held_after,
         project_id, hold_id, idempotency_key, reason, metadata, created_at
       ) VALUES ($1, $2, 'release', $3, $4, $5, $6, $7, $8, $9, '{}'::jsonb, NOW())
       RETURNING *`,
      [
        entryId,
        hold.subject,
        hold.amountCredits,
        nextBalance,
        nextHeld,
        hold.projectId,
        hold.id,
        idempotencyKey,
        reason,
      ],
    )
    const entry = mapCreditLedgerEntry(entryRes.rows[0]!)
    await enqueueTelemetryEvent(client, {
      idempotencyKey: `ledger:${entry.id}`,
      occurredAt: entry.createdAt,
      eventType: 'custom',
      externalOrderId: hold.projectId,
      customerRef: hold.subject,
      revenueFen: 0,
      creditsDelta: hold.amountCredits,
      status: 'release',
      dimensions: {
        ...this.telemetryBaseDimensions(),
        ledgerType: 'release',
        holdId: hold.id,
        livemode: true,
        isSimulated: false,
      },
    })
    this.emitBusinessMutation()

    return {
      hold: mapCreditHold(updatedHoldRes.rows[0]!),
      entry,
    }
  }

  // ---- Unified Billing Accounts, Monthly Subscriptions & Enterprise Quotas -------------------------------

  async ensurePersonalBillingAccount(
    subject: string,
    displayName?: string | null,
  ): Promise<BillingAccountRow> {
    return withTransaction(this.pool, (client) =>
      this.ensurePersonalBillingAccountTx(client, subject, displayName, { grantStarter: true }),
    )
  }

  private async ensurePersonalBillingAccountTx(
    client: PoolClient,
    subject: string,
    displayName?: string | null,
    options: { grantStarter?: boolean } = {},
  ): Promise<BillingAccountRow> {
    const personalId = personalBillingAccountIdFor(subject)
    const accountName = displayName?.trim() ? `${displayName.trim()}（个人账户）` : '个人账户'
    await client.query(
      `INSERT INTO billing_accounts (id, type, name, owner_subject, wallet_subject, created_at, updated_at)
       VALUES ($1, 'personal', $2, $3, $3, NOW(), NOW())
       ON CONFLICT (wallet_subject) DO NOTHING`,
      [personalId, accountName, subject],
    )
    const { rows } = await client.query(
      `SELECT * FROM billing_accounts WHERE wallet_subject = $1`,
      [subject],
    )
    const account = mapBillingAccountRow(rows[0]!)
    await client.query(
      `INSERT INTO billing_account_members (
         billing_account_id, subject, display_name, role, monthly_token_limit, status, created_at, updated_at
       ) VALUES ($1, $2, $3, 'owner', NULL, 'active', NOW(), NOW())
       ON CONFLICT (billing_account_id, subject) DO NOTHING`,
      [account.id, subject, displayName?.trim() || null],
    )

    await this.ensureCreditAccountTx(client, subject)
    const skipGuestStarter = this.aiAccessGateMode !== 'open' && subject.startsWith('gst_')
    if (options.grantStarter !== false && this.autoGrantStarterCredits && !skipGuestStarter) {
      const starterGrant = this.container.pricingPolicy?.starterGrantCredits ?? 0
      if (starterGrant > 0) {
        await this.applyCreditDepositTx(
          client,
          subject,
          'grant',
          starterGrant,
          '新用户体验赠金',
          `starter-grant:${subject}`,
          { billingAccountId: account.id, starterGrant: true },
        )
      }
    }

    return account
  }

  private async getActiveSubscriptionTx(
    client: PoolClient | Pool,
    billingAccountId: string,
    forUpdate = false,
  ): Promise<BillingSubscription | null> {
    const sql = `SELECT * FROM billing_subscriptions
       WHERE billing_account_id = $1
         AND status = 'active'
         AND period_end > NOW()
       ORDER BY period_end DESC
       LIMIT 1${forUpdate ? ' FOR UPDATE' : ''}`
    const { rows } = await client.query(sql, [billingAccountId])
    return rows[0] ? mapBillingSubscription(rows[0]) : null
  }

  private async resolveActiveBillingAccountTx(
    client: PoolClient,
    subject: string,
    displayName?: string | null,
    options: { grantStarter?: boolean } = {},
  ): Promise<{
    account: BillingAccountRow
    memberRole: BillingMemberRole
    memberStatus: BillingMemberStatus
    memberMonthlyTokenLimit: number | null
  }> {
    const personal = await this.ensurePersonalBillingAccountTx(client, subject, displayName, options)
    const ctxRes = await client.query(
      `SELECT active_billing_account_id FROM user_billing_context WHERE subject = $1`,
      [subject],
    )
    const activeId = ctxRes.rows[0]?.active_billing_account_id
      ? String(ctxRes.rows[0].active_billing_account_id)
      : null
    if (activeId && activeId !== personal.id) {
      const accRes = await client.query(
        `SELECT a.*, m.role AS member_role, m.status AS member_status, m.monthly_token_limit
         FROM billing_accounts a
         INNER JOIN billing_account_members m
           ON m.billing_account_id = a.id AND m.subject = $2
         WHERE a.id = $1 AND m.status = 'active'`,
        [activeId, subject],
      )
      if (accRes.rows[0]) {
        const row = accRes.rows[0]
        return {
          account: mapBillingAccountRow(row),
          memberRole: row.member_role as BillingMemberRole,
          memberStatus: row.member_status as BillingMemberStatus,
          memberMonthlyTokenLimit:
            row.monthly_token_limit !== null && row.monthly_token_limit !== undefined
              ? Number(row.monthly_token_limit)
              : null,
        }
      }
    }
    return {
      account: personal,
      memberRole: 'owner',
      memberStatus: 'active',
      memberMonthlyTokenLimit: null,
    }
  }

  /**
   * Resolve a project's billing account, optional locked active subscription, and organization member quota.
   * Strict lock order: callers hold `projects FOR UPDATE` FIRST; this locks `billing_subscriptions` SECOND;
   * callers then lock `credit_accounts` THIRD. Never calls `ensureCreditAccountTx` here!
   */
  private async resolveProjectBillingContextTx(
    client: PoolClient,
    projRow: Record<string, unknown>,
    options: { lockSubscription?: boolean } = {},
  ): Promise<ResolvedProjectBillingContext> {
    const subject = String(projRow.subject)
    const periodKey = currentBillingPeriodKey()

    let account: BillingAccountRow
    if (projRow.billing_account_id) {
      const accRes = await client.query(`SELECT * FROM billing_accounts WHERE id = $1`, [
        String(projRow.billing_account_id),
      ])
      if (accRes.rows[0]) {
        account = mapBillingAccountRow(accRes.rows[0])
      } else {
        account = await this.ensurePersonalBillingAccountTx(client, subject, null, {
          grantStarter: false,
        })
      }
    } else {
      account = await this.ensurePersonalBillingAccountTx(client, subject, null, {
        grantStarter: false,
      })
    }

    const subscription = await this.getActiveSubscriptionTx(
      client,
      account.id,
      Boolean(options.lockSubscription),
    )
    const matchedPlan = subscription ? this.findMonthlyPlan(subscription.planId) : null

    let memberRole: BillingMemberRole = 'owner'
    let memberStatus: BillingMemberStatus = 'active'
    let memberMonthlyTokenLimit: number | null = null
    let memberMonthlyTokensUsed = 0

    if (account.type === 'organization') {
      const memRes = await client.query(
        `SELECT role, status, monthly_token_limit
         FROM billing_account_members
         WHERE billing_account_id = $1 AND subject = $2`,
        [account.id, subject],
      )
      if (memRes.rows[0]) {
        memberRole = memRes.rows[0].role as BillingMemberRole
        memberStatus = memRes.rows[0].status as BillingMemberStatus
        memberMonthlyTokenLimit =
          memRes.rows[0].monthly_token_limit !== null &&
          memRes.rows[0].monthly_token_limit !== undefined
            ? Number(memRes.rows[0].monthly_token_limit)
            : null
      }
      const useRes = await client.query(
        `SELECT billable_tokens
         FROM billing_member_period_usage
         WHERE billing_account_id = $1 AND subject = $2 AND period_key = $3`,
        [account.id, subject, periodKey],
      )
      if (useRes.rows[0]) {
        memberMonthlyTokensUsed = Number(useRes.rows[0].billable_tokens ?? 0)
      }
    }

    return {
      account,
      walletSubject: account.walletSubject,
      subscription,
      matchedPlan,
      memberRole,
      memberStatus,
      memberMonthlyTokenLimit,
      memberMonthlyTokensUsed,
      periodKey,
    }
  }

  private buildBillingOverlayFromContext(
    ctx: ResolvedProjectBillingContext,
    overrides?: {
      monthlyPassTokensUsed?: number
      memberMonthlyTokensUsed?: number
      availableBalanceCredits?: number
    },
  ): ProjectBillingOverlay {
    return {
      billingMode: this.getBillingMode(),
      payerType: ctx.account.type,
      payerAccountId: ctx.account.id,
      payerName: ctx.account.name,
      monthlyPassTokensTotal: ctx.subscription ? ctx.subscription.monthlyTokensTotal : null,
      monthlyPassTokensUsed:
        overrides?.monthlyPassTokensUsed ??
        (ctx.subscription ? ctx.subscription.monthlyTokensUsed : 0),
      monthlyPassPlanLabel: ctx.subscription ? ctx.subscription.planLabel : null,
      ...(ctx.account.type === 'organization'
        ? {
            memberMonthlyTokenLimit: ctx.memberMonthlyTokenLimit,
            memberMonthlyTokensUsed:
              overrides?.memberMonthlyTokensUsed ?? ctx.memberMonthlyTokensUsed,
          }
        : {}),
      ...(overrides?.availableBalanceCredits !== undefined
        ? { availableBalanceCredits: overrides.availableBalanceCredits }
        : {}),
    }
  }

  private async buildBillingAccountSummary(
    client: Pool | PoolClient,
    account: BillingAccountRow,
    viewerSubject: string,
  ): Promise<BillingAccountSummary> {
    const periodKey = currentBillingPeriodKey()
    const walletRes = await client.query(
      `SELECT balance_credits, held_credits FROM credit_accounts WHERE subject = $1`,
      [account.walletSubject],
    )
    const sub = await this.getActiveSubscriptionTx(client, account.id, false)
    const countRes = await client.query(
      `SELECT COUNT(*)::int AS cnt
       FROM billing_account_members
       WHERE billing_account_id = $1 AND status = 'active'`,
      [account.id],
    )
    const memRes = await client.query(
      `SELECT role, monthly_token_limit
       FROM billing_account_members
       WHERE billing_account_id = $1 AND subject = $2`,
      [account.id, viewerSubject],
    )
    const useRes = await client.query(
      `SELECT billable_tokens
       FROM billing_member_period_usage
       WHERE billing_account_id = $1 AND subject = $2 AND period_key = $3`,
      [account.id, viewerSubject, periodKey],
    )

    return {
      id: account.id,
      type: account.type,
      name: account.name,
      ownerSubject: account.ownerSubject,
      walletSubject: account.walletSubject,
      role: (memRes.rows[0]?.role as BillingMemberRole | undefined) ?? 'owner',
      balanceCredits: walletRes.rows[0] ? Number(walletRes.rows[0].balance_credits ?? 0) : 0,
      heldCredits: walletRes.rows[0] ? Number(walletRes.rows[0].held_credits ?? 0) : 0,
      activeSubscription: sub,
      memberCount: Number(countRes.rows[0]?.cnt ?? 1),
      memberMonthlyTokenLimit:
        memRes.rows[0]?.monthly_token_limit !== null &&
        memRes.rows[0]?.monthly_token_limit !== undefined
          ? Number(memRes.rows[0].monthly_token_limit)
          : null,
      memberMonthlyTokensUsed: useRes.rows[0] ? Number(useRes.rows[0].billable_tokens ?? 0) : 0,
      createdAt: account.createdAt,
      updatedAt: account.updatedAt,
    }
  }

  async getBillingSummary(
    subject: string,
    displayName?: string | null,
  ): Promise<{
    billingMode: BillingMode
    allowOrganizationBilling: boolean
    creditsPerYuan: 100
    currency: 'CNY'
    monthlyPlans: MonthlyPlanDefinition[]
    usageQuotaPolicy: UsageQuotaPolicy | null
    outcomeFees: ContainerDefinition['pricingPolicy'] extends infer P
      ? P extends { outcomeFees?: infer O }
        ? O | null
        : null
      : null
    activeAccount: BillingAccountSummary
    accounts: BillingAccountSummary[]
    activeWallet: CreditAccount
    activeLedger: CreditLedgerEntry[]
  }> {
    const activeCtx = await withTransaction(this.pool, (client) =>
      this.resolveActiveBillingAccountTx(client, subject, displayName, { grantStarter: true }),
    )

    const { rows: acctRows } = await this.pool.query(
      `SELECT a.*
       FROM billing_accounts a
       INNER JOIN billing_account_members m
         ON m.billing_account_id = a.id AND m.subject = $1
       WHERE m.status = 'active'
       ORDER BY CASE WHEN a.type = 'personal' THEN 0 ELSE 1 END, a.created_at ASC`,
      [subject],
    )

    const accounts: BillingAccountSummary[] = []
    for (const r of acctRows) {
      accounts.push(
        await this.buildBillingAccountSummary(this.pool, mapBillingAccountRow(r), subject),
      )
    }
    const activeAccount =
      accounts.find((a) => a.id === activeCtx.account.id) ??
      (await this.buildBillingAccountSummary(this.pool, activeCtx.account, subject))

    const activeWalletStatus = await this.getCreditStatusForWalletSubject(activeAccount.walletSubject)

    return {
      billingMode: this.getBillingMode(),
      allowOrganizationBilling: this.container.pricingPolicy?.allowOrganizationBilling ?? true,
      creditsPerYuan: 100,
      currency: 'CNY',
      monthlyPlans: this.getMonthlyPlans(),
      usageQuotaPolicy: this.getUsageQuotaPolicy(),
      outcomeFees: this.container.pricingPolicy?.outcomeFees ?? null,
      activeAccount,
      accounts,
      activeWallet: activeWalletStatus.account,
      activeLedger: activeWalletStatus.ledger,
    }
  }

  private async getCreditStatusForWalletSubject(walletSubject: string): Promise<CreditStatusResult> {
    await this.pool.query(
      `INSERT INTO credit_accounts (subject, balance_credits, held_credits, currency, credits_per_yuan, updated_at)
       VALUES ($1, 0, 0, 'CNY', 100, NOW())
       ON CONFLICT (subject) DO NOTHING`,
      [walletSubject],
    )
    const accRes = await this.pool.query(`SELECT * FROM credit_accounts WHERE subject = $1`, [
      walletSubject,
    ])
    const holdsRes = await this.pool.query(
      `SELECT * FROM credit_holds WHERE subject = $1 ORDER BY created_at DESC`,
      [walletSubject],
    )
    const ledgerRes = await this.pool.query(
      `SELECT * FROM credit_ledger WHERE subject = $1 ORDER BY created_at ASC`,
      [walletSubject],
    )
    return {
      account: mapCreditAccount(accRes.rows[0]!),
      holds: holdsRes.rows.map(mapCreditHold),
      ledger: ledgerRes.rows.map(mapCreditLedgerEntry),
    }
  }

  async resolveTopUpWalletSubject(
    callerSubject: string,
    billingAccountId?: string | null,
  ): Promise<string> {
    if (!billingAccountId) return callerSubject
    const { rows } = await this.pool.query(
      `SELECT a.wallet_subject, a.type, m.role, m.status
       FROM billing_accounts a
       INNER JOIN billing_account_members m
         ON m.billing_account_id = a.id AND m.subject = $2
       WHERE a.id = $1`,
      [billingAccountId, callerSubject],
    )
    const row = rows[0]
    if (!row || row.status !== 'active') {
      throw new HttpError(403, 'forbidden', 'Billing account not found or access denied')
    }
    if (row.type === 'organization' && row.role !== 'owner' && row.role !== 'admin') {
      throw new HttpError(
        403,
        'org_admin_required',
        'Only organization owner or admin can top up the unified organization wallet',
      )
    }
    return String(row.wallet_subject)
  }

  async createOrganization(
    subject: string,
    displayName: string | null,
    rawBody: unknown,
  ): Promise<{ organization: BillingAccountSummary; activeAccountId: string }> {
    if (this.container.pricingPolicy?.allowOrganizationBilling === false) {
      throw new HttpError(
        403,
        'organization_billing_disabled',
        'Organization billing is disabled for this container',
      )
    }
    const body = CreateOrganizationInputSchema.parse(rawBody)

    const orgRow = await withTransaction(this.pool, async (client) => {
      await this.ensurePersonalBillingAccountTx(client, subject, displayName, { grantStarter: true })

      const orgId = `org_${randomUUID().replace(/-/g, '').slice(0, 12)}`
      const walletSubject = `org:${orgId}`

      const { rows } = await client.query(
        `INSERT INTO billing_accounts (id, type, name, owner_subject, wallet_subject, created_at, updated_at)
         VALUES ($1, 'organization', $2, $3, $4, NOW(), NOW())
         RETURNING *`,
        [orgId, body.name, subject, walletSubject],
      )
      await this.ensureCreditAccountTx(client, walletSubject)
      await client.query(
        `INSERT INTO billing_account_members (
           billing_account_id, subject, display_name, role, monthly_token_limit, status, created_at, updated_at
         ) VALUES ($1, $2, $3, 'owner', NULL, 'active', NOW(), NOW())`,
        [orgId, subject, displayName?.trim() || null],
      )

      if (body.switchContext) {
        await client.query(
          `INSERT INTO user_billing_context (subject, active_billing_account_id, updated_at)
           VALUES ($1, $2, NOW())
           ON CONFLICT (subject) DO UPDATE
           SET active_billing_account_id = EXCLUDED.active_billing_account_id,
               updated_at = NOW()`,
          [subject, orgId],
        )
      }

      return mapBillingAccountRow(rows[0]!)
    })

    const organization = await this.buildBillingAccountSummary(this.pool, orgRow, subject)
    const activeCtx = await withTransaction(this.pool, (client) =>
      this.resolveActiveBillingAccountTx(client, subject, displayName, { grantStarter: false }),
    )
    return { organization, activeAccountId: activeCtx.account.id }
  }

  async switchBillingContext(
    subject: string,
    displayName: string | null,
    rawBody: unknown,
  ): Promise<{ activeAccount: BillingAccountSummary }> {
    const body = SwitchBillingContextInputSchema.parse(rawBody)

    const accountRow = await withTransaction(this.pool, async (client) => {
      await this.ensurePersonalBillingAccountTx(client, subject, displayName, { grantStarter: true })

      const { rows } = await client.query(
        `SELECT a.*, m.status AS member_status
         FROM billing_accounts a
         INNER JOIN billing_account_members m
           ON m.billing_account_id = a.id AND m.subject = $2
         WHERE a.id = $1`,
        [body.billingAccountId, subject],
      )
      if (!rows[0] || rows[0].member_status !== 'active') {
        throw new HttpError(
          403,
          'billing_account_forbidden',
          'Billing account does not exist or you are not an active member',
        )
      }

      await client.query(
        `INSERT INTO user_billing_context (subject, active_billing_account_id, updated_at)
         VALUES ($1, $2, NOW())
         ON CONFLICT (subject) DO UPDATE
         SET active_billing_account_id = EXCLUDED.active_billing_account_id,
             updated_at = NOW()`,
        [subject, body.billingAccountId],
      )
      return mapBillingAccountRow(rows[0])
    })

    const activeAccount = await this.buildBillingAccountSummary(this.pool, accountRow, subject)
    return { activeAccount }
  }

  private async requireOrgMembershipTx(
    client: Pool | PoolClient,
    orgId: string,
    callerSubject: string,
    requireAdmin: boolean,
  ): Promise<{ org: BillingAccountRow; callerRole: BillingMemberRole }> {
    const { rows } = await client.query(
      `SELECT a.*, m.role AS caller_role, m.status AS caller_status
       FROM billing_accounts a
       LEFT JOIN billing_account_members m
         ON m.billing_account_id = a.id AND m.subject = $2
       WHERE a.id = $1 AND a.type = 'organization'`,
      [orgId, callerSubject],
    )
    const row = rows[0]
    if (!row) {
      throw new HttpError(404, 'organization_not_found', `Organization not found: ${orgId}`)
    }
    if (!row.caller_role || row.caller_status !== 'active') {
      throw new HttpError(403, 'forbidden', 'You are not an active member of this organization')
    }
    const callerRole = row.caller_role as BillingMemberRole
    if (requireAdmin && callerRole !== 'owner' && callerRole !== 'admin') {
      throw new HttpError(
        403,
        'org_admin_required',
        'Only organization owner or admin can manage members and billing settings',
      )
    }
    return { org: mapBillingAccountRow(row), callerRole }
  }

  async listOrganizationMembers(
    callerSubject: string,
    orgId: string,
    periodKey = currentBillingPeriodKey(),
  ): Promise<{ organizationId: string; periodKey: string; members: BillingAccountMember[] }> {
    await this.requireOrgMembershipTx(this.pool, orgId, callerSubject, false)
    const { rows } = await this.pool.query(
      `SELECT m.*,
              COALESCE(u.billable_tokens, 0) AS period_billable_tokens,
              COALESCE(u.overage_credits_charged, 0) AS period_overage_credits_charged
       FROM billing_account_members m
       LEFT JOIN billing_member_period_usage u
         ON u.billing_account_id = m.billing_account_id
        AND u.subject = m.subject
        AND u.period_key = $2
       WHERE m.billing_account_id = $1
       ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, m.created_at ASC`,
      [orgId, periodKey],
    )
    return {
      organizationId: orgId,
      periodKey,
      members: rows.map(mapBillingAccountMember),
    }
  }

  async addOrganizationMember(
    callerSubject: string,
    orgId: string,
    rawBody: unknown,
  ): Promise<{ member: BillingAccountMember }> {
    const body = AddOrganizationMemberInputSchema.parse(rawBody)
    const periodKey = currentBillingPeriodKey()

    const member = await withTransaction(this.pool, async (client) => {
      await this.requireOrgMembershipTx(client, orgId, callerSubject, true)

      // Allow referencing either exact subject or a local_account username
      let targetSubject = body.subject
      let inferredDisplayName = body.displayName ?? null
      const acctMatch = await client.query(
        `SELECT subject, display_name FROM customer_accounts WHERE username = $1 OR subject = $1 LIMIT 1`,
        [body.subject],
      )
      if (acctMatch.rows[0]) {
        targetSubject = String(acctMatch.rows[0].subject)
        if (!inferredDisplayName && acctMatch.rows[0].display_name) {
          inferredDisplayName = String(acctMatch.rows[0].display_name)
        }
      }

      const existing = await client.query(
        `SELECT role FROM billing_account_members WHERE billing_account_id = $1 AND subject = $2`,
        [orgId, targetSubject],
      )
      if (existing.rows[0]?.role === 'owner') {
        throw new HttpError(409, 'cannot_modify_owner', 'Organization owner already belongs to this account')
      }

      const limitVal = body.monthlyTokenLimit !== undefined ? body.monthlyTokenLimit : null
      await client.query(
        `INSERT INTO billing_account_members (
           billing_account_id, subject, display_name, role, monthly_token_limit, status, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, 'active', NOW(), NOW())
         ON CONFLICT (billing_account_id, subject) DO UPDATE
         SET display_name = COALESCE(EXCLUDED.display_name, billing_account_members.display_name),
             role = EXCLUDED.role,
             monthly_token_limit = EXCLUDED.monthly_token_limit,
             status = 'active',
             updated_at = NOW()`,
        [orgId, targetSubject, inferredDisplayName, body.role, limitVal],
      )

      const { rows } = await client.query(
        `SELECT m.*,
                COALESCE(u.billable_tokens, 0) AS period_billable_tokens,
                COALESCE(u.overage_credits_charged, 0) AS period_overage_credits_charged
         FROM billing_account_members m
         LEFT JOIN billing_member_period_usage u
           ON u.billing_account_id = m.billing_account_id
          AND u.subject = m.subject
          AND u.period_key = $3
         WHERE m.billing_account_id = $1 AND m.subject = $2`,
        [orgId, targetSubject, periodKey],
      )
      return mapBillingAccountMember(rows[0]!)
    })

    return { member }
  }

  async updateOrganizationMember(
    callerSubject: string,
    orgId: string,
    memberSubject: string,
    rawBody: unknown,
  ): Promise<{
    member: BillingAccountMember
    unblockedProjects: Array<{ projectId: string; usageSummary: ProjectUsageSummary }>
  }> {
    const body = UpdateOrganizationMemberInputSchema.parse(rawBody)
    const periodKey = currentBillingPeriodKey()

    const member = await withTransaction(this.pool, async (client) => {
      await this.requireOrgMembershipTx(client, orgId, callerSubject, true)

      const existingRes = await client.query(
        `SELECT * FROM billing_account_members
         WHERE billing_account_id = $1 AND subject = $2
         FOR UPDATE`,
        [orgId, memberSubject],
      )
      if (!existingRes.rows[0]) {
        throw new HttpError(404, 'member_not_found', `Organization member not found: ${memberSubject}`)
      }
      const existing = existingRes.rows[0]
      if (existing.role === 'owner') {
        if (body.role !== undefined || body.status === 'disabled') {
          throw new HttpError(409, 'cannot_demote_owner', 'Cannot change role or disable organization owner')
        }
      }

      const nextRole = body.role ?? String(existing.role)
      const nextStatus = body.status ?? String(existing.status)
      const nextDisplayName =
        body.displayName !== undefined
          ? body.displayName
          : existing.display_name !== null
            ? String(existing.display_name)
            : null
      const nextLimit =
        body.monthlyTokenLimit !== undefined
          ? body.monthlyTokenLimit
          : existing.monthly_token_limit !== null && existing.monthly_token_limit !== undefined
            ? Number(existing.monthly_token_limit)
            : null

      await client.query(
        `UPDATE billing_account_members
         SET role = $3,
             status = $4,
             display_name = $5,
             monthly_token_limit = $6,
             updated_at = NOW()
         WHERE billing_account_id = $1 AND subject = $2`,
        [orgId, memberSubject, nextRole, nextStatus, nextDisplayName, nextLimit],
      )

      const { rows } = await client.query(
        `SELECT m.*,
                COALESCE(u.billable_tokens, 0) AS period_billable_tokens,
                COALESCE(u.overage_credits_charged, 0) AS period_overage_credits_charged
         FROM billing_account_members m
         LEFT JOIN billing_member_period_usage u
           ON u.billing_account_id = m.billing_account_id
          AND u.subject = m.subject
          AND u.period_key = $3
         WHERE m.billing_account_id = $1 AND m.subject = $2`,
        [orgId, memberSubject, periodKey],
      )
      return mapBillingAccountMember(rows[0]!)
    })

    const unblockedProjects = await this.reconcileBlockedProjectsForMember(orgId, memberSubject)
    return { member, unblockedProjects }
  }

  async getOrganizationUsage(
    callerSubject: string,
    orgId: string,
    periodKey = currentBillingPeriodKey(),
  ): Promise<OrganizationUsageBreakdown> {
    if (!/^\d{4}-\d{2}$/.test(periodKey)) {
      throw new HttpError(400, 'invalid_period', 'period must be in YYYY-MM format')
    }
    const { org } = await this.requireOrgMembershipTx(this.pool, orgId, callerSubject, false)
    const walletRes = await this.pool.query(
      `SELECT balance_credits, held_credits FROM credit_accounts WHERE subject = $1`,
      [org.walletSubject],
    )
    const sub = await this.getActiveSubscriptionTx(this.pool, org.id, false)
    const membersRes = await this.listOrganizationMembers(callerSubject, orgId, periodKey)

    let totalBillableTokens = 0
    let totalOverageCreditsCharged = 0
    for (const m of membersRes.members) {
      totalBillableTokens += m.monthlyTokensUsed
      totalOverageCreditsCharged += m.monthlyOverageCreditsCharged
    }

    return {
      organizationId: org.id,
      organizationName: org.name,
      periodKey,
      totalBillableTokens,
      totalOverageCreditsCharged,
      balanceCredits: walletRes.rows[0] ? Number(walletRes.rows[0].balance_credits ?? 0) : 0,
      heldCredits: walletRes.rows[0] ? Number(walletRes.rows[0].held_credits ?? 0) : 0,
      activeSubscription: sub,
      members: membersRes.members,
    }
  }

  async topUpOrganization(
    orgId: string,
    input: {
      callerSubject?: string | null
      isAdminOrBridge: boolean
      allowSimulated: boolean
      rawBody: unknown
    },
  ): Promise<{
    account: CreditAccount
    entry: CreditLedgerEntry
    unblockedProjects: Array<{
      projectId: string
      unblocked: boolean
      chargedCredits: number
      usageSummary: ProjectUsageSummary
    }>
  }> {
    const body = TopUpOrganizationInputSchema.parse(input.rawBody)

    const orgRes = await this.pool.query(
      `SELECT * FROM billing_accounts WHERE id = $1 AND type = 'organization'`,
      [orgId],
    )
    if (!orgRes.rows[0]) {
      throw new HttpError(404, 'organization_not_found', `Organization not found: ${orgId}`)
    }
    const org = mapBillingAccountRow(orgRes.rows[0])

    if (!input.isAdminOrBridge) {
      if (!input.callerSubject) {
        throw new HttpError(401, 'unauthorized', 'Authentication required')
      }
      await this.requireOrgMembershipTx(this.pool, orgId, input.callerSubject, true)
      if (!input.allowSimulated) {
        throw new HttpError(
          403,
          'dev_simulated_payment_disabled',
          'Direct organization self top-up is disabled on this runtime',
        )
      }
    }

    const depositType: 'grant' | 'topup' = input.isAdminOrBridge ? 'grant' : 'topup'
    const reason =
      body.reason?.trim() ||
      (input.isAdminOrBridge
        ? `企业统一账户赠金（${org.name}）`
        : `企业统一账户模拟充值（${org.name}）`)
    const idemKey = body.idempotencyKey?.trim() || `org_topup_${randomUUID()}`

    const deposited = await withTransaction(this.pool, (client) =>
      this.applyCreditDepositTx(client, org.walletSubject, depositType, body.amountCredits, reason, idemKey, {
        billingAccountId: org.id,
        actorSubject: input.callerSubject ?? 'admin',
      }),
    )

    const unblockedProjects = await this.reconcileBlockedProjectsForBillingAccount(org.id)
    if (unblockedProjects.some((r) => r.chargedCredits > 0)) {
      const accRes = await this.pool.query(`SELECT * FROM credit_accounts WHERE subject = $1`, [
        org.walletSubject,
      ])
      if (accRes.rows[0]) {
        return {
          account: mapCreditAccount(accRes.rows[0]),
          entry: deposited.entry,
          unblockedProjects,
        }
      }
    }
    return {
      account: deposited.account,
      entry: deposited.entry,
      unblockedProjects,
    }
  }

  async subscribeToMonthlyPlan(
    subject: string,
    displayName: string | null,
    rawBody: unknown,
    options: { allowSimulated: boolean },
  ): Promise<{
    subscription: BillingSubscription
    account: CreditAccount
    ledgerEntry: CreditLedgerEntry | null
    unblockedProjects: Array<{
      projectId: string
      unblocked: boolean
      chargedCredits: number
      usageSummary: ProjectUsageSummary
    }>
  }> {
    const body = SubscribeMonthlyPlanInputSchema.parse(rawBody)
    const plan = this.findMonthlyPlan(body.planId)
    if (!plan) {
      throw new HttpError(404, 'plan_not_found', `Monthly plan not found: ${body.planId}`)
    }

    const txRes = await withTransaction(this.pool, async (client) => {
      let targetAccount: BillingAccountRow
      if (body.billingAccountId) {
        await this.ensurePersonalBillingAccountTx(client, subject, displayName, { grantStarter: true })
        const accRes = await client.query(
          `SELECT a.*, m.role AS member_role, m.status AS member_status
           FROM billing_accounts a
           INNER JOIN billing_account_members m
             ON m.billing_account_id = a.id AND m.subject = $2
           WHERE a.id = $1 AND m.status = 'active'`,
          [body.billingAccountId, subject],
        )
        if (!accRes.rows[0]) {
          throw new HttpError(403, 'forbidden', 'Target billing account not found or access denied')
        }
        targetAccount = mapBillingAccountRow(accRes.rows[0])
        if (
          targetAccount.type === 'organization' &&
          accRes.rows[0].member_role !== 'owner' &&
          accRes.rows[0].member_role !== 'admin'
        ) {
          throw new HttpError(
            403,
            'org_admin_required',
            'Only organization owner or admin can purchase or renew a monthly plan',
          )
        }
      } else {
        const active = await this.resolveActiveBillingAccountTx(client, subject, displayName, {
          grantStarter: true,
        })
        targetAccount = active.account
        if (
          targetAccount.type === 'organization' &&
          active.memberRole !== 'owner' &&
          active.memberRole !== 'admin'
        ) {
          throw new HttpError(
            403,
            'org_admin_required',
            'Only organization owner or admin can purchase or renew a monthly plan',
          )
        }
      }

      const walletSubject = targetAccount.walletSubject
      const idemKey = body.idempotencyKey ? `sub:${body.idempotencyKey}` : `sub:${randomUUID()}`

      // Lock Order: billing_subscriptions BEFORE credit_accounts
      const existingSub = await this.getActiveSubscriptionTx(client, targetAccount.id, true)
      const acc = await this.ensureCreditAccountTx(client, walletSubject)

      if (body.idempotencyKey) {
        const dupLedger = await client.query(
          `SELECT * FROM credit_ledger WHERE subject = $1 AND idempotency_key = $2`,
          [walletSubject, idemKey],
        )
        if (dupLedger.rows[0] && existingSub) {
          return {
            billingAccountId: targetAccount.id,
            subscription: existingSub,
            account: acc,
            ledgerEntry: mapCreditLedgerEntry(dupLedger.rows[0]),
            deduplicated: true,
          }
        }
      }

      let updatedAccount = acc
      let ledgerEntry: CreditLedgerEntry | null = null

      if (plan.priceCredits > 0) {
        if (body.simulated) {
          if (!options.allowSimulated) {
            throw new HttpError(
              403,
              'dev_simulated_payment_disabled',
              'Simulated monthly plan payment is disabled on this runtime',
            )
          }
          const shortfall = Math.max(0, plan.priceCredits - updatedAccount.balanceCredits)
          if (shortfall > 0) {
            const topped = await this.applyCreditDepositTx(
              client,
              walletSubject,
              'topup',
              shortfall,
              `模拟支付充值（开通 ${plan.label}）`,
              `simtopup:${idemKey}`,
              { billingAccountId: targetAccount.id, planId: plan.id, actorSubject: subject },
            )
            updatedAccount = topped.account
          }
        }

        const charged = await this.chargeCreditsTx(client, {
          subject: walletSubject,
          amountCredits: plan.priceCredits,
          ledgerType: 'subscription',
          reason: `开通/续费月卡：${plan.label}`,
          idempotencyKey: idemKey,
          metadata: {
            planId: plan.id,
            planLabel: plan.label,
            monthlyTokens: plan.monthlyTokens,
            billingAccountId: targetAccount.id,
            actorSubject: subject,
          },
        })
        updatedAccount = charged.account
        ledgerEntry = charged.entry
      }

      let carryRemaining = 0
      if (existingSub) {
        carryRemaining = Math.max(0, existingSub.monthlyTokensTotal - existingSub.monthlyTokensUsed)
        await client.query(
          `UPDATE billing_subscriptions SET status = 'cancelled', updated_at = NOW() WHERE id = $1`,
          [existingSub.id],
        )
      }

      const subId = `sub_${randomUUID().replace(/-/g, '').slice(0, 12)}`
      const totalTokens = plan.monthlyTokens + carryRemaining
      const { rows: subRows } = await client.query(
        `INSERT INTO billing_subscriptions (
           id, billing_account_id, plan_id, plan_label, status,
           monthly_tokens_total, monthly_tokens_used, price_credits,
           period_start, period_end, created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, 'active',
           $5, 0, $6,
           NOW(), NOW() + INTERVAL '30 days', NOW(), NOW()
         )
         RETURNING *`,
        [subId, targetAccount.id, plan.id, plan.label, totalTokens, plan.priceCredits],
      )

      // Unlock open consult projects for this billing account if plan allows immediate upload
      if (plan.allowImmediateUpload) {
        if (targetAccount.type === 'personal') {
          await client.query(
            `UPDATE projects
             SET upload_unlocked = TRUE,
                 payment_status = CASE WHEN payment_status = 'unpaid' AND $3 THEN 'waived' ELSE payment_status END,
                 updated_at = NOW()
             WHERE (billing_account_id = $1 OR (billing_account_id IS NULL AND subject = $2))
               AND purged_at IS NULL
               AND status NOT IN ('cancelled', 'completed')
               AND upload_unlocked = FALSE`,
            [targetAccount.id, targetAccount.ownerSubject, plan.waiveOutcomeFee],
          )
        } else {
          await client.query(
            `UPDATE projects
             SET upload_unlocked = TRUE,
                 payment_status = CASE WHEN payment_status = 'unpaid' AND $2 THEN 'waived' ELSE payment_status END,
                 updated_at = NOW()
             WHERE billing_account_id = $1
               AND purged_at IS NULL
               AND status NOT IN ('cancelled', 'completed')
               AND upload_unlocked = FALSE`,
            [targetAccount.id, plan.waiveOutcomeFee],
          )
        }
      }

      return {
        billingAccountId: targetAccount.id,
        subscription: mapBillingSubscription(subRows[0]!),
        account: updatedAccount,
        ledgerEntry,
        deduplicated: false,
      }
    })

    const unblockedProjects = txRes.deduplicated
      ? []
      : await this.reconcileBlockedProjectsForBillingAccount(txRes.billingAccountId)

    return {
      subscription: txRes.subscription,
      account: txRes.account,
      ledgerEntry: txRes.ledgerEntry,
      unblockedProjects,
    }
  }

  // ---- Customer Vault ------------------------------------------------------------------------------------

  async listVaultProfiles(subject: string): Promise<VaultProfile[]> {
    const { rows } = await this.pool.query(
      `SELECT * FROM vault_profiles WHERE subject = $1 ORDER BY created_at DESC`,
      [subject],
    )
    return rows.map(mapVaultProfile)
  }

  async createVaultProfile(subject: string, rawBody: unknown): Promise<VaultProfile> {
    const body = CreateVaultProfileInputSchema.parse(rawBody)
    const id = `vpf_${randomUUID().slice(0, 12)}`
    const { rows } = await this.pool.query(
      `INSERT INTO vault_profiles (
         id, subject, container_id, profile_type, name, description, metadata, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, NOW(), NOW())
       RETURNING *`,
      [
        id,
        subject,
        this.container.id,
        body.profileType,
        body.name,
        body.description ?? null,
        JSON.stringify(body.metadata),
      ],
    )
    return mapVaultProfile(rows[0]!)
  }

  async getVaultProfileWithItems(
    subject: string,
    profileId: string,
  ): Promise<{ profile: VaultProfile; items: VaultItem[] }> {
    const profRes = await this.pool.query(`SELECT * FROM vault_profiles WHERE id = $1`, [profileId])
    if (!profRes.rows[0]) {
      throw new HttpError(404, 'vault_profile_not_found', `Vault profile not found: ${profileId}`)
    }
    const profile = mapVaultProfile(profRes.rows[0])
    if (profile.subject !== subject) {
      throw new HttpError(403, 'forbidden', 'Vault profile belongs to another subject')
    }
    const itemsRes = await this.pool.query(
      `SELECT * FROM vault_items WHERE profile_id = $1 ORDER BY created_at ASC`,
      [profileId],
    )
    return { profile, items: itemsRes.rows.map(mapVaultItem) }
  }

  async listVaultItems(subject: string, profileId?: string): Promise<VaultItem[]> {
    if (profileId) {
      const { items } = await this.getVaultProfileWithItems(subject, profileId)
      return items
    }
    const { rows } = await this.pool.query(
      `SELECT * FROM vault_items WHERE subject = $1 ORDER BY created_at DESC`,
      [subject],
    )
    return rows.map(mapVaultItem)
  }

  async createVaultItem(
    subject: string,
    profileId: string | undefined,
    rawBody: unknown,
  ): Promise<VaultItem> {
    const body = UpsertVaultItemInputSchema.parse(rawBody)

    return withTransaction(this.pool, async (client) => {
      let resolvedProfileId = profileId
      if (resolvedProfileId) {
        const profRes = await client.query(`SELECT subject FROM vault_profiles WHERE id = $1`, [
          resolvedProfileId,
        ])
        if (!profRes.rows[0]) {
          throw new HttpError(404, 'vault_profile_not_found', `Vault profile not found: ${resolvedProfileId}`)
        }
        if (profRes.rows[0].subject !== subject) {
          throw new HttpError(403, 'forbidden', 'Vault profile belongs to another subject')
        }
      } else {
        const existing = await client.query(
          `SELECT id FROM vault_profiles WHERE subject = $1 ORDER BY created_at ASC LIMIT 1`,
          [subject],
        )
        if (existing.rows[0]) {
          resolvedProfileId = existing.rows[0].id as string
        } else {
          resolvedProfileId = `vpf_${randomUUID().slice(0, 12)}`
          await client.query(
            `INSERT INTO vault_profiles (
               id, subject, container_id, profile_type, name, metadata, created_at, updated_at
             ) VALUES ($1, $2, $3, $4, $5, '{}'::jsonb, NOW(), NOW())`,
            [
              resolvedProfileId,
              subject,
              this.container.id,
              this.container.vaultSchema?.profileType ?? 'default',
              `${subject} Vault`,
            ],
          )
        }
      }

      const id = `vit_${randomUUID().slice(0, 12)}`
      const { rows } = await client.query(
        `INSERT INTO vault_items (
           id, profile_id, subject, category, title, summary, content, file_ids, tags, verified, expires_at, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb, TRUE, $10, NOW(), NOW())
         RETURNING *`,
        [
          id,
          resolvedProfileId,
          subject,
          body.category,
          body.title,
          body.summary ?? null,
          JSON.stringify(body.content),
          JSON.stringify(body.fileIds),
          JSON.stringify(body.tags),
          body.expiresAt ?? null,
        ],
      )
      return mapVaultItem(rows[0]!)
    })
  }

  // ---- Projects ------------------------------------------------------------------------------------------

  async listProjectsBySubject(subject: string): Promise<Project[]> {
    const { rows } = await this.pool.query(
      `SELECT * FROM projects WHERE subject = $1 ORDER BY created_at DESC`,
      [subject],
    )
    return this.enrichProjectRows(rows)
  }

  async listProjectsForAccess(access: ProjectAccessContext): Promise<Project[]> {
    if (this.getWorkspaceAccess() === 'operator_shared') {
      if (!access.isOperator || access.isGuest || access.subject.startsWith('gst_')) {
        throw new HttpError(
          403,
          'operator_auth_required',
          'Authenticated operator account required; anonymous guests cannot access operational workspaces',
        )
      }
      const { rows } = await this.pool.query(
        `SELECT * FROM projects
         WHERE container_id = $1 AND purged_at IS NULL
         ORDER BY updated_at DESC`,
        [this.container.id],
      )
      return this.enrichProjectRows(rows)
    }
    return this.listProjectsBySubject(access.subject)
  }

  async listProjectsForBridge(statuses: ProjectStatus[] | null, limit = 50): Promise<Project[]> {
    const boundedLimit = Math.max(1, Math.min(100, limit))
    if (statuses && statuses.length > 0) {
      const { rows } = await this.pool.query(
        `SELECT * FROM projects WHERE status = ANY($1::text[]) ORDER BY created_at DESC LIMIT $2`,
        [statuses, boundedLimit],
      )
      return this.enrichProjectRows(rows)
    }
    const { rows } = await this.pool.query(
      `SELECT * FROM projects ORDER BY created_at DESC LIMIT $1`,
      [boundedLimit],
    )
    return this.enrichProjectRows(rows)
  }

  async getProjectOrThrow(
    projectId: string,
    expectedSubject?: string | ProjectAccessContext,
  ): Promise<Project> {
    const { rows } = await this.pool.query(`SELECT * FROM projects WHERE id = $1`, [projectId])
    if (!rows[0]) {
      throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
    }
    const enriched = await this.enrichProjectRows([rows[0]])
    const project = enriched[0]!
    this.requireProjectAccess(project, expectedSubject)
    return project
  }

  async createProject(
    subjectOrAccess: string | ProjectAccessContext,
    rawBody: unknown,
    displayName?: string | null,
  ): Promise<{
    project: Project
    starterFile: SandboxFile | null
    openingEvent: ProjectEvent | null
  }> {
    const subject = this.assertOperatorWorkspaceCreateAccess(subjectOrAccess)
    const body = CreateProjectInputSchema.parse(rawBody)
    if (body.mountedVaultProfileId) {
      const vpRes = await this.pool.query(`SELECT subject FROM vault_profiles WHERE id = $1`, [
        body.mountedVaultProfileId,
      ])
      if (!vpRes.rows[0] || vpRes.rows[0].subject !== subject) {
        throw new HttpError(
          403,
          'invalid_vault_profile',
          'Mounted vault profile does not exist or is not owned by subject',
        )
      }
    }

    const tpl = body.starterTemplate ?? null
    const sanitizedTpl = tpl ? sanitizeStarterTemplateSeed(tpl) : null
    const isFinanceStarter =
      this.container.id === 'finance-copilot-v1' &&
      body.intakeData?.entry === 'finance_starter' &&
      !tpl
    const id = `prj_${randomUUID().slice(0, 12)}`
    const starterFileId = tpl ? `fil_${randomUUID().slice(0, 12)}` : null

    let storedStarter: { storageRelPath: string; bytes: number; sha256: string } | null = null
    let preparedFinanceStarter: PreparedFinanceStarterBundle | null = null
    if (tpl && sanitizedTpl && starterFileId) {
      const contentBytes = Buffer.from(tpl.contentMarkdown, 'utf8')
      storedStarter = await this.storage.writeProjectFile({
        subject,
        projectId: id,
        area: 'deliverables',
        fileId: starterFileId,
        relativePath: sanitizedTpl.relativePath,
        data: contentBytes,
      })
    } else if (isFinanceStarter) {
      preparedFinanceStarter = await prepareFinanceStarterFiles(this.storage, subject, id)
    }

    const policy = this.getUsageQuotaPolicy()
    const billingMode = this.getBillingMode()

    let createdResult: {
      project: Project
      starterFile: SandboxFile | null
      openingEvent: ProjectEvent | null
    }
    try {
      createdResult = await withTransaction(this.pool, async (client) => {
        const activeBilling = await this.resolveActiveBillingAccountTx(client, subject, displayName, {
          grantStarter: true,
        })
        const billingAccount = activeBilling.account
        const activeSub = await this.getActiveSubscriptionTx(client, billingAccount.id, false)
        const matchedPlan = activeSub ? this.findMonthlyPlan(activeSub.planId) : null
        const walletRes = await client.query(
          `SELECT balance_credits FROM credit_accounts WHERE subject = $1`,
          [billingAccount.walletSubject],
        )
        const balanceCredits = walletRes.rows[0] ? Number(walletRes.rows[0].balance_credits ?? 0) : 0

        let memberUsed = 0
        if (billingAccount.type === 'organization') {
          const useRes = await client.query(
            `SELECT billable_tokens
             FROM billing_member_period_usage
             WHERE billing_account_id = $1 AND subject = $2 AND period_key = $3`,
            [billingAccount.id, subject, currentBillingPeriodKey()],
          )
          memberUsed = useRes.rows[0] ? Number(useRes.rows[0].billable_tokens ?? 0) : 0
        }

        const hasActiveMonthlyPass = Boolean(
          activeSub && activeSub.monthlyTokensTotal > activeSub.monthlyTokensUsed,
        )
        const planAllowsImmediateUpload = matchedPlan ? matchedPlan.allowImmediateUpload : true
        const planWaivesOutcomeFee = matchedPlan ? matchedPlan.waiveOutcomeFee : true
        const memberBlocked =
          billingAccount.type === 'organization' &&
          activeBilling.memberMonthlyTokenLimit !== null &&
          memberUsed >= activeBilling.memberMonthlyTokenLimit
        const minCredits =
          policy?.minCreditsToContinue ??
          (policy?.overageMode === 'metered_overage' ? policy.overageCreditsPerUnit : 0)
        const canPay = hasActiveMonthlyPass || balanceCredits >= minCredits

        const workflowMode: WorkflowMode = body.workflowMode
        let uploadUnlocked = workflowMode === 'direct'
        let paymentStatus: PaymentStatus = 'unpaid'

        if (workflowMode === 'direct') {
          uploadUnlocked = true
          if (hasActiveMonthlyPass && planWaivesOutcomeFee) {
            paymentStatus = 'waived'
          }
        } else {
          if (hasActiveMonthlyPass && planAllowsImmediateUpload && !memberBlocked) {
            uploadUnlocked = true
            paymentStatus = planWaivesOutcomeFee ? 'waived' : 'unpaid'
          } else if (billingMode === 'payg' && canPay && !memberBlocked) {
            uploadUnlocked = true
            paymentStatus = 'waived'
          }
        }

        const initialQuotaStatus: ProjectQuotaStatus = memberBlocked
          ? 'blocked_member_limit'
          : 'normal'
        const initialStage =
          workflowMode === 'consult' ? 'consult' : (this.container.stages[0]?.id ?? null)

        const mergedIntakeData: Record<string, unknown> =
          tpl && sanitizedTpl && starterFileId
            ? {
                ...body.intakeData,
                templateId: tpl.templateId,
                templateTitle: tpl.templateTitle,
                starterTemplateFileId: starterFileId,
                starterTemplateFilename: sanitizedTpl.safeFilename,
                starterTemplatePath: `deliverables/${sanitizedTpl.relativePath}`,
                starterTemplateVersion: sanitizedTpl.safeVersion,
              }
            : preparedFinanceStarter
              ? {
                  period_month: FINANCE_STARTER_DATASET.periodMonth,
                  entity_name: FINANCE_STARTER_DATASET.entityName,
                  ...body.intakeData,
                  starterFileId: preparedFinanceStarter.primaryFileId,
                  starterFilename: preparedFinanceStarter.primaryFilename,
                  starterFilePath: `deliverables/${preparedFinanceStarter.primaryFilename}`,
                }
              : body.intakeData

        const { rows } = await client.query(
          `INSERT INTO projects (
             id, container_id, subject, billing_account_id, title, status, workflow_mode,
             payment_status, upload_unlocked, studio_status, quota_status,
             usage_monthly_pass_tokens, current_stage_id, intake_data,
             mounted_vault_profile_id, last_event_seq, created_at, updated_at
           ) VALUES (
             $1, $2, $3, $4, $5, 'open', $6,
             $7, $8, NULL, $9,
             0, $10, $11::jsonb,
             $12, 0, NOW(), NOW()
           )
           RETURNING *`,
          [
            id,
            this.container.id,
            subject,
            billingAccount.id,
            body.title,
            workflowMode,
            paymentStatus,
            uploadUnlocked,
            initialQuotaStatus,
            initialStage,
            JSON.stringify(mergedIntakeData),
            body.mountedVaultProfileId ?? null,
          ],
        )

        let projectRow = rows[0]!
        let starterFile: SandboxFile | null = null
        let openingEvent: ProjectEvent | null = null

        if (tpl && sanitizedTpl && starterFileId && storedStarter) {
          const fileRes = await client.query(
            `INSERT INTO sandbox_files (
               id, project_id, subject, area, path, filename, mime_type,
               bytes, sha256, version, uploaded_by, storage_rel_path, created_at
             ) VALUES ($1, $2, $3, 'deliverables', $4, $5, 'text/markdown; charset=utf-8', $6, $7, $8, 'agent', $9, NOW())
             RETURNING *`,
            [
              starterFileId,
              id,
              subject,
              sanitizedTpl.relativePath,
              sanitizedTpl.safeFilename,
              storedStarter.bytes,
              storedStarter.sha256,
              sanitizedTpl.safeVersion,
              storedStarter.storageRelPath,
            ],
          )
          starterFile = mapSandboxFile(fileRes.rows[0]!)

          const appended = await this.appendEventTx(
            client,
            id,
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
                starterFilename: sanitizedTpl.safeFilename,
                versionLabel: sanitizedTpl.safeVersion,
              },
            },
          )
          openingEvent = appended.event
          projectRow = { ...projectRow, last_event_seq: openingEvent.seq }
        } else if (preparedFinanceStarter) {
          const seeded = await seedFinanceStarterProjectFiles({
            client,
            projectId: id,
            subject,
            prepared: preparedFinanceStarter,
            appendEvent: (txClient, projId, actor, payload) =>
              this.appendEventTx(txClient, projId, actor, payload),
          })
          starterFile = seeded.primaryFile
          openingEvent = seeded.openingEvent
          projectRow = { ...projectRow, last_event_seq: openingEvent.seq }
        }

        const overlay: ProjectBillingOverlay = {
          billingMode,
          payerType: billingAccount.type,
          payerAccountId: billingAccount.id,
          payerName: billingAccount.name,
          monthlyPassTokensTotal: activeSub ? activeSub.monthlyTokensTotal : null,
          monthlyPassTokensUsed: activeSub ? activeSub.monthlyTokensUsed : 0,
          monthlyPassPlanLabel: activeSub ? activeSub.planLabel : null,
          ...(billingAccount.type === 'organization'
            ? {
                memberMonthlyTokenLimit: activeBilling.memberMonthlyTokenLimit,
                memberMonthlyTokensUsed: memberUsed,
              }
            : {}),
          ...(policy?.overageMode === 'metered_overage' && policy.includedTokensPerProject === 0
            ? { availableBalanceCredits: balanceCredits }
            : {}),
        }
        const project = this.mapProjectRow(projectRow, undefined, overlay)
        await enqueueTelemetryEvent(client, {
          idempotencyKey: `order:created:${project.id}`,
          occurredAt: project.createdAt,
          eventType: 'order.created',
          externalOrderId: project.id,
          customerRef: subject,
          revenueFen: 0,
          creditsDelta: 0,
          status: project.status,
          dimensions: {
            ...this.telemetryBaseDimensions(),
            workflowMode,
          },
        })
        return {
          project,
          starterFile,
          openingEvent,
        }
      })
    } catch (err) {
      if (storedStarter) {
        await this.storage.deleteStoredFile(storedStarter.storageRelPath).catch(() => {})
      }
      if (preparedFinanceStarter) {
        for (const rel of preparedFinanceStarter.storageRelPaths) {
          await this.storage.deleteStoredFile(rel).catch(() => {})
        }
      }
      throw err
    }

    if (createdResult.openingEvent) {
      this.notifyProject(createdResult.project.id, createdResult.openingEvent)
    }
    return createdResult
  }

  async claimProject(projectId: string, rawBody: unknown): Promise<{
    project: Project
    leaseTtlSeconds: number
    leaseExpiresAt: string
  }> {
    const body = ClaimProjectRequestSchema.parse(rawBody)

    return withTransaction(this.pool, async (client) => {
      const { rows } = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const project = this.mapProjectRow(rows[0])
      const now = Date.now()
      if (
        project.claimedBy &&
        project.claimedBy !== body.agentId &&
        project.leaseExpiresAt &&
        Date.parse(project.leaseExpiresAt) > now
      ) {
        throw new HttpError(
          409,
          'already_claimed',
          `Project ${projectId} is currently leased by ${project.claimedBy}`,
        )
      }

      const leaseExpiresAt = new Date(now + body.leaseTtlSeconds * 1000).toISOString()
      const nextStatus: ProjectStatus =
        project.status === 'open' || project.status === 'draft' ? 'claimed' : project.status

      const updated = await client.query(
        `UPDATE projects
         SET claimed_by = $2, lease_expires_at = $3, status = $4, updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [projectId, body.agentId, leaseExpiresAt, nextStatus],
      )
      return {
        project: this.mapProjectRow(updated.rows[0]!),
        leaseTtlSeconds: body.leaseTtlSeconds,
        leaseExpiresAt,
      }
    })
  }

  async heartbeatProject(projectId: string, rawBody: unknown): Promise<{
    projectId: string
    agentId: string
    leaseExpiresAt: string
  }> {
    const body = HeartbeatRequestSchema.parse(rawBody)

    return withTransaction(this.pool, async (client) => {
      const { rows } = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const project = this.mapProjectRow(rows[0])
      if (project.claimedBy && project.claimedBy !== body.agentId) {
        throw new HttpError(409, 'lease_owned_by_other', `Project leased by ${project.claimedBy}`)
      }

      const leaseExpiresAt = new Date(Date.now() + body.leaseTtlSeconds * 1000).toISOString()
      await client.query(
        `UPDATE projects
         SET claimed_by = $2, lease_expires_at = $3, updated_at = NOW()
         WHERE id = $1`,
        [projectId, body.agentId, leaseExpiresAt],
      )
      return { projectId: project.id, agentId: body.agentId, leaseExpiresAt }
    })
  }

  async releaseProject(projectId: string, rawBody: unknown): Promise<{
    project: Project
    releasedBy: string
  }> {
    const body = ReleaseProjectRequestSchema.parse(rawBody)

    const result = await withTransaction(this.pool, async (client) => {
      const { rows } = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const project = this.mapProjectRow(rows[0])
      if (project.claimedBy !== body.agentId) {
        throw new HttpError(
          409,
          'lease_owned_by_other',
          project.claimedBy
            ? `Project leased by ${project.claimedBy}`
            : `Project ${projectId} is not currently claimed by ${body.agentId}`,
        )
      }

      const nextStatus: ProjectStatus = project.status === 'claimed' ? 'open' : project.status
      const updated = await client.query(
        `UPDATE projects
         SET claimed_by = NULL, lease_expires_at = NULL, status = $2, updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [projectId, nextStatus],
      )

      const { event } = await this.appendEventTx(
        client,
        project.id,
        { role: 'agent', id: body.agentId },
        {
          kind: 'milestone',
          stageId: project.currentStageId ?? 'handoff',
          label: 'Agent lease released',
          status: 'in_progress',
          summary: body.reason?.trim() || `Lease released by ${body.agentId} for handoff.`,
        },
      )

      return {
        project: this.mapProjectRow(updated.rows[0]!),
        releasedBy: body.agentId,
        event,
      }
    })

    this.notifyProject(projectId, result.event)
    return {
      project: result.project,
      releasedBy: result.releasedBy,
    }
  }

  // ---- Usage Quota, 3-Layer Waterfall, Metered Overage & Auto-Unblock ------------------------------------

  private async markProjectBlockedInsufficientCredits(projectId: string): Promise<void> {
    const policy = this.getUsageQuotaPolicy()
    if (!policy || policy.overageMode !== 'metered_overage') return

    const updated = await withTransaction(this.pool, async (client) => {
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      const row = projRes.rows[0]
      if (!row) return null
      const billingCtx = await this.resolveProjectBillingContextTx(client, row, {
        lockSubscription: true,
      })
      const acc = await this.ensureCreditAccountTx(client, billingCtx.walletSubject)
      const nowIso = new Date().toISOString()
      const evaluated = evaluateUsageQuotaState({
        policy,
        billingMode: this.getBillingMode(),
        payerType: billingCtx.account.type,
        payerAccountId: billingCtx.account.id,
        payerName: billingCtx.account.name,
        inputTokens: Number(row.usage_input_tokens ?? 0),
        cacheReadTokens: Number(row.usage_cache_read_tokens ?? 0),
        outputTokens: Number(row.usage_output_tokens ?? 0),
        billableTokens: Number(row.usage_billable_tokens ?? 0),
        turnCount: Number(row.usage_turn_count ?? 0),
        bonusTokens: Number(row.bonus_tokens ?? 0),
        monthlyTokensCharged: Number(row.usage_monthly_pass_tokens ?? 0),
        monthlyPassTokensTotal: billingCtx.subscription?.monthlyTokensTotal ?? null,
        monthlyPassTokensUsed: billingCtx.subscription?.monthlyTokensUsed ?? 0,
        monthlyPassPlanLabel: billingCtx.subscription?.planLabel ?? null,
        ...(billingCtx.account.type === 'organization'
          ? {
              memberMonthlyTokenLimit: billingCtx.memberMonthlyTokenLimit,
              memberMonthlyTokensUsed: billingCtx.memberMonthlyTokensUsed,
            }
          : {}),
        overageUnitsBilled: Number(row.overage_units_billed ?? 0),
        overageCreditsCharged: Number(row.overage_credits_charged ?? 0),
        availableBalanceCredits: acc.balanceCredits,
        persistedQuotaStatus: (row.quota_status || 'normal') as ProjectQuotaStatus,
        warnedAt: toIsoOrNull(row.usage_warned_at),
        overageStartedAt: toIsoOrNull(row.usage_overage_started_at),
        blockedAt: toIsoOrNull(row.usage_blocked_at),
        updatedAt: nowIso,
        subagentRunsCount: Number(row.usage_subagent_runs_count ?? 0),
        trafficBytesIn: Number(row.traffic_bytes_in ?? 0),
        trafficBytesOut: Number(row.traffic_bytes_out ?? 0),
      })
      if (evaluated.quotaStatus !== 'blocked_insufficient_credits') return null

      const prevBlocked = isProjectQuotaBlocked((row.quota_status || 'normal') as ProjectQuotaStatus)
      await client.query(
        `UPDATE projects
         SET quota_status = 'blocked_insufficient_credits',
             usage_blocked_at = COALESCE(usage_blocked_at, $2),
             usage_updated_at = $2,
             updated_at = NOW()
         WHERE id = $1`,
        [projectId, nowIso],
      )

      let evt: ProjectEvent | null = null
      if (!prevBlocked) {
        const emitted = await this.appendEventTx(
          client,
          projectId,
          { role: 'system', id: 'usage-quota' },
          {
            kind: 'milestone',
            stageId: 'quota.blocked_insufficient_credits',
            label: '余额不足已暂停自动处理',
            status: 'blocked',
            summary: evaluated.blockReason ?? '账户余额不足以继续按量计费，充值或开通月卡后将自动恢复。',
            lane: 'system',
          },
        )
        evt = emitted.event
      }

      const finalRow = await client.query(`SELECT * FROM projects WHERE id = $1`, [projectId])
      const overlay = this.buildBillingOverlayFromContext(billingCtx, {
        availableBalanceCredits: acc.balanceCredits,
      })
      const finalProject = this.mapProjectRow(finalRow.rows[0]!, acc.balanceCredits, overlay)
      return { usageSummary: finalProject.usageSummary!, event: evt }
    })

    if (updated) {
      if (updated.event) this.notifyProject(projectId, updated.event)
      this.notifyUsageStatus(projectId, updated.usageSummary)
    }
  }

  private async markProjectBlockedMemberLimit(projectId: string): Promise<void> {
    const policy = this.getUsageQuotaPolicy()

    const updated = await withTransaction(this.pool, async (client) => {
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      const row = projRes.rows[0]
      if (!row) return null
      const billingCtx = await this.resolveProjectBillingContextTx(client, row, {
        lockSubscription: false,
      })
      if (
        billingCtx.account.type !== 'organization' ||
        billingCtx.memberMonthlyTokenLimit === null ||
        billingCtx.memberMonthlyTokensUsed < billingCtx.memberMonthlyTokenLimit
      ) {
        return null
      }

      const nowIso = new Date().toISOString()
      const prevBlocked = isProjectQuotaBlocked((row.quota_status || 'normal') as ProjectQuotaStatus)
      await client.query(
        `UPDATE projects
         SET quota_status = 'blocked_member_limit',
             usage_blocked_at = COALESCE(usage_blocked_at, $2),
             usage_updated_at = $2,
             updated_at = NOW()
         WHERE id = $1`,
        [projectId, nowIso],
      )

      const evaluated = evaluateUsageQuotaState({
        policy,
        billingMode: this.getBillingMode(),
        payerType: billingCtx.account.type,
        payerAccountId: billingCtx.account.id,
        payerName: billingCtx.account.name,
        inputTokens: Number(row.usage_input_tokens ?? 0),
        cacheReadTokens: Number(row.usage_cache_read_tokens ?? 0),
        outputTokens: Number(row.usage_output_tokens ?? 0),
        billableTokens: Number(row.usage_billable_tokens ?? 0),
        turnCount: Number(row.usage_turn_count ?? 0),
        bonusTokens: Number(row.bonus_tokens ?? 0),
        monthlyTokensCharged: Number(row.usage_monthly_pass_tokens ?? 0),
        monthlyPassTokensTotal: billingCtx.subscription?.monthlyTokensTotal ?? null,
        monthlyPassTokensUsed: billingCtx.subscription?.monthlyTokensUsed ?? 0,
        monthlyPassPlanLabel: billingCtx.subscription?.planLabel ?? null,
        memberMonthlyTokenLimit: billingCtx.memberMonthlyTokenLimit,
        memberMonthlyTokensUsed: billingCtx.memberMonthlyTokensUsed,
        overageUnitsBilled: Number(row.overage_units_billed ?? 0),
        overageCreditsCharged: Number(row.overage_credits_charged ?? 0),
        persistedQuotaStatus: 'blocked_member_limit',
        warnedAt: toIsoOrNull(row.usage_warned_at),
        overageStartedAt: toIsoOrNull(row.usage_overage_started_at),
        blockedAt: toIsoOrNull(row.usage_blocked_at) ?? nowIso,
        updatedAt: nowIso,
        subagentRunsCount: Number(row.usage_subagent_runs_count ?? 0),
        trafficBytesIn: Number(row.traffic_bytes_in ?? 0),
        trafficBytesOut: Number(row.traffic_bytes_out ?? 0),
      })

      let evt: ProjectEvent | null = null
      if (!prevBlocked) {
        const emitted = await this.appendEventTx(
          client,
          projectId,
          { role: 'system', id: 'usage-quota' },
          {
            kind: 'milestone',
            stageId: 'quota.blocked_member_limit',
            label: '个人月度限额已达上限',
            status: 'blocked',
            summary: evaluated.blockReason ?? '个人月度额度已达企业管理员设置的上限，已暂停自动处理。',
            lane: 'system',
          },
        )
        evt = emitted.event
      }

      return { usageSummary: evaluated, event: evt }
    })

    if (updated) {
      if (updated.event) this.notifyProject(projectId, updated.event)
      this.notifyUsageStatus(projectId, updated.usageSummary)
    }
  }

  private async assertProjectQuotaAllowsExecutionTx(
    client: PoolClient,
    projRow: Record<string, unknown>,
    subject: string,
  ): Promise<{
    flatRevisionFeeWaived: boolean
    unblockedEvents: ProjectEvent[]
    updatedUsageSummary: ProjectUsageSummary | null
  }> {
    const policy = this.getUsageQuotaPolicy()
    const billingMode = this.getBillingMode()
    const projectId = String(projRow.id)
    const prevQuotaStatus = (projRow.quota_status || 'normal') as ProjectQuotaStatus
    const billableTokens = Number(projRow.usage_billable_tokens ?? 0)
    const bonusTokens = Number(projRow.bonus_tokens ?? 0)
    const monthlyTokensCharged = Number(projRow.usage_monthly_pass_tokens ?? 0)
    const prevCreditsCharged = Number(projRow.overage_credits_charged ?? 0)
    const prevUnitsBilled = Number(projRow.overage_units_billed ?? 0)

    // Strict lock order: caller holds `projects FOR UPDATE` FIRST -> lock `billing_subscriptions` SECOND -> `credit_accounts` THIRD
    const billingCtx = await this.resolveProjectBillingContextTx(client, projRow, {
      lockSubscription: true,
    })

    const monthlyPassRemaining = billingCtx.subscription
      ? Math.max(
          0,
          billingCtx.subscription.monthlyTokensTotal - billingCtx.subscription.monthlyTokensUsed,
        )
      : 0

    // 1. Hard Cap check (highest precedence)
    if (policy) {
      const effectiveIncluded = policy.includedTokensPerProject + bonusTokens
      const hardCapTokens =
        policy.overageMode === 'hard_stop'
          ? effectiveIncluded
          : policy.hardCapTokensPerProject !== undefined
            ? policy.hardCapTokensPerProject + bonusTokens
            : null

      if (
        prevQuotaStatus === 'blocked_hard_cap' ||
        (hardCapTokens !== null && billableTokens >= hardCapTokens)
      ) {
        const evaluated = evaluateUsageQuotaState({
          policy,
          billingMode,
          payerType: billingCtx.account.type,
          payerAccountId: billingCtx.account.id,
          payerName: billingCtx.account.name,
          inputTokens: Number(projRow.usage_input_tokens ?? 0),
          cacheReadTokens: Number(projRow.usage_cache_read_tokens ?? 0),
          outputTokens: Number(projRow.usage_output_tokens ?? 0),
          billableTokens,
          turnCount: Number(projRow.usage_turn_count ?? 0),
          bonusTokens,
          monthlyTokensCharged,
          monthlyPassTokensTotal: billingCtx.subscription?.monthlyTokensTotal ?? null,
          monthlyPassTokensUsed: billingCtx.subscription?.monthlyTokensUsed ?? 0,
          monthlyPassPlanLabel: billingCtx.subscription?.planLabel ?? null,
          ...(billingCtx.account.type === 'organization'
            ? {
                memberMonthlyTokenLimit: billingCtx.memberMonthlyTokenLimit,
                memberMonthlyTokensUsed: billingCtx.memberMonthlyTokensUsed,
              }
            : {}),
          overageUnitsBilled: prevUnitsBilled,
          overageCreditsCharged: prevCreditsCharged,
          persistedQuotaStatus: 'blocked_hard_cap',
          warnedAt: toIsoOrNull(projRow.usage_warned_at),
          overageStartedAt: toIsoOrNull(projRow.usage_overage_started_at),
          blockedAt: toIsoOrNull(projRow.usage_blocked_at),
          updatedAt: toIsoOrNull(projRow.usage_updated_at),
          subagentRunsCount: Number(projRow.usage_subagent_runs_count ?? 0),
          trafficBytesIn: Number(projRow.traffic_bytes_in ?? 0),
          trafficBytesOut: Number(projRow.traffic_bytes_out ?? 0),
        })
        throw new HttpError(
          403,
          'project_quota_hard_cap',
          evaluated.blockReason ?? '本项目已达到用量上限，已暂停自动处理。',
          {
            quotaStatus: 'blocked_hard_cap',
            billableTokens,
            hardCapTokens: evaluated.hardCapTokens,
            effectiveIncludedTokens: evaluated.effectiveIncludedTokens,
          },
        )
      }
    }

    // 2. Organization Member Cap check (blocks ONLY this member, never colleagues)
    if (billingCtx.account.type === 'organization') {
      if (billingCtx.memberStatus === 'disabled') {
        throw new HttpError(
          403,
          'member_disabled',
          '您在当前企业统一账户中的成员权限已被停用，请联系企业管理员。',
          { billingAccountId: billingCtx.account.id },
        )
      }
      if (
        billingCtx.memberMonthlyTokenLimit !== null &&
        billingCtx.memberMonthlyTokensUsed >= billingCtx.memberMonthlyTokenLimit
      ) {
        throw new HttpError(
          403,
          'member_monthly_limit_reached',
          '您本月的个人可用额度已达企业管理员设置的上限，已暂停自动处理（不影响团队其他成员）。历史与成稿下载不受影响。',
          {
            quotaStatus: 'blocked_member_limit',
            billingAccountId: billingCtx.account.id,
            memberMonthlyTokenLimit: billingCtx.memberMonthlyTokenLimit,
            memberMonthlyTokensUsed: billingCtx.memberMonthlyTokensUsed,
            syncMemberBlocked: prevQuotaStatus !== 'blocked_member_limit',
          },
        )
      }
    }

    const unblockedEvents: ProjectEvent[] = []
    let updatedUsageSummary: ProjectUsageSummary | null = null

    // If previously blocked by member limit and limit is now lifted/reset, clear block inline
    if (prevQuotaStatus === 'blocked_member_limit') {
      const nowIso = new Date().toISOString()
      const nextStatus: ProjectQuotaStatus = monthlyPassRemaining > 0 ? 'normal' : 'normal'
      await client.query(
        `UPDATE projects
         SET quota_status = $2, usage_blocked_at = NULL, usage_updated_at = $3, updated_at = NOW()
         WHERE id = $1`,
        [projectId, nextStatus, nowIso],
      )
      const { event } = await this.appendEventTx(
        client,
        projectId,
        { role: 'system', id: 'usage-quota' },
        {
          kind: 'milestone',
          stageId: 'quota.unblocked',
          label: '个人月度限额已恢复',
          status: 'completed',
          summary: '成员月度额度已充足，项目自动处理已恢复。',
          lane: 'system',
        },
      )
      unblockedEvents.push(event)
    }

    if (!policy) {
      return {
        flatRevisionFeeWaived: Boolean(billingMode === 'payg' || monthlyPassRemaining > 0),
        unblockedEvents,
        updatedUsageSummary,
      }
    }

    // 3. Layer 1 Active Monthly Pass Pool -> waives wallet balance requirement!
    if (monthlyPassRemaining > 0) {
      if (prevQuotaStatus === 'blocked_insufficient_credits') {
        const nowIso = new Date().toISOString()
        await client.query(
          `UPDATE projects
           SET quota_status = 'normal', usage_blocked_at = NULL, usage_updated_at = $2, updated_at = NOW()
           WHERE id = $1`,
          [projectId, nowIso],
        )
        const { event } = await this.appendEventTx(
          client,
          projectId,
          { role: 'system', id: 'usage-quota' },
          {
            kind: 'milestone',
            stageId: 'quota.unblocked',
            label: '月卡额度生效，项目自动处理已恢复',
            status: 'completed',
            summary: '账户月卡额度已激活，工作室将继续为您处理。',
            lane: 'system',
          },
        )
        unblockedEvents.push(event)
        updatedUsageSummary = evaluateUsageQuotaState({
          policy,
          billingMode,
          payerType: billingCtx.account.type,
          payerAccountId: billingCtx.account.id,
          payerName: billingCtx.account.name,
          inputTokens: Number(projRow.usage_input_tokens ?? 0),
          cacheReadTokens: Number(projRow.usage_cache_read_tokens ?? 0),
          outputTokens: Number(projRow.usage_output_tokens ?? 0),
          billableTokens,
          turnCount: Number(projRow.usage_turn_count ?? 0),
          bonusTokens,
          monthlyTokensCharged,
          monthlyPassTokensTotal: billingCtx.subscription?.monthlyTokensTotal ?? null,
          monthlyPassTokensUsed: billingCtx.subscription?.monthlyTokensUsed ?? 0,
          monthlyPassPlanLabel: billingCtx.subscription?.planLabel ?? null,
          ...(billingCtx.account.type === 'organization'
            ? {
                memberMonthlyTokenLimit: billingCtx.memberMonthlyTokenLimit,
                memberMonthlyTokensUsed: billingCtx.memberMonthlyTokensUsed,
              }
            : {}),
          overageUnitsBilled: prevUnitsBilled,
          overageCreditsCharged: prevCreditsCharged,
          persistedQuotaStatus: 'normal',
          warnedAt: toIsoOrNull(projRow.usage_warned_at),
          overageStartedAt: toIsoOrNull(projRow.usage_overage_started_at),
          blockedAt: null,
          updatedAt: nowIso,
          subagentRunsCount: Number(projRow.usage_subagent_runs_count ?? 0),
          trafficBytesIn: Number(projRow.traffic_bytes_in ?? 0),
          trafficBytesOut: Number(projRow.traffic_bytes_out ?? 0),
        })
      }
      return {
        flatRevisionFeeWaived: true,
        unblockedEvents,
        updatedUsageSummary,
      }
    }

    // 4. Layer 2 & Layer 3 Metered Overage / Pure PAYG check against unified payer wallet
    const effectiveIncluded = policy.includedTokensPerProject + bonusTokens
    const nonPassBillable = Math.max(0, billableTokens - monthlyTokensCharged)

    if (
      policy.overageMode === 'metered_overage' &&
      (prevQuotaStatus === 'blocked_insufficient_credits' ||
        prevQuotaStatus === 'metered_overage' ||
        nonPassBillable >= effectiveIncluded)
    ) {
      // Lock Order #3: credit_accounts FOR UPDATE (strictly AFTER projects & billing_subscriptions)
      const acc = await this.ensureCreditAccountTx(client, billingCtx.walletSubject)
      const overageTokens = Math.max(0, nonPassBillable - effectiveIncluded)
      const targetUnits =
        overageTokens > 0 ? Math.ceil(overageTokens / policy.overageUnitTokens) : 0
      const totalDueCredits = targetUnits * policy.overageCreditsPerUnit
      const unpaidBefore = Math.max(0, totalDueCredits - prevCreditsCharged)
      const minCredits = policy.minCreditsToContinue ?? policy.overageCreditsPerUnit

      if (prevQuotaStatus === 'blocked_insufficient_credits') {
        if (acc.balanceCredits >= unpaidBefore + minCredits) {
          let nextCreditsCharged = prevCreditsCharged
          let nextUnitsBilled = prevUnitsBilled
          let remainingBalance = acc.balanceCredits
          if (unpaidBefore > 0) {
            const charged = await this.chargeCreditsTx(client, {
              subject: billingCtx.walletSubject,
              projectId,
              amountCredits: unpaidBefore,
              reason: `Inline settle overage arrears (${projectId})`,
              idempotencyKey: `inline-settle:${projectId}:${prevCreditsCharged + unpaidBefore}`,
              metadata: {
                overageTokens,
                targetUnits,
                totalDueCredits,
                billingAccountId: billingCtx.account.id,
                actorSubject: subject,
              },
            })
            remainingBalance = charged.account.balanceCredits
            nextCreditsCharged = prevCreditsCharged + unpaidBefore
            nextUnitsBilled = Math.floor(nextCreditsCharged / policy.overageCreditsPerUnit)
            if (billingCtx.account.type === 'organization') {
              await client.query(
                `INSERT INTO billing_member_period_usage (
                   billing_account_id, subject, period_key, billable_tokens, overage_credits_charged, updated_at
                 ) VALUES ($1, $2, $3, 0, $4, NOW())
                 ON CONFLICT (billing_account_id, subject, period_key)
                 DO UPDATE SET
                   overage_credits_charged = billing_member_period_usage.overage_credits_charged + EXCLUDED.overage_credits_charged,
                   updated_at = NOW()`,
                [billingCtx.account.id, subject, billingCtx.periodKey, unpaidBefore],
              )
            }
          }

          const nowIso = new Date().toISOString()
          const nextStatus: ProjectQuotaStatus = billableTokens > 0 ? 'metered_overage' : 'normal'
          await client.query(
            `UPDATE projects
             SET quota_status = $2,
                 overage_credits_charged = $3,
                 overage_units_billed = $4,
                 usage_overage_started_at = COALESCE(usage_overage_started_at, $5),
                 usage_blocked_at = NULL,
                 usage_updated_at = $5,
                 updated_at = NOW()
             WHERE id = $1`,
            [projectId, nextStatus, nextCreditsCharged, nextUnitsBilled, nowIso],
          )

          const { event } = await this.appendEventTx(
            client,
            projectId,
            { role: 'system', id: 'usage-quota' },
            {
              kind: 'milestone',
              stageId: 'quota.unblocked',
              label: '已恢复按量处理',
              status: 'completed',
              summary:
                unpaidBefore > 0
                  ? `已结清待结算超额费用（${unpaidBefore} 积分），项目自动处理已恢复。`
                  : '账户余额已满足续费条件，项目自动处理已恢复。',
              lane: 'system',
            },
          )
          unblockedEvents.push(event)

          updatedUsageSummary = evaluateUsageQuotaState({
            policy,
            billingMode,
            payerType: billingCtx.account.type,
            payerAccountId: billingCtx.account.id,
            payerName: billingCtx.account.name,
            inputTokens: Number(projRow.usage_input_tokens ?? 0),
            cacheReadTokens: Number(projRow.usage_cache_read_tokens ?? 0),
            outputTokens: Number(projRow.usage_output_tokens ?? 0),
            billableTokens,
            turnCount: Number(projRow.usage_turn_count ?? 0),
            bonusTokens,
            monthlyTokensCharged,
            monthlyPassTokensTotal: billingCtx.subscription?.monthlyTokensTotal ?? null,
            monthlyPassTokensUsed: billingCtx.subscription?.monthlyTokensUsed ?? 0,
            monthlyPassPlanLabel: billingCtx.subscription?.planLabel ?? null,
            ...(billingCtx.account.type === 'organization'
              ? {
                  memberMonthlyTokenLimit: billingCtx.memberMonthlyTokenLimit,
                  memberMonthlyTokensUsed: billingCtx.memberMonthlyTokensUsed,
                }
              : {}),
            overageUnitsBilled: nextUnitsBilled,
            overageCreditsCharged: nextCreditsCharged,
            availableBalanceCredits: remainingBalance,
            persistedQuotaStatus: nextStatus,
            warnedAt: toIsoOrNull(projRow.usage_warned_at),
            overageStartedAt: toIsoOrNull(projRow.usage_overage_started_at) ?? nowIso,
            blockedAt: null,
            updatedAt: nowIso,
            subagentRunsCount: Number(projRow.usage_subagent_runs_count ?? 0),
            trafficBytesIn: Number(projRow.traffic_bytes_in ?? 0),
            trafficBytesOut: Number(projRow.traffic_bytes_out ?? 0),
          })
          return {
            flatRevisionFeeWaived: updatedUsageSummary.flatRevisionFeeWaived,
            unblockedEvents,
            updatedUsageSummary,
          }
        }

        throw new HttpError(
          402,
          'insufficient_credits_for_overage',
          '当前账户余额不足，已暂停自动处理。请充值或开通月卡后继续。',
          {
            quotaStatus: 'blocked_insufficient_credits',
            requiredCredits: unpaidBefore + minCredits,
            unpaidOverageCredits: unpaidBefore,
            minCreditsToContinue: minCredits,
            availableCredits: acc.balanceCredits,
            billingAccountId: billingCtx.account.id,
          },
        )
      }

      // Cross-project wallet drain or zero-balance PAYG check
      if (unpaidBefore > 0 || acc.balanceCredits < minCredits) {
        throw new HttpError(
          402,
          'insufficient_credits_for_overage',
          '当前账户余额不足以继续按量计费，已暂停自动处理。请充值或开通月卡后继续。',
          {
            quotaStatus: 'blocked_insufficient_credits',
            requiredCredits: unpaidBefore + minCredits,
            unpaidOverageCredits: unpaidBefore,
            minCreditsToContinue: minCredits,
            availableCredits: acc.balanceCredits,
            billingAccountId: billingCtx.account.id,
            syncBlocked: true,
          },
        )
      }

      return {
        flatRevisionFeeWaived: Boolean(
          billingMode === 'payg' || policy.waiveFlatRevisionFeeInOverage,
        ),
        unblockedEvents,
        updatedUsageSummary,
      }
    }

    return {
      flatRevisionFeeWaived: billingMode === 'payg',
      unblockedEvents,
      updatedUsageSummary,
    }
  }

  async reportProjectUsage(
    projectId: string,
    agentIdHeader: string | undefined,
    rawBody: unknown,
  ): Promise<{
    project: Project
    usageSummary: ProjectUsageSummary
    deduplicated: boolean
    appliedSteps: number
    deltaBillableTokens: number
    chargedCredits: number
    ledgerEntry: CreditLedgerEntry | null
    emittedEvents: ProjectEvent[]
  }> {
    const body = ReportProjectUsageRequestSchema.parse(rawBody)
    const policy = this.getUsageQuotaPolicy()
    const billingMode = this.getBillingMode()

    const result = await withTransaction(this.pool, async (client) => {
      // Lock Order #1: projects FOR UPDATE
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!projRes.rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const projRow = projRes.rows[0]
      const subject = String(projRow.subject)
      const agentId = agentIdHeader ?? (projRow.claimed_by ? String(projRow.claimed_by) : 'agent')

      // Lock Order #2: billing_subscriptions FOR UPDATE (via resolveProjectBillingContextTx)
      const billingCtx = await this.resolveProjectBillingContextTx(client, projRow, {
        lockSubscription: true,
      })

      // Idempotency check on (project_id, idempotency_key)
      const dupRes = await client.query(
        `SELECT * FROM project_usage_reports WHERE project_id = $1 AND idempotency_key = $2`,
        [projectId, body.idempotencyKey],
      )
      if (dupRes.rows[0]) {
        const rep = dupRes.rows[0]
        let existingLedger: CreditLedgerEntry | null = null
        if (rep.ledger_entry_id) {
          const ledRes = await client.query(`SELECT * FROM credit_ledger WHERE id = $1`, [
            rep.ledger_entry_id,
          ])
          if (ledRes.rows[0]) existingLedger = mapCreditLedgerEntry(ledRes.rows[0])
        }
        let availBalance: number | undefined
        if (policy?.overageMode === 'metered_overage') {
          const acc = await this.ensureCreditAccountTx(client, billingCtx.walletSubject)
          availBalance = acc.balanceCredits
        }
        const overlay = this.buildBillingOverlayFromContext(billingCtx, {
          availableBalanceCredits: availBalance,
        })
        const existingProject = this.mapProjectRow(projRow, availBalance, overlay)
        const existingSummary =
          existingProject.usageSummary ??
          evaluateUsageQuotaState({
            policy,
            billingMode,
            payerType: billingCtx.account.type,
            payerAccountId: billingCtx.account.id,
            payerName: billingCtx.account.name,
            inputTokens: Number(projRow.usage_input_tokens ?? 0),
            cacheReadTokens: Number(projRow.usage_cache_read_tokens ?? 0),
            outputTokens: Number(projRow.usage_output_tokens ?? 0),
            billableTokens: Number(projRow.usage_billable_tokens ?? 0),
            turnCount: Number(projRow.usage_turn_count ?? 0),
            bonusTokens: Number(projRow.bonus_tokens ?? 0),
            monthlyTokensCharged: Number(projRow.usage_monthly_pass_tokens ?? 0),
            monthlyPassTokensTotal: billingCtx.subscription?.monthlyTokensTotal ?? null,
            monthlyPassTokensUsed: billingCtx.subscription?.monthlyTokensUsed ?? 0,
            monthlyPassPlanLabel: billingCtx.subscription?.planLabel ?? null,
            ...(billingCtx.account.type === 'organization'
              ? {
                  memberMonthlyTokenLimit: billingCtx.memberMonthlyTokenLimit,
                  memberMonthlyTokensUsed: billingCtx.memberMonthlyTokensUsed,
                }
              : {}),
            overageUnitsBilled: Number(projRow.overage_units_billed ?? 0),
            overageCreditsCharged: Number(projRow.overage_credits_charged ?? 0),
            availableBalanceCredits: availBalance,
            persistedQuotaStatus: (projRow.quota_status || 'normal') as ProjectQuotaStatus,
            subagentRunsCount: Number(projRow.usage_subagent_runs_count ?? 0),
            trafficBytesIn: Number(projRow.traffic_bytes_in ?? 0),
            trafficBytesOut: Number(projRow.traffic_bytes_out ?? 0),
          })
        return {
          project: existingProject,
          usageSummary: existingSummary,
          deduplicated: true,
          appliedSteps: Number(rep.applied_steps ?? 0),
          deltaBillableTokens: Number(rep.billable_tokens ?? 0),
          chargedCredits: Number(rep.charged_credits ?? 0),
          ledgerEntry: existingLedger,
          emittedEvents: [] as ProjectEvent[],
        }
      }

      // Compute step deltas with atomic conversation watermark filtering
      let deltaInput = 0
      let deltaCacheRead = 0
      let deltaOutput = 0
      let appliedSteps = 0
      let stepFrom: number | null = null
      let stepTo: number | null = null
      let effectiveModel = body.model ?? null
      let newSubagentRuns = 0
      let reportConversationId: string | null = body.conversationId ?? null
      const computedByModel: Record<string, ModelUsageBreakdown> = {}

      const addStepToByModel = (modelName: string | null | undefined, s: UsageReportStep) => {
        if (!modelName) return
        const stepBillable = computeBillableTokens(
          { inputTokens: s.inputTokens, cacheReadTokens: s.cacheReadTokens, outputTokens: s.outputTokens },
          policy
            ? {
                cacheReadWeightBps: policy.cacheReadWeightBps,
                outputWeightBps: policy.outputWeightBps,
              }
            : undefined,
        )
        const existing = computedByModel[modelName] ?? {
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          billableTokens: 0,
          stepCount: 0,
        }
        existing.inputTokens += s.inputTokens
        existing.cacheReadTokens += s.cacheReadTokens
        existing.outputTokens += s.outputTokens
        existing.billableTokens = (existing.billableTokens ?? 0) + stepBillable
        existing.stepCount = (existing.stepCount ?? 0) + 1
        computedByModel[modelName] = existing
      }

      if (body.conversationSteps && body.conversationSteps.length > 0) {
        const convMap = new Map<
          string,
          {
            conversationId: string
            parentConversationId?: string
            role?: string
            typeName?: string
            model?: string
            isSubagent?: boolean
            stepsByIndex: Map<number, UsageReportStep>
          }
        >()
        for (const conv of body.conversationSteps) {
          let entry = convMap.get(conv.conversationId)
          if (!entry) {
            entry = {
              conversationId: conv.conversationId,
              parentConversationId: conv.parentConversationId,
              role: conv.role,
              typeName: conv.typeName,
              model: conv.model,
              isSubagent: conv.isSubagent,
              stepsByIndex: new Map<number, UsageReportStep>(),
            }
            convMap.set(conv.conversationId, entry)
          } else {
            entry.parentConversationId ??= conv.parentConversationId
            entry.role ??= conv.role
            entry.typeName ??= conv.typeName
            entry.model ??= conv.model
            if (conv.isSubagent !== undefined) {
              entry.isSubagent = Boolean(entry.isSubagent || conv.isSubagent)
            }
          }
          for (const s of conv.steps) {
            entry.stepsByIndex.set(s.stepIndex, s)
          }
        }

        // Deterministic sort by conversationId BEFORE locking project_usage_conversations FOR UPDATE
        const sortedConvs = [...convMap.values()].sort((a, b) =>
          a.conversationId.localeCompare(b.conversationId),
        )
        if (!reportConversationId && sortedConvs[0]) {
          reportConversationId = sortedConvs[0].conversationId
        }

        for (const conv of sortedConvs) {
          const isSubagent = conv.isSubagent ?? Boolean(conv.parentConversationId)
          const insertRes = await client.query(
            `INSERT INTO project_usage_conversations (
               project_id, conversation_id, lane, last_step_index,
               is_subagent, parent_conversation_id, role, type_name, updated_at
             ) VALUES ($1, $2, $3, -1, $4, $5, $6, $7, NOW())
             ON CONFLICT (project_id, conversation_id) DO NOTHING
             RETURNING conversation_id`,
            [
              projectId,
              conv.conversationId,
              body.lane ?? null,
              isSubagent,
              conv.parentConversationId ?? null,
              conv.role ?? null,
              conv.typeName ?? null,
            ],
          )
          if (insertRes.rows.length > 0 && isSubagent) {
            newSubagentRuns += 1
          }

          const convRes = await client.query(
            `SELECT last_step_index FROM project_usage_conversations
             WHERE project_id = $1 AND conversation_id = $2
             FOR UPDATE`,
            [projectId, conv.conversationId],
          )
          const watermark = Number(convRes.rows[0]?.last_step_index ?? -1)
          const sortedSteps = [...conv.stepsByIndex.values()].sort(
            (a, b) => a.stepIndex - b.stepIndex,
          )
          const freshSteps = sortedSteps.filter((s) => s.stepIndex > watermark)

          for (const s of freshSteps) {
            deltaInput += s.inputTokens
            deltaCacheRead += s.cacheReadTokens
            deltaOutput += s.outputTokens
            appliedSteps += 1
            const stepModel = s.model ?? conv.model ?? body.model ?? null
            if (stepModel) effectiveModel = stepModel
            addStepToByModel(stepModel, s)
          }

          if (freshSteps.length > 0) {
            const convFirst = freshSteps[0]!.stepIndex
            const convLast = freshSteps[freshSteps.length - 1]!.stepIndex
            if (stepFrom === null || convFirst < stepFrom) stepFrom = convFirst
            if (stepTo === null || convLast > stepTo) stepTo = convLast

            await client.query(
              `UPDATE project_usage_conversations
               SET last_step_index = $3,
                   lane = COALESCE($4, lane),
                   is_subagent = project_usage_conversations.is_subagent OR $5,
                   parent_conversation_id = COALESCE($6, project_usage_conversations.parent_conversation_id),
                   role = COALESCE($7, project_usage_conversations.role),
                   type_name = COALESCE($8, project_usage_conversations.type_name),
                   updated_at = NOW()
               WHERE project_id = $1 AND conversation_id = $2`,
              [
                projectId,
                conv.conversationId,
                convLast,
                body.lane ?? null,
                isSubagent,
                conv.parentConversationId ?? null,
                conv.role ?? null,
                conv.typeName ?? null,
              ],
            )
          }
        }
      } else if (body.steps && body.steps.length > 0) {
        const dedupedByStep = new Map<number, UsageReportStep>()
        for (const s of body.steps) {
          dedupedByStep.set(s.stepIndex, s)
        }
        const sortedSteps = [...dedupedByStep.values()].sort((a, b) => a.stepIndex - b.stepIndex)

        let watermark = -1
        if (body.conversationId) {
          await client.query(
            `INSERT INTO project_usage_conversations (
               project_id, conversation_id, lane, last_step_index, updated_at
             ) VALUES ($1, $2, $3, -1, NOW())
             ON CONFLICT (project_id, conversation_id) DO NOTHING`,
            [projectId, body.conversationId, body.lane ?? null],
          )
          const convRes = await client.query(
            `SELECT last_step_index FROM project_usage_conversations
             WHERE project_id = $1 AND conversation_id = $2
             FOR UPDATE`,
            [projectId, body.conversationId],
          )
          watermark = Number(convRes.rows[0]?.last_step_index ?? -1)
        }

        const freshSteps = sortedSteps.filter((s) => s.stepIndex > watermark)
        for (const s of freshSteps) {
          deltaInput += s.inputTokens
          deltaCacheRead += s.cacheReadTokens
          deltaOutput += s.outputTokens
          appliedSteps += 1
          if (s.model) effectiveModel = s.model
          addStepToByModel(s.model ?? body.model ?? null, s)
        }
        if (freshSteps.length > 0) {
          stepFrom = freshSteps[0]!.stepIndex
          stepTo = freshSteps[freshSteps.length - 1]!.stepIndex
          if (body.conversationId) {
            await client.query(
              `UPDATE project_usage_conversations
               SET last_step_index = $3, lane = COALESCE($4, lane), updated_at = NOW()
               WHERE project_id = $1 AND conversation_id = $2`,
              [projectId, body.conversationId, stepTo, body.lane ?? null],
            )
          }
        }
        if (body.subagentRunsCount && appliedSteps > 0) {
          newSubagentRuns = body.subagentRunsCount
        }
      } else {
        deltaInput = body.inputTokens ?? 0
        deltaCacheRead = body.cacheReadTokens ?? 0
        deltaOutput = body.outputTokens ?? 0
        newSubagentRuns = body.subagentRunsCount ?? 0
      }

      const hasStepArray =
        (body.conversationSteps !== undefined &&
          body.conversationSteps.some((c) => c.steps.length > 0)) ||
        (body.steps !== undefined && body.steps.length > 0)
      const effectiveTurnCount = hasStepArray && appliedSteps === 0 ? 0 : body.turnCount

      const deltaBillableTokens = computeBillableTokens(
        { inputTokens: deltaInput, cacheReadTokens: deltaCacheRead, outputTokens: deltaOutput },
        policy
          ? {
              cacheReadWeightBps: policy.cacheReadWeightBps,
              outputWeightBps: policy.outputWeightBps,
            }
          : undefined,
      )

      const effectiveByModel: Record<string, ModelUsageBreakdown> =
        Object.keys(computedByModel).length > 0
          ? computedByModel
          : hasStepArray && appliedSteps === 0
            ? {}
            : (body.byModel ?? {})

      const prevQuotaStatus = (projRow.quota_status || 'normal') as ProjectQuotaStatus
      const nextInput = Number(projRow.usage_input_tokens ?? 0) + deltaInput
      const nextCacheRead = Number(projRow.usage_cache_read_tokens ?? 0) + deltaCacheRead
      const nextOutput = Number(projRow.usage_output_tokens ?? 0) + deltaOutput
      const nextBillable = Number(projRow.usage_billable_tokens ?? 0) + deltaBillableTokens
      const nextTurns = Number(projRow.usage_turn_count ?? 0) + effectiveTurnCount
      const nextSubagentRunsCount = Number(projRow.usage_subagent_runs_count ?? 0) + newSubagentRuns
      const projTrafficBytesIn = Number(projRow.traffic_bytes_in ?? 0)
      const projTrafficBytesOut = Number(projRow.traffic_bytes_out ?? 0)
      const bonusTokens = Number(projRow.bonus_tokens ?? 0)
      const prevMonthlyPassTokens = Number(projRow.usage_monthly_pass_tokens ?? 0)
      const prevUnitsBilled = Number(projRow.overage_units_billed ?? 0)
      const prevCreditsCharged = Number(projRow.overage_credits_charged ?? 0)

      // Organization per-member monthly usage attribution
      let nextMemberTokensUsed = billingCtx.memberMonthlyTokensUsed
      if (billingCtx.account.type === 'organization' && deltaBillableTokens > 0) {
        const memUpsert = await client.query(
          `INSERT INTO billing_member_period_usage (
             billing_account_id, subject, period_key, billable_tokens, overage_credits_charged, updated_at
           ) VALUES ($1, $2, $3, $4, 0, NOW())
           ON CONFLICT (billing_account_id, subject, period_key)
           DO UPDATE SET
             billable_tokens = billing_member_period_usage.billable_tokens + EXCLUDED.billable_tokens,
             updated_at = NOW()
           RETURNING billable_tokens`,
          [billingCtx.account.id, subject, billingCtx.periodKey, deltaBillableTokens],
        )
        nextMemberTokensUsed = Number(memUpsert.rows[0]?.billable_tokens ?? nextMemberTokensUsed)
      }

      // Layer 1: Active Monthly Pass Pool deduction (0 wallet credits!)
      let passAbsorbed = 0
      let nextSubTokensUsed = billingCtx.subscription ? billingCtx.subscription.monthlyTokensUsed : 0
      if (billingCtx.subscription && deltaBillableTokens > 0) {
        const subRemaining = Math.max(
          0,
          billingCtx.subscription.monthlyTokensTotal - billingCtx.subscription.monthlyTokensUsed,
        )
        passAbsorbed = Math.min(deltaBillableTokens, subRemaining)
        if (passAbsorbed > 0) {
          await client.query(
            `UPDATE billing_subscriptions
             SET monthly_tokens_used = monthly_tokens_used + $2, updated_at = NOW()
             WHERE id = $1`,
            [billingCtx.subscription.id, passAbsorbed],
          )
          nextSubTokensUsed += passAbsorbed
        }
      }
      const nextMonthlyPassTokens = prevMonthlyPassTokens + passAbsorbed
      const nonPassBillable = Math.max(0, nextBillable - nextMonthlyPassTokens)

      let nextUnitsBilled = prevUnitsBilled
      let nextCreditsCharged = prevCreditsCharged
      let chargedCredits = 0
      let ledgerEntry: CreditLedgerEntry | null = null
      let availableBalanceCredits: number | undefined

      // Lock Order #3: Layer 2 & Layer 3 -> credit_accounts FOR UPDATE (strictly AFTER projects & billing_subscriptions)
      if (policy?.overageMode === 'metered_overage') {
        const acc = await this.ensureCreditAccountTx(client, billingCtx.walletSubject)
        availableBalanceCredits = acc.balanceCredits

        const effectiveIncluded = policy.includedTokensPerProject + bonusTokens
        const overageTokens = Math.max(0, nonPassBillable - effectiveIncluded)
        const targetUnits =
          overageTokens > 0 ? Math.ceil(overageTokens / policy.overageUnitTokens) : 0
        const totalDueCredits = targetUnits * policy.overageCreditsPerUnit
        const unpaidBefore = Math.max(0, totalDueCredits - prevCreditsCharged)
        const chargeNow = Math.min(availableBalanceCredits, unpaidBefore)

        if (chargeNow > 0) {
          const charged = await this.chargeCreditsTx(client, {
            subject: billingCtx.walletSubject,
            projectId,
            amountCredits: chargeNow,
            reason:
              effectiveIncluded === 0
                ? `按量计费扣费（${targetUnits} 计量单位，${projectId}）`
                : `Metered overage charge (${targetUnits} units, ${projectId})`,
            idempotencyKey: `usage:${projectId}:${body.idempotencyKey}`,
            metadata: {
              overageTokens,
              targetUnits,
              totalDueCredits,
              reportIdempotencyKey: body.idempotencyKey,
              lane: body.lane ?? null,
              billingAccountId: billingCtx.account.id,
              actorSubject: subject,
              monthlyPassAbsorbed: passAbsorbed,
            },
          })
          chargedCredits = chargeNow
          ledgerEntry = charged.entry
          availableBalanceCredits = charged.account.balanceCredits
          nextCreditsCharged = prevCreditsCharged + chargeNow
          nextUnitsBilled = Math.floor(nextCreditsCharged / policy.overageCreditsPerUnit)

          if (billingCtx.account.type === 'organization') {
            await client.query(
              `INSERT INTO billing_member_period_usage (
                 billing_account_id, subject, period_key, billable_tokens, overage_credits_charged, updated_at
               ) VALUES ($1, $2, $3, 0, $4, NOW())
               ON CONFLICT (billing_account_id, subject, period_key)
               DO UPDATE SET
                 overage_credits_charged = billing_member_period_usage.overage_credits_charged + EXCLUDED.overage_credits_charged,
                 updated_at = NOW()`,
              [billingCtx.account.id, subject, billingCtx.periodKey, chargeNow],
            )
          }
        }
      }

      const nowIso = new Date().toISOString()
      const prevWarnedAt = toIsoOrNull(projRow.usage_warned_at)
      const prevOverageStartedAt = toIsoOrNull(projRow.usage_overage_started_at)
      const prevBlockedAt = toIsoOrNull(projRow.usage_blocked_at)

      const evaluated = evaluateUsageQuotaState({
        policy,
        billingMode,
        payerType: billingCtx.account.type,
        payerAccountId: billingCtx.account.id,
        payerName: billingCtx.account.name,
        inputTokens: nextInput,
        cacheReadTokens: nextCacheRead,
        outputTokens: nextOutput,
        billableTokens: nextBillable,
        turnCount: nextTurns,
        bonusTokens,
        monthlyTokensCharged: nextMonthlyPassTokens,
        monthlyPassTokensTotal: billingCtx.subscription?.monthlyTokensTotal ?? null,
        monthlyPassTokensUsed: nextSubTokensUsed,
        monthlyPassPlanLabel: billingCtx.subscription?.planLabel ?? null,
        ...(billingCtx.account.type === 'organization'
          ? {
              memberMonthlyTokenLimit: billingCtx.memberMonthlyTokenLimit,
              memberMonthlyTokensUsed: nextMemberTokensUsed,
            }
          : {}),
        overageUnitsBilled: nextUnitsBilled,
        overageCreditsCharged: nextCreditsCharged,
        availableBalanceCredits,
        persistedQuotaStatus: prevQuotaStatus,
        warnedAt: prevWarnedAt,
        overageStartedAt: prevOverageStartedAt,
        blockedAt: prevBlockedAt,
        updatedAt: nowIso,
        subagentRunsCount: nextSubagentRunsCount,
        trafficBytesIn: projTrafficBytesIn,
        trafficBytesOut: projTrafficBytesOut,
      })

      const wasBlocked = isProjectQuotaBlocked(prevQuotaStatus)
      const nowBlocked = evaluated.blocked

      let nextWarnedAt = prevWarnedAt
      let nextOverageStartedAt = prevOverageStartedAt
      let nextBlockedAt = nowBlocked ? (prevBlockedAt ?? nowIso) : null
      const emittedEvents: ProjectEvent[] = []

      if (policy || evaluated.quotaStatus === 'blocked_member_limit') {
        if (policy && !prevWarnedAt && evaluated.quotaStatus === 'warning') {
          nextWarnedAt = nowIso
          const warnSummary =
            policy.overageMode === 'metered_overage'
              ? `本项目包含额度已使用 ${evaluated.usagePercent}%（${nonPassBillable.toLocaleString('en-US')} / ${evaluated.effectiveIncludedTokens.toLocaleString('en-US')}）。超出包含额度后将自动切换为按量计费（每 ${policy.overageUnitTokens.toLocaleString('en-US')} 计量单位 ¥${(policy.overageCreditsPerUnit / 100).toFixed(2)}）${policy.waiveFlatRevisionFeeInOverage ? '，并免收固定修改费' : ''}。`
              : policy.overageMode === 'hard_stop'
                ? `本项目包含额度已使用 ${evaluated.usagePercent}%（${nonPassBillable.toLocaleString('en-US')} / ${evaluated.effectiveIncludedTokens.toLocaleString('en-US')}），用完后将暂停自动处理。`
                : `本项目包含额度已使用 ${evaluated.usagePercent}%（${nonPassBillable.toLocaleString('en-US')} / ${evaluated.effectiveIncludedTokens.toLocaleString('en-US')}）。`
          const { event } = await this.appendEventTx(
            client,
            projectId,
            { role: 'system', id: 'usage-quota' },
            {
              kind: 'milestone',
              stageId: 'quota.warning',
              label: `额度预警（已使用 ${evaluated.usagePercent}%）`,
              status: 'in_progress',
              progress: Math.min(100, evaluated.usagePercent),
              summary: warnSummary,
              lane: 'system',
            },
          )
          emittedEvents.push(event)
        }

        if (
          policy &&
          !prevOverageStartedAt &&
          evaluated.quotaStatus === 'metered_overage' &&
          evaluated.effectiveIncludedTokens > 0
        ) {
          nextOverageStartedAt = nowIso
          if (!nextWarnedAt) nextWarnedAt = nowIso
          const { event } = await this.appendEventTx(
            client,
            projectId,
            { role: 'system', id: 'usage-quota' },
            {
              kind: 'milestone',
              stageId: 'quota.metered_overage',
              label: '已自动切换按量超额计费',
              status: 'in_progress',
              summary: `本项目包含额度已用完，已自动切换为按量超额计费（每 ${policy.overageUnitTokens.toLocaleString('en-US')} 计量单位 ¥${(policy.overageCreditsPerUnit / 100).toFixed(2)}）${evaluated.flatRevisionFeeWaived ? '，后续修订免收固定修改费' : ''}。`,
              lane: 'system',
            },
          )
          emittedEvents.push(event)
        }

        if (
          (!wasBlocked && nowBlocked) ||
          (wasBlocked && nowBlocked && prevQuotaStatus !== evaluated.quotaStatus)
        ) {
          nextBlockedAt = nowIso
          if (!nextWarnedAt) nextWarnedAt = nowIso
          const stageId =
            evaluated.quotaStatus === 'blocked_hard_cap'
              ? 'quota.blocked_hard_cap'
              : evaluated.quotaStatus === 'blocked_member_limit'
                ? 'quota.blocked_member_limit'
                : 'quota.blocked_insufficient_credits'
          const label =
            evaluated.quotaStatus === 'blocked_hard_cap'
              ? '项目额度已达上限'
              : evaluated.quotaStatus === 'blocked_member_limit'
                ? '个人月度限额已达上限'
                : '余额不足已暂停自动处理'
          const { event } = await this.appendEventTx(
            client,
            projectId,
            { role: 'system', id: 'usage-quota' },
            {
              kind: 'milestone',
              stageId,
              label,
              status: 'blocked',
              summary: evaluated.blockReason ?? '项目自动处理已暂停。',
              lane: 'system',
            },
          )
          emittedEvents.push(event)
        } else if (wasBlocked && !nowBlocked) {
          nextBlockedAt = null
          const { event } = await this.appendEventTx(
            client,
            projectId,
            { role: 'system', id: 'usage-quota' },
            {
              kind: 'milestone',
              stageId: 'quota.unblocked',
              label: '项目自动处理已恢复',
              status: 'completed',
              summary: '项目额度/余额已恢复，工作室将继续为您处理。',
              lane: 'system',
            },
          )
          emittedEvents.push(event)
        }
      }

      await client.query(
        `UPDATE projects
         SET billing_account_id = COALESCE(billing_account_id, $14),
             quota_status = $2,
             usage_input_tokens = $3,
             usage_cache_read_tokens = $4,
             usage_output_tokens = $5,
             usage_billable_tokens = $6,
             usage_monthly_pass_tokens = $15,
             usage_turn_count = $7,
             overage_units_billed = $8,
             overage_credits_charged = $9,
             usage_warned_at = $10,
             usage_overage_started_at = $11,
             usage_blocked_at = $12,
             usage_updated_at = $13,
             usage_subagent_runs_count = $16,
             updated_at = NOW()
         WHERE id = $1`,
        [
          projectId,
          evaluated.quotaStatus,
          nextInput,
          nextCacheRead,
          nextOutput,
          nextBillable,
          nextTurns,
          nextUnitsBilled,
          nextCreditsCharged,
          nextWarnedAt,
          nextOverageStartedAt,
          nextBlockedAt,
          nowIso,
          billingCtx.account.id,
          nextMonthlyPassTokens,
          nextSubagentRunsCount,
        ],
      )

      // Canonical lock order: projects locked/updated BEFORE project_traffic_daily
      if (newSubagentRuns > 0) {
        const dayUtc = nowIso.slice(0, 10)
        await client.query(
          `INSERT INTO project_traffic_daily (
             project_id, day_utc, subject, billing_account_id,
             subagent_runs_count, updated_at
           ) VALUES ($1, $2, $3, $4, $5, NOW())
           ON CONFLICT (project_id, day_utc) DO UPDATE SET
             subject = EXCLUDED.subject,
             billing_account_id = COALESCE(EXCLUDED.billing_account_id, project_traffic_daily.billing_account_id),
             subagent_runs_count = project_traffic_daily.subagent_runs_count + EXCLUDED.subagent_runs_count,
             updated_at = NOW()`,
          [projectId, dayUtc, subject, billingCtx.account.id, newSubagentRuns],
        )
      }

      const reportId = `urg_${randomUUID().slice(0, 12)}`
      await client.query(
        `INSERT INTO project_usage_reports (
           id, project_id, subject, billing_account_id, actor_subject, agent_id, idempotency_key,
           lane, runner, model, conversation_id, step_from, step_to, applied_steps,
           input_tokens, cache_read_tokens, output_tokens, billable_tokens, monthly_pass_tokens_delta,
           turn_count, charged_credits, ledger_entry_id, quota_status_after,
           subagent_runs_count, by_model, metadata, created_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7,
           $8, $9, $10, $11, $12, $13, $14,
           $15, $16, $17, $18, $19,
           $20, $21, $22, $23,
           $24, $25::jsonb, $26::jsonb, NOW()
         )`,
        [
          reportId,
          projectId,
          subject,
          billingCtx.account.id,
          subject,
          agentId,
          body.idempotencyKey,
          body.lane ?? null,
          body.runner ?? null,
          effectiveModel,
          reportConversationId,
          stepFrom,
          stepTo,
          appliedSteps,
          deltaInput,
          deltaCacheRead,
          deltaOutput,
          deltaBillableTokens,
          passAbsorbed,
          effectiveTurnCount,
          chargedCredits,
          ledgerEntry?.id ?? null,
          evaluated.quotaStatus,
          newSubagentRuns,
          JSON.stringify(effectiveByModel),
          JSON.stringify(body.metadata ?? {}),
        ],
      )

      await enqueueTelemetryEvent(client, {
        idempotencyKey: `usage:${reportId}`,
        occurredAt: nowIso,
        eventType: 'usage.reported',
        externalOrderId: projectId,
        customerRef: subject,
        model: effectiveModel,
        revenueFen: 0,
        creditsDelta: chargedCredits,
        inputTokens: deltaInput,
        cacheReadTokens: deltaCacheRead,
        outputTokens: deltaOutput,
        billableTokens: deltaBillableTokens,
        turnCount: effectiveTurnCount,
        status: evaluated.quotaStatus,
        dimensions: {
          ...this.telemetryBaseDimensions(),
          lane: body.lane ?? null,
          runner: body.runner ?? null,
          quotaStatus: evaluated.quotaStatus,
        },
      })

      const refreshed = await client.query(`SELECT * FROM projects WHERE id = $1`, [projectId])
      const overlay = this.buildBillingOverlayFromContext(billingCtx, {
        monthlyPassTokensUsed: nextSubTokensUsed,
        memberMonthlyTokensUsed: nextMemberTokensUsed,
        availableBalanceCredits,
      })
      const updatedProject = this.mapProjectRow(refreshed.rows[0]!, availableBalanceCredits, overlay)
      const finalSummary: ProjectUsageSummary = {
        ...evaluated,
        warnedAt: nextWarnedAt,
        overageStartedAt: nextOverageStartedAt,
        blockedAt: nextBlockedAt,
        updatedAt: nowIso,
      }

      return {
        project: { ...updatedProject, usageSummary: finalSummary },
        usageSummary: finalSummary,
        deduplicated: false,
        appliedSteps,
        deltaBillableTokens,
        chargedCredits,
        ledgerEntry,
        emittedEvents,
      }
    })

    if (!result.deduplicated) {
      for (const evt of result.emittedEvents) {
        this.notifyProject(projectId, evt)
      }
      this.notifyUsageStatus(projectId, result.usageSummary)
    }

    return result
  }

  async reconcileBlockedProjectsForSubject(
    walletOrPersonalSubject: string,
  ): Promise<
    Array<{
      projectId: string
      unblocked: boolean
      chargedCredits: number
      usageSummary: ProjectUsageSummary
    }>
  > {
    if (walletOrPersonalSubject.startsWith('org:')) {
      return this.reconcileBlockedProjectsForBillingAccount(walletOrPersonalSubject.slice(4))
    }
    const { rows } = await this.pool.query(
      `SELECT id FROM billing_accounts WHERE wallet_subject = $1 LIMIT 1`,
      [walletOrPersonalSubject],
    )
    if (rows[0]) {
      return this.reconcileBlockedProjectsForBillingAccount(String(rows[0].id))
    }
    return this.reconcileBlockedProjectsByPredicate(
      `subject = $1 AND billing_account_id IS NULL AND quota_status = 'blocked_insufficient_credits' AND purged_at IS NULL AND status NOT IN ('cancelled', 'completed')`,
      [walletOrPersonalSubject],
    )
  }

  async reconcileBlockedProjectsForBillingAccount(
    billingAccountId: string,
  ): Promise<
    Array<{
      projectId: string
      unblocked: boolean
      chargedCredits: number
      usageSummary: ProjectUsageSummary
    }>
  > {
    const accRes = await this.pool.query(`SELECT * FROM billing_accounts WHERE id = $1`, [
      billingAccountId,
    ])
    const accRow = accRes.rows[0]
    if (!accRow) return []

    if (accRow.type === 'personal') {
      return this.reconcileBlockedProjectsByPredicate(
        `(billing_account_id = $1 OR (billing_account_id IS NULL AND subject = $2))
         AND quota_status = 'blocked_insufficient_credits'
         AND purged_at IS NULL
         AND status NOT IN ('cancelled', 'completed')`,
        [billingAccountId, String(accRow.owner_subject)],
      )
    }
    return this.reconcileBlockedProjectsByPredicate(
      `billing_account_id = $1
       AND quota_status = 'blocked_insufficient_credits'
       AND purged_at IS NULL
       AND status NOT IN ('cancelled', 'completed')`,
      [billingAccountId],
    )
  }

  private async reconcileBlockedProjectsByPredicate(
    whereClause: string,
    params: unknown[],
  ): Promise<
    Array<{
      projectId: string
      unblocked: boolean
      chargedCredits: number
      usageSummary: ProjectUsageSummary
    }>
  > {
    const policy = this.getUsageQuotaPolicy()
    if (!policy || policy.overageMode !== 'metered_overage') {
      return []
    }
    const billingMode = this.getBillingMode()

    const candidates = await this.pool.query(
      `SELECT id FROM projects WHERE ${whereClause} ORDER BY updated_at DESC`,
      params,
    )
    const results: Array<{
      projectId: string
      unblocked: boolean
      chargedCredits: number
      usageSummary: ProjectUsageSummary
    }> = []

    for (const row of candidates.rows) {
      const projectId = String(row.id)
      const outcome = await withTransaction(this.pool, async (client) => {
        // Strict lock order: projects -> billing_subscriptions -> credit_accounts
        const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
          projectId,
        ])
        const projRow = projRes.rows[0]
        if (
          !projRow ||
          projRow.quota_status !== 'blocked_insufficient_credits' ||
          projRow.purged_at ||
          projRow.status === 'cancelled' ||
          projRow.status === 'completed'
        ) {
          return null
        }

        const subject = String(projRow.subject)
        const billingCtx = await this.resolveProjectBillingContextTx(client, projRow, {
          lockSubscription: true,
        })
        const acc = await this.ensureCreditAccountTx(client, billingCtx.walletSubject)
        let balance = acc.balanceCredits

        const billableTokens = Number(projRow.usage_billable_tokens ?? 0)
        const bonusTokens = Number(projRow.bonus_tokens ?? 0)
        const monthlyTokensCharged = Number(projRow.usage_monthly_pass_tokens ?? 0)
        const prevCreditsCharged = Number(projRow.overage_credits_charged ?? 0)
        const prevUnitsBilled = Number(projRow.overage_units_billed ?? 0)

        const effectiveIncluded = policy.includedTokensPerProject + bonusTokens
        const nonPassBillable = Math.max(0, billableTokens - monthlyTokensCharged)
        const overageTokens = Math.max(0, nonPassBillable - effectiveIncluded)
        const targetUnits =
          overageTokens > 0 ? Math.ceil(overageTokens / policy.overageUnitTokens) : 0
        const totalDueCredits = targetUnits * policy.overageCreditsPerUnit
        const unpaidBefore = Math.max(0, totalDueCredits - prevCreditsCharged)
        const chargeNow = Math.min(balance, unpaidBefore)

        let nextCreditsCharged = prevCreditsCharged
        let nextUnitsBilled = prevUnitsBilled

        if (chargeNow > 0) {
          const charged = await this.chargeCreditsTx(client, {
            subject: billingCtx.walletSubject,
            projectId,
            amountCredits: chargeNow,
            reason: `Auto-settle overage arrears on top-up (${projectId})`,
            idempotencyKey: `reconcile:${projectId}:${prevCreditsCharged + chargeNow}`,
            metadata: {
              overageTokens,
              targetUnits,
              totalDueCredits,
              billingAccountId: billingCtx.account.id,
              actorSubject: subject,
            },
          })
          balance = charged.account.balanceCredits
          nextCreditsCharged = prevCreditsCharged + chargeNow
          nextUnitsBilled = Math.floor(nextCreditsCharged / policy.overageCreditsPerUnit)

          if (billingCtx.account.type === 'organization') {
            await client.query(
              `INSERT INTO billing_member_period_usage (
                 billing_account_id, subject, period_key, billable_tokens, overage_credits_charged, updated_at
               ) VALUES ($1, $2, $3, 0, $4, NOW())
               ON CONFLICT (billing_account_id, subject, period_key)
               DO UPDATE SET
                 overage_credits_charged = billing_member_period_usage.overage_credits_charged + EXCLUDED.overage_credits_charged,
                 updated_at = NOW()`,
              [billingCtx.account.id, subject, billingCtx.periodKey, chargeNow],
            )
          }
        }

        const nowIso = new Date().toISOString()
        const evaluated = evaluateUsageQuotaState({
          policy,
          billingMode,
          payerType: billingCtx.account.type,
          payerAccountId: billingCtx.account.id,
          payerName: billingCtx.account.name,
          inputTokens: Number(projRow.usage_input_tokens ?? 0),
          cacheReadTokens: Number(projRow.usage_cache_read_tokens ?? 0),
          outputTokens: Number(projRow.usage_output_tokens ?? 0),
          billableTokens,
          turnCount: Number(projRow.usage_turn_count ?? 0),
          bonusTokens,
          monthlyTokensCharged,
          monthlyPassTokensTotal: billingCtx.subscription?.monthlyTokensTotal ?? null,
          monthlyPassTokensUsed: billingCtx.subscription?.monthlyTokensUsed ?? 0,
          monthlyPassPlanLabel: billingCtx.subscription?.planLabel ?? null,
          ...(billingCtx.account.type === 'organization'
            ? {
                memberMonthlyTokenLimit: billingCtx.memberMonthlyTokenLimit,
                memberMonthlyTokensUsed: billingCtx.memberMonthlyTokensUsed,
              }
            : {}),
          overageUnitsBilled: nextUnitsBilled,
          overageCreditsCharged: nextCreditsCharged,
          availableBalanceCredits: balance,
          persistedQuotaStatus: 'blocked_insufficient_credits',
          warnedAt: toIsoOrNull(projRow.usage_warned_at),
          overageStartedAt: toIsoOrNull(projRow.usage_overage_started_at),
          blockedAt: toIsoOrNull(projRow.usage_blocked_at),
          updatedAt: nowIso,
          subagentRunsCount: Number(projRow.usage_subagent_runs_count ?? 0),
          trafficBytesIn: Number(projRow.traffic_bytes_in ?? 0),
          trafficBytesOut: Number(projRow.traffic_bytes_out ?? 0),
        })

        const unblocked = !evaluated.blocked
        let emittedEvent: ProjectEvent | null = null

        if (unblocked) {
          const nextOverageStartedAt =
            evaluated.quotaStatus === 'metered_overage'
              ? (toIsoOrNull(projRow.usage_overage_started_at) ?? nowIso)
              : toIsoOrNull(projRow.usage_overage_started_at)
          await client.query(
            `UPDATE projects
             SET quota_status = $2,
                 overage_units_billed = $3,
                 overage_credits_charged = $4,
                 usage_overage_started_at = $5,
                 usage_blocked_at = NULL,
                 usage_updated_at = $6,
                 updated_at = NOW()
             WHERE id = $1`,
            [
              projectId,
              evaluated.quotaStatus,
              nextUnitsBilled,
              nextCreditsCharged,
              nextOverageStartedAt,
              nowIso,
            ],
          )
          const hasPass =
            billingCtx.subscription &&
            billingCtx.subscription.monthlyTokensTotal > billingCtx.subscription.monthlyTokensUsed
          const { event } = await this.appendEventTx(
            client,
            projectId,
            { role: 'system', id: 'usage-quota' },
            {
              kind: 'milestone',
              stageId: 'quota.unblocked',
              label: hasPass ? '月卡已激活，项目自动处理已恢复' : '充值到账，项目自动处理已恢复',
              status: 'completed',
              summary:
                chargeNow > 0
                  ? `已自动结算待付超额费用（¥${(chargeNow / 100).toFixed(2)}），工作室将继续处理您的项目。`
                  : hasPass
                    ? '月卡算力已激活，工作室将继续处理您的项目。'
                    : '账户余额已充足，工作室将继续处理您的项目。',
              lane: 'system',
            },
          )
          emittedEvent = event
          return {
            projectId,
            unblocked: true,
            chargedCredits: chargeNow,
            usageSummary: {
              ...evaluated,
              overageStartedAt: nextOverageStartedAt,
              blockedAt: null,
              updatedAt: nowIso,
            },
            emittedEvent,
          }
        }

        if (chargeNow > 0) {
          await client.query(
            `UPDATE projects
             SET overage_units_billed = $2,
                 overage_credits_charged = $3,
                 usage_updated_at = $4,
                 updated_at = NOW()
             WHERE id = $1`,
            [projectId, nextUnitsBilled, nextCreditsCharged, nowIso],
          )
          return {
            projectId,
            unblocked: false,
            chargedCredits: chargeNow,
            usageSummary: evaluated,
            emittedEvent: null,
          }
        }

        return null
      })

      if (outcome) {
        if (outcome.emittedEvent) {
          this.notifyProject(outcome.projectId, outcome.emittedEvent)
        }
        this.notifyUsageStatus(outcome.projectId, outcome.usageSummary)
        results.push({
          projectId: outcome.projectId,
          unblocked: outcome.unblocked,
          chargedCredits: outcome.chargedCredits,
          usageSummary: outcome.usageSummary,
        })
      }
    }

    return results
  }

  async reconcileBlockedProjectsForMember(
    billingAccountId: string,
    memberSubject: string,
  ): Promise<Array<{ projectId: string; usageSummary: ProjectUsageSummary }>> {
    const policy = this.getUsageQuotaPolicy()
    const billingMode = this.getBillingMode()
    const candidates = await this.pool.query(
      `SELECT id FROM projects
       WHERE billing_account_id = $1
         AND subject = $2
         AND quota_status = 'blocked_member_limit'
         AND purged_at IS NULL
         AND status NOT IN ('cancelled', 'completed')
       ORDER BY updated_at DESC`,
      [billingAccountId, memberSubject],
    )

    const unblocked: Array<{ projectId: string; usageSummary: ProjectUsageSummary }> = []

    for (const row of candidates.rows) {
      const projectId = String(row.id)
      const outcome = await withTransaction(this.pool, async (client) => {
        const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
          projectId,
        ])
        const projRow = projRes.rows[0]
        if (!projRow || projRow.quota_status !== 'blocked_member_limit') return null

        const billingCtx = await this.resolveProjectBillingContextTx(client, projRow, {
          lockSubscription: false,
        })
        let availableBalanceCredits: number | undefined
        if (policy?.overageMode === 'metered_overage') {
          const acc = await this.ensureCreditAccountTx(client, billingCtx.walletSubject)
          availableBalanceCredits = acc.balanceCredits
        }

        const nowIso = new Date().toISOString()
        const evaluated = evaluateUsageQuotaState({
          policy,
          billingMode,
          payerType: billingCtx.account.type,
          payerAccountId: billingCtx.account.id,
          payerName: billingCtx.account.name,
          inputTokens: Number(projRow.usage_input_tokens ?? 0),
          cacheReadTokens: Number(projRow.usage_cache_read_tokens ?? 0),
          outputTokens: Number(projRow.usage_output_tokens ?? 0),
          billableTokens: Number(projRow.usage_billable_tokens ?? 0),
          turnCount: Number(projRow.usage_turn_count ?? 0),
          bonusTokens: Number(projRow.bonus_tokens ?? 0),
          monthlyTokensCharged: Number(projRow.usage_monthly_pass_tokens ?? 0),
          monthlyPassTokensTotal: billingCtx.subscription?.monthlyTokensTotal ?? null,
          monthlyPassTokensUsed: billingCtx.subscription?.monthlyTokensUsed ?? 0,
          monthlyPassPlanLabel: billingCtx.subscription?.planLabel ?? null,
          memberMonthlyTokenLimit: billingCtx.memberMonthlyTokenLimit,
          memberMonthlyTokensUsed: billingCtx.memberMonthlyTokensUsed,
          overageUnitsBilled: Number(projRow.overage_units_billed ?? 0),
          overageCreditsCharged: Number(projRow.overage_credits_charged ?? 0),
          availableBalanceCredits,
          persistedQuotaStatus: 'blocked_member_limit',
          warnedAt: toIsoOrNull(projRow.usage_warned_at),
          overageStartedAt: toIsoOrNull(projRow.usage_overage_started_at),
          blockedAt: toIsoOrNull(projRow.usage_blocked_at),
          updatedAt: nowIso,
          subagentRunsCount: Number(projRow.usage_subagent_runs_count ?? 0),
          trafficBytesIn: Number(projRow.traffic_bytes_in ?? 0),
          trafficBytesOut: Number(projRow.traffic_bytes_out ?? 0),
        })

        if (evaluated.quotaStatus === 'blocked_member_limit') {
          return null
        }

        const nextBlockedAt = evaluated.blocked
          ? (toIsoOrNull(projRow.usage_blocked_at) ?? nowIso)
          : null
        await client.query(
          `UPDATE projects
           SET quota_status = $2,
               usage_blocked_at = $3,
               usage_updated_at = $4,
               updated_at = NOW()
           WHERE id = $1`,
          [projectId, evaluated.quotaStatus, nextBlockedAt, nowIso],
        )

        let emittedEvent: ProjectEvent | null = null
        if (!evaluated.blocked) {
          const { event } = await this.appendEventTx(
            client,
            projectId,
            { role: 'system', id: 'usage-quota' },
            {
              kind: 'milestone',
              stageId: 'quota.unblocked',
              label: '成员月度限额已调整，项目自动处理已恢复',
              status: 'completed',
              summary: '企业管理员已调整您的月度额度上限，工作室将继续处理您的项目。',
              lane: 'system',
            },
          )
          emittedEvent = event
        }

        return {
          projectId,
          usageSummary: {
            ...evaluated,
            blockedAt: nextBlockedAt,
            updatedAt: nowIso,
          },
          emittedEvent,
        }
      })

      if (outcome) {
        if (outcome.emittedEvent) this.notifyProject(outcome.projectId, outcome.emittedEvent)
        this.notifyUsageStatus(outcome.projectId, outcome.usageSummary)
        if (!outcome.usageSummary.blocked) {
          unblocked.push({ projectId: outcome.projectId, usageSummary: outcome.usageSummary })
        }
      }
    }

    return unblocked
  }

  async grantProjectQuotaBonus(
    projectId: string,
    rawBody: unknown,
  ): Promise<{
    project: Project
    usageSummary: ProjectUsageSummary
    grantedBonusTokens: number
    unblocked: boolean
    emittedEvents: ProjectEvent[]
  }> {
    const body = GrantProjectQuotaRequestSchema.parse(rawBody)
    const policy = this.getUsageQuotaPolicy()
    const billingMode = this.getBillingMode()

    const result = await withTransaction(this.pool, async (client) => {
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!projRes.rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const projRow = projRes.rows[0]
      const billingCtx = await this.resolveProjectBillingContextTx(client, projRow, {
        lockSubscription: false,
      })
      const eventIdemKey = body.idempotencyKey ? `quota-grant:${body.idempotencyKey}` : undefined

      let availableBalanceCredits: number | undefined
      if (policy?.overageMode === 'metered_overage') {
        const acc = await this.ensureCreditAccountTx(client, billingCtx.walletSubject)
        availableBalanceCredits = acc.balanceCredits
      }

      if (eventIdemKey) {
        const dupRes = await client.query(
          `SELECT id FROM project_events WHERE project_id = $1 AND idempotency_key = $2`,
          [projectId, eventIdemKey],
        )
        if (dupRes.rows[0]) {
          const overlay = this.buildBillingOverlayFromContext(billingCtx, {
            availableBalanceCredits,
          })
          const existingProject = this.mapProjectRow(projRow, availableBalanceCredits, overlay)
          const existingSummary =
            existingProject.usageSummary ??
            evaluateUsageQuotaState({
              policy,
              billingMode,
              billableTokens: Number(projRow.usage_billable_tokens ?? 0),
              bonusTokens: Number(projRow.bonus_tokens ?? 0),
              availableBalanceCredits,
              subagentRunsCount: Number(projRow.usage_subagent_runs_count ?? 0),
              trafficBytesIn: Number(projRow.traffic_bytes_in ?? 0),
              trafficBytesOut: Number(projRow.traffic_bytes_out ?? 0),
            })
          return {
            project: existingProject,
            usageSummary: existingSummary,
            grantedBonusTokens: 0,
            unblocked: false,
            emittedEvents: [] as ProjectEvent[],
            deduplicated: true,
          }
        }
      }

      const prevQuotaStatus = (projRow.quota_status || 'normal') as ProjectQuotaStatus
      const wasBlocked = isProjectQuotaBlocked(prevQuotaStatus)
      const nextBonus = Number(projRow.bonus_tokens ?? 0) + body.bonusTokens
      const nowIso = new Date().toISOString()

      const evaluated = evaluateUsageQuotaState({
        policy,
        billingMode,
        payerType: billingCtx.account.type,
        payerAccountId: billingCtx.account.id,
        payerName: billingCtx.account.name,
        inputTokens: Number(projRow.usage_input_tokens ?? 0),
        cacheReadTokens: Number(projRow.usage_cache_read_tokens ?? 0),
        outputTokens: Number(projRow.usage_output_tokens ?? 0),
        billableTokens: Number(projRow.usage_billable_tokens ?? 0),
        turnCount: Number(projRow.usage_turn_count ?? 0),
        bonusTokens: nextBonus,
        monthlyTokensCharged: Number(projRow.usage_monthly_pass_tokens ?? 0),
        monthlyPassTokensTotal: billingCtx.subscription?.monthlyTokensTotal ?? null,
        monthlyPassTokensUsed: billingCtx.subscription?.monthlyTokensUsed ?? 0,
        monthlyPassPlanLabel: billingCtx.subscription?.planLabel ?? null,
        ...(billingCtx.account.type === 'organization'
          ? {
              memberMonthlyTokenLimit: billingCtx.memberMonthlyTokenLimit,
              memberMonthlyTokensUsed: billingCtx.memberMonthlyTokensUsed,
            }
          : {}),
        overageUnitsBilled: Number(projRow.overage_units_billed ?? 0),
        overageCreditsCharged: Number(projRow.overage_credits_charged ?? 0),
        availableBalanceCredits,
        persistedQuotaStatus: prevQuotaStatus,
        warnedAt: toIsoOrNull(projRow.usage_warned_at),
        overageStartedAt: toIsoOrNull(projRow.usage_overage_started_at),
        blockedAt: toIsoOrNull(projRow.usage_blocked_at),
        updatedAt: nowIso,
        subagentRunsCount: Number(projRow.usage_subagent_runs_count ?? 0),
        trafficBytesIn: Number(projRow.traffic_bytes_in ?? 0),
        trafficBytesOut: Number(projRow.traffic_bytes_out ?? 0),
      })

      const unblocked = wasBlocked && !evaluated.blocked
      const nextBlockedAt = evaluated.blocked
        ? (toIsoOrNull(projRow.usage_blocked_at) ?? nowIso)
        : null

      await client.query(
        `UPDATE projects
         SET bonus_tokens = $2,
             quota_status = $3,
             usage_blocked_at = $4,
             usage_updated_at = $5,
             updated_at = NOW()
         WHERE id = $1`,
        [projectId, nextBonus, evaluated.quotaStatus, nextBlockedAt, nowIso],
      )

      const { event } = await this.appendEventTx(
        client,
        projectId,
        { role: 'system', id: 'usage-quota' },
        {
          kind: 'milestone',
          stageId: unblocked ? 'quota.unblocked' : 'quota.bonus_granted',
          label: unblocked ? '已扩容并恢复自动处理' : '项目额度已扩容',
          status: 'completed',
          summary: `已为本项目增加 ${body.bonusTokens.toLocaleString('en-US')} 计量额度（${body.reason}）${unblocked ? '，自动处理已恢复' : ''}。`,
          lane: 'system',
        },
        eventIdemKey,
      )

      const refreshed = await client.query(`SELECT * FROM projects WHERE id = $1`, [projectId])
      const overlay = this.buildBillingOverlayFromContext(billingCtx, {
        availableBalanceCredits,
      })
      const updatedProject = this.mapProjectRow(refreshed.rows[0]!, availableBalanceCredits, overlay)
      const finalSummary: ProjectUsageSummary = {
        ...evaluated,
        blockedAt: nextBlockedAt,
        updatedAt: nowIso,
      }

      return {
        project: { ...updatedProject, usageSummary: finalSummary },
        usageSummary: finalSummary,
        grantedBonusTokens: body.bonusTokens,
        unblocked,
        emittedEvents: [event],
        deduplicated: false,
      }
    })

    if (!result.deduplicated) {
      for (const evt of result.emittedEvents) {
        this.notifyProject(projectId, evt)
      }
      this.notifyUsageStatus(projectId, result.usageSummary)
    }

    return {
      project: result.project,
      usageSummary: result.usageSummary,
      grantedBonusTokens: result.grantedBonusTokens,
      unblocked: result.unblocked,
      emittedEvents: result.emittedEvents,
    }
  }

  async getProjectUsage(
    projectId: string,
    expectedAccess: string | ProjectAccessContext,
  ): Promise<{
    projectId: string
    usageSummary: ProjectUsageSummary
    history: ProjectUsageHistoryItem[]
  }> {
    await this.flushTrafficWrites()
    const projRes = await this.pool.query(`SELECT * FROM projects WHERE id = $1`, [projectId])
    if (!projRes.rows[0]) {
      throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
    }
    const row = projRes.rows[0]
    this.requireProjectAccess({ subject: String(row.subject) }, expectedAccess)

    const enriched = await this.enrichProjectRows([row])
    const project = enriched[0]!
    const policy = this.getUsageQuotaPolicy()
    const usageSummary =
      project.usageSummary ??
      evaluateUsageQuotaState({
        policy,
        billingMode: this.getBillingMode(),
        inputTokens: Number(row.usage_input_tokens ?? 0),
        cacheReadTokens: Number(row.usage_cache_read_tokens ?? 0),
        outputTokens: Number(row.usage_output_tokens ?? 0),
        billableTokens: Number(row.usage_billable_tokens ?? 0),
        turnCount: Number(row.usage_turn_count ?? 0),
        bonusTokens: Number(row.bonus_tokens ?? 0),
        monthlyTokensCharged: Number(row.usage_monthly_pass_tokens ?? 0),
        overageUnitsBilled: Number(row.overage_units_billed ?? 0),
        overageCreditsCharged: Number(row.overage_credits_charged ?? 0),
        persistedQuotaStatus: (row.quota_status || 'normal') as ProjectQuotaStatus,
        warnedAt: toIsoOrNull(row.usage_warned_at),
        overageStartedAt: toIsoOrNull(row.usage_overage_started_at),
        blockedAt: toIsoOrNull(row.usage_blocked_at),
        updatedAt: toIsoOrNull(row.usage_updated_at),
        subagentRunsCount: Number(row.usage_subagent_runs_count ?? 0),
        trafficBytesIn: Number(row.traffic_bytes_in ?? 0),
        trafficBytesOut: Number(row.traffic_bytes_out ?? 0),
      })

    // Customer-safe history: intentionally omits agent_id, conversation_id, runner, model, metadata
    const histRes = await this.pool.query(
      `SELECT id, lane, input_tokens, cache_read_tokens, output_tokens, billable_tokens,
              turn_count, charged_credits, quota_status_after, created_at
       FROM project_usage_reports
       WHERE project_id = $1
       ORDER BY created_at DESC
       LIMIT 50`,
      [projectId],
    )
    const history: ProjectUsageHistoryItem[] = histRes.rows.map((r) => ({
      id: String(r.id),
      lane: (r.lane === 'frontdesk' || r.lane === 'worker' || r.lane === 'system'
        ? r.lane
        : null) as EventLane | null,
      inputTokens: Number(r.input_tokens ?? 0),
      cacheReadTokens: Number(r.cache_read_tokens ?? 0),
      outputTokens: Number(r.output_tokens ?? 0),
      billableTokens: Number(r.billable_tokens ?? 0),
      turnCount: Number(r.turn_count ?? 0),
      chargedCredits: Number(r.charged_credits ?? 0),
      quotaStatusAfter: (r.quota_status_after || 'normal') as ProjectQuotaStatus,
      createdAt: toIso(r.created_at),
    }))

    return { projectId, usageSummary, history }
  }

  // ---- Sandbox Files -------------------------------------------------------------------------------------

  async uploadFile(input: {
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
  }): Promise<SandboxFile> {
    let project: Project
    let quotaUnblockedEvents: ProjectEvent[] = []
    let quotaUpdatedSummary: ProjectUsageSummary | null = null

    if (input.uploadedBy === 'customer') {
      try {
        const preCheck = await withTransaction(this.pool, async (client) => {
          const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
            input.projectId,
          ])
          if (!projRes.rows[0]) {
            throw new HttpError(404, 'project_not_found', `Project not found: ${input.projectId}`)
          }
          const proj = this.mapProjectRow(projRes.rows[0])
          this.requireProjectAccess(proj, input.expectedSubject)
          if (projRes.rows[0].purged_at) {
            throw new HttpError(
              409,
              'project_purged',
              `Project ${proj.id} has been purged and can no longer accept file uploads`,
            )
          }
          if (proj.status === 'cancelled' || proj.status === 'completed') {
            throw new HttpError(
              409,
              'project_closed',
              `Project ${proj.id} is ${proj.status} and can no longer accept file uploads`,
            )
          }
          if (
            !input.allowLockedConsultUpload &&
            proj.workflowMode === 'consult' &&
            !proj.uploadUnlocked
          ) {
            const isZeroCost =
              this.container.pricingPolicy?.outcomeFees?.initialDraftCredits === 0 &&
              !this.container.pricingPolicy?.holdOnApprovalGate
            throw new HttpError(
              403,
              'upload_locked',
              isZeroCost
                ? '当前处于需求沟通阶段，请先确认方案后再上传材料。'
                : '当前处于咨询阶段，请先确认方案并完成付款后再上传材料。',
            )
          }
          const quotaCheck = await this.assertProjectQuotaAllowsExecutionTx(
            client,
            projRes.rows[0],
            proj.subject,
          )
          return {
            project: proj,
            unblockedEvents: quotaCheck.unblockedEvents,
            updatedUsageSummary: quotaCheck.updatedUsageSummary,
          }
        })
        project = preCheck.project
        quotaUnblockedEvents = preCheck.unblockedEvents
        quotaUpdatedSummary = preCheck.updatedUsageSummary
      } catch (err) {
        if (err instanceof HttpError && err.details?.syncBlocked) {
          await this.markProjectBlockedInsufficientCredits(input.projectId)
        } else if (err instanceof HttpError && err.details?.syncMemberBlocked) {
          await this.markProjectBlockedMemberLimit(input.projectId)
        }
        throw err
      }
      for (const evt of quotaUnblockedEvents) {
        this.notifyProject(project.id, evt)
      }
      if (quotaUpdatedSummary) {
        this.notifyUsageStatus(project.id, quotaUpdatedSummary)
      }
    } else {
      const projRes = await this.pool.query(`SELECT * FROM projects WHERE id = $1`, [input.projectId])
      if (!projRes.rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${input.projectId}`)
      }
      project = this.mapProjectRow(projRes.rows[0])
      this.requireProjectAccess(project, input.expectedSubject)
    }
    const fileId = `fil_${randomUUID().slice(0, 12)}`
    const stored = await this.storage.writeProjectFile({
      subject: project.subject,
      projectId: project.id,
      area: input.area,
      fileId,
      relativePath: input.relativePath,
      data: input.data,
      expectedSha256: input.expectedSha256,
    })

    const { rows } = await this.pool.query(
      `INSERT INTO sandbox_files (
         id, project_id, subject, area, path, filename, mime_type,
         bytes, sha256, version, uploaded_by, storage_rel_path, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW())
       RETURNING *`,
      [
        fileId,
        project.id,
        project.subject,
        input.area,
        input.relativePath,
        input.filename,
        input.mimeType,
        stored.bytes,
        stored.sha256,
        input.version ?? null,
        input.uploadedBy,
        stored.storageRelPath,
      ],
    )
    return mapSandboxFile(rows[0]!)
  }

  async listProjectFiles(
    projectId: string,
    expectedSubject?: string | ProjectAccessContext,
  ): Promise<SandboxFile[]> {
    await this.getProjectOrThrow(projectId, expectedSubject)
    const { rows } = await this.pool.query(
      `SELECT * FROM sandbox_files WHERE project_id = $1 AND purged_at IS NULL ORDER BY created_at ASC`,
      [projectId],
    )
    return rows.map(mapSandboxFile)
  }

  async getFileForDownload(
    projectId: string,
    fileId: string,
    expectedSubject?: string | ProjectAccessContext,
  ): Promise<{ meta: SandboxFile; bytes: Uint8Array }> {
    await this.getProjectOrThrow(projectId, expectedSubject)
    const { rows } = await this.pool.query(
      `SELECT * FROM sandbox_files WHERE id = $1 AND project_id = $2 AND purged_at IS NULL`,
      [fileId, projectId],
    )
    if (!rows[0]) {
      throw new HttpError(404, 'file_not_found', `Sandbox file not found: ${fileId}`)
    }
    const meta = mapSandboxFile(rows[0])
    const bytes = await this.storage.readStoredFile(rows[0].storage_rel_path as string, meta.sha256)
    return { meta, bytes }
  }

  async saveWorkingDraftFile(
    projectId: string,
    fileId: string,
    expectedAccess: string | ProjectAccessContext,
    rawBody: unknown,
    maxFileBytes: number = this.container.bridgePolicy.maxFileBytes,
  ): Promise<{ file: SandboxFile; forkedFromArea: SandboxArea | null }> {
    const body = SaveDraftFileRequestSchema.parse(rawBody)
    const data = Buffer.from(body.content, 'utf8')
    if (data.byteLength > maxFileBytes) {
      throw new HttpError(
        413,
        'payload_too_large',
        `Content exceeds maximum allowed size (${maxFileBytes} bytes)`,
      )
    }

    const writtenPaths: string[] = []
    let result: {
      file: SandboxFile
      forkedFromArea: SandboxArea | null
      oldStorageRelPath: string | null
      newStorageRelPath: string
      unblockedEvents: ProjectEvent[]
      updatedUsageSummary: ProjectUsageSummary | null
    }

    try {
      result = await withTransaction(this.pool, async (client) => {
        const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
          projectId,
        ])
        if (!projRes.rows[0]) {
          throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
        }
        const project = this.mapProjectRow(projRes.rows[0])
        this.requireProjectAccess(project, expectedAccess)
        const subject = project.subject
        if (projRes.rows[0].purged_at) {
          throw new HttpError(
            409,
            'project_purged',
            `Project ${project.id} has been purged and can no longer accept file edits`,
          )
        }
        if (project.status === 'cancelled' || project.status === 'completed') {
          throw new HttpError(
            409,
            'project_closed',
            `Project ${project.id} is ${project.status} and can no longer accept file edits`,
          )
        }

        // Do NOT gate on uploadUnlocked when forking/editing starter templates or working drafts
        const quotaCheck = await this.assertProjectQuotaAllowsExecutionTx(
          client,
          projRes.rows[0],
          subject,
        )

        const fileRes = await client.query(
          `SELECT * FROM sandbox_files WHERE id = $1 AND project_id = $2 AND purged_at IS NULL FOR UPDATE`,
          [fileId, project.id],
        )
        const sourceRow = fileRes.rows[0]
        if (!sourceRow) {
          throw new HttpError(404, 'file_not_found', `Sandbox file not found: ${fileId}`)
        }

        const currentSha256 = String(sourceRow.sha256)
        if (
          body.expectedSha256 &&
          body.expectedSha256.toLowerCase() !== currentSha256.toLowerCase()
        ) {
          throw new HttpError(
            409,
            'conflict',
            'File has been modified concurrently (SHA-256 mismatch)',
            { expectedSha256: body.expectedSha256, actualSha256: currentSha256 },
          )
        }

        const sourceArea = String(sourceRow.area) as SandboxArea

        if (sourceArea === 'deliverables' || sourceArea === 'inputs') {
          if (!body.createWorkingCopy) {
            throw new HttpError(
              403,
              'immutable_area',
              `Files in "${sourceArea}" are immutable; createWorkingCopy=true is required to fork a working draft`,
            )
          }

          const draftPath = SafeRelativePathSchema.parse(
            `working-drafts/${String(sourceRow.filename)}`,
          )
          const draftVersion = `draft:${String(sourceRow.id)}`

          const existingDraftRes = await client.query(
            `SELECT * FROM sandbox_files
             WHERE project_id = $1 AND area = 'working' AND path = $2 AND purged_at IS NULL
             ORDER BY created_at DESC
             LIMIT 1
             FOR UPDATE`,
            [project.id, draftPath],
          )

          if (existingDraftRes.rows[0]) {
            const existingDraft = existingDraftRes.rows[0]
            const draftId = String(existingDraft.id)
            const oldStorageRelPath = String(existingDraft.storage_rel_path)
            const stored = await this.storage.writeProjectFile({
              subject: project.subject,
              projectId: project.id,
              area: 'working',
              fileId: `${draftId}_${randomUUID().slice(0, 8)}`,
              relativePath: draftPath,
              data,
            })
            writtenPaths.push(stored.storageRelPath)

            const updatedRes = await client.query(
              `UPDATE sandbox_files
               SET bytes = $3,
                   sha256 = $4,
                   storage_rel_path = $5,
                   version = $6,
                   updated_at = NOW()
               WHERE id = $1 AND project_id = $2
               RETURNING *`,
              [
                draftId,
                project.id,
                stored.bytes,
                stored.sha256,
                stored.storageRelPath,
                draftVersion,
              ],
            )
            return {
              file: mapSandboxFile(updatedRes.rows[0]!),
              forkedFromArea: sourceArea,
              oldStorageRelPath,
              newStorageRelPath: stored.storageRelPath,
              unblockedEvents: quotaCheck.unblockedEvents,
              updatedUsageSummary: quotaCheck.updatedUsageSummary,
            }
          }

          const draftId = `fil_${randomUUID().slice(0, 12)}`
          const stored = await this.storage.writeProjectFile({
            subject: project.subject,
            projectId: project.id,
            area: 'working',
            fileId: draftId,
            relativePath: draftPath,
            data,
          })
          writtenPaths.push(stored.storageRelPath)

          const insertedRes = await client.query(
            `INSERT INTO sandbox_files (
               id, project_id, subject, area, path, filename, mime_type,
               bytes, sha256, version, uploaded_by, storage_rel_path, created_at, updated_at
             ) VALUES (
               $1, $2, $3, 'working', $4, $5, $6,
               $7, $8, $9, 'customer', $10, NOW(), NOW()
             )
             RETURNING *`,
            [
              draftId,
              project.id,
              project.subject,
              draftPath,
              String(sourceRow.filename),
              String(sourceRow.mime_type),
              stored.bytes,
              stored.sha256,
              draftVersion,
              stored.storageRelPath,
            ],
          )
          return {
            file: mapSandboxFile(insertedRes.rows[0]!),
            forkedFromArea: sourceArea,
            oldStorageRelPath: null,
            newStorageRelPath: stored.storageRelPath,
            unblockedEvents: quotaCheck.unblockedEvents,
            updatedUsageSummary: quotaCheck.updatedUsageSummary,
          }
        }

        // In-place atomic update for existing working-area files
        const workingId = String(sourceRow.id)
        const oldStorageRelPath = String(sourceRow.storage_rel_path)
        const stored = await this.storage.writeProjectFile({
          subject: project.subject,
          projectId: project.id,
          area: 'working',
          fileId: `${workingId}_${randomUUID().slice(0, 8)}`,
          relativePath: String(sourceRow.path),
          data,
        })
        writtenPaths.push(stored.storageRelPath)

        const updatedRes = await client.query(
          `UPDATE sandbox_files
           SET bytes = $3,
               sha256 = $4,
               storage_rel_path = $5,
               updated_at = NOW()
           WHERE id = $1 AND project_id = $2
           RETURNING *`,
          [workingId, project.id, stored.bytes, stored.sha256, stored.storageRelPath],
        )

        return {
          file: mapSandboxFile(updatedRes.rows[0]!),
          forkedFromArea: null,
          oldStorageRelPath,
          newStorageRelPath: stored.storageRelPath,
          unblockedEvents: quotaCheck.unblockedEvents,
          updatedUsageSummary: quotaCheck.updatedUsageSummary,
        }
      })
    } catch (err) {
      for (const relPath of writtenPaths) {
        await this.storage.deleteStoredFile(relPath).catch(() => {})
      }
      if (err instanceof HttpError && err.details?.syncBlocked) {
        await this.markProjectBlockedInsufficientCredits(projectId)
      } else if (err instanceof HttpError && err.details?.syncMemberBlocked) {
        await this.markProjectBlockedMemberLimit(projectId)
      }
      throw err
    }

    if (
      result.oldStorageRelPath &&
      result.oldStorageRelPath !== result.newStorageRelPath
    ) {
      await this.storage.deleteStoredFile(result.oldStorageRelPath).catch(() => {})
    }
    for (const evt of result.unblockedEvents) {
      this.notifyProject(projectId, evt)
    }
    if (result.updatedUsageSummary) {
      this.notifyUsageStatus(projectId, result.updatedUsageSummary)
    }

    return {
      file: result.file,
      forkedFromArea: result.forkedFromArea,
    }
  }

  // ---- Direct Cloud-First Space Read / Write / Patch (Bridge MCP Primitives) -----------------------------

  private isTextReadableFile(filename: string, mimeType: string): boolean {
    const baseMime = mimeType.split(';')[0]?.trim().toLowerCase() ?? ''
    if (
      baseMime.startsWith('text/') ||
      baseMime === 'application/json' ||
      baseMime === 'application/ld+json' ||
      baseMime === 'application/xml' ||
      baseMime === 'application/yaml' ||
      baseMime === 'application/x-yaml' ||
      baseMime === 'application/javascript' ||
      baseMime === 'application/typescript'
    ) {
      return true
    }
    const ext = path.posix.extname(filename.toLowerCase())
    return [
      '.md',
      '.markdown',
      '.txt',
      '.json',
      '.jsonl',
      '.csv',
      '.tsv',
      '.yaml',
      '.yml',
      '.xml',
      '.html',
      '.htm',
      '.css',
      '.js',
      '.mjs',
      '.ts',
      '.sql',
      '.toml',
      '.ini',
      '.log',
    ].includes(ext)
  }

  private inferCloudTextMime(filename: string, explicitMime?: string): string {
    if (explicitMime && explicitMime.trim()) return explicitMime.trim()
    const ext = path.posix.extname(filename.toLowerCase())
    switch (ext) {
      case '.md':
      case '.markdown':
        return 'text/markdown; charset=utf-8'
      case '.json':
      case '.jsonl':
        return 'application/json; charset=utf-8'
      case '.csv':
        return 'text/csv; charset=utf-8'
      case '.yaml':
      case '.yml':
        return 'text/yaml; charset=utf-8'
      case '.xml':
        return 'application/xml; charset=utf-8'
      case '.html':
      case '.htm':
        return 'text/html; charset=utf-8'
      default:
        return 'text/plain; charset=utf-8'
    }
  }

  async readCloudSpaceTextFile(
    projectId: string,
    fileId: string,
    options: { startLine?: number; endLine?: number } = {},
  ): Promise<BridgeSpaceReadTextResponse> {
    const project = await this.getProjectOrThrow(projectId)

    let scope: 'project' | 'shared_customer' | 'shared_studio' = 'project'
    let area: SandboxArea | null = null
    let relPath = ''
    let filename = ''
    let mimeType = ''
    let bytesCount = 0
    let sha256 = ''
    let version: string | null = null
    let storageRelPath = ''

    const projFileRes = await this.pool.query(
      `SELECT * FROM sandbox_files WHERE id = $1 AND project_id = $2 AND purged_at IS NULL`,
      [fileId, project.id],
    )
    if (projFileRes.rows[0]) {
      const row = projFileRes.rows[0]
      scope = 'project'
      area = String(row.area) as SandboxArea
      relPath = String(row.path)
      filename = String(row.filename)
      mimeType = String(row.mime_type)
      bytesCount = Number(row.bytes)
      sha256 = String(row.sha256)
      version = row.version ? String(row.version) : null
      storageRelPath = String(row.storage_rel_path)
    } else {
      const spaceFileRes = await this.pool.query(
        `SELECT * FROM space_files
         WHERE id = $1
           AND (scope = 'shared_studio' OR (scope = 'shared_customer' AND owner_subject = $2))`,
        [fileId, project.subject],
      )
      const sRow = spaceFileRes.rows[0]
      if (!sRow) {
        throw new HttpError(404, 'file_not_found', `Cloud space file not found: ${fileId}`)
      }
      scope = String(sRow.scope) as 'shared_customer' | 'shared_studio'
      area = null
      relPath = String(sRow.path)
      filename = String(sRow.filename)
      mimeType = String(sRow.mime_type)
      bytesCount = Number(sRow.size_bytes)
      sha256 = String(sRow.sha256)
      storageRelPath = String(sRow.storage_rel_path)
    }

    if (!this.isTextReadableFile(filename, mimeType)) {
      throw new HttpError(
        400,
        'binary_file_use_fetch_local',
        `File "${filename}" (${mimeType}) is binary; use container_space_fetch_local for on-demand binary inspection.`,
      )
    }

    const rawBytes = await this.storage.readStoredFile(storageRelPath, sha256)
    const fullText = Buffer.from(rawBytes).toString('utf8')
    const allLines = fullText.length === 0 ? [] : fullText.split(/\r?\n/)
    const totalLines = allLines.length

    const startLine = Math.max(1, Math.floor(options.startLine ?? 1))
    const maxWindow = 800
    const requestedEnd =
      options.endLine !== undefined && Number.isFinite(options.endLine)
        ? Math.max(startLine, Math.floor(options.endLine))
        : startLine + maxWindow - 1
    const clampedEnd = totalLines === 0 ? 0 : Math.min(totalLines, requestedEnd, startLine + maxWindow - 1)
    const slice = totalLines === 0 || startLine > totalLines ? [] : allLines.slice(startLine - 1, clampedEnd)
    const truncated = clampedEnd < totalLines

    return {
      fileId,
      scope,
      area,
      path: relPath,
      filename,
      mimeType,
      bytes: bytesCount,
      sha256,
      version,
      totalLines,
      startLine,
      endLine: clampedEnd,
      truncated,
      content: slice.join('\n'),
    }
  }

  async writeCloudSpaceTextFile(
    projectId: string,
    agentIdHeader: string | undefined,
    rawBody: unknown,
    maxFileBytes: number = this.container.bridgePolicy.maxFileBytes,
  ): Promise<BridgeSpaceWriteTextResponse> {
    const body = BridgeSpaceWriteTextRequestSchema.parse(rawBody)
    const data = Buffer.from(body.content, 'utf8')
    if (data.byteLength > maxFileBytes) {
      throw new HttpError(
        413,
        'payload_too_large',
        `Content exceeds maximum allowed size (${maxFileBytes} bytes)`,
      )
    }

    const filename = body.filename || body.path.split('/').pop() || 'document.md'
    const mimeType = this.inferCloudTextMime(filename, body.mimeType)
    const writtenPaths: string[] = []

    let result: {
      file: SandboxFile
      created: boolean
      previousFileId: string | null
      oldStorageRelPath: string | null
      newStorageRelPath: string
      event: ProjectEvent | null
    }

    try {
      result = await withTransaction(this.pool, async (client) => {
        const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
          projectId,
        ])
        if (!projRes.rows[0]) {
          throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
        }
        const project = this.mapProjectRow(projRes.rows[0])
        if (projRes.rows[0].purged_at) {
          throw new HttpError(409, 'project_purged', `Project ${project.id} has been purged`)
        }
        if (project.status === 'cancelled' || project.status === 'completed') {
          throw new HttpError(409, 'project_closed', `Project ${project.id} is ${project.status}`)
        }

        const existingRes = await client.query(
          `SELECT * FROM sandbox_files
           WHERE project_id = $1 AND area = $2 AND path = $3 AND purged_at IS NULL
           ORDER BY created_at DESC
           LIMIT 1
           FOR UPDATE`,
          [project.id, body.area, body.path],
        )
        const existingRow = existingRes.rows[0] ?? null

        if (body.expectedSha256) {
          const actualSha = existingRow ? String(existingRow.sha256) : null
          if (!actualSha || actualSha.toLowerCase() !== body.expectedSha256.toLowerCase()) {
            throw new HttpError(
              409,
              'conflict',
              'Cloud space file has been modified concurrently (SHA-256 mismatch)',
              { expectedSha256: body.expectedSha256, actualSha256: actualSha },
            )
          }
        }

        let file: SandboxFile
        let created = false
        let previousFileId: string | null = existingRow ? String(existingRow.id) : null
        let oldStorageRelPath: string | null = null
        let newStorageRelPath = ''

        if (existingRow && body.area === 'working') {
          const existingId = String(existingRow.id)
          oldStorageRelPath = String(existingRow.storage_rel_path)
          const stored = await this.storage.writeProjectFile({
            subject: project.subject,
            projectId: project.id,
            area: 'working',
            fileId: `${existingId}_${randomUUID().slice(0, 8)}`,
            relativePath: body.path,
            data,
          })
          writtenPaths.push(stored.storageRelPath)
          newStorageRelPath = stored.storageRelPath

          const updatedRes = await client.query(
            `UPDATE sandbox_files
             SET filename = $3,
                 mime_type = $4,
                 bytes = $5,
                 sha256 = $6,
                 version = COALESCE($7, version),
                 storage_rel_path = $8,
                 updated_at = NOW()
             WHERE id = $1 AND project_id = $2
             RETURNING *`,
            [
              existingId,
              project.id,
              filename,
              mimeType,
              stored.bytes,
              stored.sha256,
              body.version ?? null,
              stored.storageRelPath,
            ],
          )
          file = mapSandboxFile(updatedRes.rows[0]!)
          created = false
        } else {
          const newId = `fil_${randomUUID().slice(0, 12)}`
          const stored = await this.storage.writeProjectFile({
            subject: project.subject,
            projectId: project.id,
            area: body.area,
            fileId: newId,
            relativePath: body.path,
            data,
          })
          writtenPaths.push(stored.storageRelPath)
          newStorageRelPath = stored.storageRelPath

          const insertedRes = await client.query(
            `INSERT INTO sandbox_files (
               id, project_id, subject, area, path, filename, mime_type,
               bytes, sha256, version, uploaded_by, storage_rel_path, created_at, updated_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'agent', $11, NOW(), NOW())
             RETURNING *`,
            [
              newId,
              project.id,
              project.subject,
              body.area,
              body.path,
              filename,
              mimeType,
              stored.bytes,
              stored.sha256,
              body.version ?? null,
              stored.storageRelPath,
            ],
          )
          file = mapSandboxFile(insertedRes.rows[0]!)
          created = true
        }

        let event: ProjectEvent | null = null
        if (body.emitFileUpdatedEvent !== false) {
          const agentId = agentIdHeader ?? project.claimedBy ?? 'agent'
          const appended = await this.appendEventTx(
            client,
            project.id,
            {
              role: 'agent',
              id: agentId,
              ...(body.agentLabel ? { name: body.agentLabel } : {}),
              ...(body.agentRole ? { agentRole: body.agentRole } : {}),
              ...(body.agentLabel ? { agentLabel: body.agentLabel } : {}),
              ...(body.waveId ? { waveId: body.waveId } : {}),
            },
            {
              kind: 'file_updated',
              fileId: file.id,
              filename: file.filename,
              area: body.area,
              ...(file.version ? { version: file.version } : {}),
              ...(previousFileId && previousFileId !== file.id ? { previousFileId } : {}),
              ...(body.agentRole ? { agentRole: body.agentRole } : {}),
              ...(body.agentLabel ? { agentLabel: body.agentLabel } : {}),
              ...(body.summary ? { summary: body.summary } : {}),
              ...(body.waveId ? { waveId: body.waveId } : {}),
            },
          )
          event = appended.event
        }

        return {
          file,
          created,
          previousFileId,
          oldStorageRelPath,
          newStorageRelPath,
          event,
        }
      })
    } catch (err) {
      for (const relPath of writtenPaths) {
        await this.storage.deleteStoredFile(relPath).catch(() => {})
      }
      throw err
    }

    if (result.oldStorageRelPath && result.oldStorageRelPath !== result.newStorageRelPath) {
      await this.storage.deleteStoredFile(result.oldStorageRelPath).catch(() => {})
    }
    if (result.event) {
      this.notifyProject(projectId, result.event)
    }

    return {
      file: {
        ...result.file,
        downloadPath: `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/sandbox/files/${encodeURIComponent(result.file.id)}/content`,
      },
      created: result.created,
      previousFileId: result.previousFileId,
      event: result.event,
    }
  }

  async patchCloudSpaceTextFile(
    projectId: string,
    fileId: string,
    agentIdHeader: string | undefined,
    rawBody: unknown,
    maxFileBytes: number = this.container.bridgePolicy.maxFileBytes,
  ): Promise<BridgeSpacePatchTextResponse> {
    const body = BridgeSpacePatchTextRequestSchema.parse(rawBody)
    const writtenPaths: string[] = []

    let result: {
      file: SandboxFile
      forkedFromArea: SandboxArea | null
      previousFileId: string | null
      appliedEdits: number
      oldStorageRelPath: string | null
      newStorageRelPath: string
      event: ProjectEvent | null
    }

    try {
      result = await withTransaction(this.pool, async (client) => {
        const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
          projectId,
        ])
        if (!projRes.rows[0]) {
          throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
        }
        const project = this.mapProjectRow(projRes.rows[0])
        if (projRes.rows[0].purged_at) {
          throw new HttpError(409, 'project_purged', `Project ${project.id} has been purged`)
        }
        if (project.status === 'cancelled' || project.status === 'completed') {
          throw new HttpError(409, 'project_closed', `Project ${project.id} is ${project.status}`)
        }

        const fileRes = await client.query(
          `SELECT * FROM sandbox_files WHERE id = $1 AND project_id = $2 AND purged_at IS NULL FOR UPDATE`,
          [fileId, project.id],
        )
        const sourceRow = fileRes.rows[0]
        if (!sourceRow) {
          throw new HttpError(404, 'file_not_found', `Sandbox file not found: ${fileId}`)
        }

        const sourceFilename = String(sourceRow.filename)
        const sourceMime = String(sourceRow.mime_type)
        if (!this.isTextReadableFile(sourceFilename, sourceMime)) {
          throw new HttpError(
            400,
            'binary_file_use_fetch_local',
            `File "${sourceFilename}" is binary and cannot be text-patched.`,
          )
        }

        const currentSha = String(sourceRow.sha256)
        if (body.expectedSha256 && body.expectedSha256.toLowerCase() !== currentSha.toLowerCase()) {
          throw new HttpError(
            409,
            'conflict',
            'Cloud space file has been modified concurrently (SHA-256 mismatch)',
            { expectedSha256: body.expectedSha256, actualSha256: currentSha },
          )
        }

        const rawBytes = await this.storage.readStoredFile(
          String(sourceRow.storage_rel_path),
          currentSha,
        )
        let content = Buffer.from(rawBytes).toString('utf8')

        let appliedEdits = 0
        for (let i = 0; i < body.edits.length; i += 1) {
          const edit = body.edits[i]!
          if (!content.includes(edit.target)) {
            throw new HttpError(
              400,
              'patch_target_not_found',
              `Patch edit #${i} target text was not found in "${sourceFilename}"`,
              { editIndex: i },
            )
          }
          if (edit.replaceAll) {
            content = content.split(edit.target).join(edit.replacement)
          } else {
            const idx = content.indexOf(edit.target)
            content =
              content.slice(0, idx) + edit.replacement + content.slice(idx + edit.target.length)
          }
          appliedEdits += 1
        }

        const nextData = Buffer.from(content, 'utf8')
        if (nextData.byteLength > maxFileBytes) {
          throw new HttpError(
            413,
            'payload_too_large',
            `Patched content exceeds maximum allowed size (${maxFileBytes} bytes)`,
          )
        }

        const sourceArea = String(sourceRow.area) as SandboxArea
        let file: SandboxFile
        let forkedFromArea: SandboxArea | null = null
        let oldStorageRelPath: string | null = null
        let newStorageRelPath = ''

        if (sourceArea === 'deliverables' || sourceArea === 'inputs') {
          if (!body.createWorkingCopy) {
            throw new HttpError(
              403,
              'immutable_area',
              `Files in "${sourceArea}" are immutable; set createWorkingCopy=true to fork a working copy`,
            )
          }
          forkedFromArea = sourceArea
          const draftPath = SafeRelativePathSchema.parse(
            body.targetPath ?? `working-drafts/${sourceFilename}`,
          )
          const draftVersion = body.version ?? `draft:${String(sourceRow.id)}`

          const existingDraftRes = await client.query(
            `SELECT * FROM sandbox_files
             WHERE project_id = $1 AND area = 'working' AND path = $2 AND purged_at IS NULL
             ORDER BY created_at DESC
             LIMIT 1
             FOR UPDATE`,
            [project.id, draftPath],
          )

          if (existingDraftRes.rows[0]) {
            const existingDraft = existingDraftRes.rows[0]
            const draftId = String(existingDraft.id)
            oldStorageRelPath = String(existingDraft.storage_rel_path)
            const stored = await this.storage.writeProjectFile({
              subject: project.subject,
              projectId: project.id,
              area: 'working',
              fileId: `${draftId}_${randomUUID().slice(0, 8)}`,
              relativePath: draftPath,
              data: nextData,
            })
            writtenPaths.push(stored.storageRelPath)
            newStorageRelPath = stored.storageRelPath

            const updatedRes = await client.query(
              `UPDATE sandbox_files
               SET bytes = $3, sha256 = $4, storage_rel_path = $5, version = $6, updated_at = NOW()
               WHERE id = $1 AND project_id = $2
               RETURNING *`,
              [draftId, project.id, stored.bytes, stored.sha256, stored.storageRelPath, draftVersion],
            )
            file = mapSandboxFile(updatedRes.rows[0]!)
          } else {
            const draftId = `fil_${randomUUID().slice(0, 12)}`
            const stored = await this.storage.writeProjectFile({
              subject: project.subject,
              projectId: project.id,
              area: 'working',
              fileId: draftId,
              relativePath: draftPath,
              data: nextData,
            })
            writtenPaths.push(stored.storageRelPath)
            newStorageRelPath = stored.storageRelPath

            const insertedRes = await client.query(
              `INSERT INTO sandbox_files (
                 id, project_id, subject, area, path, filename, mime_type,
                 bytes, sha256, version, uploaded_by, storage_rel_path, created_at, updated_at
               ) VALUES ($1, $2, $3, 'working', $4, $5, $6, $7, $8, $9, 'agent', $10, NOW(), NOW())
               RETURNING *`,
              [
                draftId,
                project.id,
                project.subject,
                draftPath,
                sourceFilename,
                sourceMime,
                stored.bytes,
                stored.sha256,
                draftVersion,
                stored.storageRelPath,
              ],
            )
            file = mapSandboxFile(insertedRes.rows[0]!)
          }
        } else {
          // In-place update on working file
          const workingId = String(sourceRow.id)
          oldStorageRelPath = String(sourceRow.storage_rel_path)
          const stored = await this.storage.writeProjectFile({
            subject: project.subject,
            projectId: project.id,
            area: 'working',
            fileId: `${workingId}_${randomUUID().slice(0, 8)}`,
            relativePath: String(sourceRow.path),
            data: nextData,
          })
          writtenPaths.push(stored.storageRelPath)
          newStorageRelPath = stored.storageRelPath

          const updatedRes = await client.query(
            `UPDATE sandbox_files
             SET bytes = $3, sha256 = $4, storage_rel_path = $5,
                 version = COALESCE($6, version), updated_at = NOW()
             WHERE id = $1 AND project_id = $2
             RETURNING *`,
            [
              workingId,
              project.id,
              stored.bytes,
              stored.sha256,
              stored.storageRelPath,
              body.version ?? null,
            ],
          )
          file = mapSandboxFile(updatedRes.rows[0]!)
        }

        let event: ProjectEvent | null = null
        if (body.emitFileUpdatedEvent !== false) {
          const agentId = agentIdHeader ?? project.claimedBy ?? 'agent'
          const appended = await this.appendEventTx(
            client,
            project.id,
            {
              role: 'agent',
              id: agentId,
              ...(body.agentLabel ? { name: body.agentLabel } : {}),
              ...(body.agentRole ? { agentRole: body.agentRole } : {}),
              ...(body.agentLabel ? { agentLabel: body.agentLabel } : {}),
              ...(body.waveId ? { waveId: body.waveId } : {}),
            },
            {
              kind: 'file_updated',
              fileId: file.id,
              filename: file.filename,
              area: 'working',
              ...(file.version ? { version: file.version } : {}),
              ...(file.id !== fileId ? { previousFileId: fileId } : {}),
              ...(body.agentRole ? { agentRole: body.agentRole } : {}),
              ...(body.agentLabel ? { agentLabel: body.agentLabel } : {}),
              ...(body.summary ? { summary: body.summary } : {}),
              ...(body.waveId ? { waveId: body.waveId } : {}),
            },
          )
          event = appended.event
        }

        return {
          file,
          forkedFromArea,
          previousFileId: fileId,
          appliedEdits,
          oldStorageRelPath,
          newStorageRelPath,
          event,
        }
      })
    } catch (err) {
      for (const relPath of writtenPaths) {
        await this.storage.deleteStoredFile(relPath).catch(() => {})
      }
      throw err
    }

    if (result.oldStorageRelPath && result.oldStorageRelPath !== result.newStorageRelPath) {
      await this.storage.deleteStoredFile(result.oldStorageRelPath).catch(() => {})
    }
    if (result.event) {
      this.notifyProject(projectId, result.event)
    }

    return {
      file: {
        ...result.file,
        downloadPath: `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/sandbox/files/${encodeURIComponent(result.file.id)}/content`,
      },
      forkedFromArea: result.forkedFromArea,
      previousFileId: result.previousFileId,
      appliedEdits: result.appliedEdits,
      event: result.event,
    }
  }

  async getSandboxManifest(projectId: string): Promise<{
    project: Project
    files: SandboxFileDescriptor[]
    vault: { profile: VaultProfile; items: VaultItem[] } | null
  }> {
    const project = await this.getProjectOrThrow(projectId)
    const files = (await this.listProjectFiles(projectId)).map((meta) => ({
      ...meta,
      downloadPath: `/api/bridge/v1/projects/${encodeURIComponent(project.id)}/sandbox/files/${encodeURIComponent(meta.id)}/content`,
    }))

    let vault: { profile: VaultProfile; items: VaultItem[] } | null = null
    if (project.mountedVaultProfileId) {
      const profRes = await this.pool.query(
        `SELECT * FROM vault_profiles WHERE id = $1 AND subject = $2`,
        [project.mountedVaultProfileId, project.subject],
      )
      if (profRes.rows[0]) {
        const profile = mapVaultProfile(profRes.rows[0])
        const itemsRes = await this.pool.query(
          `SELECT * FROM vault_items WHERE profile_id = $1 ORDER BY created_at ASC`,
          [profile.id],
        )
        vault = { profile, items: itemsRes.rows.map(mapVaultItem) }
      }
    }

    return { project, files, vault }
  }

  // ---- Dual-Layer Spaces (shared_studio + shared_customer + project) -------------------------------------

  private validateAndNormalizeSpaceUpload(input: {
    relativePath: string
    filename: string
    mimeType?: string
    data: Uint8Array
    maxFileBytes?: number
  }): {
    normalizedPath: string
    filename: string
    mimeType: string
  } {
    const maxBytes = input.maxFileBytes ?? this.container.bridgePolicy.maxFileBytes
    if (input.data.byteLength > maxBytes) {
      throw new HttpError(
        413,
        'payload_too_large',
        `File exceeds maximum allowed size (${maxBytes} bytes)`,
      )
    }

    const normalizedPath = SafeRelativePathSchema.parse(input.relativePath.trim())
    const rawFilename = (input.filename || '').trim() || path.posix.basename(normalizedPath)
    if (
      !rawFilename ||
      rawFilename === '.' ||
      rawFilename === '..' ||
      rawFilename.includes('/') ||
      rawFilename.includes('\\') ||
      rawFilename.includes('\0')
    ) {
      throw new HttpError(400, 'invalid_filename', 'Filename contains unsafe characters or path separators')
    }

    const ext = path.extname(rawFilename).toLowerCase()
    if (ext && DANGEROUS_SPACE_EXTENSIONS.has(ext)) {
      throw new HttpError(400, 'disallowed_file_type', `File type "${ext}" is not permitted in shared spaces`)
    }

    const effectiveMime = inferSpaceMimeType(rawFilename, input.mimeType)
    const baseMime = effectiveMime.split(';')[0]?.trim().toLowerCase() ?? ''
    if (DANGEROUS_SPACE_MIMES.has(baseMime)) {
      throw new HttpError(400, 'disallowed_file_type', `MIME type "${baseMime}" is not permitted in shared spaces`)
    }

    const allowedExts = buildAllowedSpaceExtensionSet(this.container.bridgePolicy.allowedFileExtensions)
    if (allowedExts && ext && !allowedExts.has(ext)) {
      throw new HttpError(
        400,
        'disallowed_file_type',
        `File extension "${ext}" is not allowed by container policy`,
      )
    }

    return {
      normalizedPath,
      filename: rawFilename,
      mimeType: effectiveMime,
    }
  }

  async listSharedSpaces(subject: string): Promise<SharedSpacesSnapshot> {
    const studioRes = await this.pool.query(
      `SELECT * FROM space_files
       WHERE scope = 'shared_studio' AND owner_subject IS NULL
       ORDER BY updated_at DESC, created_at DESC`,
    )
    const customerRes = await this.pool.query(
      `SELECT * FROM space_files
       WHERE scope = 'shared_customer' AND owner_subject = $1
       ORDER BY updated_at DESC, created_at DESC`,
      [subject],
    )
    return {
      studioFiles: studioRes.rows.map(mapSpaceFile),
      customerFiles: customerRes.rows.map(mapSpaceFile),
    }
  }

  async uploadSpaceFile(input: {
    scope: SharedSpaceScope
    ownerSubject: string | null
    relativePath: string
    filename: string
    mimeType?: string
    uploadedBy: 'customer' | 'agent' | 'admin'
    description?: string
    tags?: string[]
    data: Uint8Array
    expectedSha256?: string
    maxFileBytes?: number
  }): Promise<SpaceFile> {
    const scope = SharedSpaceScopeSchema.parse(input.scope)
    const ownerSubject = scope === 'shared_studio' ? null : (input.ownerSubject?.trim() || null)
    if (scope === 'shared_customer' && !ownerSubject) {
      throw new HttpError(400, 'invalid_subject', 'ownerSubject is required for shared_customer files')
    }

    const validated = this.validateAndNormalizeSpaceUpload({
      relativePath: input.relativePath,
      filename: input.filename,
      mimeType: input.mimeType,
      data: input.data,
      maxFileBytes: input.maxFileBytes,
    })

    const cleanTags = Array.isArray(input.tags)
      ? input.tags.map((t) => t.trim()).filter(Boolean).slice(0, 32)
      : []
    const cleanDesc = input.description?.trim() ? input.description.trim().slice(0, 1000) : null

    const fileId = `spf_${randomUUID().slice(0, 12)}`
    const stored = await this.storage.writeSpaceFile({
      scope,
      ownerSubject,
      fileId,
      filename: validated.filename,
      data: input.data,
      expectedSha256: input.expectedSha256,
    })

    const { rows } = await this.pool.query(
      `INSERT INTO space_files (
         id, scope, owner_subject, path, filename, mime_type, size_bytes,
         sha256, storage_rel_path, uploaded_by, description, tags, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, NOW(), NOW())
       RETURNING *`,
      [
        fileId,
        scope,
        ownerSubject,
        validated.normalizedPath,
        validated.filename,
        validated.mimeType,
        stored.bytes,
        stored.sha256,
        stored.storageRelPath,
        input.uploadedBy,
        cleanDesc,
        JSON.stringify(cleanTags),
      ],
    )
    return mapSpaceFile(rows[0]!)
  }

  async getSpaceFileForCustomer(
    subject: string,
    fileId: string,
  ): Promise<{ meta: SpaceFile; bytes: Uint8Array }> {
    const { rows } = await this.pool.query(`SELECT * FROM space_files WHERE id = $1`, [fileId])
    const row = rows[0]
    if (!row) {
      throw new HttpError(404, 'space_file_not_found', `Shared space file not found: ${fileId}`)
    }
    if (row.scope === 'shared_customer' && String(row.owner_subject) !== subject) {
      throw new HttpError(404, 'space_file_not_found', `Shared space file not found: ${fileId}`)
    }
    const meta = mapSpaceFile(row)
    const bytes = await this.storage.readStoredFile(String(row.storage_rel_path), meta.sha256)
    return { meta, bytes }
  }

  async getSpaceFileForBridge(fileId: string): Promise<{ meta: SpaceFile; bytes: Uint8Array }> {
    const { rows } = await this.pool.query(`SELECT * FROM space_files WHERE id = $1`, [fileId])
    const row = rows[0]
    if (!row) {
      throw new HttpError(404, 'space_file_not_found', `Shared space file not found: ${fileId}`)
    }
    const meta = mapSpaceFile(row)
    const bytes = await this.storage.readStoredFile(String(row.storage_rel_path), meta.sha256)
    return { meta, bytes }
  }

  async deleteSpaceFileAsCustomer(
    subject: string,
    fileId: string,
  ): Promise<{ deleted: true; id: string }> {
    const { rows } = await this.pool.query(`SELECT * FROM space_files WHERE id = $1`, [fileId])
    const row = rows[0]
    if (!row) {
      throw new HttpError(404, 'space_file_not_found', `Shared space file not found: ${fileId}`)
    }
    if (row.scope === 'shared_studio') {
      throw new HttpError(
        403,
        'forbidden',
        'Studio shared files are read-only and cannot be deleted by customers',
      )
    }
    if (String(row.owner_subject) !== subject) {
      throw new HttpError(404, 'space_file_not_found', `Shared space file not found: ${fileId}`)
    }

    await this.pool.query(`DELETE FROM space_files WHERE id = $1 AND owner_subject = $2`, [
      fileId,
      subject,
    ])
    await this.storage.deleteStoredFile(String(row.storage_rel_path))
    return { deleted: true, id: fileId }
  }

  async deleteStudioSpaceFile(fileId: string): Promise<{ deleted: true; id: string }> {
    const { rows } = await this.pool.query(
      `SELECT * FROM space_files WHERE id = $1 AND scope = 'shared_studio'`,
      [fileId],
    )
    const row = rows[0]
    if (!row) {
      throw new HttpError(404, 'space_file_not_found', `Studio shared file not found: ${fileId}`)
    }
    await this.pool.query(`DELETE FROM space_files WHERE id = $1 AND scope = 'shared_studio'`, [
      fileId,
    ])
    await this.storage.deleteStoredFile(String(row.storage_rel_path))
    return { deleted: true, id: fileId }
  }

  async promoteProjectFileToSharedSpace(
    expectedAccess: string | ProjectAccessContext | undefined,
    projectId: string,
    fileId: string,
    rawOpts: unknown = {},
    options: {
      uploadedBy?: 'customer' | 'agent' | 'admin'
      targetScope?: SharedSpaceScope
      maxFileBytes?: number
    } = {},
  ): Promise<{ spaceFile: SpaceFile; deduplicated: boolean }> {
    const opts = PromoteProjectFileRequestSchema.parse(rawOpts ?? {})
    const project = await this.getProjectOrThrow(projectId, expectedAccess)
    const { meta, bytes } = await this.getFileForDownload(projectId, fileId, expectedAccess)

    const targetScope: SharedSpaceScope = options.targetScope ?? 'shared_customer'
    const actingSubject =
      expectedAccess === undefined
        ? project.subject
        : typeof expectedAccess === 'string'
          ? expectedAccess
          : expectedAccess.subject
    const ownerSubject =
      targetScope === 'shared_studio'
        ? null
        : this.getWorkspaceAccess() === 'operator_shared'
          ? actingSubject
          : project.subject
    const targetPath = opts.targetPath ?? meta.filename
    const targetFilename = opts.targetPath ? path.posix.basename(opts.targetPath) : meta.filename

    const validated = this.validateAndNormalizeSpaceUpload({
      relativePath: targetPath,
      filename: targetFilename,
      mimeType: meta.mimeType,
      data: bytes,
      maxFileBytes: options.maxFileBytes,
    })

    // Clean deduplication: if identical SHA-256 + filename already exists in target shared space, return it
    const existingRes =
      targetScope === 'shared_studio'
        ? await this.pool.query(
            `SELECT * FROM space_files
             WHERE scope = 'shared_studio' AND owner_subject IS NULL AND sha256 = $1 AND filename = $2
             ORDER BY updated_at DESC LIMIT 1`,
            [meta.sha256, validated.filename],
          )
        : await this.pool.query(
            `SELECT * FROM space_files
             WHERE scope = 'shared_customer' AND owner_subject = $1 AND sha256 = $2 AND filename = $3
             ORDER BY updated_at DESC LIMIT 1`,
            [ownerSubject, meta.sha256, validated.filename],
          )

    if (existingRes.rows[0]) {
      return { spaceFile: mapSpaceFile(existingRes.rows[0]), deduplicated: true }
    }

    const spaceFile = await this.uploadSpaceFile({
      scope: targetScope,
      ownerSubject,
      relativePath: validated.normalizedPath,
      filename: validated.filename,
      mimeType: validated.mimeType,
      uploadedBy: options.uploadedBy ?? 'customer',
      description: opts.description,
      tags: opts.tags,
      data: bytes,
      expectedSha256: meta.sha256,
      maxFileBytes: options.maxFileBytes,
    })
    return { spaceFile, deduplicated: false }
  }

  async promoteProjectFileFromBridge(
    projectId: string,
    rawBody: unknown,
    maxFileBytes?: number,
  ): Promise<{ spaceFile: SpaceFile; deduplicated: boolean }> {
    const body = BridgePromoteSpaceFileRequestSchema.parse(rawBody)
    return this.promoteProjectFileToSharedSpace(
      undefined,
      projectId,
      body.fileId,
      {
        targetPath: body.targetPath,
        description: body.description,
        tags: body.tags,
      },
      {
        uploadedBy: 'agent',
        targetScope: body.scope,
        maxFileBytes,
      },
    )
  }

  async getProjectSpacesForBridge(projectId: string): Promise<BridgeProjectSpacesResponse> {
    const project = await this.getProjectOrThrow(projectId)
    const shared = await this.listSharedSpaces(project.subject)
    const projectFiles = await this.listProjectFiles(projectId)
    return {
      projectId: project.id,
      ownerSubject: project.subject,
      sharedStudio: shared.studioFiles,
      sharedCustomer: shared.customerFiles,
      projectFiles,
    }
  }

  // ---- Events & Interactive Cards ------------------------------------------------------------------------

  async getEvents(
    projectId: string,
    options: {
      afterSeq?: number
      limit?: number
      expectedSubject?: string | ProjectAccessContext
    } = {},
  ): Promise<{
    projectId: string
    events: ProjectEvent[]
    lastSeq: number
    hasMore: boolean
  }> {
    await this.getProjectOrThrow(projectId, options.expectedSubject)
    const afterSeq = Math.max(0, Math.floor(options.afterSeq ?? 0))
    const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 100)))

    const { rows } = await this.pool.query(
      `SELECT * FROM project_events
       WHERE project_id = $1 AND seq > $2
       ORDER BY seq ASC
       LIMIT $3`,
      [projectId, afterSeq, limit + 1],
    )
    const hasMore = rows.length > limit
    const pageRows = hasMore ? rows.slice(0, limit) : rows
    const events = pageRows.map(mapProjectEvent)
    const lastSeq = events.length > 0 ? events[events.length - 1]!.seq : afterSeq

    return { projectId, events, lastSeq, hasMore }
  }

  private async appendEventTx(
    client: PoolClient,
    projectId: string,
    actor: ProjectEvent['actor'],
    payload: EventPayload,
    idempotencyKey?: string,
  ): Promise<{ event: ProjectEvent; deduplicated: boolean }> {
    if (idempotencyKey) {
      const existing = await client.query(
        `SELECT * FROM project_events WHERE project_id = $1 AND idempotency_key = $2`,
        [projectId, idempotencyKey],
      )
      if (existing.rows[0]) {
        return { event: mapProjectEvent(existing.rows[0]), deduplicated: true }
      }
    }

    const eventId = `evt_${randomUUID().slice(0, 12)}`
    const cardId = payload.kind === 'card' ? payload.cardId : null
    const cardStatus = payload.kind === 'card' ? payload.status : null
    const actorMeta: Record<string, string> = {}
    if (actor.agentRole) actorMeta.agentRole = actor.agentRole
    if (actor.agentLabel) actorMeta.agentLabel = actor.agentLabel
    if (actor.waveId) actorMeta.waveId = actor.waveId
    if (actor.dispatchId) actorMeta.dispatchId = actor.dispatchId

    const { rows } = await client.query(
      `INSERT INTO project_events (
         id, project_id, actor_role, actor_id, actor_name, actor_meta,
         payload, card_id, card_status, idempotency_key, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, $10, NOW())
       RETURNING *`,
      [
        eventId,
        projectId,
        actor.role,
        actor.id,
        actor.name ?? null,
        JSON.stringify(actorMeta),
        JSON.stringify(payload),
        cardId,
        cardStatus,
        idempotencyKey ?? null,
      ],
    )
    const event = mapProjectEvent(rows[0]!)

    await client.query(
      `UPDATE projects SET last_event_seq = $2, updated_at = NOW() WHERE id = $1`,
      [projectId, event.seq],
    )
    return { event, deduplicated: false }
  }

  async postCustomerMessage(
    projectId: string,
    expectedAccess: string | ProjectAccessContext,
    actorName: string | null,
    input: {
      body: string
      format?: 'plain' | 'markdown'
      lane?: EventLane
      attachments?: EventAttachment[]
      stagedAnnotationIds?: string[]
      stagedFileIds?: string[]
      idempotencyKey?: string
    },
  ): Promise<{ event: ProjectEvent; deduplicated: boolean }> {
    const attachments = input.attachments ?? []
    const stagedAnnotationIds = Array.from(
      new Set((input.stagedAnnotationIds ?? []).map((id) => id.trim()).filter(Boolean)),
    ).slice(0, 100)
    const stagedFileIds = Array.from(
      new Set((input.stagedFileIds ?? []).map((id) => id.trim()).filter(Boolean)),
    ).slice(0, 100)
    const trimmed = input.body.trim()
    let fallbackBody = ''
    if (!trimmed) {
      if (stagedAnnotationIds.length > 0 || stagedFileIds.length > 0) {
        const parts: string[] = []
        if (stagedAnnotationIds.length > 0) parts.push(`${stagedAnnotationIds.length} 处文档标记`)
        if (stagedFileIds.length > 0) parts.push(`${stagedFileIds.length} 份新资料`)
        fallbackBody = `请一并处理已暂存的 ${parts.join('和')}。`
      } else if (attachments.length > 0) {
        fallbackBody = '[语音消息]'
      }
    }
    const normalizedBody = trimmed || fallbackBody
    if (!normalizedBody) {
      throw new HttpError(400, 'empty_message', 'Message body cannot be empty')
    }

    let result: {
      event: ProjectEvent
      deduplicated: boolean
      unblockedEvents: ProjectEvent[]
      updatedUsageSummary: ProjectUsageSummary | null
    }
    try {
      result = await withTransaction(this.pool, async (client) => {
        const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
          projectId,
        ])
        if (!projRes.rows[0]) {
          throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
        }
        const project = this.mapProjectRow(projRes.rows[0])
        const actingSubject = this.requireProjectAccess(project, expectedAccess)
        const subject = project.subject
        if (input.idempotencyKey) {
          const existing = await client.query(
            `SELECT * FROM project_events WHERE project_id = $1 AND idempotency_key = $2`,
            [project.id, input.idempotencyKey],
          )
          if (existing.rows[0]) {
            return {
              event: mapProjectEvent(existing.rows[0]),
              deduplicated: true,
              unblockedEvents: [] as ProjectEvent[],
              updatedUsageSummary: null as ProjectUsageSummary | null,
            }
          }
        }
        if (projRes.rows[0].purged_at) {
          throw new HttpError(
            409,
            'project_purged',
            `Project ${project.id} has been purged and can no longer accept messages`,
          )
        }
        if (project.status === 'cancelled' || project.status === 'completed') {
          throw new HttpError(
            409,
            'project_closed',
            `Project ${project.id} is ${project.status} and can no longer accept messages`,
          )
        }

        const quotaCheck = await this.assertProjectQuotaAllowsExecutionTx(
          client,
          projRes.rows[0],
          subject,
        )

        if (attachments.length > 0) {
          const fileIds = attachments.map((att) => att.fileId)
          const fileCheck = await client.query(
            `SELECT id FROM sandbox_files
             WHERE project_id = $1 AND purged_at IS NULL AND id = ANY($2::text[])`,
            [project.id, fileIds],
          )
          const foundIds = new Set(fileCheck.rows.map((r) => String(r.id)))
          const missingId = fileIds.find((id) => !foundIds.has(id))
          if (missingId) {
            throw new HttpError(404, 'file_not_found', `Attachment file not found: ${missingId}`)
          }
        }

        const metaObj: Record<string, unknown> = {}
        if (stagedAnnotationIds.length > 0) {
          const annCheck = await client.query(
            `SELECT id FROM project_annotations WHERE project_id = $1 AND id = ANY($2::text[])`,
            [project.id, stagedAnnotationIds],
          )
          const validAnnIds = annCheck.rows.map((r) => String(r.id))
          if (validAnnIds.length > 0) {
            metaObj.stagedAnnotationIds = validAnnIds
          }
        }
        if (stagedFileIds.length > 0) {
          const sfCheck = await client.query(
            `SELECT id, filename, area, path FROM sandbox_files
             WHERE project_id = $1 AND purged_at IS NULL AND id = ANY($2::text[])`,
            [project.id, stagedFileIds],
          )
          const validFileIds = sfCheck.rows.map((r) => String(r.id))
          if (validFileIds.length > 0) {
            metaObj.stagedFileIds = validFileIds
            metaObj.stagedFiles = sfCheck.rows.map((r) => ({
              fileId: String(r.id),
              filename: String(r.filename),
              area: String(r.area),
              path: String(r.path),
            }))
          }
        }

        const appended = await this.appendEventTx(
          client,
          project.id,
          { role: 'customer', id: actingSubject, name: actorName ?? undefined },
          {
            kind: 'text',
            body: normalizedBody,
            format: input.format ?? 'plain',
            attachments,
            ...(input.lane ? { lane: input.lane } : {}),
            ...(Object.keys(metaObj).length > 0 ? { meta: metaObj } : {}),
          },
          input.idempotencyKey,
        )
        return {
          ...appended,
          unblockedEvents: quotaCheck.unblockedEvents,
          updatedUsageSummary: quotaCheck.updatedUsageSummary,
        }
      })
    } catch (err) {
      if (err instanceof HttpError && err.details?.syncBlocked) {
        await this.markProjectBlockedInsufficientCredits(projectId)
      } else if (err instanceof HttpError && err.details?.syncMemberBlocked) {
        await this.markProjectBlockedMemberLimit(projectId)
      }
      throw err
    }

    for (const evt of result.unblockedEvents) {
      this.notifyProject(projectId, evt)
    }
    if (result.updatedUsageSummary) {
      this.notifyUsageStatus(projectId, result.updatedUsageSummary)
    }
    if (!result.deduplicated) {
      this.notifyProject(projectId, result.event)
    }
    return { event: result.event, deduplicated: result.deduplicated }
  }

  async postAgentEvent(
    projectId: string,
    agentIdHeader: string | undefined,
    rawBody: unknown,
  ): Promise<{ event: ProjectEvent; deduplicated: boolean }> {
    const body = PostAgentEventInputSchema.parse(rawBody)

    const result = await withTransaction(this.pool, async (client) => {
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!projRes.rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const project = this.mapProjectRow(projRes.rows[0])
      const agentId = agentIdHeader ?? project.claimedBy ?? 'agent'

      let payload: EventPayload
      let nextStatus = project.status
      let nextStageId = project.currentStageId
      let shouldUpdateStageOrStatus = false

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
          nextStatus = 'awaiting_customer'
          shouldUpdateStageOrStatus = true
        }
      } else {
        payload = body.payload
        if (body.payload.kind === 'milestone') {
          nextStageId = body.payload.stageId
          if (nextStatus === 'claimed') nextStatus = 'in_progress'
          shouldUpdateStageOrStatus = true
        }
      }

      const actorName = body.actor?.name?.trim() || undefined
      const actor: ProjectEvent['actor'] = {
        role: 'agent',
        id: agentId,
        ...(actorName ? { name: actorName } : {}),
        ...(body.actor?.agentRole ? { agentRole: body.actor.agentRole } : {}),
        ...(body.actor?.agentLabel ? { agentLabel: body.actor.agentLabel } : {}),
        ...(body.actor?.waveId ? { waveId: body.actor.waveId } : {}),
        ...(body.actor?.dispatchId ? { dispatchId: body.actor.dispatchId } : {}),
      }

      const appended = await this.appendEventTx(
        client,
        project.id,
        actor,
        payload,
        body.idempotencyKey,
      )

      if (!appended.deduplicated && shouldUpdateStageOrStatus) {
        await client.query(
          `UPDATE projects SET status = $2, current_stage_id = $3, updated_at = NOW() WHERE id = $1`,
          [project.id, nextStatus, nextStageId],
        )
      }
      return appended
    })

    if (!result.deduplicated) {
      this.notifyProject(projectId, result.event)
    }
    return result
  }

  async publishDeliverables(
    projectId: string,
    agentIdHeader: string | undefined,
    rawBody: unknown,
  ): Promise<{
    event: ProjectEvent
    deliverables: DeliverableFileRef[]
    settledHold: CreditHold | null
    ledgerEntry: CreditLedgerEntry | null
  }> {
    const body = PublishDeliverablesRequestSchema.parse(rawBody)

    const result = await withTransaction(this.pool, async (client) => {
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!projRes.rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const project = this.mapProjectRow(projRes.rows[0])
      const agentId = agentIdHeader ?? project.claimedBy ?? 'agent'

      if (body.idempotencyKey) {
        const dupRes = await client.query(
          `SELECT * FROM project_events WHERE project_id = $1 AND idempotency_key = $2`,
          [project.id, body.idempotencyKey],
        )
        if (dupRes.rows[0]) {
          const existingEvt = mapProjectEvent(dupRes.rows[0])
          let existingHold: CreditHold | null = null
          let existingDeliverables: DeliverableFileRef[] = []
          if (
            existingEvt.payload.kind === 'card' &&
            existingEvt.payload.card.type === 'deliverable_bundle'
          ) {
            existingDeliverables = existingEvt.payload.card.files
            if (existingEvt.payload.card.settleHoldId) {
              const hRes = await client.query(`SELECT * FROM credit_holds WHERE id = $1`, [
                existingEvt.payload.card.settleHoldId,
              ])
              if (hRes.rows[0]) existingHold = mapCreditHold(hRes.rows[0])
            }
          }
          return {
            event: existingEvt,
            deliverables: existingDeliverables,
            settledHold: existingHold,
            ledgerEntry: null,
            deduplicated: true,
          }
        }
      }

      const deliverables: DeliverableFileRef[] = []
      for (const ref of body.files) {
        const fileRes = await client.query(
          `SELECT * FROM sandbox_files WHERE id = $1 AND project_id = $2 AND purged_at IS NULL`,
          [ref.fileId, project.id],
        )
        if (!fileRes.rows[0]) {
          throw new HttpError(404, 'file_not_found', `Deliverable file not found: ${ref.fileId}`)
        }
        const meta = mapSandboxFile(fileRes.rows[0])
        deliverables.push({
          fileId: meta.id,
          filename: meta.filename,
          path: meta.path,
          mimeType: meta.mimeType,
          bytes: meta.bytes,
          sha256: meta.sha256,
          role: ref.role,
          description: ref.description,
        })
      }

      const priorBundlesRes = await client.query(
        `SELECT COUNT(*)::int AS cnt
         FROM project_events
         WHERE project_id = $1
           AND payload->>'kind' = 'card'
           AND payload->'card'->>'type' = 'deliverable_bundle'`,
        [project.id],
      )
      const revisionNumber = body.revisionNumber ?? Number(priorBundlesRes.rows[0]?.cnt ?? 0)

      const priorRevRes = await client.query(
        `SELECT COUNT(*)::int AS cnt
         FROM project_events
         WHERE project_id = $1
           AND payload->>'kind' = 'card_response'
           AND payload->>'cardType' = 'deliverable_bundle'
           AND payload->>'action' = 'request_changes'`,
        [project.id],
      )
      const priorRevisionsUsed = Number(priorRevRes.rows[0]?.cnt ?? 0)
      const outcomeFees = this.container.pricingPolicy?.outcomeFees
      const includedFreeRevisions = outcomeFees?.includedFreeRevisions ?? 0
      const includedRevisionsRemaining =
        body.includedRevisionsRemaining ??
        (outcomeFees ? Math.max(0, includedFreeRevisions - priorRevisionsUsed) : undefined)
      const billingCtx = await this.resolveProjectBillingContextTx(client, projRes.rows[0], {
        lockSubscription: false,
      })
      const activePassWaivesFee = Boolean(
        billingCtx.subscription &&
          billingCtx.subscription.monthlyTokensTotal > billingCtx.subscription.monthlyTokensUsed &&
          (billingCtx.matchedPlan ? billingCtx.matchedPlan.waiveOutcomeFee : true),
      )
      const flatRevisionFeeWaived = Boolean(
        this.getBillingMode() === 'payg' ||
          activePassWaivesFee ||
          project.usageSummary?.flatRevisionFeeWaived,
      )
      const nextRevisionFeeCredits = flatRevisionFeeWaived
        ? 0
        : (body.nextRevisionFeeCredits ??
          (outcomeFees
            ? priorRevisionsUsed >= includedFreeRevisions
              ? outcomeFees.revisionRequestCredits
              : 0
            : undefined))

      let settledHold: CreditHold | null = null
      let ledgerEntry: CreditLedgerEntry | null = null
      let nextActiveHoldId = project.activeHoldId

      const holdIdToSettle =
        body.settleHoldId ??
        (this.container.pricingPolicy?.settleOnDeliverablePublish
          ? project.activeHoldId ?? undefined
          : undefined)

      if (holdIdToSettle) {
        const settled = await this.settleHoldTx(
          client,
          holdIdToSettle,
          project.id,
          `Settle hold on deliverable ${body.version} (${project.id})`,
          body.idempotencyKey ? `settle:${body.idempotencyKey}` : `settle:${holdIdToSettle}`,
        )
        settledHold = settled.hold
        ledgerEntry = settled.entry
        if (nextActiveHoldId === holdIdToSettle) {
          nextActiveHoldId = null
        }
      }

      const cardId = `crd_${randomUUID().slice(0, 12)}`
      const { event, deduplicated } = await this.appendEventTx(
        client,
        project.id,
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
            revisionNumber,
            includedRevisionsRemaining,
            nextRevisionFeeCredits,
            settleHoldId: settledHold?.id,
            settledCredits: settledHold?.amountCredits,
            acceptLabel: 'Accept Deliverables',
            requestChangesLabel: 'Request Changes',
            ...(body.contributors !== undefined ? { contributors: body.contributors } : {}),
          },
        },
        body.idempotencyKey,
      )

      if (!deduplicated) {
        await client.query(
          `UPDATE projects SET status = 'delivered', active_hold_id = $2, updated_at = NOW() WHERE id = $1`,
          [project.id, nextActiveHoldId],
        )

        await enqueueTelemetryEvent(client, {
          idempotencyKey: `deliverable:${event.id}`,
          occurredAt: event.createdAt,
          eventType: 'order.delivered',
          externalOrderId: project.id,
          customerRef: project.subject,
          revenueFen: 0,
          creditsDelta: 0,
          status: 'delivered',
          dimensions: {
            ...this.telemetryBaseDimensions(),
            version: body.version,
            revisionNumber,
            fileCount: deliverables.length,
          },
        })

        if (settledHold && ledgerEntry) {
          await enqueueTelemetryEvent(client, {
            idempotencyKey: `ledger:${ledgerEntry.id}`,
            occurredAt: ledgerEntry.createdAt,
            eventType: 'outcome.settled',
            externalOrderId: project.id,
            customerRef: project.subject,
            revenueFen: 0,
            creditsDelta: ledgerEntry.amountCredits,
            status: 'settled',
            dimensions: {
              ...this.telemetryBaseDimensions(),
              holdId: settledHold.id,
              source: 'publish_deliverables',
            },
          })
        }
      }

      return { event, deliverables, settledHold, ledgerEntry, deduplicated }
    })

    if (!result.deduplicated) {
      this.notifyProject(projectId, result.event)
    }
    return {
      event: result.event,
      deliverables: result.deliverables,
      settledHold: result.settledHold,
      ledgerEntry: result.ledgerEntry,
    }
  }

  async proposeVault(
    projectId: string,
    agentIdHeader: string | undefined,
    rawBody: unknown,
  ): Promise<{ event: ProjectEvent; deduplicated: boolean }> {
    const body = ProposeVaultRequestSchema.parse(rawBody)

    const result = await withTransaction(this.pool, async (client) => {
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!projRes.rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const project = this.mapProjectRow(projRes.rows[0])
      const agentId = agentIdHeader ?? project.claimedBy ?? 'agent'
      const cardId = `crd_${randomUUID().slice(0, 12)}`

      return this.appendEventTx(
        client,
        project.id,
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
    })

    if (!result.deduplicated) {
      this.notifyProject(projectId, result.event)
    }
    return result
  }

  async respondToCard(
    projectId: string,
    cardId: string,
    expectedAccess: string | ProjectAccessContext,
    rawBody: unknown,
  ): Promise<{
    event: ProjectEvent
    creditHold: CreditHold | null
    creditLedgerEntry: CreditLedgerEntry | null
    committedVaultItems: VaultItem[]
  }> {
    const body = RespondCardRequestSchema.parse(rawBody)

    let result: {
      event: ProjectEvent
      creditHold: CreditHold | null
      creditLedgerEntry: CreditLedgerEntry | null
      committedVaultItems: VaultItem[]
      deduplicated: boolean
      unblockedEvents: ProjectEvent[]
      updatedUsageSummary: ProjectUsageSummary | null
      enqueuedCallback: boolean
    }
    try {
      result = await withTransaction(this.pool, async (client) => {
        const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
          projectId,
        ])
        if (!projRes.rows[0]) {
          throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
        }
        const project = this.mapProjectRow(projRes.rows[0])
        const actingSubject = this.requireProjectAccess(project, expectedAccess)
        const subject = project.subject

        // Idempotent replay check FIRST before state guards or side effects
        if (body.idempotencyKey) {
          const dupRes = await client.query(
            `SELECT * FROM project_events WHERE project_id = $1 AND idempotency_key = $2`,
            [project.id, body.idempotencyKey],
          )
          if (dupRes.rows[0]) {
            const existingEvt = mapProjectEvent(dupRes.rows[0])
            let existingHold: CreditHold | null = null
            if (existingEvt.payload.kind === 'card_response' && existingEvt.payload.creditHoldId) {
              const hRes = await client.query(`SELECT * FROM credit_holds WHERE id = $1`, [
                existingEvt.payload.creditHoldId,
              ])
              if (hRes.rows[0]) existingHold = mapCreditHold(hRes.rows[0])
            }
            return {
              event: existingEvt,
              creditHold: existingHold,
              creditLedgerEntry: null,
              committedVaultItems: [],
              deduplicated: true,
              unblockedEvents: [] as ProjectEvent[],
              updatedUsageSummary: null as ProjectUsageSummary | null,
              enqueuedCallback: false,
            }
          }
        }

        if (projRes.rows[0].purged_at) {
          throw new HttpError(
            409,
            'project_purged',
            `Project ${project.id} has been purged and can no longer accept card responses`,
          )
        }

        const cardEventRes = await client.query(
          `SELECT * FROM project_events
           WHERE project_id = $1 AND card_id = $2
           ORDER BY seq DESC
           LIMIT 1
           FOR UPDATE`,
          [project.id, cardId],
        )
        const cardRow = cardEventRes.rows[0]
        if (!cardRow) {
          throw new HttpError(404, 'card_not_found', `Card not found: ${cardId}`)
        }
        const cardPayload = cardRow.payload as Extract<EventPayload, { kind: 'card' }>
        if (
          cardPayload.card.type === 'approval_gate' &&
          cardPayload.card.approvalStatus === 'recovered_upstream'
        ) {
          throw new HttpError(
            409,
            'recovered_upstream',
            `Signal case for card ${cardId} has already recovered upstream`,
          )
        }

        if (project.status === 'cancelled' || project.status === 'completed') {
          throw new HttpError(
            409,
            'project_closed',
            `Project ${project.id} is ${project.status} and can no longer accept card responses`,
          )
        }

        if (cardRow.card_status !== 'open' || cardPayload.status !== 'open') {
          throw new HttpError(
            409,
            'card_already_responded',
            `Card ${cardId} is no longer open (status=${String(cardRow.card_status ?? cardPayload.status)})`,
          )
        }
        const card: InteractiveCard = cardPayload.card

        if (card.type === 'approval_gate') {
          const effectiveDelegationLevel = this.getEffectiveDelegationLevel()
          if (effectiveDelegationLevel === 'shadow' && body.action === 'approve') {
            throw new HttpError(
              403,
              'shadow_mode_read_only',
              'Shadow delegation level is read-only and blocks approval execution',
            )
          }
          if (
            this.container.gatePolicy?.requireReasonOnReject &&
            body.action === 'reject' &&
            !body.comment?.trim()
          ) {
            throw new HttpError(
              400,
              'reject_reason_required',
              'A reason comment is required when rejecting this approval gate',
            )
          }
        }

        // Quota gate ONLY on AI-triggering actions; NEVER block accept, reject, commit_vault, dismiss, acknowledge!
        const quotaCheck = AI_TRIGGERING_CARD_ACTIONS.has(body.action)
          ? await this.assertProjectQuotaAllowsExecutionTx(client, projRes.rows[0], subject)
          : {
              flatRevisionFeeWaived: Boolean(project.usageSummary?.flatRevisionFeeWaived),
              unblockedEvents: [] as ProjectEvent[],
              updatedUsageSummary: null as ProjectUsageSummary | null,
            }

        const billingCtx = await this.resolveProjectBillingContextTx(client, projRes.rows[0], {
          lockSubscription: false,
        })
        const walletSubject = billingCtx.walletSubject
        const outcomeFeeWaived = Boolean(
          this.getBillingMode() === 'payg' ||
            (billingCtx.subscription &&
              billingCtx.subscription.monthlyTokensTotal >
                billingCtx.subscription.monthlyTokensUsed &&
              (billingCtx.matchedPlan ? billingCtx.matchedPlan.waiveOutcomeFee : true)),
        )

        let creditHold: CreditHold | null = null
        let creditLedgerEntry: CreditLedgerEntry | null = null
        const committedVaultItems: VaultItem[] = []
        let chargedCredits: number | undefined
        let nextStatus: ProjectStatus = project.status
        let nextActiveHoldId = project.activeHoldId
        let nextMountedVaultProfileId = project.mountedVaultProfileId
        let nextUploadUnlocked = project.uploadUnlocked
        let nextPaymentStatus = project.paymentStatus
        let updatedCardApprovalStatus: ApprovalStatus | undefined
        let nextIntakeData: Record<string, unknown> | null = null
        let enqueuedCallback = false

        if (card.type === 'approval_gate') {
          const scRes = await client.query(
            `SELECT * FROM signal_cases WHERE project_id = $1 FOR UPDATE`,
            [project.id],
          )
          const signalCaseRow = scRes.rows[0] ?? null
          const nowIso = new Date().toISOString()
          const effectiveDelegationLevel = this.getEffectiveDelegationLevel()

          const mustHold = Boolean(
            !outcomeFeeWaived &&
              card.quote &&
              card.quote.credits > 0 &&
              (card.requireCreditHold || project.workflowMode === 'consult'),
          )
          if (body.action === 'approve' && mustHold && card.quote) {
            if (project.activeHoldId) {
              const activeHoldRes = await client.query(
                `SELECT status FROM credit_holds WHERE id = $1 FOR UPDATE`,
                [project.activeHoldId],
              )
              if (activeHoldRes.rows[0]?.status === 'held') {
                throw new HttpError(
                  409,
                  'active_hold_exists',
                  `Project ${project.id} already has an active credit hold (${project.activeHoldId})`,
                )
              }
            }
            const held = await this.holdCreditsTx(client, {
              subject: walletSubject,
              projectId: project.id,
              cardId,
              amountCredits: card.quote.credits,
              reason: `Hold for approval_gate ${cardId}`,
              idempotencyKey: body.idempotencyKey
                ? `hold:${project.id}:${body.idempotencyKey}`
                : `hold:${cardId}`,
            })
            creditHold = held.hold
            creditLedgerEntry = held.entry
            nextActiveHoldId = held.hold.id
            nextUploadUnlocked = true
            nextPaymentStatus = 'held'
            nextStatus = 'in_progress'
          } else if (body.action === 'reject') {
            if (nextActiveHoldId) {
              await this.releaseHoldTx(
                client,
                nextActiveHoldId,
                `Release hold on reject ${cardId}`,
                `release:${cardId}`,
              )
              nextActiveHoldId = null
            }
            nextStatus = 'cancelled'
            updatedCardApprovalStatus = 'rejected'
            if (signalCaseRow) {
              await client.query(
                `UPDATE signal_cases SET status = 'closed', updated_at = NOW() WHERE id = $1`,
                [String(signalCaseRow.id)],
              )
              nextIntakeData = updateSignalCaseIntakeData(project.intakeData, {
                status: 'closed',
                lastDecision: {
                  decision: 'rejected',
                  operatorSubject: actingSubject,
                  reason: body.comment?.trim() || null,
                  decidedAt: nowIso,
                  cardId,
                },
              })
            }
          } else if (body.action === 'approve') {
            nextUploadUnlocked = true
            nextPaymentStatus = creditHold ? 'held' : outcomeFeeWaived ? 'waived' : 'paid'
            nextStatus = 'in_progress'
            updatedCardApprovalStatus = 'approved'
          } else {
            nextStatus = 'in_progress'
          }

          if (body.action === 'approve') {
            const callbackMode = this.approvalCallbackConfig.mode
            const callbackUrl = this.approvalCallbackConfig.url
            const hasOutboundCallback = callbackMode !== 'none' && Boolean(callbackUrl)

            if (signalCaseRow) {
              const nextCaseStatus =
                hasOutboundCallback || this.container.gatePolicy?.callbackProtocol !== 'none'
                  ? 'mitigated'
                  : 'resolved'
              await client.query(
                `UPDATE signal_cases SET status = $2, updated_at = NOW() WHERE id = $1`,
                [String(signalCaseRow.id), nextCaseStatus],
              )
              nextIntakeData = updateSignalCaseIntakeData(project.intakeData, {
                status: nextCaseStatus,
                lastDecision: {
                  decision: 'approved',
                  operatorSubject: actingSubject,
                  reason: body.comment?.trim() || null,
                  decidedAt: nowIso,
                  cardId,
                  delegationLevel: effectiveDelegationLevel,
                },
              })
            }

            if (hasOutboundCallback && callbackUrl) {
              const callbackId = `cbk_${randomUUID().slice(0, 12)}`
              const requestId = `req_${randomUUID().slice(0, 16)}`
              const proposed = (card.proposedAction ?? {}) as Record<string, unknown>

              const callbackPayload: Record<string, unknown> =
                callbackMode === 'store_operator'
                  ? {
                      operationId:
                        typeof proposed.operationId === 'string' && proposed.operationId.trim()
                          ? proposed.operationId.trim()
                          : randomUUID(),
                      channelId: proposed.channelId ?? null,
                      expectedStatus: proposed.expectedStatus ?? null,
                      status: proposed.status ?? proposed.toStatus ?? null,
                      operatorSubject: actingSubject,
                      reason: body.comment?.trim() || null,
                      caseId: signalCaseRow ? String(signalCaseRow.id) : null,
                      decidedAt: nowIso,
                    }
                  : {
                      eventType: 'container.approval.decided.v1',
                      projectId: project.id,
                      cardId,
                      caseId: signalCaseRow ? String(signalCaseRow.id) : null,
                      decision: 'approved',
                      reason: body.comment?.trim() || null,
                      operatorSubject: actingSubject,
                      decidedAt: nowIso,
                      proposedAction: card.proposedAction ?? null,
                      delegationLevel: effectiveDelegationLevel,
                      zeroSecretIsolated: true,
                    }

              const insertedCbk = await client.query(
                `INSERT INTO approval_callbacks (
                   id, project_id, card_id, case_id, decision, callback_mode, callback_url,
                   request_id, payload, status, next_attempt_at, created_at, updated_at
                 ) VALUES (
                   $1, $2, $3, $4, 'approved', $5, $6,
                   $7, $8::jsonb, 'pending', NOW(), NOW(), NOW()
                 )
                 ON CONFLICT (project_id, card_id) DO NOTHING
                 RETURNING id`,
                [
                  callbackId,
                  project.id,
                  cardId,
                  signalCaseRow ? String(signalCaseRow.id) : null,
                  callbackMode,
                  callbackUrl,
                  requestId,
                  JSON.stringify(callbackPayload),
                ],
              )
              if ((insertedCbk.rowCount ?? insertedCbk.rows.length) > 0) {
                enqueuedCallback = true
              }
            }
          }
        } else if (card.type === 'clarification_form') {
          nextStatus = 'in_progress'
        } else if (card.type === 'deliverable_bundle' && body.action === 'accept') {
          if (nextActiveHoldId) {
            const activeHoldRes = await client.query(
              `SELECT status FROM credit_holds WHERE id = $1 FOR UPDATE`,
              [nextActiveHoldId],
            )
            if (activeHoldRes.rows[0]?.status === 'held') {
              const settled = await this.settleHoldTx(
                client,
                nextActiveHoldId,
                project.id,
                `Settle hold on deliverable acceptance (${cardId})`,
                body.idempotencyKey
                  ? `settle:${project.id}:${body.idempotencyKey}`
                  : `settle:accept:${cardId}`,
              )
              creditHold = settled.hold
              creditLedgerEntry = settled.entry
            }
            nextActiveHoldId = null
          }
          nextStatus = 'completed'
          const closedSc = await client.query(
            `UPDATE signal_cases
             SET status = 'resolved', updated_at = NOW()
             WHERE project_id = $1 AND status IN ('open', 'mitigated')
             RETURNING id`,
            [project.id],
          )
          if (closedSc.rows[0]) {
            nextIntakeData = updateSignalCaseIntakeData(project.intakeData, {
              status: 'resolved',
              resolvedAt: new Date().toISOString(),
            })
          }
        } else if (card.type === 'deliverable_bundle' && body.action === 'request_changes') {
          const comment = body.comment?.trim()
          if (!comment) {
            throw new HttpError(
              400,
              'revision_comment_required',
              'A non-empty comment is required when requesting changes',
            )
          }

          const priorRevRes = await client.query(
            `SELECT COUNT(*)::int AS cnt
             FROM project_events
             WHERE project_id = $1
               AND payload->>'kind' = 'card_response'
               AND payload->>'cardType' = 'deliverable_bundle'
               AND payload->>'action' = 'request_changes'`,
            [project.id],
          )
          const priorRevisionsUsed = Number(priorRevRes.rows[0]?.cnt ?? 0)
          const outcomeFees = this.container.pricingPolicy?.outcomeFees
          const includedFreeRevisions = outcomeFees?.includedFreeRevisions ?? 0
          const revisionRequestCredits = outcomeFees?.revisionRequestCredits ?? 0
          const flatRevisionFeeWaived =
            outcomeFeeWaived ||
            quotaCheck.flatRevisionFeeWaived ||
            Boolean(project.usageSummary?.flatRevisionFeeWaived)
          const revisionFee = flatRevisionFeeWaived
            ? 0
            : priorRevisionsUsed >= includedFreeRevisions
              ? revisionRequestCredits
              : 0

          if (body.expectedCredits !== undefined && body.expectedCredits !== revisionFee) {
            throw new HttpError(
              409,
              'fee_mismatch',
              `Revision fee mismatch: expected ${body.expectedCredits}, actual ${revisionFee}`,
              { expectedCredits: body.expectedCredits, actualCredits: revisionFee },
            )
          }

          const billingEnabled = this.container.primitives.some(
            (p) => p.id === 'billing_credits' && p.enabled,
          )
          if (revisionFee > 0 && billingEnabled) {
            if (project.activeHoldId) {
              const activeHoldRes = await client.query(
                `SELECT status FROM credit_holds WHERE id = $1 FOR UPDATE`,
                [project.activeHoldId],
              )
              if (activeHoldRes.rows[0]?.status === 'held') {
                throw new HttpError(
                  409,
                  'active_hold_exists',
                  `Project ${project.id} already has an active credit hold (${project.activeHoldId})`,
                )
              }
            }
            const held = await this.holdCreditsTx(client, {
              subject: walletSubject,
              projectId: project.id,
              cardId,
              amountCredits: revisionFee,
              reason: `Escrow hold for revision request on ${card.version}`,
              idempotencyKey: body.idempotencyKey
                ? `hold:${project.id}:${body.idempotencyKey}`
                : `hold:rev:${cardId}:${project.lastEventSeq}`,
            })
            creditHold = held.hold
            creditLedgerEntry = held.entry
            nextActiveHoldId = held.hold.id
          }

          chargedCredits = revisionFee
          nextStatus = 'in_progress'
        } else if (card.type === 'vault_proposal' && body.action === 'commit_vault') {
          const selectedIds = new Set(
            body.approvedItemIds && body.approvedItemIds.length > 0
              ? body.approvedItemIds
              : card.items.map((i) => i.proposalItemId),
          )
          let targetProfileId = card.targetProfileId ?? nextMountedVaultProfileId

          if (targetProfileId) {
            const vpCheck = await client.query(
              `SELECT id FROM vault_profiles WHERE id = $1 AND subject = $2`,
              [targetProfileId, subject],
            )
            if (!vpCheck.rows[0]) {
              targetProfileId = null
            }
          }

          if (!targetProfileId) {
            const autoId = `vpf_${randomUUID().slice(0, 12)}`
            await client.query(
              `INSERT INTO vault_profiles (
                 id, subject, container_id, profile_type, name, metadata, created_at, updated_at
               ) VALUES ($1, $2, $3, $4, $5, '{}'::jsonb, NOW(), NOW())`,
              [
                autoId,
                subject,
                this.container.id,
                this.container.vaultSchema?.profileType ?? 'default',
                `${subject} Vault`,
              ],
            )
            targetProfileId = autoId
            nextMountedVaultProfileId = autoId
          }

          for (const proposal of card.items) {
            if (!selectedIds.has(proposal.proposalItemId)) continue
            const itemId = `vit_${randomUUID().slice(0, 12)}`
            const itemRes = await client.query(
              `INSERT INTO vault_items (
                 id, profile_id, subject, category, title, summary, content,
                 file_ids, tags, verified, expires_at, created_at, updated_at
               ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb, TRUE, $10, NOW(), NOW())
               RETURNING *`,
              [
                itemId,
                targetProfileId,
                subject,
                proposal.category,
                proposal.title,
                proposal.summary ?? null,
                JSON.stringify(proposal.content),
                JSON.stringify(proposal.sourceFileIds),
                JSON.stringify(proposal.tags),
                proposal.expiresAt ?? null,
              ],
            )
            committedVaultItems.push(mapVaultItem(itemRes.rows[0]!))
          }
        }

        // Mark original card event as responded
        const updatedCard: InteractiveCard =
          card.type === 'approval_gate' && updatedCardApprovalStatus
            ? { ...card, approvalStatus: updatedCardApprovalStatus }
            : card
        const updatedCardPayload: EventPayload = {
          ...cardPayload,
          status: 'responded',
          card: updatedCard,
        }
        await client.query(
          `UPDATE project_events SET card_status = 'responded', payload = $2::jsonb WHERE seq = $1`,
          [cardRow.seq, JSON.stringify(updatedCardPayload)],
        )

        if (nextIntakeData) {
          await client.query(
            `UPDATE projects
             SET status = $2, active_hold_id = $3, mounted_vault_profile_id = $4,
                 upload_unlocked = $5, payment_status = $6, intake_data = $7::jsonb, updated_at = NOW()
             WHERE id = $1`,
            [
              project.id,
              nextStatus,
              nextActiveHoldId,
              nextMountedVaultProfileId,
              nextUploadUnlocked,
              nextPaymentStatus,
              JSON.stringify(nextIntakeData),
            ],
          )
        } else {
          await client.query(
            `UPDATE projects
             SET status = $2, active_hold_id = $3, mounted_vault_profile_id = $4,
                 upload_unlocked = $5, payment_status = $6, updated_at = NOW()
             WHERE id = $1`,
            [
              project.id,
              nextStatus,
              nextActiveHoldId,
              nextMountedVaultProfileId,
              nextUploadUnlocked,
              nextPaymentStatus,
            ],
          )
        }

        const { event, deduplicated } = await this.appendEventTx(
          client,
          project.id,
          { role: 'customer', id: actingSubject },
          {
            kind: 'card_response',
            cardId,
            cardType: card.type,
            action: body.action,
            values: body.values,
            approvedItemIds: body.approvedItemIds,
            attachmentFileIds:
              body.attachmentFileIds && body.attachmentFileIds.length > 0
                ? body.attachmentFileIds
                : undefined,
            chargedCredits,
            comment: body.comment,
            creditHoldId: creditHold?.id,
            vaultCommitIds:
              committedVaultItems.length > 0 ? committedVaultItems.map((i) => i.id) : undefined,
          },
          body.idempotencyKey,
        )

        if (!deduplicated && card.type === 'deliverable_bundle' && body.action === 'accept') {
          if (creditLedgerEntry) {
            await enqueueTelemetryEvent(client, {
              idempotencyKey: `ledger:${creditLedgerEntry.id}`,
              occurredAt: creditLedgerEntry.createdAt,
              eventType: 'outcome.settled',
              externalOrderId: project.id,
              customerRef: project.subject,
              revenueFen: 0,
              creditsDelta: creditLedgerEntry.amountCredits,
              status: 'settled',
              dimensions: {
                ...this.telemetryBaseDimensions(),
                holdId: creditHold?.id ?? null,
                cardId,
                source: 'accept_deliverables',
              },
            })
          }

          await enqueueTelemetryEvent(client, {
            idempotencyKey: `order:completed:${project.id}:${cardId}`,
            occurredAt: event.createdAt,
            eventType: 'order.completed',
            externalOrderId: project.id,
            customerRef: project.subject,
            revenueFen: 0,
            creditsDelta: creditHold?.amountCredits ?? 0,
            status: 'completed',
            dimensions: {
              ...this.telemetryBaseDimensions(),
              cardId,
            },
          })
        }

        return {
          event,
          creditHold,
          creditLedgerEntry,
          committedVaultItems,
          deduplicated,
          unblockedEvents: quotaCheck.unblockedEvents,
          updatedUsageSummary: quotaCheck.updatedUsageSummary,
          enqueuedCallback,
        }
      })
    } catch (err) {
      if (err instanceof HttpError && err.details?.syncBlocked) {
        await this.markProjectBlockedInsufficientCredits(projectId)
      } else if (err instanceof HttpError && err.details?.syncMemberBlocked) {
        await this.markProjectBlockedMemberLimit(projectId)
      }
      throw err
    }

    for (const evt of result.unblockedEvents) {
      this.notifyProject(projectId, evt)
    }
    if (result.updatedUsageSummary) {
      this.notifyUsageStatus(projectId, result.updatedUsageSummary)
    }
    if (!result.deduplicated) {
      this.notifyProject(projectId, result.event)
    }
    if (result.enqueuedCallback) {
      this.eventsBus.emit('approval_callback_enqueued')
    }
    return {
      event: result.event,
      creditHold: result.creditHold,
      creditLedgerEntry: result.creditLedgerEntry,
      committedVaultItems: result.committedVaultItems,
    }
  }

  async devSimulatedCheckout(
    subject: string,
    input: {
      projectId: string
      cardId: string
      paymentMethod: 'alipay' | 'wxpay'
      idempotencyKey?: string
    },
  ): Promise<{
    event: ProjectEvent
    creditHold: CreditHold | null
    creditLedgerEntry: CreditLedgerEntry | null
    project: Project
    simulatedTopupCredits: number
  }> {
    const effectiveKey = input.idempotencyKey?.trim() || `devsim_${randomUUID()}`

    let result: {
      event: ProjectEvent
      creditHold: CreditHold | null
      creditLedgerEntry: CreditLedgerEntry | null
      project: Project
      simulatedTopupCredits: number
      deduplicated: boolean
      unblockedEvents: ProjectEvent[]
      updatedUsageSummary: ProjectUsageSummary | null
    }
    try {
      result = await withTransaction(this.pool, async (client) => {
        const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
          input.projectId,
        ])
        if (!projRes.rows[0]) {
          throw new HttpError(404, 'project_not_found', `Project not found: ${input.projectId}`)
        }
        const project = this.mapProjectRow(projRes.rows[0])
        if (project.subject !== subject) {
          throw new HttpError(403, 'forbidden', 'Project belongs to a different subject')
        }

        // Idempotent replay check FIRST before state guards or side effects
        const dupRes = await client.query(
          `SELECT * FROM project_events WHERE project_id = $1 AND idempotency_key = $2`,
          [project.id, effectiveKey],
        )
        if (dupRes.rows[0]) {
          const existingEvt = mapProjectEvent(dupRes.rows[0])
          let existingHold: CreditHold | null = null
          if (existingEvt.payload.kind === 'card_response' && existingEvt.payload.creditHoldId) {
            const hRes = await client.query(`SELECT * FROM credit_holds WHERE id = $1`, [
              existingEvt.payload.creditHoldId,
            ])
            if (hRes.rows[0]) existingHold = mapCreditHold(hRes.rows[0])
          }
          return {
            event: existingEvt,
            creditHold: existingHold,
            creditLedgerEntry: null,
            project,
            simulatedTopupCredits: 0,
            deduplicated: true,
            unblockedEvents: [] as ProjectEvent[],
            updatedUsageSummary: null as ProjectUsageSummary | null,
          }
        }

        if (projRes.rows[0].purged_at) {
          throw new HttpError(
            409,
            'project_purged',
            `Project ${project.id} has been purged and can no longer accept card responses`,
          )
        }
        if (project.status === 'cancelled' || project.status === 'completed') {
          throw new HttpError(
            409,
            'project_closed',
            `Project ${project.id} is ${project.status} and can no longer accept card responses`,
          )
        }

        const quotaCheck = await this.assertProjectQuotaAllowsExecutionTx(
          client,
          projRes.rows[0],
          subject,
        )

        const cardEventRes = await client.query(
          `SELECT * FROM project_events
           WHERE project_id = $1 AND card_id = $2
           ORDER BY seq DESC
           LIMIT 1
           FOR UPDATE`,
          [project.id, input.cardId],
        )
        const cardRow = cardEventRes.rows[0]
        if (!cardRow) {
          throw new HttpError(404, 'card_not_found', `Card not found: ${input.cardId}`)
        }
        const cardPayload = cardRow.payload as Extract<EventPayload, { kind: 'card' }>
        if (cardRow.card_status !== 'open' || cardPayload.status !== 'open') {
          throw new HttpError(
            409,
            'card_already_responded',
            `Card ${input.cardId} is no longer open (status=${String(cardRow.card_status ?? cardPayload.status)})`,
          )
        }
        const card: InteractiveCard = cardPayload.card
        if (card.type !== 'approval_gate') {
          throw new HttpError(
            400,
            'invalid_card_type',
            `Dev simulated checkout only supports approval_gate cards (got ${card.type})`,
          )
        }

        const billingCtx = await this.resolveProjectBillingContextTx(client, projRes.rows[0], {
          lockSubscription: false,
        })
        const walletSubject = billingCtx.walletSubject
        const acc = await this.ensureCreditAccountTx(client, walletSubject)
        const quoteCredits = card.quote?.credits ?? 0
        const neededCredits = Math.max(0, quoteCredits - acc.balanceCredits)
        let simulatedTopupCredits = 0
        let creditLedgerEntry: CreditLedgerEntry | null = null
        let topupLedgerEntry: CreditLedgerEntry | null = null

        if (neededCredits > 0) {
          const topped = await this.applyCreditDepositTx(
            client,
            walletSubject,
            'topup',
            neededCredits,
            `Dev simulated checkout (${input.paymentMethod})`,
            `devsim:${project.id}:${effectiveKey}`,
            {
              paymentMethod: input.paymentMethod,
              projectId: project.id,
              cardId: input.cardId,
              billingAccountId: billingCtx.account.id,
              actorSubject: subject,
            },
          )
          simulatedTopupCredits = neededCredits
          creditLedgerEntry = topped.entry
          topupLedgerEntry = topped.entry
        }

        let creditHold: CreditHold | null = null
        let nextActiveHoldId = project.activeHoldId
        const mustHold = Boolean(
          quoteCredits > 0 && (card.requireCreditHold || project.workflowMode === 'consult'),
        )

        if (mustHold) {
          if (project.activeHoldId) {
            const activeHoldRes = await client.query(
              `SELECT status FROM credit_holds WHERE id = $1 FOR UPDATE`,
              [project.activeHoldId],
            )
            if (activeHoldRes.rows[0]?.status === 'held') {
              throw new HttpError(
                409,
                'active_hold_exists',
                `Project ${project.id} already has an active credit hold (${project.activeHoldId})`,
              )
            }
          }
          const held = await this.holdCreditsTx(client, {
            subject: walletSubject,
            projectId: project.id,
            cardId: input.cardId,
            amountCredits: quoteCredits,
            reason: `Hold for approval_gate ${input.cardId}`,
            idempotencyKey: `hold:${project.id}:${effectiveKey}`,
          })
          creditHold = held.hold
          creditLedgerEntry = held.entry
          nextActiveHoldId = held.hold.id
        }

        const nextPaymentStatus: PaymentStatus = creditHold ? 'held' : 'paid'
        const updatedCardPayload: EventPayload = {
          ...cardPayload,
          status: 'responded',
        }
        await client.query(
          `UPDATE project_events SET card_status = 'responded', payload = $2::jsonb WHERE seq = $1`,
          [cardRow.seq, JSON.stringify(updatedCardPayload)],
        )

        const updatedProjRes = await client.query(
          `UPDATE projects
           SET status = 'in_progress', active_hold_id = $2, upload_unlocked = TRUE,
               payment_status = $3, updated_at = NOW()
           WHERE id = $1
           RETURNING *`,
          [project.id, nextActiveHoldId, nextPaymentStatus],
        )

        const { event, deduplicated } = await this.appendEventTx(
          client,
          project.id,
          { role: 'customer', id: subject },
          {
            kind: 'card_response',
            cardId: input.cardId,
            cardType: 'approval_gate',
            action: 'approve',
            creditHoldId: creditHold?.id,
          },
          effectiveKey,
        )

        if (!deduplicated) {
          const paidAmount = simulatedTopupCredits > 0 ? simulatedTopupCredits : 0
          await enqueueTelemetryEvent(client, {
            idempotencyKey: topupLedgerEntry
              ? `ledger:${topupLedgerEntry.id}`
              : `order:paid:${project.id}:${input.cardId}`,
            occurredAt: event.createdAt,
            eventType: 'order.paid',
            externalOrderId: project.id,
            customerRef: subject,
            revenueFen: paidAmount,
            creditsDelta: paidAmount,
            status: 'paid',
            dimensions: {
              ...this.telemetryBaseDimensions(),
              livemode: false,
              isSimulated: true,
              paymentMethod: input.paymentMethod,
              cardId: input.cardId,
            },
          })
        }

        const refreshedProjRes = await client.query(`SELECT * FROM projects WHERE id = $1`, [
          project.id,
        ])
        return {
          event,
          creditHold,
          creditLedgerEntry,
          project: this.mapProjectRow(refreshedProjRes.rows[0] ?? updatedProjRes.rows[0]!),
          simulatedTopupCredits,
          deduplicated,
          unblockedEvents: quotaCheck.unblockedEvents,
          updatedUsageSummary: quotaCheck.updatedUsageSummary,
        }
      })
    } catch (err) {
      if (err instanceof HttpError && err.details?.syncBlocked) {
        await this.markProjectBlockedInsufficientCredits(input.projectId)
      } else if (err instanceof HttpError && err.details?.syncMemberBlocked) {
        await this.markProjectBlockedMemberLimit(input.projectId)
      }
      throw err
    }

    for (const evt of result.unblockedEvents) {
      this.notifyProject(input.projectId, evt)
    }
    if (result.updatedUsageSummary) {
      this.notifyUsageStatus(input.projectId, result.updatedUsageSummary)
    }
    if (!result.deduplicated) {
      this.notifyProject(input.projectId, result.event)
    }
    return {
      event: result.event,
      creditHold: result.creditHold,
      creditLedgerEntry: result.creditLedgerEntry,
      project: result.project,
      simulatedTopupCredits: result.simulatedTopupCredits,
    }
  }

  async unlockUpload(
    projectId: string,
    agentIdHeader: string | undefined,
    rawBody: unknown,
  ): Promise<{ project: Project }> {
    const body = UnlockUploadRequestSchema.parse(rawBody)

    const result = await withTransaction(this.pool, async (client) => {
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!projRes.rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const project = this.mapProjectRow(projRes.rows[0])
      const agentId = agentIdHeader ?? project.claimedBy ?? 'container-runtime'

      await client.query(
        `UPDATE projects SET upload_unlocked = TRUE, updated_at = NOW() WHERE id = $1`,
        [project.id],
      )

      const { event } = await this.appendEventTx(
        client,
        project.id,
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

      const updated = await client.query(`SELECT * FROM projects WHERE id = $1`, [project.id])
      return { project: this.mapProjectRow(updated.rows[0]!), event }
    })

    this.notifyProject(projectId, result.event)
    return { project: result.project }
  }

  async updateStudioStatus(
    projectId: string,
    rawBody: unknown,
  ): Promise<{ project: Project; studioStatus: StudioStatusSummary }> {
    const body = UpdateStudioStatusRequestSchema.parse(rawBody)
    const studioStatus = StudioStatusSummarySchema.parse({
      state: body.state,
      taskType: body.taskType ?? null,
      summary: body.summary ?? null,
      startedAt: body.startedAt ?? null,
      updatedAt: new Date().toISOString(),
      ...(body.coordinatorStage !== undefined ? { coordinatorStage: body.coordinatorStage } : {}),
      ...(body.activeWave !== undefined ? { activeWave: body.activeWave } : {}),
      ...(body.specialists !== undefined ? { specialists: body.specialists } : {}),
    })

    const { rows } = await this.pool.query(
      `UPDATE projects
       SET studio_status = $2::jsonb, updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [projectId, JSON.stringify(studioStatus)],
    )
    if (!rows[0]) {
      throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
    }
    const project = this.mapProjectRow(rows[0])
    this.notifyStudioStatus(project.id, studioStatus)
    return { project, studioStatus }
  }

  async purgeProject(
    projectId: string,
    expectedAccess: string | ProjectAccessContext,
  ): Promise<{
    purged: true
    project: Project
    releasedHold: CreditHold | null
    event: ProjectEvent
  }> {
    const result = await withTransaction(this.pool, async (client) => {
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!projRes.rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const project = this.mapProjectRow(projRes.rows[0])
      const newlyPurged = !projRes.rows[0].purged_at
      this.requireProjectAccess(project, expectedAccess)

      await client.query(
        `UPDATE signal_cases
         SET status = 'closed', updated_at = NOW()
         WHERE project_id = $1 AND status IN ('open', 'mitigated')`,
        [project.id],
      )

      let releasedHold: CreditHold | null = null
      if (project.activeHoldId) {
        const holdRes = await client.query(`SELECT status FROM credit_holds WHERE id = $1`, [
          project.activeHoldId,
        ])
        if (holdRes.rows[0]?.status === 'held') {
          const released = await this.releaseHoldTx(
            client,
            project.activeHoldId,
            `Release hold on project purge (${project.id})`,
            `release:purge:${project.id}:${project.activeHoldId}`,
          )
          releasedHold = released.hold
        }
      }

      // Redact all prior timeline payloads while preserving ProjectEventSchema validity
      const evtsRes = await client.query(
        `SELECT seq, payload FROM project_events WHERE project_id = $1 ORDER BY seq ASC`,
        [project.id],
      )
      for (const row of evtsRes.rows) {
        const redacted = redactEventPayload(row.payload as EventPayload)
        if (redacted.kind === 'card') {
          await client.query(
            `UPDATE project_events SET card_status = 'expired', payload = $2::jsonb WHERE seq = $1`,
            [row.seq, JSON.stringify(redacted)],
          )
        } else {
          await client.query(
            `UPDATE project_events SET payload = $2::jsonb WHERE seq = $1`,
            [row.seq, JSON.stringify(redacted)],
          )
        }
      }

      // Delete all project annotations on purge
      await client.query(`DELETE FROM project_annotations WHERE project_id = $1`, [project.id])

      // Mark all file rows as purged and scrub metadata
      await client.query(
        `UPDATE sandbox_files
         SET purged_at = NOW(), filename = '[REDACTED]', path = 'redacted', storage_rel_path = ''
         WHERE project_id = $1 AND purged_at IS NULL`,
        [project.id],
      )

      // Delete physical sandbox files from disk
      await this.storage.deleteProjectFiles(project.subject, project.id)

      // Update project state
      await client.query(
        `UPDATE projects
         SET status = 'cancelled',
             intake_data = '{}'::jsonb,
             active_hold_id = NULL,
             claimed_by = NULL,
             lease_expires_at = NULL,
             purged_at = NOW(),
             updated_at = NOW()
         WHERE id = $1`,
        [project.id],
      )

      // Emit schema-valid system milestone event `project.purged`
      const { event } = await this.appendEventTx(
        client,
        project.id,
        { role: 'system', id: 'container-runtime' },
        {
          kind: 'milestone',
          stageId: 'project.purged',
          label: 'project.purged',
          status: 'completed',
          summary: 'Project files deleted from disk, payloads redacted, and active holds released.',
        },
      )

      const updatedProjRes = await client.query(`SELECT * FROM projects WHERE id = $1`, [project.id])
      if (newlyPurged) {
        await enqueueTelemetryEvent(client, {
          idempotencyKey: `order:cancelled:${project.id}`,
          occurredAt: event.createdAt,
          eventType: 'order.cancelled',
          externalOrderId: project.id,
          customerRef: project.subject,
          revenueFen: 0,
          creditsDelta: 0,
          status: 'cancelled',
          dimensions: this.telemetryBaseDimensions(),
        })
      }
      return {
        purged: true as const,
        project: this.mapProjectRow(updatedProjRes.rows[0]!),
        releasedHold,
        event,
      }
    })

    this.notifyProject(projectId, result.event)
    return result
  }

  // ---- Project Annotations (100% Domain-Agnostic) --------------------------------------------------------

  private async verifyAnnotationTargetTx(
    client: PoolClient,
    projectId: string,
    subject: string,
    anchor: ArtifactAnchor,
  ): Promise<void> {
    if (anchor.targetKind === 'file') {
      const { rows } = await client.query(
        `SELECT id FROM sandbox_files WHERE id = $1 AND project_id = $2 AND purged_at IS NULL`,
        [anchor.targetId, projectId],
      )
      if (!rows[0]) {
        throw new HttpError(404, 'target_not_found', `Target file not found: ${anchor.targetId}`)
      }
      return
    }
    if (anchor.targetKind === 'space_file') {
      const { rows } = await client.query(
        `SELECT id FROM space_files
         WHERE id = $1 AND (scope = 'shared_studio' OR (scope = 'shared_customer' AND owner_subject = $2))`,
        [anchor.targetId, subject],
      )
      if (!rows[0]) {
        throw new HttpError(
          404,
          'target_not_found',
          `Target space file not found: ${anchor.targetId}`,
        )
      }
      return
    }
    if (anchor.targetKind === 'timeline_event') {
      const { rows } = await client.query(
        `SELECT id FROM project_events WHERE id = $1 AND project_id = $2`,
        [anchor.targetId, projectId],
      )
      if (!rows[0]) {
        throw new HttpError(
          404,
          'target_not_found',
          `Target timeline event not found: ${anchor.targetId}`,
        )
      }
    }
  }

  async listAnnotations(
    projectId: string,
    rawQuery: unknown,
    expectedSubject?: string | ProjectAccessContext,
  ): Promise<{ projectId: string; annotations: ProjectAnnotation[] }> {
    await this.getProjectOrThrow(projectId, expectedSubject)
    const query = ListAnnotationsQuerySchema.parse(rawQuery)

    const conditions = ['project_id = $1']
    const params: unknown[] = [projectId]
    if (query.targetId) {
      params.push(query.targetId)
      conditions.push(`target_id = $${params.length}`)
    }
    if (query.status) {
      params.push(query.status)
      conditions.push(`status = $${params.length}`)
    }
    if (query.batchId) {
      params.push(query.batchId)
      conditions.push(`batch_id = $${params.length}`)
    }

    const { rows } = await this.pool.query(
      `SELECT * FROM project_annotations
       WHERE ${conditions.join(' AND ')}
       ORDER BY created_at ASC, id ASC`,
      params,
    )
    return {
      projectId,
      annotations: rows.map(mapProjectAnnotation),
    }
  }

  async createAnnotation(
    projectId: string,
    expectedAccess: string | ProjectAccessContext,
    actorName: string | null,
    rawBody: unknown,
  ): Promise<{ annotation: ProjectAnnotation; event: ProjectEvent }> {
    const body = CreateAnnotationRequestSchema.parse(rawBody)
    const presets = this.getAnnotationPresets()
    const preset = presets.find((p) => p.id === body.presetId)
    if (!preset) {
      throw new HttpError(
        400,
        'invalid_annotation_preset',
        `Unknown annotation preset "${body.presetId}"`,
      )
    }
    const comment = body.comment?.trim() ? body.comment.trim() : null
    if (preset.requiresComment && !comment) {
      throw new HttpError(
        400,
        'comment_required',
        `Annotation preset "${preset.id}" requires a non-empty comment`,
      )
    }

    let result: {
      annotation: ProjectAnnotation
      event: ProjectEvent
      unblockedEvents: ProjectEvent[]
      updatedUsageSummary: ProjectUsageSummary | null
    }

    try {
      result = await withTransaction(this.pool, async (client) => {
        const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
          projectId,
        ])
        if (!projRes.rows[0]) {
          throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
        }
        const project = this.mapProjectRow(projRes.rows[0])
        const actingSubject = this.requireProjectAccess(project, expectedAccess)
        const subject = project.subject
        if (projRes.rows[0].purged_at) {
          throw new HttpError(
            409,
            'project_purged',
            `Project ${project.id} has been purged and can no longer accept annotations`,
          )
        }
        if (project.status === 'cancelled' || project.status === 'completed') {
          throw new HttpError(
            409,
            'project_closed',
            `Project ${project.id} is ${project.status} and can no longer accept annotations`,
          )
        }

        // Do NOT gate on uploadUnlocked in consult mode
        const quotaCheck = await this.assertProjectQuotaAllowsExecutionTx(
          client,
          projRes.rows[0],
          subject,
        )

        await this.verifyAnnotationTargetTx(client, project.id, actingSubject, body.anchor)

        const annotationId = `ann_${randomUUID().slice(0, 12)}`
        const { event } = await this.appendEventTx(
          client,
          project.id,
          { role: 'customer', id: actingSubject, name: actorName ?? undefined },
          {
            kind: 'annotation',
            annotationId,
            presetId: preset.id,
            presetLabel: preset.label,
            intent: preset.intent,
            status: 'open',
            anchor: body.anchor,
            ...(comment !== null ? { comment } : {}),
          },
        )

        const { rows } = await client.query(
          `INSERT INTO project_annotations (
             id, project_id, target_kind, target_id, anchor_json,
             preset_id, preset_label, intent, comment, status,
             batch_id, triage_decision, specialist_role,
             created_by_role, created_by_id, created_by_name,
             event_seq, resolution_seq, resolution_note, metadata,
             created_at, updated_at
           ) VALUES (
             $1, $2, $3, $4, $5::jsonb,
             $6, $7, $8, $9, 'open',
             NULL, NULL, NULL,
             'customer', $10, $11,
             $12, NULL, NULL, $13::jsonb,
             NOW(), NOW()
           )
           RETURNING *`,
          [
            annotationId,
            project.id,
            body.anchor.targetKind,
            body.anchor.targetId,
            JSON.stringify(body.anchor),
            preset.id,
            preset.label,
            preset.intent,
            comment,
            actingSubject,
            actorName?.trim() || null,
            event.seq,
            JSON.stringify(body.metadata ?? {}),
          ],
        )

        return {
          annotation: mapProjectAnnotation(rows[0]!),
          event,
          unblockedEvents: quotaCheck.unblockedEvents,
          updatedUsageSummary: quotaCheck.updatedUsageSummary,
        }
      })
    } catch (err) {
      if (err instanceof HttpError && err.details?.syncBlocked) {
        await this.markProjectBlockedInsufficientCredits(projectId)
      } else if (err instanceof HttpError && err.details?.syncMemberBlocked) {
        await this.markProjectBlockedMemberLimit(projectId)
      }
      throw err
    }

    for (const evt of result.unblockedEvents) {
      this.notifyProject(projectId, evt)
    }
    if (result.updatedUsageSummary) {
      this.notifyUsageStatus(projectId, result.updatedUsageSummary)
    }
    this.notifyProject(projectId, result.event)
    this.notifyAnnotation(projectId, result.annotation)
    return { annotation: result.annotation, event: result.event }
  }

  async createAnnotationBatch(
    projectId: string,
    expectedAccess: string | ProjectAccessContext,
    actorName: string | null,
    rawBody: unknown,
  ): Promise<{ batchId: string; annotations: ProjectAnnotation[]; event: ProjectEvent }> {
    const body = CreateAnnotationBatchRequestSchema.parse(rawBody)
    const presets = this.getAnnotationPresets()
    const presetMap = new Map(presets.map((p) => [p.id, p]))

    const prepared = body.items.map((item) => {
      const preset = presetMap.get(item.presetId)
      if (!preset) {
        throw new HttpError(
          400,
          'invalid_annotation_preset',
          `Unknown annotation preset "${item.presetId}"`,
        )
      }
      const comment = item.comment?.trim() ? item.comment.trim() : null
      if (preset.requiresComment && !comment) {
        throw new HttpError(
          400,
          'comment_required',
          `Annotation preset "${preset.id}" requires a non-empty comment`,
        )
      }
      return {
        item,
        preset,
        comment,
        annotationId: `ann_${randomUUID().slice(0, 12)}`,
      }
    })

    let result: {
      batchId: string
      annotations: ProjectAnnotation[]
      event: ProjectEvent
      unblockedEvents: ProjectEvent[]
      updatedUsageSummary: ProjectUsageSummary | null
    }

    try {
      result = await withTransaction(this.pool, async (client) => {
        const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
          projectId,
        ])
        if (!projRes.rows[0]) {
          throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
        }
        const project = this.mapProjectRow(projRes.rows[0])
        const actingSubject = this.requireProjectAccess(project, expectedAccess)
        const subject = project.subject
        if (projRes.rows[0].purged_at) {
          throw new HttpError(
            409,
            'project_purged',
            `Project ${project.id} has been purged and can no longer accept annotations`,
          )
        }
        if (project.status === 'cancelled' || project.status === 'completed') {
          throw new HttpError(
            409,
            'project_closed',
            `Project ${project.id} is ${project.status} and can no longer accept annotations`,
          )
        }

        // Do NOT gate on uploadUnlocked in consult mode
        const quotaCheck = await this.assertProjectQuotaAllowsExecutionTx(
          client,
          projRes.rows[0],
          subject,
        )

        const checkedTargets = new Set<string>()
        for (const entry of prepared) {
          const key = `${entry.item.anchor.targetKind}:${entry.item.anchor.targetId}`
          if (!checkedTargets.has(key)) {
            await this.verifyAnnotationTargetTx(client, project.id, actingSubject, entry.item.anchor)
            checkedTargets.add(key)
          }
        }

        const batchId = `bat_${randomUUID().slice(0, 12)}`
        const summary = body.summary?.trim() ? body.summary.trim() : undefined
        const { event } = await this.appendEventTx(
          client,
          project.id,
          { role: 'customer', id: actingSubject, name: actorName ?? undefined },
          {
            kind: 'annotation_batch',
            batchId,
            annotationIds: prepared.map((p) => p.annotationId),
            ...(summary ? { summary } : {}),
          },
        )

        const annotations: ProjectAnnotation[] = []
        for (const entry of prepared) {
          const { rows } = await client.query(
            `INSERT INTO project_annotations (
               id, project_id, target_kind, target_id, anchor_json,
               preset_id, preset_label, intent, comment, status,
               batch_id, triage_decision, specialist_role,
               created_by_role, created_by_id, created_by_name,
               event_seq, resolution_seq, resolution_note, metadata,
               created_at, updated_at
             ) VALUES (
               $1, $2, $3, $4, $5::jsonb,
               $6, $7, $8, $9, 'open',
               $10, NULL, NULL,
               'customer', $11, $12,
               $13, NULL, NULL, $14::jsonb,
               NOW(), NOW()
             )
             RETURNING *`,
            [
              entry.annotationId,
              project.id,
              entry.item.anchor.targetKind,
              entry.item.anchor.targetId,
              JSON.stringify(entry.item.anchor),
              entry.preset.id,
              entry.preset.label,
              entry.preset.intent,
              entry.comment,
              batchId,
              actingSubject,
              actorName?.trim() || null,
              event.seq,
              JSON.stringify(entry.item.metadata ?? {}),
            ],
          )
          annotations.push(mapProjectAnnotation(rows[0]!))
        }

        return {
          batchId,
          annotations,
          event,
          unblockedEvents: quotaCheck.unblockedEvents,
          updatedUsageSummary: quotaCheck.updatedUsageSummary,
        }
      })
    } catch (err) {
      if (err instanceof HttpError && err.details?.syncBlocked) {
        await this.markProjectBlockedInsufficientCredits(projectId)
      } else if (err instanceof HttpError && err.details?.syncMemberBlocked) {
        await this.markProjectBlockedMemberLimit(projectId)
      }
      throw err
    }

    for (const evt of result.unblockedEvents) {
      this.notifyProject(projectId, evt)
    }
    if (result.updatedUsageSummary) {
      this.notifyUsageStatus(projectId, result.updatedUsageSummary)
    }
    this.notifyProject(projectId, result.event)
    for (const ann of result.annotations) {
      this.notifyAnnotation(projectId, ann)
    }
    return {
      batchId: result.batchId,
      annotations: result.annotations,
      event: result.event,
    }
  }

  async updateAnnotationAsCustomer(
    projectId: string,
    annotationId: string,
    expectedAccess: string | ProjectAccessContext,
    rawBody: unknown,
  ): Promise<{ annotation: ProjectAnnotation }> {
    const body = UpdateAnnotationRequestSchema.parse(rawBody)
    if (
      body.triageDecision !== undefined ||
      body.batchId !== undefined ||
      body.specialistRole !== undefined ||
      body.resolutionNote !== undefined
    ) {
      throw new HttpError(
        403,
        'forbidden',
        'Customers cannot modify agent triage or resolution fields',
      )
    }
    if (body.status !== undefined && body.status !== 'open' && body.status !== 'dismissed') {
      throw new HttpError(
        403,
        'forbidden',
        'Customers may only update annotation status to "open" or "dismissed"',
      )
    }

    const annotation = await withTransaction(this.pool, async (client) => {
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!projRes.rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const project = this.mapProjectRow(projRes.rows[0])
      this.requireProjectAccess(project, expectedAccess)
      if (projRes.rows[0].purged_at) {
        throw new HttpError(
          409,
          'project_purged',
          `Project ${project.id} has been purged and can no longer modify annotations`,
        )
      }
      if (project.status === 'cancelled' || project.status === 'completed') {
        throw new HttpError(
          409,
          'project_closed',
          `Project ${project.id} is ${project.status} and can no longer modify annotations`,
        )
      }

      const existingRes = await client.query(
        `SELECT * FROM project_annotations WHERE id = $1 AND project_id = $2 FOR UPDATE`,
        [annotationId, projectId],
      )
      const existing = existingRes.rows[0]
      if (!existing) {
        throw new HttpError(404, 'annotation_not_found', `Annotation not found: ${annotationId}`)
      }

      const nextComment =
        body.comment !== undefined
          ? body.comment?.trim()
            ? body.comment.trim()
            : null
          : (existing.comment !== null && existing.comment !== undefined
              ? String(existing.comment)
              : null)
      const nextStatus = body.status ?? String(existing.status)

      const { rows } = await client.query(
        `UPDATE project_annotations
         SET comment = $3, status = $4, updated_at = NOW()
         WHERE id = $1 AND project_id = $2
         RETURNING *`,
        [annotationId, projectId, nextComment, nextStatus],
      )
      return mapProjectAnnotation(rows[0]!)
    })

    this.notifyAnnotation(projectId, annotation)
    return { annotation }
  }

  async updateAnnotationAsBridge(
    projectId: string,
    annotationId: string,
    rawBody: unknown,
  ): Promise<{ annotation: ProjectAnnotation }> {
    const body = UpdateAnnotationRequestSchema.parse(rawBody)

    const annotation = await withTransaction(this.pool, async (client) => {
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!projRes.rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      if (projRes.rows[0].purged_at) {
        throw new HttpError(
          409,
          'project_purged',
          `Project ${projectId} has been purged and can no longer modify annotations`,
        )
      }

      const existingRes = await client.query(
        `SELECT * FROM project_annotations WHERE id = $1 AND project_id = $2 FOR UPDATE`,
        [annotationId, projectId],
      )
      const existing = existingRes.rows[0]
      if (!existing) {
        throw new HttpError(404, 'annotation_not_found', `Annotation not found: ${annotationId}`)
      }

      const nextComment =
        body.comment !== undefined
          ? body.comment?.trim()
            ? body.comment.trim()
            : null
          : (existing.comment !== null && existing.comment !== undefined
              ? String(existing.comment)
              : null)
      const nextStatus = body.status ?? String(existing.status)
      const nextTriageDecision =
        body.triageDecision !== undefined
          ? body.triageDecision
          : (existing.triage_decision ? String(existing.triage_decision) : null)
      const nextBatchId =
        body.batchId !== undefined
          ? body.batchId
          : (existing.batch_id ? String(existing.batch_id) : null)
      const nextSpecialistRole =
        body.specialistRole !== undefined
          ? body.specialistRole
          : (existing.specialist_role ? String(existing.specialist_role) : null)
      const nextResolutionNote =
        body.resolutionNote !== undefined
          ? body.resolutionNote?.trim()
            ? body.resolutionNote.trim()
            : null
          : (existing.resolution_note !== null && existing.resolution_note !== undefined
              ? String(existing.resolution_note)
              : null)

      const { rows } = await client.query(
        `UPDATE project_annotations
         SET comment = $3,
             status = $4,
             triage_decision = $5,
             batch_id = $6,
             specialist_role = $7,
             resolution_note = $8,
             updated_at = NOW()
         WHERE id = $1 AND project_id = $2
         RETURNING *`,
        [
          annotationId,
          projectId,
          nextComment,
          nextStatus,
          nextTriageDecision,
          nextBatchId,
          nextSpecialistRole,
          nextResolutionNote,
        ],
      )
      return mapProjectAnnotation(rows[0]!)
    })

    this.notifyAnnotation(projectId, annotation)
    return { annotation }
  }

  async resolveAnnotationsAsBridge(
    projectId: string,
    agentIdHeader: string | undefined,
    rawBody: unknown,
  ): Promise<{
    annotations: ProjectAnnotation[]
    event: ProjectEvent
    deduplicated: boolean
  }> {
    const body = ResolveAnnotationsRequestSchema.parse(rawBody)
    const uniqueIds = [...new Set(body.annotationIds)]
    const eventIdemKey = body.idempotencyKey ? `resolve:${body.idempotencyKey}` : undefined

    const result = await withTransaction(this.pool, async (client) => {
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!projRes.rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      if (projRes.rows[0].purged_at) {
        throw new HttpError(
          409,
          'project_purged',
          `Project ${projectId} has been purged and can no longer resolve annotations`,
        )
      }
      const agentId =
        agentIdHeader ?? (projRes.rows[0].claimed_by ? String(projRes.rows[0].claimed_by) : 'agent')

      if (eventIdemKey) {
        const dupRes = await client.query(
          `SELECT * FROM project_events WHERE project_id = $1 AND idempotency_key = $2`,
          [projectId, eventIdemKey],
        )
        if (dupRes.rows[0]) {
          const existingEvt = mapProjectEvent(dupRes.rows[0])
          const annRes = await client.query(
            `SELECT * FROM project_annotations
             WHERE project_id = $1 AND id = ANY($2::text[])
             ORDER BY created_at ASC, id ASC`,
            [projectId, uniqueIds],
          )
          return {
            annotations: annRes.rows.map(mapProjectAnnotation),
            event: existingEvt,
            deduplicated: true,
          }
        }
      }

      const targetRes = await client.query(
        `SELECT id FROM project_annotations
         WHERE project_id = $1 AND id = ANY($2::text[])
         FOR UPDATE`,
        [projectId, uniqueIds],
      )
      const foundIds = new Set(targetRes.rows.map((r) => String(r.id)))
      const missingId = uniqueIds.find((id) => !foundIds.has(id))
      if (missingId) {
        throw new HttpError(404, 'annotation_not_found', `Annotation not found: ${missingId}`)
      }

      const note = body.note?.trim() ? body.note.trim() : undefined
      const { event } = await this.appendEventTx(
        client,
        projectId,
        { role: 'agent', id: agentId },
        {
          kind: 'annotation_resolution',
          annotationIds: uniqueIds,
          status: body.status,
          ...(body.triageDecision ? { triageDecision: body.triageDecision } : {}),
          ...(body.specialistRole ? { specialistRole: body.specialistRole } : {}),
          ...(note ? { note } : {}),
          ...(body.targetAnchor ? { targetAnchor: body.targetAnchor } : {}),
        },
        eventIdemKey,
      )

      const updatedRes = await client.query(
        `UPDATE project_annotations
         SET status = $3,
             triage_decision = COALESCE($4::text, triage_decision),
             specialist_role = COALESCE($5::text, specialist_role),
             resolution_note = COALESCE($6::text, resolution_note),
             resolution_seq = $7,
             updated_at = NOW()
         WHERE project_id = $1 AND id = ANY($2::text[])
         RETURNING *`,
        [
          projectId,
          uniqueIds,
          body.status,
          body.triageDecision ?? null,
          body.specialistRole ?? null,
          note ?? null,
          event.seq,
        ],
      )

      const byId = new Map(updatedRes.rows.map((r) => [String(r.id), mapProjectAnnotation(r)]))
      const ordered = uniqueIds
        .map((id) => byId.get(id))
        .filter((a): a is ProjectAnnotation => Boolean(a))

      return {
        annotations: ordered,
        event,
        deduplicated: false,
      }
    })

    if (!result.deduplicated) {
      this.notifyProject(projectId, result.event)
      for (const ann of result.annotations) {
        this.notifyAnnotation(projectId, ann)
      }
    }
    return result
  }

  // ---- Generic Signal Webhook Intake, Coalescing & Outbound Callback Lifecycle --------------------------

  private async evaluateSingleRuleWhitelistTx(
    client: PoolClient,
    envelope: SignalEnvelope,
    nowIso: string,
  ): Promise<{
    effectiveDelegationLevel: DelegationLevel
    matchedRule: Record<string, unknown> | null
    reason: string
  }> {
    const configuredLevel = this.getEffectiveDelegationLevel()
    if (configuredLevel !== 'single_rule_whitelist') {
      return {
        effectiveDelegationLevel: configuredLevel,
        matchedRule: null,
        reason: 'delegation_level_not_whitelist',
      }
    }

    const rules: readonly SingleRuleWhitelistEntry[] =
      this.container.gatePolicy?.whitelistedRules ?? []
    if (rules.length === 0) {
      return {
        effectiveDelegationLevel: 'approval_always',
        matchedRule: null,
        reason: 'no_whitelisted_rules_configured_fallback_approval_always',
      }
    }

    const payloadObj = envelope.payload ?? {}
    const proposedObj =
      payloadObj.proposedAction &&
      typeof payloadObj.proposedAction === 'object' &&
      !Array.isArray(payloadObj.proposedAction)
        ? (payloadObj.proposedAction as Record<string, unknown>)
        : null
    const rawActionKind =
      typeof payloadObj.actionKind === 'string' && payloadObj.actionKind.trim()
        ? payloadObj.actionKind.trim()
        : proposedObj && typeof proposedObj.actionKind === 'string' && proposedObj.actionKind.trim()
          ? proposedObj.actionKind.trim()
          : null
    const rawBlastRadius =
      payloadObj.blastRadius ?? proposedObj?.blastRadius ?? payloadObj.affectedCount ?? 1
    const blastRadius = Number(rawBlastRadius)

    if (!rawActionKind || !Number.isInteger(blastRadius) || blastRadius < 1) {
      return {
        effectiveDelegationLevel: 'approval_always',
        matchedRule: null,
        reason: 'missing_or_invalid_action_bounds_fallback_approval_always',
      }
    }

    for (const rule of rules) {
      if (rule.eventType !== envelope.event_type) continue
      if (!matchesSubjectPattern(envelope.subject, rule.subjectPattern)) continue
      if (rule.actionKind !== rawActionKind) continue
      if (blastRadius > rule.maxBlastRadius) continue

      const cutoffIso = new Date(Date.now() - rule.cooldownSeconds * 1000).toISOString()
      const recentRes = await client.query(
        `SELECT id FROM projects
         WHERE container_id = $1
           AND intake_data->'signalCase'->'whitelistMatch'->>'ruleId' = $2
           AND created_at > $3::timestamptz
         LIMIT 1`,
        [this.container.id, rule.ruleId, cutoffIso],
      )
      if (recentRes.rows[0]) {
        return {
          effectiveDelegationLevel: 'approval_always',
          matchedRule: null,
          reason: `whitelist_rule_${rule.ruleId}_cooldown_active_fallback_approval_always`,
        }
      }

      return {
        effectiveDelegationLevel: 'single_rule_whitelist',
        matchedRule: {
          ruleId: rule.ruleId,
          eventType: rule.eventType,
          subjectPattern: rule.subjectPattern,
          actionKind: rule.actionKind,
          blastRadius,
          maxBlastRadius: rule.maxBlastRadius,
          cooldownSeconds: rule.cooldownSeconds,
          matchedAt: nowIso,
        },
        reason: 'matched',
      }
    }

    return {
      effectiveDelegationLevel: 'approval_always',
      matchedRule: null,
      reason: 'no_whitelist_rule_matched_fallback_approval_always',
    }
  }

  async ingestSignal(envelope: SignalEnvelope): Promise<SignalIntakeResponse> {
    const writtenStoragePaths: string[] = []
    let notifyPayload: { projectId: string; event: ProjectEvent } | null = null

    let txResult: SignalIntakeResponse
    try {
      txResult = await withTransaction(this.pool, async (client) => {
        const dupRes = await client.query(
          `SELECT * FROM signal_deliveries WHERE event_id = $1`,
          [envelope.event_id],
        )
        if (dupRes.rows[0]) {
          const prev = dupRes.rows[0]
          return {
            status: 200,
            body: {
              accepted: true,
              duplicate: true,
              eventId: String(prev.event_id),
              outcome: String(prev.outcome),
              caseId: prev.case_id ? String(prev.case_id) : null,
              projectId: prev.project_id ? String(prev.project_id) : null,
            },
          }
        }

        if (envelope.event_type === 'operator.webhook_test.v1') {
          const ins = await client.query(
            `INSERT INTO signal_deliveries (
               event_id, event_type, source, severity, subject, dedupe_key, trace_id,
               occurred_at, payload, case_id, project_id, outcome, received_at
             ) VALUES (
               $1, $2, $3, $4, $5, $6, $7,
               $8::timestamptz, $9::jsonb, NULL, NULL, 'webhook_test', NOW()
             )
             ON CONFLICT (event_id) DO NOTHING
             RETURNING event_id`,
            [
              envelope.event_id,
              envelope.event_type,
              envelope.source,
              envelope.severity,
              envelope.subject,
              envelope.dedupe_key,
              envelope.trace_id,
              envelope.occurred_at,
              JSON.stringify(envelope.payload),
            ],
          )
          if ((ins.rowCount ?? ins.rows.length) === 0) {
            return {
              status: 200,
              body: {
                accepted: true,
                duplicate: true,
                eventId: envelope.event_id,
                outcome: 'webhook_test',
                caseId: null,
                projectId: null,
              },
            }
          }
          return {
            status: 200,
            body: {
              ok: true,
              accepted: true,
              test: true,
              eventId: envelope.event_id,
            },
          }
        }

        const eventCatalog = this.container.eventCatalog
        const isSubscribed =
          Boolean(eventCatalog?.intakeEnabled) &&
          matchesEventPattern(envelope.event_type, eventCatalog?.acceptedPatterns ?? [])

        if (!isSubscribed) {
          await client.query(
            `INSERT INTO signal_deliveries (
               event_id, event_type, source, severity, subject, dedupe_key, trace_id,
               occurred_at, payload, case_id, project_id, outcome, received_at
             ) VALUES (
               $1, $2, $3, $4, $5, $6, $7,
               $8::timestamptz, $9::jsonb, NULL, NULL, 'ignored', NOW()
             )
             ON CONFLICT (event_id) DO NOTHING`,
            [
              envelope.event_id,
              envelope.event_type,
              envelope.source,
              envelope.severity,
              envelope.subject,
              envelope.dedupe_key,
              envelope.trace_id,
              envelope.occurred_at,
              JSON.stringify(envelope.payload),
            ],
          )
          return {
            status: 200,
            body: {
              accepted: false,
              ignored: true,
              reason: 'event_type_not_subscribed',
              eventId: envelope.event_id,
            },
          }
        }

        // Serialize concurrent arrivals with identical dedupe_key before querying/creating active cases
        await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
          `${this.container.id}:${envelope.dedupe_key}`,
        ])

        // Re-check event_id idempotency after acquiring advisory lock
        const dupAfterLock = await client.query(
          `SELECT * FROM signal_deliveries WHERE event_id = $1`,
          [envelope.event_id],
        )
        if (dupAfterLock.rows[0]) {
          const prev = dupAfterLock.rows[0]
          return {
            status: 200,
            body: {
              accepted: true,
              duplicate: true,
              eventId: String(prev.event_id),
              outcome: String(prev.outcome),
              caseId: prev.case_id ? String(prev.case_id) : null,
              projectId: prev.project_id ? String(prev.project_id) : null,
            },
          }
        }

        const activeRes = await client.query(
          `SELECT sc.*, p.status AS project_status, p.purged_at AS project_purged_at, p.intake_data AS project_intake_data
           FROM signal_cases sc
           JOIN projects p ON p.id = sc.project_id
           WHERE sc.container_id = $1
             AND sc.dedupe_key = $2
             AND sc.status IN ('open', 'mitigated')
           FOR UPDATE OF sc, p`,
          [this.container.id, envelope.dedupe_key],
        )
        let activeCase = activeRes.rows[0] ?? null
        if (
          activeCase &&
          (activeCase.project_purged_at ||
            activeCase.project_status === 'completed' ||
            activeCase.project_status === 'cancelled')
        ) {
          const settledStatus =
            activeCase.project_purged_at || activeCase.project_status === 'cancelled'
              ? 'closed'
              : 'resolved'
          await client.query(
            `UPDATE signal_cases SET status = $2, updated_at = NOW() WHERE id = $1`,
            [String(activeCase.id), settledStatus],
          )
          activeCase = null
        }
        const nowIso = new Date().toISOString()
        const signalActor: ProjectEvent['actor'] = {
          role: 'system',
          id: 'signal_intake',
          name: '外部信号接入',
        }

        if (envelope.event_type === 'supply.channel.recovered.v1') {
          if (
            !activeCase ||
            activeCase.project_status === 'completed' ||
            activeCase.project_status === 'cancelled'
          ) {
            await client.query(
              `INSERT INTO signal_deliveries (
                 event_id, event_type, source, severity, subject, dedupe_key, trace_id,
                 occurred_at, payload, case_id, project_id, outcome, received_at
               ) VALUES (
                 $1, $2, $3, $4, $5, $6, $7,
                 $8::timestamptz, $9::jsonb, NULL, NULL, 'recovery_noop', NOW()
               )
               ON CONFLICT (event_id) DO NOTHING`,
              [
                envelope.event_id,
                envelope.event_type,
                envelope.source,
                envelope.severity,
                envelope.subject,
                envelope.dedupe_key,
                envelope.trace_id,
                envelope.occurred_at,
                JSON.stringify(envelope.payload),
              ],
            )
            return {
              status: 200,
              body: {
                accepted: true,
                recovered: true,
                noOpenCase: true,
                eventId: envelope.event_id,
              },
            }
          }

          const caseId = String(activeCase.id)
          const projectId = String(activeCase.project_id)
          const nextCount = Number(activeCase.occurrence_count ?? 1) + 1
          const existingTimeline = Array.isArray(activeCase.timeline)
            ? (activeCase.timeline as Array<Record<string, unknown>>)
            : []
          const nextTimeline = [
            ...existingTimeline,
            {
              eventId: envelope.event_id,
              eventType: envelope.event_type,
              severity: envelope.severity,
              occurredAt: envelope.occurred_at,
              traceId: envelope.trace_id,
              summary: '上游信号已恢复',
              payload: envelope.payload,
            },
          ]

          await client.query(
            `UPDATE signal_cases
             SET status = 'recovered_upstream',
                 occurrence_count = $2,
                 last_seen_at = NOW(),
                 latest_event_type = $3,
                 severity = $4,
                 latest_event_id = $5,
                 latest_trace_id = $6,
                 latest_payload = $7::jsonb,
                 timeline = $8::jsonb,
                 updated_at = NOW()
             WHERE id = $1`,
            [
              caseId,
              nextCount,
              envelope.event_type,
              envelope.severity,
              envelope.event_id,
              envelope.trace_id,
              JSON.stringify(envelope.payload),
              JSON.stringify(nextTimeline),
            ],
          )

          // Supersede any open approval_gate cards on the project
          const openCardsRes = await client.query(
            `SELECT seq, payload
             FROM project_events
             WHERE project_id = $1 AND card_id IS NOT NULL AND card_status = 'open'
             FOR UPDATE`,
            [projectId],
          )
          for (const cardRow of openCardsRes.rows) {
            const p = cardRow.payload as Extract<EventPayload, { kind: 'card' }>
            if (p.kind === 'card' && p.card.type === 'approval_gate') {
              const supersededPayload: EventPayload = {
                ...p,
                status: 'superseded',
                card: {
                  ...p.card,
                  approvalStatus: 'recovered_upstream',
                },
              }
              await client.query(
                `UPDATE project_events
                 SET card_status = 'superseded', payload = $2::jsonb
                 WHERE seq = $1`,
                [cardRow.seq, JSON.stringify(supersededPayload)],
              )
            }
          }

          const updatedIntake = updateSignalCaseIntakeData(
            (activeCase.project_intake_data ?? {}) as Record<string, unknown>,
            {
              status: 'recovered_upstream',
              occurrenceCount: nextCount,
              lastSeenAt: nowIso,
              latestEventId: envelope.event_id,
              latestEventType: envelope.event_type,
              latestTraceId: envelope.trace_id,
              latestPayload: envelope.payload,
              timeline: nextTimeline,
            },
          )

          await client.query(
            `UPDATE projects
             SET status = 'completed', intake_data = $2::jsonb, updated_at = NOW()
             WHERE id = $1`,
            [projectId, JSON.stringify(updatedIntake)],
          )

          const { event } = await this.appendEventTx(client, projectId, signalActor, {
            kind: 'signal_received',
            eventId: envelope.event_id,
            eventType: envelope.event_type,
            source: envelope.source,
            severity: envelope.severity,
            subject: envelope.subject,
            dedupeKey: envelope.dedupe_key,
            traceId: envelope.trace_id,
            occurredAt: envelope.occurred_at,
            caseId,
            coalesced: true,
            occurrenceCount: nextCount,
            payload: envelope.payload,
          })

          await client.query(
            `INSERT INTO signal_deliveries (
               event_id, event_type, source, severity, subject, dedupe_key, trace_id,
               occurred_at, payload, case_id, project_id, outcome, received_at
             ) VALUES (
               $1, $2, $3, $4, $5, $6, $7,
               $8::timestamptz, $9::jsonb, $10, $11, 'recovered', NOW()
             )`,
            [
              envelope.event_id,
              envelope.event_type,
              envelope.source,
              envelope.severity,
              envelope.subject,
              envelope.dedupe_key,
              envelope.trace_id,
              envelope.occurred_at,
              JSON.stringify(envelope.payload),
              caseId,
              projectId,
            ],
          )

          notifyPayload = { projectId, event }
          return {
            status: 200,
            body: {
              accepted: true,
              recovered: true,
              caseId,
              projectId,
              occurrenceCount: nextCount,
              eventId: envelope.event_id,
            },
          }
        }

        const cooldownSeconds = eventCatalog?.cooldownSeconds ?? 300
        const occurredMs = Date.parse(envelope.occurred_at)
        const cooldownUntil = new Date(
          (Number.isFinite(occurredMs) ? occurredMs : Date.now()) + cooldownSeconds * 1000,
        ).toISOString()
        const shouldCoalesce = eventCatalog?.coalesceByDedupeKey !== false

        if (
          shouldCoalesce &&
          activeCase &&
          activeCase.project_status !== 'completed' &&
          activeCase.project_status !== 'cancelled'
        ) {
          const caseId = String(activeCase.id)
          const projectId = String(activeCase.project_id)
          const nextCount = Number(activeCase.occurrence_count ?? 1) + 1
          const existingTimeline = Array.isArray(activeCase.timeline)
            ? (activeCase.timeline as Array<Record<string, unknown>>)
            : []
          const nextTimeline = [
            ...existingTimeline,
            {
              eventId: envelope.event_id,
              eventType: envelope.event_type,
              severity: envelope.severity,
              occurredAt: envelope.occurred_at,
              traceId: envelope.trace_id,
              summary: `第 ${nextCount} 次重复信号合单`,
              payload: envelope.payload,
            },
          ]

          await client.query(
            `UPDATE signal_cases
             SET occurrence_count = $2,
                 last_seen_at = NOW(),
                 cooldown_until = $3::timestamptz,
                 latest_event_type = $4,
                 severity = $5,
                 latest_event_id = $6,
                 latest_trace_id = $7,
                 latest_payload = $8::jsonb,
                 timeline = $9::jsonb,
                 updated_at = NOW()
             WHERE id = $1`,
            [
              caseId,
              nextCount,
              cooldownUntil,
              envelope.event_type,
              envelope.severity,
              envelope.event_id,
              envelope.trace_id,
              JSON.stringify(envelope.payload),
              JSON.stringify(nextTimeline),
            ],
          )

          const projRowRes = await client.query(`SELECT subject, intake_data FROM projects WHERE id = $1`, [
            projectId,
          ])
          const projSubject = String(projRowRes.rows[0]?.subject ?? this.signalIntakeConfig.defaultOwnerSubject)
          const updatedIntake = updateSignalCaseIntakeData(
            (projRowRes.rows[0]?.intake_data ?? {}) as Record<string, unknown>,
            {
              occurrenceCount: nextCount,
              lastSeenAt: nowIso,
              cooldownUntil,
              latestEventId: envelope.event_id,
              latestEventType: envelope.event_type,
              latestTraceId: envelope.trace_id,
              latestPayload: envelope.payload,
              timeline: nextTimeline,
            },
          )

          await client.query(
            `UPDATE projects SET intake_data = $2::jsonb, updated_at = NOW() WHERE id = $1`,
            [projectId, JSON.stringify(updatedIntake)],
          )

          const evidenceArea = this.container.spacePolicy?.probeEvidenceArea ?? 'inputs'
          const probeFilename = `probe-signal-${String(nextCount).padStart(3, '0')}.json`
          const probeFileId = `fil_${randomUUID().slice(0, 12)}`
          const probeBytes = Buffer.from(
            JSON.stringify(
              {
                eventId: envelope.event_id,
                eventType: envelope.event_type,
                schemaVersion: envelope.schema_version,
                occurredAt: envelope.occurred_at,
                source: envelope.source,
                severity: envelope.severity,
                subject: envelope.subject,
                dedupeKey: envelope.dedupe_key,
                traceId: envelope.trace_id,
                occurrenceCount: nextCount,
                payload: envelope.payload,
              },
              null,
              2,
            ),
            'utf8',
          )
          const storedProbe = await this.storage.writeProjectFile({
            subject: projSubject,
            projectId,
            area: evidenceArea,
            fileId: probeFileId,
            relativePath: probeFilename,
            data: probeBytes,
          })
          writtenStoragePaths.push(storedProbe.storageRelPath)

          await client.query(
            `INSERT INTO sandbox_files (
               id, project_id, subject, area, path, filename, mime_type,
               bytes, sha256, version, uploaded_by, storage_rel_path, created_at
             ) VALUES (
               $1, $2, $3, $4, $5, $6, 'application/json; charset=utf-8',
               $7, $8, $9, 'agent', $10, NOW()
             )`,
            [
              probeFileId,
              projectId,
              projSubject,
              evidenceArea,
              probeFilename,
              probeFilename,
              storedProbe.bytes,
              storedProbe.sha256,
              `v${nextCount}`,
              storedProbe.storageRelPath,
            ],
          )

          const { event } = await this.appendEventTx(client, projectId, signalActor, {
            kind: 'signal_received',
            eventId: envelope.event_id,
            eventType: envelope.event_type,
            source: envelope.source,
            severity: envelope.severity,
            subject: envelope.subject,
            dedupeKey: envelope.dedupe_key,
            traceId: envelope.trace_id,
            occurredAt: envelope.occurred_at,
            caseId,
            coalesced: true,
            occurrenceCount: nextCount,
            payload: envelope.payload,
          })

          await client.query(
            `INSERT INTO signal_deliveries (
               event_id, event_type, source, severity, subject, dedupe_key, trace_id,
               occurred_at, payload, case_id, project_id, outcome, received_at
             ) VALUES (
               $1, $2, $3, $4, $5, $6, $7,
               $8::timestamptz, $9::jsonb, $10, $11, 'coalesced', NOW()
             )`,
            [
              envelope.event_id,
              envelope.event_type,
              envelope.source,
              envelope.severity,
              envelope.subject,
              envelope.dedupe_key,
              envelope.trace_id,
              envelope.occurred_at,
              JSON.stringify(envelope.payload),
              caseId,
              projectId,
            ],
          )

          notifyPayload = { projectId, event }
          return {
            status: 200,
            body: {
              accepted: true,
              coalesced: true,
              caseId,
              projectId,
              occurrenceCount: nextCount,
              eventId: envelope.event_id,
            },
          }
        }

        // Open a brand new signal case + project
        const projectId = `prj_${randomUUID().slice(0, 12)}`
        const caseId = `cas_${randomUUID().slice(0, 12)}`
        const ownerSubject =
          this.signalIntakeConfig.defaultOwnerSubject ||
          eventCatalog?.defaultOwnerSubject ||
          'ops_operator'
        const workflowMode: WorkflowMode = eventCatalog?.defaultWorkflowMode ?? 'direct'
        const initialStage = this.container.stages[0]?.id ?? null
        const whitelistEval = await this.evaluateSingleRuleWhitelistTx(client, envelope, nowIso)

        const initialTimeline = [
          {
            eventId: envelope.event_id,
            eventType: envelope.event_type,
            severity: envelope.severity,
            occurredAt: envelope.occurred_at,
            traceId: envelope.trace_id,
            summary: '首次告警接入建单',
            payload: envelope.payload,
          },
        ]

        const signalCaseData: Record<string, unknown> = {
          caseId,
          dedupeKey: envelope.dedupe_key,
          source: envelope.source,
          subject: envelope.subject,
          severity: envelope.severity,
          status: 'open',
          occurrenceCount: 1,
          firstSeenAt: nowIso,
          lastSeenAt: nowIso,
          cooldownUntil,
          latestEventId: envelope.event_id,
          latestEventType: envelope.event_type,
          latestTraceId: envelope.trace_id,
          latestPayload: envelope.payload,
          timeline: initialTimeline,
          delegationLevel: whitelistEval.effectiveDelegationLevel,
          whitelistDecision: whitelistEval.reason,
          ...(whitelistEval.matchedRule ? { whitelistMatch: whitelistEval.matchedRule } : {}),
        }

        const payloadSummary =
          typeof envelope.payload?.summary === 'string' && envelope.payload.summary.trim()
            ? envelope.payload.summary.trim()
            : typeof envelope.payload?.channelName === 'string' &&
                envelope.payload.channelName.trim()
              ? envelope.payload.channelName.trim()
              : envelope.subject
        const title = `[${envelope.severity.toUpperCase()}] ${payloadSummary} · ${envelope.event_type}`.slice(
          0,
          200,
        )

        const activeBilling = await this.resolveActiveBillingAccountTx(client, ownerSubject, ownerSubject, {
          grantStarter: false,
        })

        await client.query(
          `INSERT INTO projects (
             id, container_id, subject, billing_account_id, title, status, workflow_mode,
             payment_status, upload_unlocked, studio_status, quota_status,
             usage_monthly_pass_tokens, current_stage_id, intake_data,
             mounted_vault_profile_id, last_event_seq, created_at, updated_at
           ) VALUES (
             $1, $2, $3, $4, $5, 'open', $6,
             'waived', TRUE, NULL, 'normal',
             0, $7, $8::jsonb,
             NULL, 0, NOW(), NOW()
           )`,
          [
            projectId,
            this.container.id,
            ownerSubject,
            activeBilling.account.id,
            title,
            workflowMode,
            initialStage,
            JSON.stringify({ signalCase: signalCaseData }),
          ],
        )

        await client.query(
          `INSERT INTO signal_cases (
             id, container_id, dedupe_key, project_id, subject, source,
             latest_event_type, severity, status, occurrence_count,
             first_seen_at, last_seen_at, cooldown_until,
             latest_event_id, latest_trace_id, latest_payload, timeline,
             created_at, updated_at
           ) VALUES (
             $1, $2, $3, $4, $5, $6,
             $7, $8, 'open', 1,
             NOW(), NOW(), $9::timestamptz,
             $10, $11, $12::jsonb, $13::jsonb,
             NOW(), NOW()
           )`,
          [
            caseId,
            this.container.id,
            envelope.dedupe_key,
            projectId,
            envelope.subject,
            envelope.source,
            envelope.event_type,
            envelope.severity,
            cooldownUntil,
            envelope.event_id,
            envelope.trace_id,
            JSON.stringify(envelope.payload),
            JSON.stringify(initialTimeline),
          ],
        )

        const evidenceArea = this.container.spacePolicy?.probeEvidenceArea ?? 'inputs'
        const probeFilename = 'probe-signal-001.json'
        const probeFileId = `fil_${randomUUID().slice(0, 12)}`
        const probeBytes = Buffer.from(
          JSON.stringify(
            {
              eventId: envelope.event_id,
              eventType: envelope.event_type,
              schemaVersion: envelope.schema_version,
              occurredAt: envelope.occurred_at,
              source: envelope.source,
              severity: envelope.severity,
              subject: envelope.subject,
              dedupeKey: envelope.dedupe_key,
              traceId: envelope.trace_id,
              occurrenceCount: 1,
              payload: envelope.payload,
            },
            null,
            2,
          ),
          'utf8',
        )
        const storedProbe = await this.storage.writeProjectFile({
          subject: ownerSubject,
          projectId,
          area: evidenceArea,
          fileId: probeFileId,
          relativePath: probeFilename,
          data: probeBytes,
        })
        writtenStoragePaths.push(storedProbe.storageRelPath)

        await client.query(
          `INSERT INTO sandbox_files (
             id, project_id, subject, area, path, filename, mime_type,
             bytes, sha256, version, uploaded_by, storage_rel_path, created_at
           ) VALUES (
             $1, $2, $3, $4, $5, $6, 'application/json; charset=utf-8',
             $7, $8, 'v1', 'agent', $9, NOW()
           )`,
          [
            probeFileId,
            projectId,
            ownerSubject,
            evidenceArea,
            probeFilename,
            probeFilename,
            storedProbe.bytes,
            storedProbe.sha256,
            storedProbe.storageRelPath,
          ],
        )

        const { event } = await this.appendEventTx(client, projectId, signalActor, {
          kind: 'signal_received',
          eventId: envelope.event_id,
          eventType: envelope.event_type,
          source: envelope.source,
          severity: envelope.severity,
          subject: envelope.subject,
          dedupeKey: envelope.dedupe_key,
          traceId: envelope.trace_id,
          occurredAt: envelope.occurred_at,
          caseId,
          coalesced: false,
          occurrenceCount: 1,
          payload: envelope.payload,
        })

        await client.query(
          `INSERT INTO signal_deliveries (
             event_id, event_type, source, severity, subject, dedupe_key, trace_id,
             occurred_at, payload, case_id, project_id, outcome, received_at
           ) VALUES (
             $1, $2, $3, $4, $5, $6, $7,
             $8::timestamptz, $9::jsonb, $10, $11, 'opened', NOW()
           )`,
          [
            envelope.event_id,
            envelope.event_type,
            envelope.source,
            envelope.severity,
            envelope.subject,
            envelope.dedupe_key,
            envelope.trace_id,
            envelope.occurred_at,
            JSON.stringify(envelope.payload),
            caseId,
            projectId,
          ],
        )

        notifyPayload = { projectId, event }
        return {
          status: 201,
          body: {
            accepted: true,
            coalesced: false,
            caseId,
            projectId,
            occurrenceCount: 1,
            eventId: envelope.event_id,
            delegationLevel: whitelistEval.effectiveDelegationLevel,
            whitelistMatched: Boolean(whitelistEval.matchedRule),
          },
        }
      })
    } catch (err) {
      for (const relPath of writtenStoragePaths) {
        await this.storage.deleteStoredFile(relPath).catch(() => {})
      }
      throw err
    }

    const emitted = notifyPayload as { projectId: string; event: ProjectEvent } | null
    if (emitted) {
      this.notifyProject(emitted.projectId, emitted.event)
    }
    return txResult
  }

  private async updateCardApprovalStatusTx(
    client: PoolClient,
    projectId: string,
    cardId: string,
    approvalStatus: ApprovalStatus,
  ): Promise<void> {
    const cardRes = await client.query(
      `SELECT seq, payload FROM project_events WHERE project_id = $1 AND card_id = $2 ORDER BY seq DESC LIMIT 1 FOR UPDATE`,
      [projectId, cardId],
    )
    const row = cardRes.rows[0]
    if (!row) return
    const p = row.payload as Extract<EventPayload, { kind: 'card' }>
    if (p.kind === 'card' && p.card.type === 'approval_gate') {
      const nextPayload: EventPayload = {
        ...p,
        card: {
          ...p.card,
          approvalStatus,
        },
      }
      await client.query(`UPDATE project_events SET payload = $2::jsonb WHERE seq = $1`, [
        row.seq,
        JSON.stringify(nextPayload),
      ])
    }
  }

  async markApprovalCallbackSucceeded(input: {
    callbackId: string
    projectId: string
    cardId: string
    caseId: string | null
    attempts: number
    httpStatus: number
    requestId: string
  }): Promise<void> {
    const emitted = await withTransaction(this.pool, async (client) => {
      await client.query(
        `UPDATE approval_callbacks
         SET status = 'sent',
             attempts = $2,
             http_status = $3,
             last_error = NULL,
             sent_at = NOW(),
             updated_at = NOW()
         WHERE id = $1`,
        [input.callbackId, input.attempts, input.httpStatus],
      )

      if (input.caseId) {
        await client.query(
          `UPDATE signal_cases
           SET status = 'resolved', updated_at = NOW()
           WHERE id = $1 AND status IN ('open', 'mitigated')`,
          [input.caseId],
        )
      }

      const projRes = await client.query(`SELECT intake_data FROM projects WHERE id = $1 FOR UPDATE`, [
        input.projectId,
      ])
      if (projRes.rows[0]) {
        const nextIntake = updateSignalCaseIntakeData(
          (projRes.rows[0].intake_data ?? {}) as Record<string, unknown>,
          {
            status: 'resolved',
            callbackStatus: 'sent',
            callbackSentAt: new Date().toISOString(),
          },
        )
        await client.query(
          `UPDATE projects SET status = 'completed', intake_data = $2::jsonb, updated_at = NOW() WHERE id = $1`,
          [input.projectId, JSON.stringify(nextIntake)],
        )
      }

      await this.updateCardApprovalStatusTx(client, input.projectId, input.cardId, 'callback_sent')

      const { event } = await this.appendEventTx(
        client,
        input.projectId,
        { role: 'system', id: 'approval_callback', name: '审批回执' },
        {
          kind: 'text',
          body: '已回执：受审计执行端已确认变更生效。',
          format: 'plain',
          attachments: [],
          lane: 'system',
          meta: {
            callbackStatus: 'sent',
            cardId: input.cardId,
            caseId: input.caseId,
            httpStatus: input.httpStatus,
            requestId: input.requestId,
          },
        },
      )
      return event
    })

    this.notifyProject(input.projectId, emitted)
  }

  async markApprovalCallbackTerminalFailure(input: {
    callbackId: string
    projectId: string
    cardId: string
    caseId: string | null
    status: 'failed' | 'abandoned'
    attempts: number
    httpStatus: number | null
    lastError: string
    requestId: string
  }): Promise<void> {
    const emitted = await withTransaction(this.pool, async (client) => {
      await client.query(
        `UPDATE approval_callbacks
         SET status = $2,
             attempts = $3,
             http_status = $4,
             last_error = $5,
             updated_at = NOW()
         WHERE id = $1`,
        [input.callbackId, input.status, input.attempts, input.httpStatus, input.lastError],
      )

      const projRes = await client.query(`SELECT intake_data FROM projects WHERE id = $1 FOR UPDATE`, [
        input.projectId,
      ])
      if (projRes.rows[0]) {
        const nextIntake = updateSignalCaseIntakeData(
          (projRes.rows[0].intake_data ?? {}) as Record<string, unknown>,
          {
            callbackStatus: input.status,
            callbackError: input.lastError,
          },
        )
        await client.query(
          `UPDATE projects SET intake_data = $2::jsonb, updated_at = NOW() WHERE id = $1`,
          [input.projectId, JSON.stringify(nextIntake)],
        )
      }

      await this.updateCardApprovalStatusTx(client, input.projectId, input.cardId, 'callback_failed')

      const { event } = await this.appendEventTx(
        client,
        input.projectId,
        { role: 'system', id: 'approval_callback', name: '审批回执' },
        {
          kind: 'text',
          body: `回执失败（${input.status}）：${input.lastError}`,
          format: 'plain',
          attachments: [],
          lane: 'system',
          meta: {
            callbackStatus: input.status,
            cardId: input.cardId,
            caseId: input.caseId,
            httpStatus: input.httpStatus,
            requestId: input.requestId,
            error: input.lastError,
          },
        },
      )
      return event
    })

    this.notifyProject(input.projectId, emitted)
  }

  async recordApprovalReceipt(
    projectId: string,
    agentIdHeader: string | undefined,
    rawBody: unknown,
  ): Promise<{
    project: Project
    event: ProjectEvent
    cardId: string
    approvalStatus: 'callback_sent' | 'callback_failed'
    deduplicated: boolean
  }> {
    const body = ApprovalReceiptInputSchema.parse(rawBody ?? {})
    const eventIdemKey = body.idempotencyKey ? `receipt:${body.idempotencyKey}` : undefined

    const result = await withTransaction(this.pool, async (client) => {
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!projRes.rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const projRow = projRes.rows[0]
      if (projRow.purged_at) {
        throw new HttpError(409, 'project_purged', `Project ${projectId} has been purged`)
      }

      if (eventIdemKey) {
        const dupRes = await client.query(
          `SELECT * FROM project_events WHERE project_id = $1 AND idempotency_key = $2`,
          [projectId, eventIdemKey],
        )
        if (dupRes.rows[0]) {
          const existingEvt = mapProjectEvent(dupRes.rows[0])
          return {
            project: this.mapProjectRow(projRow),
            event: existingEvt,
            cardId: body.cardId ?? '',
            approvalStatus: body.status,
            deduplicated: true,
          }
        }
      }

      const cardRes = body.cardId
        ? await client.query(
            `SELECT seq, card_id, payload
             FROM project_events
             WHERE project_id = $1 AND card_id = $2
             ORDER BY seq DESC LIMIT 1 FOR UPDATE`,
            [projectId, body.cardId],
          )
        : await client.query(
            `SELECT seq, card_id, payload
             FROM project_events
             WHERE project_id = $1
               AND card_id IS NOT NULL
               AND payload->>'kind' = 'card'
               AND payload->'card'->>'type' = 'approval_gate'
             ORDER BY seq DESC LIMIT 1 FOR UPDATE`,
            [projectId],
          )
      const cardRow = cardRes.rows[0]
      if (!cardRow || !cardRow.card_id) {
        throw new HttpError(404, 'card_not_found', `Approval gate card not found on project ${projectId}`)
      }
      const cardId = String(cardRow.card_id)

      await this.updateCardApprovalStatusTx(client, projectId, cardId, body.status)

      const scRes = await client.query(
        `SELECT id FROM signal_cases WHERE project_id = $1 FOR UPDATE`,
        [projectId],
      )
      const caseId = scRes.rows[0] ? String(scRes.rows[0].id) : null
      const nowIso = new Date().toISOString()

      if (body.status === 'callback_sent') {
        if (caseId) {
          await client.query(
            `UPDATE signal_cases SET status = 'resolved', updated_at = NOW()
             WHERE id = $1 AND status IN ('open', 'mitigated')`,
            [caseId],
          )
        }
        await client.query(
          `UPDATE approval_callbacks
           SET status = 'sent', sent_at = COALESCE(sent_at, NOW()), updated_at = NOW()
           WHERE project_id = $1 AND card_id = $2`,
          [projectId, cardId],
        )
        const nextIntake = updateSignalCaseIntakeData(
          (projRow.intake_data ?? {}) as Record<string, unknown>,
          {
            status: 'resolved',
            callbackStatus: 'sent',
            callbackSentAt: nowIso,
            ...(body.receiptRef ? { receiptRef: body.receiptRef } : {}),
          },
        )
        await client.query(
          `UPDATE projects
           SET status = 'completed', intake_data = $2::jsonb, updated_at = NOW()
           WHERE id = $1`,
          [projectId, JSON.stringify(nextIntake)],
        )
      } else {
        await client.query(
          `UPDATE approval_callbacks
           SET status = 'failed', last_error = COALESCE($3, last_error), updated_at = NOW()
           WHERE project_id = $1 AND card_id = $2`,
          [projectId, cardId, body.summary ?? null],
        )
        const nextIntake = updateSignalCaseIntakeData(
          (projRow.intake_data ?? {}) as Record<string, unknown>,
          {
            callbackStatus: 'failed',
            ...(body.summary ? { callbackError: body.summary } : {}),
          },
        )
        await client.query(
          `UPDATE projects SET intake_data = $2::jsonb, updated_at = NOW() WHERE id = $1`,
          [projectId, JSON.stringify(nextIntake)],
        )
      }

      const actorId = agentIdHeader ?? (projRow.claimed_by ? String(projRow.claimed_by) : 'agent')
      const { event } = await this.appendEventTx(
        client,
        projectId,
        { role: 'system', id: actorId, name: '审批回执' },
        {
          kind: 'text',
          body:
            body.summary?.trim() ||
            (body.status === 'callback_sent'
              ? '已回执：执行端已确认变更生效。'
              : '回执失败：执行端未确认变更生效。'),
          format: 'plain',
          attachments: [],
          lane: 'system',
          meta: {
            callbackStatus: body.status === 'callback_sent' ? 'sent' : 'failed',
            cardId,
            caseId,
            ...(body.receiptRef ? { receiptRef: body.receiptRef } : {}),
          },
        },
        eventIdemKey,
      )

      const updatedProjRes = await client.query(`SELECT * FROM projects WHERE id = $1`, [projectId])
      return {
        project: this.mapProjectRow(updatedProjRes.rows[0]!),
        event,
        cardId,
        approvalStatus: body.status,
        deduplicated: false,
      }
    })

    if (!result.deduplicated) {
      this.notifyProject(projectId, result.event)
    }
    return result
  }
}

function updateSignalCaseIntakeData(
  intakeData: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const existing =
    intakeData.signalCase &&
    typeof intakeData.signalCase === 'object' &&
    !Array.isArray(intakeData.signalCase)
      ? (intakeData.signalCase as Record<string, unknown>)
      : {}
  return {
    ...intakeData,
    signalCase: {
      ...existing,
      ...patch,
    },
  }
}

// ---- Redaction helper (keeps every redacted event valid under ProjectEventSchema) ------------------------

function redactEventPayload(payload: EventPayload): EventPayload {
  switch (payload.kind) {
    case 'text':
      return { kind: 'text', body: '[REDACTED]', format: 'plain', attachments: [] }
    case 'milestone':
      return {
        kind: 'milestone',
        stageId: payload.stageId,
        label: payload.stageId === 'project.purged' ? payload.label : '[REDACTED]',
        status: payload.status,
      }
    case 'card_response':
      return {
        kind: 'card_response',
        cardId: payload.cardId,
        cardType: payload.cardType,
        action: payload.action,
        comment: '[REDACTED]',
      }
    case 'card':
      return {
        kind: 'card',
        cardId: payload.cardId,
        status: 'expired',
        card: redactCard(payload.card),
      }
    case 'annotation':
      return {
        kind: 'annotation',
        annotationId: payload.annotationId,
        presetId: payload.presetId,
        presetLabel: '[REDACTED]',
        intent: payload.intent,
        status: 'dismissed',
        anchor: {
          targetKind: payload.anchor.targetKind,
          targetId: 'redacted',
          locator: { kind: payload.anchor.locator.kind },
        },
        comment: null,
      }
    case 'annotation_batch':
      return {
        kind: 'annotation_batch',
        batchId: payload.batchId,
        annotationIds: payload.annotationIds,
        summary: '[REDACTED]',
      }
    case 'annotation_resolution':
      return {
        kind: 'annotation_resolution',
        annotationIds: payload.annotationIds,
        status: payload.status,
        note: '[REDACTED]',
      }
    case 'coordinator_receipt':
      return {
        kind: 'coordinator_receipt',
        stage: payload.stage,
        summary: '[REDACTED]',
      }
    case 'team_activity':
      return {
        kind: 'team_activity',
        agentRole: payload.agentRole,
        status: payload.status,
        summary: '[REDACTED]',
      }
    case 'agent_handoff':
      return {
        kind: 'agent_handoff',
        fromRole: payload.fromRole,
        toRole: payload.toRole,
        reason: '[REDACTED]',
      }
    case 'agent_challenge':
      return {
        kind: 'agent_challenge',
        challengerRole: payload.challengerRole,
        targetRole: payload.targetRole,
        outcome: payload.outcome,
        severity: payload.severity,
        issueSummary: '[REDACTED]',
        round: payload.round,
      }
    case 'canvas_activity':
      return {
        kind: 'canvas_activity',
        agentRole: payload.agentRole,
        action: payload.action,
        targetKind: payload.targetKind,
        summary: '[REDACTED]',
      }
    case 'file_updated':
      return {
        kind: 'file_updated',
        fileId: 'redacted',
        filename: '[REDACTED]',
        summary: '[REDACTED]',
      }
    case 'signal_received':
      return {
        kind: 'signal_received',
        eventId: payload.eventId,
        eventType: payload.eventType,
        source: '[REDACTED]',
        severity: payload.severity,
        subject: '[REDACTED]',
        dedupeKey: '[REDACTED]',
        traceId: payload.traceId,
        occurredAt: payload.occurredAt,
        caseId: payload.caseId,
        coalesced: payload.coalesced,
        occurrenceCount: payload.occurrenceCount,
        payload: {},
      }
    case 'subagent_tree':
      return {
        kind: 'subagent_tree',
        rootConversationId: 'redacted',
        tier: payload.tier,
        totalNodes: 0,
        truncated: false,
        nodes: [],
        summary: '[REDACTED]',
      }
  }
}

function redactCard(card: InteractiveCard): InteractiveCard {
  switch (card.type) {
    case 'analysis_report':
      return {
        type: 'analysis_report',
        title: '[REDACTED]',
        summary: '[REDACTED]',
        severity: 'info',
        metrics: [],
        sections: [{ id: 'redacted', heading: '[REDACTED]', bullets: [], items: [] }],
        risks: [],
      }
    case 'clarification_form':
      return {
        type: 'clarification_form',
        title: '[REDACTED]',
        submitLabel: 'Submit',
        fields: [{ id: 'redacted', label: '[REDACTED]', type: 'text', required: false }],
      }
    case 'approval_gate':
      return {
        type: 'approval_gate',
        title: '[REDACTED]',
        summary: '[REDACTED]',
        scopeItems: [{ label: '[REDACTED]', included: true }],
        requireCreditHold: false,
        approveLabel: 'Approve',
        reviseLabel: 'Revise',
        rejectLabel: 'Cancel',
      }
    case 'deliverable_bundle':
      return {
        type: 'deliverable_bundle',
        version: card.version,
        title: '[REDACTED]',
        summary: '[REDACTED]',
        revisionNumber: card.revisionNumber,
        files: [
          {
            fileId: 'redacted',
            filename: '[REDACTED]',
            path: 'redacted',
            mimeType: 'application/octet-stream',
            bytes: 0,
            sha256: '0'.repeat(64),
          },
        ],
        acceptLabel: 'Accept',
        requestChangesLabel: 'Request Changes',
      }
    case 'vault_proposal':
      return {
        type: 'vault_proposal',
        title: '[REDACTED]',
        summary: '[REDACTED]',
        items: [
          {
            proposalItemId: 'redacted',
            category: 'redacted',
            title: '[REDACTED]',
            content: {},
            sourceFileIds: [],
            tags: [],
            conflictStrategy: 'skip',
          },
        ],
        approveAllLabel: 'Save',
        dismissLabel: 'Skip',
      }
  }
}

// ---- Row Mappers -----------------------------------------------------------------------------------------

function toIso(val: unknown): string {
  if (val instanceof Date) return val.toISOString()
  if (typeof val === 'string') return new Date(val).toISOString()
  return new Date().toISOString()
}

function toIsoOrNull(val: unknown): string | null {
  if (val === null || val === undefined) return null
  return toIso(val)
}

function mapProject(
  row: Record<string, unknown>,
  usageQuotaPolicy: UsageQuotaPolicy | null = null,
  overlay: ProjectBillingOverlay = {},
): Project {
  const hasRecordedUsage =
    Number(row.usage_billable_tokens ?? 0) > 0 ||
    Number(row.usage_monthly_pass_tokens ?? 0) > 0 ||
    Number(row.usage_turn_count ?? 0) > 0 ||
    Number(row.usage_subagent_runs_count ?? 0) > 0 ||
    Number(row.bonus_tokens ?? 0) > 0 ||
    (row.quota_status !== undefined && row.quota_status !== null && row.quota_status !== 'normal')

  const usageSummary =
    usageQuotaPolicy || hasRecordedUsage
      ? evaluateUsageQuotaState({
          policy: usageQuotaPolicy,
          billingMode: overlay.billingMode,
          payerType: overlay.payerType,
          payerAccountId: overlay.payerAccountId,
          payerName: overlay.payerName,
          inputTokens: Number(row.usage_input_tokens ?? 0),
          cacheReadTokens: Number(row.usage_cache_read_tokens ?? 0),
          outputTokens: Number(row.usage_output_tokens ?? 0),
          billableTokens: Number(row.usage_billable_tokens ?? 0),
          turnCount: Number(row.usage_turn_count ?? 0),
          bonusTokens: Number(row.bonus_tokens ?? 0),
          monthlyTokensCharged: Number(row.usage_monthly_pass_tokens ?? 0),
          monthlyPassTokensTotal: overlay.monthlyPassTokensTotal,
          monthlyPassTokensUsed: overlay.monthlyPassTokensUsed,
          monthlyPassPlanLabel: overlay.monthlyPassPlanLabel,
          memberMonthlyTokenLimit: overlay.memberMonthlyTokenLimit,
          memberMonthlyTokensUsed: overlay.memberMonthlyTokensUsed,
          overageUnitsBilled: Number(row.overage_units_billed ?? 0),
          overageCreditsCharged: Number(row.overage_credits_charged ?? 0),
          availableBalanceCredits: overlay.availableBalanceCredits,
          persistedQuotaStatus: (row.quota_status || 'normal') as ProjectQuotaStatus,
          warnedAt: toIsoOrNull(row.usage_warned_at),
          overageStartedAt: toIsoOrNull(row.usage_overage_started_at),
          blockedAt: toIsoOrNull(row.usage_blocked_at),
          updatedAt: toIsoOrNull(row.usage_updated_at),
          subagentRunsCount: Number(row.usage_subagent_runs_count ?? 0),
          trafficBytesIn: Number(row.traffic_bytes_in ?? 0),
          trafficBytesOut: Number(row.traffic_bytes_out ?? 0),
        })
      : null

  return {
    id: String(row.id),
    containerId: String(row.container_id),
    subject: String(row.subject),
    ...(row.billing_account_id ? { billingAccountId: String(row.billing_account_id) } : {}),
    title: String(row.title),
    status: row.status as ProjectStatus,
    workflowMode: (row.workflow_mode === 'consult' ? 'consult' : 'direct') as WorkflowMode,
    paymentStatus: (row.payment_status ?? 'unpaid') as PaymentStatus,
    uploadUnlocked: row.upload_unlocked !== undefined ? Boolean(row.upload_unlocked) : true,
    studioStatus: row.studio_status ? StudioStatusSummarySchema.parse(row.studio_status) : null,
    usageSummary,
    currentStageId: row.current_stage_id ? String(row.current_stage_id) : null,
    intakeData: (row.intake_data ?? {}) as Record<string, unknown>,
    mountedVaultProfileId: row.mounted_vault_profile_id ? String(row.mounted_vault_profile_id) : null,
    claimedBy: row.claimed_by ? String(row.claimed_by) : null,
    leaseExpiresAt: toIsoOrNull(row.lease_expires_at),
    activeHoldId: row.active_hold_id ? String(row.active_hold_id) : null,
    lastEventSeq: Number(row.last_event_seq ?? 0),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  }
}

function mapBillingAccountRow(row: Record<string, unknown>): BillingAccountRow {
  return {
    id: String(row.id),
    type: row.type as BillingAccountType,
    name: String(row.name),
    ownerSubject: String(row.owner_subject),
    walletSubject: String(row.wallet_subject),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  }
}

function mapBillingSubscription(row: Record<string, unknown>): BillingSubscription {
  const total = Number(row.monthly_tokens_total ?? 0)
  const used = Number(row.monthly_tokens_used ?? 0)
  return {
    id: String(row.id),
    billingAccountId: String(row.billing_account_id),
    planId: String(row.plan_id),
    planLabel: String(row.plan_label),
    status: row.status as BillingSubscription['status'],
    monthlyTokensTotal: total,
    monthlyTokensUsed: used,
    monthlyTokensRemaining: Math.max(0, total - used),
    priceCredits: Number(row.price_credits ?? 0),
    periodStart: toIso(row.period_start),
    periodEnd: toIso(row.period_end),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  }
}

function mapBillingAccountMember(row: Record<string, unknown>): BillingAccountMember {
  return {
    billingAccountId: String(row.billing_account_id),
    subject: String(row.subject),
    displayName: row.display_name !== null && row.display_name !== undefined ? String(row.display_name) : null,
    role: row.role as BillingMemberRole,
    monthlyTokenLimit:
      row.monthly_token_limit !== null && row.monthly_token_limit !== undefined
        ? Number(row.monthly_token_limit)
        : null,
    monthlyTokensUsed: Number(row.period_billable_tokens ?? 0),
    monthlyOverageCreditsCharged: Number(row.period_overage_credits_charged ?? 0),
    status: (row.status === 'disabled' ? 'disabled' : 'active') as BillingMemberStatus,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  }
}

function mapProjectEvent(row: Record<string, unknown>): ProjectEvent {
  const rawMeta =
    row.actor_meta && typeof row.actor_meta === 'object' && !Array.isArray(row.actor_meta)
      ? (row.actor_meta as Record<string, unknown>)
      : null
  const agentRole =
    rawMeta && typeof rawMeta.agentRole === 'string' && rawMeta.agentRole.trim()
      ? rawMeta.agentRole.trim()
      : undefined
  const agentLabel =
    rawMeta && typeof rawMeta.agentLabel === 'string' && rawMeta.agentLabel.trim()
      ? rawMeta.agentLabel.trim()
      : undefined
  const waveId =
    rawMeta && typeof rawMeta.waveId === 'string' && rawMeta.waveId.trim()
      ? rawMeta.waveId.trim()
      : undefined
  const dispatchId =
    rawMeta && typeof rawMeta.dispatchId === 'string' && rawMeta.dispatchId.trim()
      ? rawMeta.dispatchId.trim()
      : undefined

  return {
    seq: Number(row.seq),
    id: String(row.id),
    projectId: String(row.project_id),
    actor: {
      role: row.actor_role as ProjectEvent['actor']['role'],
      id: String(row.actor_id),
      ...(row.actor_name ? { name: String(row.actor_name) } : {}),
      ...(agentRole ? { agentRole } : {}),
      ...(agentLabel ? { agentLabel } : {}),
      ...(waveId ? { waveId } : {}),
      ...(dispatchId ? { dispatchId } : {}),
    },
    createdAt: toIso(row.created_at),
    payload: row.payload as EventPayload,
  }
}

function mapSandboxFile(row: Record<string, unknown>): SandboxFile {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    subject: String(row.subject),
    area: row.area as SandboxArea,
    path: String(row.path),
    filename: String(row.filename),
    mimeType: String(row.mime_type),
    bytes: Number(row.bytes),
    sha256: String(row.sha256),
    ...(row.version ? { version: String(row.version) } : {}),
    uploadedBy: row.uploaded_by as 'customer' | 'agent',
    createdAt: toIso(row.created_at),
  }
}

function mapVaultProfile(row: Record<string, unknown>): VaultProfile {
  return {
    id: String(row.id),
    subject: String(row.subject),
    ...(row.container_id ? { containerId: String(row.container_id) } : {}),
    profileType: String(row.profile_type ?? 'default'),
    name: String(row.name),
    ...(row.description ? { description: String(row.description) } : {}),
    metadata: (row.metadata ?? {}) as Record<string, unknown>,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  }
}

function mapVaultItem(row: Record<string, unknown>): VaultItem {
  return {
    id: String(row.id),
    profileId: String(row.profile_id),
    subject: String(row.subject),
    category: String(row.category),
    title: String(row.title),
    ...(row.summary ? { summary: String(row.summary) } : {}),
    content: (row.content ?? {}) as Record<string, unknown>,
    fileIds: Array.isArray(row.file_ids) ? (row.file_ids as string[]) : [],
    tags: Array.isArray(row.tags) ? (row.tags as string[]) : [],
    verified: Boolean(row.verified),
    expiresAt: toIsoOrNull(row.expires_at),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  }
}

function mapCreditAccount(row: Record<string, unknown>): CreditAccount {
  return {
    subject: String(row.subject),
    balanceCredits: Number(row.balance_credits ?? 0),
    heldCredits: Number(row.held_credits ?? 0),
    currency: 'CNY',
    creditsPerYuan: 100,
    updatedAt: toIso(row.updated_at),
  }
}

function mapCreditHold(row: Record<string, unknown>): CreditHold {
  return {
    id: String(row.id),
    subject: String(row.subject),
    projectId: String(row.project_id),
    ...(row.card_id ? { cardId: String(row.card_id) } : {}),
    amountCredits: Number(row.amount_credits),
    status: row.status as CreditHold['status'],
    createdAt: toIso(row.created_at),
    resolvedAt: toIsoOrNull(row.resolved_at),
  }
}

function mapCreditLedgerEntry(row: Record<string, unknown>): CreditLedgerEntry {
  return {
    id: String(row.id),
    subject: String(row.subject),
    type: row.type as CreditLedgerEntry['type'],
    amountCredits: Number(row.amount_credits),
    balanceAfter: Number(row.balance_after),
    heldAfter: Number(row.held_after),
    ...(row.project_id ? { projectId: String(row.project_id) } : {}),
    ...(row.hold_id ? { holdId: String(row.hold_id) } : {}),
    idempotencyKey: String(row.idempotency_key),
    reason: String(row.reason),
    metadata: (row.metadata ?? {}) as Record<string, unknown>,
    createdAt: toIso(row.created_at),
  }
}

function mapSpaceFile(row: Record<string, unknown>): SpaceFile {
  return {
    id: String(row.id),
    scope: row.scope as SharedSpaceScope,
    ownerSubject: row.owner_subject ? String(row.owner_subject) : null,
    path: String(row.path),
    filename: String(row.filename),
    mimeType: String(row.mime_type),
    sizeBytes: Number(row.size_bytes),
    sha256: String(row.sha256),
    uploadedBy: row.uploaded_by as 'customer' | 'agent' | 'admin',
    ...(row.description ? { description: String(row.description) } : {}),
    tags: Array.isArray(row.tags) ? (row.tags as string[]) : [],
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  }
}

function mapProjectAnnotation(row: Record<string, unknown>): ProjectAnnotation {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    targetKind: row.target_kind as AnnotationTargetKind,
    targetId: String(row.target_id),
    anchor: row.anchor_json as ArtifactAnchor,
    presetId: String(row.preset_id),
    presetLabel: String(row.preset_label),
    intent: row.intent as AnnotationIntent,
    comment: row.comment !== null && row.comment !== undefined ? String(row.comment) : null,
    status: row.status as AnnotationStatus,
    batchId: row.batch_id ? String(row.batch_id) : null,
    triageDecision: row.triage_decision ? (String(row.triage_decision) as TriageDecision) : null,
    specialistRole: row.specialist_role ? String(row.specialist_role) : null,
    createdBy: {
      role: row.created_by_role as ProjectAnnotation['createdBy']['role'],
      id: String(row.created_by_id),
      ...(row.created_by_name ? { name: String(row.created_by_name) } : {}),
    },
    eventSeq: Number(row.event_seq ?? 0),
    resolutionSeq:
      row.resolution_seq !== null && row.resolution_seq !== undefined
        ? Number(row.resolution_seq)
        : null,
    resolutionNote:
      row.resolution_note !== null && row.resolution_note !== undefined
        ? String(row.resolution_note)
        : null,
    metadata: (row.metadata ?? {}) as Record<string, unknown>,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  }
}
