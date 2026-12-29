// Structured annotation triage/resolution and multi-agent team dispatch/telemetry tools:
// `container_list_annotations`, `container_update_annotation`, `container_resolve_annotations`,
// `container_dispatch_specialist`, `container_post_team_event`.
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import {
  ANNOTATION_STATUSES,
  AgentChallengeEventBodySchema,
  AgentHandoffEventBodySchema,
  ArtifactAnchorSchema,
  CanvasActivityEventBodySchema,
  DEFAULT_LANE_QUOTA_MESSAGES,
  FileUpdatedEventBodySchema,
  PostAgentEventActorInputSchema,
  SafeRelativePathSchema,
  TRIAGE_DECISIONS,
  TeamActivityEventBodySchema,
  type PostAgentEventInput,
} from '@agentrouter-top/container-protocol'
import { filterOutboundTurnEvent } from '../edge-filter.ts'
import { resolveSafeSandboxPath, sanitizeSegment } from '../path-safety.ts'
import { getProjectSandboxDir } from '../sandbox.ts'
import { sanitizeDispatchFocus } from '../watch/progressive-alignment.ts'
import type { BridgeToolDefinition, BridgeToolRuntime } from './shared.ts'

export function createCollaborationTeamTools(rt: BridgeToolRuntime): BridgeToolDefinition[] {
  const { ctx, sandboxOpts, getProfileAndBudget, defineTool } = rt

  return [
    defineTool(
      'container_list_annotations',
      'List structured customer/agent annotations on project artifacts, optionally filtered by targetId, status, or batchId.',
      z.object({
        projectId: z.string().min(1),
        targetId: z.string().min(1).max(128).optional(),
        status: z.enum(ANNOTATION_STATUSES).optional(),
        batchId: z.string().min(1).max(128).optional(),
      }),
      async (args) => {
        return ctx.client.listAnnotations(args.projectId, {
          targetId: args.targetId,
          status: args.status,
          batchId: args.batchId,
        })
      },
    ),

    defineTool(
      'container_update_annotation',
      'Update triage metadata or status on a single project annotation (status, triageDecision, batchId, specialistRole, resolutionNote).',
      z.object({
        projectId: z.string().min(1),
        annotationId: z.string().min(1),
        status: z.enum(ANNOTATION_STATUSES).optional(),
        triageDecision: z.enum(TRIAGE_DECISIONS).nullable().optional(),
        batchId: z.string().min(1).max(128).nullable().optional(),
        specialistRole: z.string().min(1).max(64).nullable().optional(),
        resolutionNote: z.string().max(2000).nullable().optional(),
      }),
      async (args) => {
        return ctx.client.updateAnnotation(args.projectId, args.annotationId, {
          status: args.status,
          triageDecision: args.triageDecision,
          batchId: args.batchId,
          specialistRole: args.specialistRole,
          resolutionNote: args.resolutionNote,
        })
      },
    ),

    defineTool(
      'container_resolve_annotations',
      'Atomically update 1..100 annotations to triaged, in_progress, resolved, or dismissed and emit an annotation_resolution timeline event.',
      z.object({
        projectId: z.string().min(1),
        annotationIds: z.array(z.string().min(1)).min(1).max(100),
        status: z.enum(['triaged', 'in_progress', 'resolved', 'dismissed']),
        triageDecision: z.enum(TRIAGE_DECISIONS).optional(),
        specialistRole: z.string().min(1).max(64).optional(),
        note: z.string().max(2000).optional(),
        targetAnchor: ArtifactAnchorSchema.optional(),
        idempotencyKey: z.string().min(1).max(128).optional(),
      }),
      async (args) => {
        return ctx.client.resolveAnnotations(args.projectId, {
          annotationIds: args.annotationIds,
          status: args.status,
          triageDecision: args.triageDecision,
          specialistRole: args.specialistRole,
          note: args.note,
          targetAnchor: args.targetAnchor,
          idempotencyKey: args.idempotencyKey,
        })
      },
    ),

    defineTool(
      'container_dispatch_specialist',
      'Atomically enqueue a disjoint parallel specialist worker job into .ar-studio-dispatches/<dispatchId>.json (with optional waveId manifest) for bounded concurrent background execution.',
      z.object({
        projectId: z.string().min(1),
        specialistRole: z.string().trim().min(1).max(64),
        taskType: z.enum(['analyze', 'draft', 'revise', 'propose_vault', 'assemble', 'custom']),
        summary: z.string().trim().min(1).max(4000),
        workItemId: z.string().trim().min(1).max(128).optional(),
        targetScope: SafeRelativePathSchema,
        focus: z
          .string()
          .trim()
          .min(1)
          .max(300)
          .optional()
          .describe(
            'Optional plain-language focus note naming the agreed piece this specialist should deliver (avoiding jumping ahead on undecided parts).',
          ),
        annotationIds: z.array(z.string().min(1)).max(100).optional(),
        triggerEventSeqs: z.array(z.number().int().nonnegative()).max(100).optional(),
        waveId: z.string().trim().min(1).max(128).optional(),
        dispatchId: z.string().trim().min(1).max(128).optional(),
        wavePhase: z.enum(['writers', 'qa', 'rewrite', 'assemble']).optional(),
        challengeRound: z.number().int().positive().optional(),
        modelTier: z
          .enum(['fast', 'heavy'])
          .optional()
          .describe(
            'Optional Agent-chosen model tier: "fast" for mechanical sub-tasks (file parsing, Excel/table diffing, format/placeholder checks, coarse sketches); "heavy" (or omitted) for core architecture, complex reasoning, and final drafting.',
          ),
      }),
      async (args) => {
        const projectDir = getProjectSandboxDir(ctx.workDir, args.projectId, sandboxOpts)
        const canonicalScope = args.targetScope.startsWith('working/')
          ? args.targetScope
          : `working/${args.targetScope}`
        const relUnderWorking = canonicalScope.slice('working/'.length)
        // Enforce containment inside <projectDir>/working/
        resolveSafeSandboxPath(projectDir, 'working', relUnderWorking)

        const dispatchId = sanitizeSegment(
          args.dispatchId ?? `dsp_${Date.now()}_${randomUUID().slice(0, 8)}`,
        )
        const waveId = args.waveId ? sanitizeSegment(args.waveId) : undefined

        // Dual-Pool Pre-Flight Concurrency & Frontdesk Reserve Gate:
        // acquire atomic worker soft-lease BEFORE writing any dispatch/wave file on disk!
        if (typeof ctx.client.acquireWorkerLease === 'function') {
          const lease = await ctx.client.acquireWorkerLease(args.projectId, {
            dispatchId,
            lane: 'worker',
            specialistRole: args.specialistRole,
            taskType: args.taskType,
            ...(waveId ? { waveId } : {}),
          })
          if (!lease.admitted) {
            const lq = lease.laneQuota
            return {
              queued: false,
              status: 'frontdesk_reserve_protected',
              workerQuotaState: lease.workerQuotaState,
              reason: lease.reason,
              totalBalanceCredits:
                lq?.totalBalanceCredits ?? lease.decision?.totalBalanceCredits ?? 0,
              protectedFrontdeskFloor:
                lq?.protectedFloorCredits ?? lease.decision?.protectedFrontdeskFloor ?? 0,
              workerSpendableCredits:
                lq?.workerSpendableCredits ?? lease.decision?.laneSpendableCredits ?? 0,
              doNotRetry: true,
              frontdeskGuidance:
                "Specialist background drafting is paused to protect your Frontdesk dialogue floor. Do NOT retry container_dispatch_specialist and do NOT ghostwrite lengthy full deliverables in the foreground. Answer the customer's questions warmly and let them know replenishment immediately resumes background generation.",
              recommendedCustomerMessage:
                lease.recommendedCustomerMessage ??
                DEFAULT_LANE_QUOTA_MESSAGES.workerReserveProtected,
            }
          }
        }

        const dispatchPath = resolveSafeSandboxPath(
          projectDir,
          '.ar-studio-dispatches',
          `${dispatchId}.json`,
        )
        const requestedAt = new Date().toISOString()

        const focus = sanitizeDispatchFocus(args.focus)
        const payload = {
          dispatchId,
          ...(waveId ? { waveId } : {}),
          taskType: args.taskType,
          specialistRole: args.specialistRole,
          ...(args.workItemId ? { workItemId: args.workItemId } : {}),
          targetScope: canonicalScope,
          ...(focus ? { focus } : {}),
          ...(args.annotationIds ? { annotationIds: args.annotationIds } : {}),
          ...(args.triggerEventSeqs ? { triggerEventSeqs: args.triggerEventSeqs } : {}),
          ...(args.wavePhase ? { wavePhase: args.wavePhase } : {}),
          ...(args.challengeRound ? { challengeRound: args.challengeRound } : {}),
          ...(args.modelTier ? { modelTier: args.modelTier } : {}),
          summary: args.summary,
          requestedAt,
          source: 'coordinator' as const,
        }

        await mkdir(path.dirname(dispatchPath), { recursive: true })
        const tmpDispatch = `${dispatchPath}.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 6)}`
        await writeFile(tmpDispatch, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
        await rename(tmpDispatch, dispatchPath)

        if (waveId) {
          const wavePath = resolveSafeSandboxPath(projectDir, '.ar-studio-waves', `${waveId}.json`)
          await mkdir(path.dirname(wavePath), { recursive: true })
          let existing:
            | (Record<string, unknown> & {
                waveId?: string
                projectId?: string
                createdAt?: string
                assembleQueued?: boolean
                dispatchIds?: string[]
                annotationIds?: string[]
              })
            | null = null
          try {
            existing = JSON.parse(await readFile(wavePath, 'utf8'))
          } catch {
            existing = null
          }
          const dispatchIds = Array.from(
            new Set([
              ...(Array.isArray(existing?.dispatchIds) ? existing.dispatchIds : []),
              dispatchId,
            ]),
          )
          const annotationIds = Array.from(
            new Set([
              ...(Array.isArray(existing?.annotationIds) ? existing.annotationIds : []),
              ...(args.annotationIds ?? []),
            ]),
          )
          const waveDoc = {
            ...(existing ?? {}),
            waveId,
            projectId: existing?.projectId ?? args.projectId,
            createdAt: existing?.createdAt ?? requestedAt,
            assembleQueued: existing?.assembleQueued ?? false,
            dispatchIds,
            annotationIds,
          }
          const tmpWave = `${wavePath}.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 6)}`
          await writeFile(tmpWave, `${JSON.stringify(waveDoc, null, 2)}\n`, 'utf8')
          await rename(tmpWave, wavePath)
        }

        return {
          queued: true,
          dispatchId,
          waveId: waveId ?? null,
          dispatchFile: dispatchPath,
          targetScope: canonicalScope,
          ...(focus ? { focus } : {}),
          specialistRole: args.specialistRole,
          ...(args.modelTier ? { modelTier: args.modelTier } : {}),
        }
      },
    ),

    defineTool(
      'container_post_team_event',
      'Emit a structured multi-agent collaboration or canvas telemetry event (team_activity, agent_handoff, agent_challenge, canvas_activity, or file_updated) with optional actor attribution metadata.',
      z.object({
        projectId: z.string().min(1),
        actor: PostAgentEventActorInputSchema.optional(),
        payload: z.discriminatedUnion('kind', [
          TeamActivityEventBodySchema,
          AgentHandoffEventBodySchema,
          AgentChallengeEventBodySchema,
          CanvasActivityEventBodySchema,
          FileUpdatedEventBodySchema,
        ]),
        idempotencyKey: z.string().min(1).max(128).optional(),
      }),
      async (args) => {
        const rawLane = process.env.AR_WATCH_LANE?.trim()
        const envLane: 'frontdesk' | 'worker' | undefined =
          rawLane === 'frontdesk' || rawLane === 'worker' ? rawLane : undefined
        const envRole = process.env.AR_SPECIALIST_ROLE?.trim() || undefined
        const envWaveId = process.env.AR_WAVE_ID?.trim() || undefined
        const envDispatchId = process.env.AR_DISPATCH_ID?.trim() || undefined

        const p = args.payload
        const inferredRole =
          args.actor?.agentRole ??
          ('agentRole' in p
            ? p.agentRole
            : 'challengerRole' in p
              ? p.challengerRole
              : 'fromRole' in p
                ? p.fromRole
                : undefined) ??
          envRole
        const inferredLabel =
          args.actor?.agentLabel ??
          ('agentLabel' in p
            ? p.agentLabel
            : 'challengerLabel' in p
              ? p.challengerLabel
              : 'fromLabel' in p
                ? p.fromLabel
                : undefined)
        const inferredWaveId = args.actor?.waveId ?? p.waveId ?? envWaveId
        const inferredDispatchId =
          args.actor?.dispatchId ??
          ('dispatchId' in p ? p.dispatchId : undefined) ??
          envDispatchId

        const actor =
          args.actor || inferredRole || inferredLabel || inferredWaveId || inferredDispatchId
            ? {
                ...(args.actor?.name ? { name: args.actor.name } : {}),
                ...(inferredRole ? { agentRole: inferredRole } : {}),
                ...(inferredLabel ? { agentLabel: inferredLabel } : {}),
                ...(inferredWaveId ? { waveId: inferredWaveId } : {}),
                ...(inferredDispatchId ? { dispatchId: inferredDispatchId } : {}),
              }
            : undefined

        const payload = !p.lane && envLane ? { ...p, lane: envLane } : p

        const { profile, budget } = await getProfileAndBudget()
        const eventInput: PostAgentEventInput = {
          idempotencyKey: args.idempotencyKey,
          ...(actor ? { actor } : {}),
          payload,
        }
        const filtered = filterOutboundTurnEvent(eventInput, profile, budget)
        if (!filtered) {
          return {
            filtered: true,
            reason: 'edge_filter',
            tier: profile.tier,
            kind: p.kind,
            bytesSaved: budget.bytesSaved,
          }
        }
        return ctx.client.postEvent(args.projectId, filtered)
      },
    ),
  ]
}
