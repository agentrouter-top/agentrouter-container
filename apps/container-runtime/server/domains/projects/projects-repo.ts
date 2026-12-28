import { createHash, randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import {
  ClaimProjectRequestSchema,
  CreateProjectInputSchema,
  HeartbeatRequestSchema,
  ReleaseProjectRequestSchema,
  UpdateCollaborationModeInputSchema,
  UpdateProjectInputSchema,
  type DeliveryReleaseMode,
  type PaymentStatus,
  type Project,
  type ProjectCollaborationMode,
  type ProjectEvent,
  type ProjectQuotaStatus,
  type ProjectQuotaSummary,
  type ProjectStatus,
  type SandboxFile,
  type WorkflowMode,
} from '@agentrouter-top/container-protocol'
import {
  loadSubjectAutoReleaseOverride,
  resolveSubjectEffectiveReleaseModeWithOverride,
} from '../operator/operator-overrides-query.ts'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import { EntitlementsService } from '../billing/entitlements-service.ts'
import {
  FINANCE_STARTER_DATASET,
  prepareFinanceStarterFiles,
  seedFinanceStarterProjectFiles,
  type PreparedFinanceStarterBundle,
} from '../../recipes/finance-copilot.ts'
import { enqueueTelemetryEvent } from '../../telemetry.ts'
import { mapSandboxFile } from '../shared/mappers.ts'
import {
  currentBillingPeriodKey,
  sanitizeStarterTemplateSeed,
  type ProjectAccessContext,
  type ProjectBillingOverlay,
  type StoreDomainContext,
} from '../shared/types.ts'

function computeAdvisoryLockKeys(namespace: string, value: string): [number, number] {
  const digest = createHash('sha256').update(`${namespace}\0${value}`).digest()
  return [digest.readInt32BE(0), digest.readInt32BE(4)]
}

export class ProjectsDomain {
  private readonly ctx: StoreDomainContext
  private readonly entitlementsService: EntitlementsService
  private readonly claimMutexes = new Map<string, Promise<void>>()

  constructor(ctx: StoreDomainContext) {
    this.ctx = ctx
    this.entitlementsService =
      ctx.entitlementsService ??
      new EntitlementsService({
        pool: ctx.pool,
        container: ctx.container,
        operatorSubjects: ctx.operatorSubjects,
        maxActiveProjectsPerAccount: ctx.maxActiveProjectsPerAccount,
      })
  }

  async listProjectsBySubject(subject: string): Promise<Project[]> {
    const { rows } = await this.ctx.pool.query(
      `SELECT * FROM projects
       WHERE subject = $1 AND purged_at IS NULL
       ORDER BY updated_at DESC, created_at DESC`,
      [subject],
    )
    return this.ctx.enrichProjectRows(rows)
  }

  async updateProjectTitle(
    projectId: string,
    expectedAccess: string | ProjectAccessContext,
    rawBody: unknown,
  ): Promise<{ project: Project }> {
    const body = UpdateProjectInputSchema.parse(rawBody)
    const updatedRow = await withTransaction(this.ctx.pool, async (client) => {
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!projRes.rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const existing = this.ctx.mapProjectRow(projRes.rows[0])
      this.ctx.requireProjectAccess(existing, expectedAccess)
      if (projRes.rows[0].purged_at) {
        throw new HttpError(409, 'project_purged', `Project ${existing.id} has been purged`)
      }
      const res = await client.query(
        `UPDATE projects SET title = $2, updated_at = NOW() WHERE id = $1 RETURNING *`,
        [projectId, body.title],
      )
      return res.rows[0]!
    })
    const enriched = await this.ctx.enrichProjectRows([updatedRow])
    return { project: enriched[0]! }
  }

  async updateProjectCollaborationMode(
    projectId: string,
    expectedAccess: string | ProjectAccessContext,
    rawBody: unknown,
  ): Promise<{ project: Project; collaborationMode: ProjectCollaborationMode }> {
    const body = UpdateCollaborationModeInputSchema.parse(rawBody)
    const updatedRow = await withTransaction(this.ctx.pool, async (client) => {
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!projRes.rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const existing = this.ctx.mapProjectRow(projRes.rows[0])
      this.ctx.requireProjectAccess(existing, expectedAccess)
      if (projRes.rows[0].purged_at) {
        throw new HttpError(409, 'project_purged', `Project ${existing.id} has been purged`)
      }
      const res = await client.query(
        `UPDATE projects SET collaboration_mode = $2, updated_at = NOW() WHERE id = $1 RETURNING *`,
        [projectId, body.mode],
      )
      return res.rows[0]!
    })
    const enriched = await this.ctx.enrichProjectRows([updatedRow])
    const project = enriched[0]!
    return {
      project,
      collaborationMode: project.collaborationMode ?? body.mode,
    }
  }

  async listProjectsForAccess(access: ProjectAccessContext): Promise<Project[]> {
    if (this.ctx.getWorkspaceAccess() === 'operator_shared') {
      if (!access.isOperator || access.isGuest || access.subject.startsWith('gst_')) {
        throw new HttpError(
          403,
          'operator_auth_required',
          'Authenticated operator account required; anonymous guests cannot access operational workspaces',
        )
      }
      const { rows } = await this.ctx.pool.query(
        `SELECT * FROM projects
         WHERE container_id = $1 AND purged_at IS NULL
         ORDER BY updated_at DESC`,
        [this.ctx.container.id],
      )
      return this.ctx.enrichProjectRows(rows)
    }
    return this.listProjectsBySubject(access.subject)
  }

  private isQuotaExempt(
    subject: string,
    accessOrFlag?: boolean | string | ProjectAccessContext,
  ): boolean {
    if (this.ctx.operatorSubjects.includes(subject)) return true
    if (typeof accessOrFlag === 'boolean') return accessOrFlag
    if (accessOrFlag && typeof accessOrFlag === 'object') {
      return Boolean(
        accessOrFlag.isExplicitOperator ||
          this.ctx.operatorSubjects.includes(accessOrFlag.subject),
      )
    }
    return false
  }

  private async computeSubjectProjectQuotaWithEntitlement(
    queryable: Pool | PoolClient,
    subject: string,
    isExplicitOperator: boolean,
    billingAccountIdOverride?: string | null,
  ): Promise<{
    quota: ProjectQuotaSummary
    allowed: boolean
    currentPlanId: string | null
    currentPlanName: string | null
    requiredPlanId: string | null
    requiredPlanName: string | null
    upgradeSuggested: boolean
  }> {
    const countsRes = await queryable.query(
      `SELECT
         COALESCE(SUM(CASE WHEN archived_at IS NULL THEN 1 ELSE 0 END), 0)::int AS active_count,
         COALESCE(SUM(CASE WHEN archived_at IS NOT NULL THEN 1 ELSE 0 END), 0)::int AS archived_count
       FROM projects
       WHERE subject = $1 AND purged_at IS NULL`,
      [subject],
    )
    const activeCount = Number(countsRes.rows[0]?.active_count ?? 0)
    const archivedCount = Number(countsRes.rows[0]?.archived_count ?? 0)

    const { resolved, decision } = await this.entitlementsService.evaluateForSubject({
      subject,
      isGuest: subject.startsWith('gst_'),
      isExplicitOperator,
      billingAccountId: billingAccountIdOverride,
      queryable,
      key: 'maxActiveProjects',
      currentUsage: activeCount,
    })

    const rawLimit = resolved.values.maxActiveProjects
    const resolvedLimit =
      typeof rawLimit === 'number' && Number.isFinite(rawLimit) && rawLimit >= 0
        ? Math.floor(rawLimit)
        : 0

    // Backward-compatible floor: if the plan itself did NOT set maxActiveProjects to 0 (unlimited)
    // and MAX_ACTIVE_PROJECTS_PER_ACCOUNT was configured higher than a legacy finite plan limit,
    // honor the higher finite cap unless overridden by subjectOverrides or explicit unlimited (0).
    const envLimit = Math.max(0, Math.floor(this.ctx.maxActiveProjectsPerAccount))
    const limitSource = resolved.sources.maxActiveProjects
    const isTrialPlan =
      resolved.planId === 'trial_welcome' || resolved.planId === 'referral_trial'
    const maxActiveProjects =
      resolvedLimit === 0
        ? 0
        : limitSource === 'subject_override' || limitSource === 'env_override' || isTrialPlan
          ? resolvedLimit
          : Math.max(envLimit, resolvedLimit)

    const exempt = this.isQuotaExempt(subject, isExplicitOperator)
    const allowed =
      exempt || maxActiveProjects === 0 || (decision.allowed && activeCount < maxActiveProjects)

    return {
      quota: {
        activeCount,
        archivedCount,
        maxActiveProjects,
        exempt,
      },
      allowed,
      currentPlanId: resolved.planId,
      currentPlanName: resolved.planName,
      requiredPlanId: decision.requiredPlanId,
      requiredPlanName: decision.requiredPlanName,
      upgradeSuggested: !allowed && decision.upgradeSuggested,
    }
  }

  private async computeSubjectProjectQuota(
    queryable: Pool | PoolClient,
    subject: string,
    isExplicitOperator: boolean,
    billingAccountIdOverride?: string | null,
  ): Promise<ProjectQuotaSummary> {
    const result = await this.computeSubjectProjectQuotaWithEntitlement(
      queryable,
      subject,
      isExplicitOperator,
      billingAccountIdOverride,
    )
    return result.quota
  }

  async getProjectQuotaForAccess(access: ProjectAccessContext): Promise<ProjectQuotaSummary> {
    return this.computeSubjectProjectQuota(
      this.ctx.pool,
      access.subject,
      Boolean(access.isExplicitOperator),
    )
  }

  async archiveProject(
    projectId: string,
    expectedAccess: string | ProjectAccessContext,
  ): Promise<{ project: Project; projectQuota: ProjectQuotaSummary }> {
    const isExplicitOp =
      typeof expectedAccess === 'object' && Boolean(expectedAccess.isExplicitOperator)
    const { updatedRow, projectQuota } = await withTransaction(this.ctx.pool, async (client) => {
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!projRes.rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const existing = this.ctx.mapProjectRow(projRes.rows[0])
      this.ctx.requireProjectAccess(existing, expectedAccess)
      if (projRes.rows[0].purged_at) {
        throw new HttpError(409, 'project_purged', `Project ${existing.id} has been purged`)
      }
      const res = await client.query(
        `UPDATE projects
         SET archived_at = COALESCE(archived_at, NOW()), updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [projectId],
      )
      const quota = await this.computeSubjectProjectQuota(client, existing.subject, isExplicitOp)
      return { updatedRow: res.rows[0]!, projectQuota: quota }
    })
    const enriched = await this.ctx.enrichProjectRows([updatedRow])
    return { project: enriched[0]!, projectQuota }
  }

  async unarchiveProject(
    projectId: string,
    expectedAccess: string | ProjectAccessContext,
  ): Promise<{ project: Project; projectQuota: ProjectQuotaSummary }> {
    const isExplicitOp =
      typeof expectedAccess === 'object' && Boolean(expectedAccess.isExplicitOperator)
    const { updatedRow, projectQuota } = await withTransaction(this.ctx.pool, async (client) => {
      const subjectLookup = await client.query(`SELECT subject FROM projects WHERE id = $1`, [
        projectId,
      ])
      if (!subjectLookup.rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const [lk1, lk2] = computeAdvisoryLockKeys(
        'subject_active_projects',
        String(subjectLookup.rows[0].subject),
      )
      await client.query(`SELECT pg_advisory_xact_lock($1::int, $2::int)`, [lk1, lk2])

      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!projRes.rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const existing = this.ctx.mapProjectRow(projRes.rows[0])
      this.ctx.requireProjectAccess(existing, expectedAccess)
      if (projRes.rows[0].purged_at) {
        throw new HttpError(409, 'project_purged', `Project ${existing.id} has been purged`)
      }

      if (projRes.rows[0].archived_at !== null && projRes.rows[0].archived_at !== undefined) {
        const personalAcc = await this.ctx.ensurePersonalBillingAccountTx(
          client,
          existing.subject,
          null,
          { grantStarter: false },
        )
        await client.query(`SELECT id FROM billing_accounts WHERE id = $1 FOR UPDATE`, [
          personalAcc.id,
        ])
        const quotaEval = await this.computeSubjectProjectQuotaWithEntitlement(
          client,
          existing.subject,
          isExplicitOp,
        )
        const quotaBefore = quotaEval.quota
        if (!quotaEval.allowed) {
          console.warn(
            JSON.stringify({
              event: 'active_project_limit_reached',
              code: 'active_project_limit_reached',
              status: 403,
              subjectId: existing.subject,
              projectId,
              scope: 'active_projects',
              action: 'unarchive',
              current: quotaBefore.activeCount,
              limit: quotaBefore.maxActiveProjects,
              archivedCount: quotaBefore.archivedCount,
              timestamp: new Date().toISOString(),
            }),
          )
          throw new HttpError(
            403,
            'active_project_limit_reached',
            `活跃工程数量已达上限（当前 ${quotaBefore.activeCount}/${quotaBefore.maxActiveProjects}），请先归档其他工程释放名额或升级套餐后再恢复。`,
            {
              activeCount: quotaBefore.activeCount,
              archivedCount: quotaBefore.archivedCount,
              maxActiveProjects: quotaBefore.maxActiveProjects,
              featureKey: 'maxActiveProjects',
              currentPlanId: quotaEval.currentPlanId,
              currentPlanName: quotaEval.currentPlanName,
              requiredPlanId: quotaEval.requiredPlanId,
              requiredPlanName: quotaEval.requiredPlanName,
              upgradeSuggested: quotaEval.upgradeSuggested,
            },
          )
        }
      }

      const res = await client.query(
        `UPDATE projects
         SET archived_at = NULL, updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [projectId],
      )
      const quotaAfter = await this.computeSubjectProjectQuota(
        client,
        existing.subject,
        isExplicitOp,
      )
      return { updatedRow: res.rows[0]!, projectQuota: quotaAfter }
    })
    const enriched = await this.ctx.enrichProjectRows([updatedRow])
    return { project: enriched[0]!, projectQuota }
  }

  async listProjectsForBridge(statuses: ProjectStatus[] | null, limit = 50): Promise<Project[]> {
    const boundedLimit = Math.max(1, Math.min(100, limit))
    if (statuses && statuses.length > 0) {
      const { rows } = await this.ctx.pool.query(
        `SELECT * FROM projects
         WHERE purged_at IS NULL AND archived_at IS NULL AND status <> 'purged' AND status = ANY($1::text[])
         ORDER BY created_at DESC LIMIT $2`,
        [statuses, boundedLimit],
      )
      return this.ctx.enrichProjectRows(rows)
    }
    const { rows } = await this.ctx.pool.query(
      `SELECT * FROM projects
       WHERE purged_at IS NULL AND archived_at IS NULL AND status <> 'purged'
       ORDER BY created_at DESC LIMIT $1`,
      [boundedLimit],
    )
    return this.ctx.enrichProjectRows(rows)
  }

  async getProjectOrThrow(
    projectId: string,
    expectedSubject?: string | ProjectAccessContext,
  ): Promise<Project> {
    const { rows } = await this.ctx.pool.query(`SELECT * FROM projects WHERE id = $1`, [projectId])
    if (!rows[0]) {
      throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
    }
    const enriched = await this.ctx.enrichProjectRows([rows[0]])
    const project = enriched[0]!
    this.ctx.requireProjectAccess(project, expectedSubject)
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
    const subject = this.ctx.assertOperatorWorkspaceCreateAccess(subjectOrAccess)
    const body = CreateProjectInputSchema.parse(rawBody)
    if (body.mountedVaultProfileId) {
      const vpRes = await this.ctx.pool.query(`SELECT subject FROM vault_profiles WHERE id = $1`, [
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
      this.ctx.container.id === 'finance-copilot-v1' &&
      body.intakeData?.entry === 'finance_starter' &&
      !tpl
    const id = `prj_${randomUUID().slice(0, 12)}`
    const starterFileId = tpl ? `fil_${randomUUID().slice(0, 12)}` : null

    let storedStarter: { storageRelPath: string; bytes: number; sha256: string } | null = null
    let preparedFinanceStarter: PreparedFinanceStarterBundle | null = null
    if (tpl && sanitizedTpl && starterFileId) {
      const contentBytes = Buffer.from(tpl.contentMarkdown, 'utf8')
      storedStarter = await this.ctx.storage.writeProjectFile({
        subject,
        projectId: id,
        area: 'deliverables',
        fileId: starterFileId,
        relativePath: sanitizedTpl.relativePath,
        data: contentBytes,
      })
    } else if (isFinanceStarter) {
      preparedFinanceStarter = await prepareFinanceStarterFiles(this.ctx.storage, subject, id)
    }

    const policy = this.ctx.getUsageQuotaPolicy()
    const billingMode = this.ctx.getBillingMode()

    let createdResult: {
      project: Project
      starterFile: SandboxFile | null
      openingEvent: ProjectEvent | null
    }
    try {
      createdResult = await withTransaction(this.ctx.pool, async (client) => {
        const [lk1, lk2] = computeAdvisoryLockKeys('subject_active_projects', subject)
        await client.query(`SELECT pg_advisory_xact_lock($1::int, $2::int)`, [lk1, lk2])
        const activeBilling = await this.ctx.resolveActiveBillingAccountTx(client, subject, displayName, {
          grantStarter: true,
        })
        const billingAccount = activeBilling.account
        const isExplicitOp =
          typeof subjectOrAccess === 'object' && Boolean(subjectOrAccess.isExplicitOperator)
        await client.query(`SELECT id FROM billing_accounts WHERE id = $1 FOR UPDATE`, [
          billingAccount.id,
        ])
        const quotaEval = await this.computeSubjectProjectQuotaWithEntitlement(
          client,
          subject,
          isExplicitOp,
          billingAccount.id,
        )
        const quota = quotaEval.quota
        if (!quotaEval.allowed) {
          console.warn(
            JSON.stringify({
              event: 'active_project_limit_reached',
              code: 'active_project_limit_reached',
              status: 403,
              subjectId: subject,
              scope: 'active_projects',
              action: 'create',
              current: quota.activeCount,
              limit: quota.maxActiveProjects,
              archivedCount: quota.archivedCount,
              timestamp: new Date().toISOString(),
            }),
          )
          throw new HttpError(
            403,
            'active_project_limit_reached',
            `活跃工程数量已达上限（当前 ${quota.activeCount}/${quota.maxActiveProjects}），请先归档已完成工程释放名额或升级套餐。`,
            {
              activeCount: quota.activeCount,
              archivedCount: quota.archivedCount,
              maxActiveProjects: quota.maxActiveProjects,
              featureKey: 'maxActiveProjects',
              currentPlanId: quotaEval.currentPlanId,
              currentPlanName: quotaEval.currentPlanName,
              requiredPlanId: quotaEval.requiredPlanId,
              requiredPlanName: quotaEval.requiredPlanName,
              upgradeSuggested: quotaEval.upgradeSuggested,
            },
          )
        }
        const activeSub = await this.ctx.getActiveSubscriptionTx(client, billingAccount.id, false)
        const matchedPlan = activeSub ? this.ctx.findMonthlyPlan(activeSub.planId) : null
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
          workflowMode === 'consult' ? 'consult' : (this.ctx.container.stages[0]?.id ?? null)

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

        const dbAutoRelease = await loadSubjectAutoReleaseOverride(client, subject)
        const defaultReleaseMode = resolveSubjectEffectiveReleaseModeWithOverride({
          dbAutoRelease,
          globalDeliveryReleaseMode: this.ctx.deliveryReleaseMode,
          autoReleaseSubjects: this.ctx.autoReleaseSubjects,
          subject,
        })
        const deliveryReleaseMode: DeliveryReleaseMode =
          isExplicitOp && body.deliveryReleaseMode
            ? body.deliveryReleaseMode
            : defaultReleaseMode
        const collaborationMode: ProjectCollaborationMode = body.collaborationMode ?? 'autonomous'

        const { rows } = await client.query(
          `INSERT INTO projects (
             id, container_id, subject, billing_account_id, title, status, workflow_mode,
             collaboration_mode, delivery_release_mode, payment_status, upload_unlocked, studio_status, quota_status,
             usage_monthly_pass_tokens, current_stage_id, intake_data,
             mounted_vault_profile_id, last_event_seq, created_at, updated_at
           ) VALUES (
             $1, $2, $3, $4, $5, 'open', $6,
             $7, $8, $9, $10, NULL, $11,
             0, $12, $13::jsonb,
             $14, 0, NOW(), NOW()
           )
           RETURNING *`,
          [
            id,
            this.ctx.container.id,
            subject,
            billingAccount.id,
            body.title,
            workflowMode,
            collaborationMode,
            deliveryReleaseMode,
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

          const appended = await this.ctx.appendEventTx(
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
              this.ctx.appendEventTx(txClient, projId, actor, payload),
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
        const project = this.ctx.mapProjectRow(projectRow, undefined, overlay)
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
            ...this.ctx.telemetryBaseDimensions(),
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
        await this.ctx.storage.deleteStoredFile(storedStarter.storageRelPath).catch(() => {})
      }
      if (preparedFinanceStarter) {
        for (const rel of preparedFinanceStarter.storageRelPaths) {
          await this.ctx.storage.deleteStoredFile(rel).catch(() => {})
        }
      }
      throw err
    }

    if (createdResult.openingEvent) {
      this.ctx.notifyProject(createdResult.project.id, createdResult.openingEvent)
    }
    return createdResult
  }

  async claimProject(projectId: string, rawBody: unknown): Promise<{
    project: Project
    leaseTtlSeconds: number
    leaseExpiresAt: string
    leaseEpoch: number
    workerId: string
  }> {
    const body = ClaimProjectRequestSchema.parse(rawBody)

    // Serialize concurrent claims for the same project within this runtime instance
    // (avoids single-worker PGlite overlapping-BEGIN collisions while PG `FOR UPDATE` enforces cross-pod atomicity).
    const prev = this.claimMutexes.get(projectId) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const chained = prev.then(() => gate)
    this.claimMutexes.set(projectId, chained)
    await prev

    try {
      return await withTransaction(this.ctx.pool, async (client) => {
      const { rows } = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const project = this.ctx.mapProjectRow(rows[0])
      const now = Date.now()
      const claimingExecutorId = body.workerId?.trim() || body.executorId?.trim() || body.agentId
      const existingLease = this.ctx.watchLeases
        ? await this.ctx.watchLeases.getProjectLeaseTx(client, projectId, true)
        : null
      const leaseRowActive = Boolean(
        existingLease &&
          (existingLease.status === 'active' || existingLease.status === 'draining') &&
          existingLease.leaseExpiresAt &&
          Date.parse(existingLease.leaseExpiresAt) > now,
      )

      const isSameOwner =
        project.claimedBy === body.agentId &&
        (!project.preferredExecutorId || project.preferredExecutorId === claimingExecutorId) &&
        (!leaseRowActive ||
          !existingLease?.holderWorkerId ||
          existingLease.holderWorkerId === claimingExecutorId)

      if (
        (project.claimedBy &&
          !isSameOwner &&
          project.leaseExpiresAt &&
          Date.parse(project.leaseExpiresAt) > now) ||
        (leaseRowActive &&
          existingLease?.holderWorkerId &&
          existingLease.holderWorkerId !== claimingExecutorId)
      ) {
        throw new HttpError(
          409,
          'already_claimed',
          `Project ${projectId} is currently leased by ${existingLease?.holderWorkerId ?? project.claimedBy}`,
        )
      }

      const isSelfRenewal =
        isSameOwner &&
        ((Boolean(project.leaseExpiresAt) && Date.parse(project.leaseExpiresAt!) > now) ||
          leaseRowActive)

      if (!isSelfRenewal && this.ctx.watchLeases) {
        const quotaGate = await this.ctx.watchLeases.evaluateQuotaRoutingGateTx(
          client,
          claimingExecutorId,
          {
            quotaHeadroomPct: body.quotaHeadroomPct,
            draining: body.draining,
            cooldownUntil: body.cooldownUntil,
          },
        )
        if (!quotaGate.allowed) {
          const retryAfterMs = quotaGate.retryAfterMs ?? 3_000
          const code = quotaGate.reason === 'worker_draining' ? 'worker_draining' : 'worker_low_headroom'
          throw new HttpError(
            409,
            code,
            code === 'worker_draining'
              ? `Worker ${claimingExecutorId} is draining and cannot claim new project ${projectId}`
              : `Worker ${claimingExecutorId} has low quota headroom (${quotaGate.callerHeadroomPct}%); yielding to healthier peer ${quotaGate.preferredWorkerId ?? 'unknown'}`,
            {
              workerId: claimingExecutorId,
              preferredWorkerId: quotaGate.preferredWorkerId ?? null,
              callerHeadroomPct: quotaGate.callerHeadroomPct,
              betterWorkerHeadroomPct: quotaGate.betterWorkerHeadroomPct ?? null,
              retryAfterMs,
              retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
            },
          )
        }
      }

      await this.ctx.recordExecutorPresenceTx(client, {
        executorId: claimingExecutorId,
        activeRuns: body.activeRuns,
        maxConcurrent: body.maxConcurrent,
        status: 'online',
      })
      if (this.ctx.watchLeases) {
        await this.ctx.watchLeases.upsertWorkerPresenceTx(client, {
          workerId: claimingExecutorId,
          agentId: body.agentId,
          activeRuns: body.activeRuns,
          maxConcurrent: body.maxConcurrent,
          quotaHeadroomPct: body.quotaHeadroomPct,
          draining: body.draining,
          cooldownUntil: body.cooldownUntil,
        })
      }

      if (!isSelfRenewal) {
        const affinity = await this.ctx.evaluateSoftAffinityTx(client, project, claimingExecutorId)
        if (!affinity.allowed) {
          const retryAfterMs = affinity.retryAfterMs ?? 500
          throw new HttpError(
            409,
            'affinity_grace_window',
            `Project ${projectId} is reserved in soft affinity grace window for ${affinity.preferredExecutorId}`,
            {
              preferredExecutorId: affinity.preferredExecutorId,
              retryAfterMs,
              retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
            },
          )
        }
      }

      const leaseExpiresAt = new Date(now + body.leaseTtlSeconds * 1000).toISOString()
      const nextStatus: ProjectStatus =
        project.status === 'open' || project.status === 'draft' ? 'claimed' : project.status
      const isExecutorFailover =
        Boolean(project.preferredExecutorId) && project.preferredExecutorId !== claimingExecutorId

      const leaseRow = this.ctx.watchLeases
        ? await this.ctx.watchLeases.acquireOrRenewLeaseTx(client, {
            projectId,
            workerId: claimingExecutorId,
            agentId: body.agentId,
            leaseTtlSeconds: body.leaseTtlSeconds,
            leaseExpiresAt,
            isSelfRenewal,
            existingLease,
          })
        : null

      const updated = await client.query(
        `UPDATE projects
         SET claimed_by = $2,
             lease_expires_at = $3,
             status = $4,
             preferred_executor_id = $5,
             last_executor_seen_at = NOW(),
             session_epoch = CASE WHEN $6::boolean THEN COALESCE(session_epoch, 1) + 1 ELSE COALESCE(session_epoch, 1) END,
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [projectId, body.agentId, leaseExpiresAt, nextStatus, claimingExecutorId, isExecutorFailover],
      )
      const [enrichedProject] = await this.ctx.enrichProjectRows([updated.rows[0]!], client)
      return {
        project: enrichedProject ?? this.ctx.mapProjectRow(updated.rows[0]!),
        leaseTtlSeconds: body.leaseTtlSeconds,
        leaseExpiresAt,
        leaseEpoch: leaseRow?.leaseEpoch ?? 1,
        workerId: claimingExecutorId,
      }
      })
    } finally {
      release()
      if (this.claimMutexes.get(projectId) === chained) {
        this.claimMutexes.delete(projectId)
      }
    }
  }

  async heartbeatProject(projectId: string, rawBody: unknown): Promise<{
    projectId: string
    agentId: string
    leaseExpiresAt: string
    leaseEpoch: number
    workerId: string
  }> {
    const body = HeartbeatRequestSchema.parse(rawBody)

    return withTransaction(this.ctx.pool, async (client) => {
      const { rows } = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const project = this.ctx.mapProjectRow(rows[0])
      const executorId = body.workerId?.trim() || body.executorId?.trim() || body.agentId
      const isSameOwner =
        project.claimedBy === body.agentId &&
        (!project.preferredExecutorId || project.preferredExecutorId === executorId)
      if (project.claimedBy && !isSameOwner) {
        if (body.leaseEpoch !== undefined) {
          throw new HttpError(
            409,
            'stale_lease_epoch',
            `Project ${projectId} lease is owned by ${project.claimedBy}; epoch ${body.leaseEpoch} is stale`,
            {
              providedLeaseEpoch: body.leaseEpoch,
              holderWorkerId: project.preferredExecutorId ?? project.claimedBy,
            },
          )
        }
        throw new HttpError(409, 'lease_owned_by_other', `Project leased by ${project.claimedBy}`)
      }

      await this.ctx.recordExecutorPresenceTx(client, {
        executorId,
        activeRuns: body.activeRuns,
        maxConcurrent: body.maxConcurrent,
        status: body.draining ? 'draining' : 'online',
      })
      if (this.ctx.watchLeases) {
        await this.ctx.watchLeases.upsertWorkerPresenceTx(client, {
          workerId: executorId,
          agentId: body.agentId,
          activeRuns: body.activeRuns,
          maxConcurrent: body.maxConcurrent,
          quotaHeadroomPct: body.quotaHeadroomPct,
          draining: body.draining,
          cooldownUntil: body.cooldownUntil,
        })
      }
      const leaseExpiresAt = new Date(Date.now() + body.leaseTtlSeconds * 1000).toISOString()
      const renewedLease = this.ctx.watchLeases
        ? await this.ctx.watchLeases.renewLeaseHeartbeatTx(client, {
            projectId,
            workerId: executorId,
            agentId: body.agentId,
            leaseTtlSeconds: body.leaseTtlSeconds,
            leaseExpiresAt,
            providedLeaseEpoch: body.leaseEpoch,
          })
        : null
      await client.query(
        `UPDATE projects
         SET claimed_by = $2,
             lease_expires_at = $3,
             preferred_executor_id = $4,
             last_executor_seen_at = NOW(),
             updated_at = NOW()
         WHERE id = $1`,
        [projectId, body.agentId, leaseExpiresAt, executorId],
      )
      return {
        projectId: project.id,
        agentId: body.agentId,
        leaseExpiresAt,
        leaseEpoch: renewedLease?.leaseEpoch ?? body.leaseEpoch ?? 1,
        workerId: executorId,
      }
    })
  }

  async releaseProject(projectId: string, rawBody: unknown): Promise<{
    project: Project
    releasedBy: string
    leaseEpoch: number
  }> {
    const body = ReleaseProjectRequestSchema.parse(rawBody)

    const result = await withTransaction(this.ctx.pool, async (client) => {
      const { rows } = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const project = this.ctx.mapProjectRow(rows[0])
      const releasingExecutorId = body.workerId?.trim() || body.executorId?.trim() || body.agentId

      if (body.leaseEpoch !== undefined && this.ctx.watchLeases) {
        const existingLease = await this.ctx.watchLeases.getProjectLeaseTx(client, projectId, true)
        if (existingLease && body.leaseEpoch < existingLease.leaseEpoch) {
          throw new HttpError(
            409,
            'stale_lease_epoch',
            `Stale lease epoch ${body.leaseEpoch} (current: ${existingLease.leaseEpoch}) for project ${projectId}`,
            {
              currentLeaseEpoch: existingLease.leaseEpoch,
              providedLeaseEpoch: body.leaseEpoch,
              holderWorkerId: existingLease.holderWorkerId,
            },
          )
        }
      }

      const isSameOwner =
        project.claimedBy === body.agentId &&
        (!project.preferredExecutorId || project.preferredExecutorId === releasingExecutorId)
      if (!isSameOwner) {
        throw new HttpError(
          409,
          'lease_owned_by_other',
          project.claimedBy
            ? `Project leased by ${project.claimedBy}`
            : `Project ${projectId} is not currently claimed by ${body.agentId}`,
        )
      }

      const leaseEpoch = this.ctx.watchLeases
        ? await this.ctx.watchLeases.releaseLeaseTx(client, {
            projectId,
            providedLeaseEpoch: body.leaseEpoch,
            handoverTargetWorkerId: body.handoverTargetWorkerId ?? null,
          })
        : 0

      const isSilentRelease = body.silent || !body.clearAffinity
      const nextStatus: ProjectStatus =
        isSilentRelease
          ? project.status
          : project.status === 'claimed'
            ? 'open'
            : project.status
      const updated = await client.query(
        `UPDATE projects
         SET claimed_by = NULL,
             lease_expires_at = NULL,
             status = $2,
             preferred_executor_id = CASE WHEN $3::boolean THEN NULL ELSE preferred_executor_id END,
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [projectId, nextStatus, body.clearAffinity],
      )

      const appended = isSilentRelease
        ? null
        : await this.ctx.appendEventTx(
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
        project: this.ctx.mapProjectRow(updated.rows[0]!),
        releasedBy: body.agentId,
        leaseEpoch,
        event: appended?.event ?? null,
      }
    })

    if (result.event) {
      this.ctx.notifyProject(projectId, result.event)
    }
    return {
      project: result.project,
      releasedBy: result.releasedBy,
      leaseEpoch: result.leaseEpoch,
    }
  }

}
