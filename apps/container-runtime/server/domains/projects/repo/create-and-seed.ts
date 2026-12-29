// Transactional project creation, billing/quota enforcement, starter-template & finance seeding,
// rollback blob cleanup, and order telemetry emission.

import { randomUUID } from 'node:crypto'
import {
  CreateProjectInputSchema,
  type DeliveryReleaseMode,
  type PaymentStatus,
  type Project,
  type ProjectCollaborationMode,
  type ProjectEvent,
  type ProjectKind,
  type ProjectQuotaStatus,
  type SandboxFile,
  type WorkflowMode,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../../db.ts'
import { HttpError } from '../../../errors.ts'
import {
  FINANCE_STARTER_DATASET,
  prepareFinanceStarterFiles,
  seedFinanceStarterProjectFiles,
  type PreparedFinanceStarterBundle,
} from '../../../recipes/finance-copilot.ts'
import {
  buildMiniprogramStarterIntake, prepareMiniprogramStarterFiles,
  seedMiniprogramStarterProjectFiles, shouldSeedMiniprogramStarter,
  type PreparedMiniprogramStarterBundle,
} from '../../../recipes/miniprogram-devops.ts'
import { enqueueTelemetryEvent } from '../../../telemetry.ts'
import type { EntitlementsService } from '../../billing/entitlements-service.ts'
import {
  loadSubjectAutoReleaseOverride,
  resolveSubjectEffectiveReleaseModeWithOverride,
} from '../../operator/operator-overrides-query.ts'
import { mapSandboxFile } from '../../shared/mappers.ts'
import {
  currentBillingPeriodKey,
  sanitizeStarterTemplateSeed,
  type ProjectAccessContext,
  type ProjectBillingOverlay,
  type StoreDomainContext,
} from '../../shared/types.ts'
import { isDefaultChatPlaceholderTitle } from './chat-title.ts'
import {
  computeAdvisoryLockKeys,
  computeSubjectProjectQuotaWithEntitlement,
  throwActiveProjectLimitError,
} from './quota-and-locks.ts'

export async function createProject(
  ctx: StoreDomainContext,
  entitlementsService: EntitlementsService,
  subjectOrAccess: string | ProjectAccessContext,
  rawBody: unknown,
  displayName?: string | null,
): Promise<{
  project: Project
  starterFile: SandboxFile | null
  openingEvent: ProjectEvent | null
}> {
  const subject = ctx.assertOperatorWorkspaceCreateAccess(subjectOrAccess)
  const rawObj =
    rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
      ? (rawBody as Record<string, unknown>)
      : null
  const body = CreateProjectInputSchema.parse(rawBody)
  const projectKind: ProjectKind = body.kind
  const isChatKind = projectKind === 'chat'
  if (body.mountedVaultProfileId) {
    const vpRes = await ctx.pool.query(`SELECT subject FROM vault_profiles WHERE id = $1`, [
      body.mountedVaultProfileId,
    ])
    if (!vpRes.rows[0] || vpRes.rows[0].subject !== subject) {
      throw new HttpError(403, 'invalid_vault_profile', 'Mounted vault profile does not exist or is not owned by subject')
    }
  }

  const tpl = !isChatKind ? (body.starterTemplate ?? null) : null
  const sanitizedTpl = tpl ? sanitizeStarterTemplateSeed(tpl) : null
  const isFinanceStarter =
    !isChatKind &&
    ctx.container.id === 'finance-copilot-v1' &&
    body.intakeData?.entry === 'finance_starter' &&
    !tpl
  const isMiniprogramStarter =
    !isChatKind && shouldSeedMiniprogramStarter(ctx.container.id, Boolean(tpl), body.intakeData)
  const id = `prj_${randomUUID().slice(0, 12)}`
  const starterFileId = tpl ? `fil_${randomUUID().slice(0, 12)}` : null

  let storedStarter: { storageRelPath: string; bytes: number; sha256: string } | null = null
  let preparedFinanceStarter: PreparedFinanceStarterBundle | null = null
  let preparedMiniprogramStarter: PreparedMiniprogramStarterBundle | null = null
  if (tpl && sanitizedTpl && starterFileId) {
    const contentBytes = Buffer.from(tpl.contentMarkdown, 'utf8')
    storedStarter = await ctx.storage.writeProjectFile({
      subject,
      projectId: id,
      area: 'deliverables',
      fileId: starterFileId,
      relativePath: sanitizedTpl.relativePath,
      data: contentBytes,
    })
  } else if (isFinanceStarter) {
    preparedFinanceStarter = await prepareFinanceStarterFiles(ctx.storage, subject, id)
  } else if (isMiniprogramStarter) {
    preparedMiniprogramStarter = await prepareMiniprogramStarterFiles(ctx.storage, subject, id)
  }

  const policy = ctx.getUsageQuotaPolicy()
  const billingMode = ctx.getBillingMode()

  let createdResult: {
    project: Project
    starterFile: SandboxFile | null
    openingEvent: ProjectEvent | null
  }
  try {
    createdResult = await withTransaction(ctx.pool, async (client) => {
      const [lk1, lk2] = computeAdvisoryLockKeys('subject_active_projects', subject)
      await client.query(`SELECT pg_advisory_xact_lock($1::int, $2::int)`, [lk1, lk2])
      const activeBilling = await ctx.resolveActiveBillingAccountTx(client, subject, displayName, {
        grantStarter: true,
      })
      const billingAccount = activeBilling.account
      const isExplicitOp =
        typeof subjectOrAccess === 'object' && Boolean(subjectOrAccess.isExplicitOperator)
      await client.query(`SELECT id FROM billing_accounts WHERE id = $1 FOR UPDATE`, [
        billingAccount.id,
      ])
      if (projectKind === 'space') {
        const quotaEval = await computeSubjectProjectQuotaWithEntitlement(
          ctx, entitlementsService, client, subject, isExplicitOp, billingAccount.id,
        )
        if (!quotaEval.allowed) {
          throwActiveProjectLimitError({ action: 'create', subject, quotaEval })
        }
      }

      const activeSub = await ctx.getActiveSubscriptionTx(client, billingAccount.id, false)
      const matchedPlan = activeSub ? ctx.findMonthlyPlan(activeSub.planId) : null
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
        workflowMode === 'consult' ? 'consult' : (ctx.container.stages[0]?.id ?? null)

      const rawTitleProvided = typeof rawObj?.title === 'string' ? rawObj.title.trim() : ''
      const chatAutoTitlePending =
        isChatKind && (!rawTitleProvided || isDefaultChatPlaceholderTitle(rawTitleProvided))
      const chatIntakeData: Record<string, unknown> = isChatKind
        ? {
            ...body.intakeData,
            entry:
              typeof body.intakeData.entry === 'string' &&
              body.intakeData.entry !== 'zero_file' &&
              body.intakeData.entry.trim()
                ? body.intakeData.entry
                : 'blank_project',
            ...(chatAutoTitlePending ? { autoTitlePending: true } : {}),
          }
        : body.intakeData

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
            : preparedMiniprogramStarter
              ? buildMiniprogramStarterIntake(body.intakeData, preparedMiniprogramStarter)
              : chatIntakeData

      const dbAutoRelease = await loadSubjectAutoReleaseOverride(client, subject)
      const defaultReleaseMode = resolveSubjectEffectiveReleaseModeWithOverride({
        dbAutoRelease,
        globalDeliveryReleaseMode: ctx.deliveryReleaseMode,
        autoReleaseSubjects: ctx.autoReleaseSubjects,
        subject,
      })
      const deliveryReleaseMode: DeliveryReleaseMode =
        isExplicitOp && body.deliveryReleaseMode ? body.deliveryReleaseMode : defaultReleaseMode
      const collaborationMode: ProjectCollaborationMode = body.collaborationMode ?? 'autonomous'

      const { rows } = await client.query(
        `INSERT INTO projects (
           id, container_id, subject, billing_account_id, title, kind, status, workflow_mode,
           collaboration_mode, delivery_release_mode, payment_status, upload_unlocked, studio_status, quota_status,
           usage_monthly_pass_tokens, current_stage_id, intake_data,
           mounted_vault_profile_id, last_event_seq, created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, 'open', $7,
           $8, $9, $10, $11, NULL, $12,
           0, $13, $14::jsonb,
           $15, 0, NOW(), NOW()
         )
         RETURNING *`,
        [
          id, ctx.container.id, subject, billingAccount.id, body.title, projectKind, workflowMode,
          collaborationMode, deliveryReleaseMode, paymentStatus, uploadUnlocked,
          initialQuotaStatus, initialStage, JSON.stringify(mergedIntakeData),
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
            starterFileId, id, subject, sanitizedTpl.relativePath, sanitizedTpl.safeFilename,
            storedStarter.bytes, storedStarter.sha256, sanitizedTpl.safeVersion, storedStarter.storageRelPath,
          ],
        )
        starterFile = mapSandboxFile(fileRes.rows[0]!)

        const appended = await ctx.appendEventTx(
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
            ctx.appendEventTx(txClient, projId, actor, payload),
        })
        starterFile = seeded.primaryFile
        openingEvent = seeded.openingEvent
        projectRow = { ...projectRow, last_event_seq: openingEvent.seq }
      } else if (preparedMiniprogramStarter) {
        const seeded = await seedMiniprogramStarterProjectFiles({
          client, projectId: id, subject, prepared: preparedMiniprogramStarter,
          appendEvent: (txClient, projId, actor, payload) => ctx.appendEventTx(txClient, projId, actor, payload),
        })
        starterFile = seeded.primaryFile; openingEvent = seeded.openingEvent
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
      const project = ctx.mapProjectRow(projectRow, undefined, overlay)
      if (projectKind === 'space') {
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
            ...ctx.telemetryBaseDimensions(),
            workflowMode,
            projectKind,
          },
        })
      }
      return { project, starterFile, openingEvent }
    })
  } catch (err) {
    const rollbackPaths = [
      ...(storedStarter ? [storedStarter.storageRelPath] : []),
      ...(preparedFinanceStarter?.storageRelPaths ?? []),
      ...(preparedMiniprogramStarter?.storageRelPaths ?? []),
    ]
    for (const rel of rollbackPaths) await ctx.storage.deleteStoredFile(rel).catch(() => {})
    throw err
  }

  if (createdResult.openingEvent) {
    ctx.notifyProject(createdResult.project.id, createdResult.openingEvent)
  }
  return createdResult
}
