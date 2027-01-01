// Project collection listing & creation routes (including starter README bootstrap & active-project quota gate).

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ProjectKind } from '@agentrouter-top/container-protocol'
import {
  buildStarterReadmeMarkdown,
  countOwnerPersonalSpaceFiles,
  enrichProjectsForList,
  hasOwnerPreferences,
  writeProjectReadme,
} from '../../domains/personal-space/index.ts'
import { getExecutorLivenessSnapshot } from '../../domains/signals/turn-sla-watchdog.ts'
import { HttpError } from '../../errors.ts'
import {
  readJsonBody,
  sendJson,
  type CustomerRouteIdentity,
  type RouteContext,
} from '../helpers.ts'
import { sendActiveProjectLimitError } from './slash-and-intake.ts'

const ALLOWED_PROJECT_KINDS = new Set<ProjectKind>(['main', 'space', 'chat'])

function parseKindFilterParam(url?: URL): ProjectKind[] | null {
  const raw = url?.searchParams.get('kind')?.trim()
  if (!raw) return null
  const tokens = raw
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean)
  if (tokens.length === 0) return null
  const parsed: ProjectKind[] = []
  for (const token of tokens) {
    if (!ALLOWED_PROJECT_KINDS.has(token as ProjectKind)) {
      throw new HttpError(
        400,
        'invalid_project_kind',
        `Unsupported project kind filter: "${token}" (allowed: main, space, chat)`,
      )
    }
    if (!parsed.includes(token as ProjectKind)) {
      parsed.push(token as ProjectKind)
    }
  }
  return parsed
}

export async function tryRouteProjectCollection(
  ctx: RouteContext,
  customer: CustomerRouteIdentity,
  method: string,
  pathname: string,
  req: IncomingMessage,
  res: ServerResponse,
  routeOptions: { isV5AliasRoute?: boolean; url?: URL } = {},
): Promise<boolean> {
  const { store, accessGate } = ctx
  const { identity, subject, access } = customer

  if (method === 'GET' && pathname === '/api/container/v1/pending-decisions') {
    sendJson(res, 200, await store.listCustomerPendingDecisions(subject))
    return true
  }

  if (method === 'GET' && pathname === '/api/container/v1/projects') {
    const kinds = parseKindFilterParam(routeOptions.url)
    const rawProjects = await store.listProjectsForAccess(access, kinds ? { kinds } : undefined)
    const projectQuota = await store.getProjectQuotaForAccess(access)
    const projects = await enrichProjectsForList(store, rawProjects, access)
    const executorLiveness = await getExecutorLivenessSnapshot(
      store.pool,
      ctx.config.executorOnlineTtlMs,
    )
    sendJson(res, 200, {
      projects,
      projectQuota,
      executorOnlineCount: executorLiveness.executorOnlineCount,
      executorOnline: executorLiveness.executorOnline,
      lastExecutorHeartbeatAt: executorLiveness.lastExecutorHeartbeatAt,
    })
    return true
  }

  if (method !== 'POST' || pathname !== '/api/container/v1/projects') return false

  try {
    const rawBody = await readJsonBody(req)
    const rawObj =
      rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
        ? (rawBody as Record<string, unknown>)
        : null

    const description =
      typeof rawObj?.description === 'string' && rawObj.description.trim()
        ? rawObj.description.trim().slice(0, 4000)
        : undefined
    const initialPrompt =
      typeof rawObj?.initialPrompt === 'string' && rawObj.initialPrompt.trim()
        ? rawObj.initialPrompt.trim().slice(0, 4000)
        : undefined
    const zeroFile = rawObj?.zeroFile === true
    const explicitInitReadme =
      typeof rawObj?.initReadme === 'boolean' ? rawObj.initReadme : undefined

    let createPayload: unknown = rawBody
    if (rawObj && (description !== undefined || initialPrompt !== undefined || zeroFile)) {
      const baseIntake =
        rawObj.intakeData && typeof rawObj.intakeData === 'object' && !Array.isArray(rawObj.intakeData)
          ? (rawObj.intakeData as Record<string, unknown>)
          : {}
      createPayload = {
        ...rawObj,
        intakeData: {
          ...baseIntake,
          ...(description !== undefined && baseIntake.description === undefined ? { description } : {}),
          ...(initialPrompt !== undefined && baseIntake.initialPrompt === undefined ? { initialPrompt } : {}),
          ...(zeroFile && baseIntake.zeroFile === undefined ? { zeroFile: true } : {}),
        },
      }
    }

    const created = await store.createProject(access, createPayload, identity.name)
    const hasStarterTemplate = Boolean(rawObj?.starterTemplate)
    const intakeEntry =
      created.project.intakeData && typeof created.project.intakeData.entry === 'string'
        ? created.project.intakeData.entry
        : undefined
    const isLegacyBlankOrFinance =
      intakeEntry === 'finance_starter' || intakeEntry === 'blank_project'

    const shouldInitReadme =
      created.project.kind !== 'space'
        ? false
        : explicitInitReadme === false
          ? false
          : hasStarterTemplate || isLegacyBlankOrFinance
            ? false
            : Boolean(
                routeOptions.isV5AliasRoute ||
                  explicitInitReadme === true ||
                  zeroFile ||
                  description !== undefined ||
                  initialPrompt !== undefined,
              )

    let readmeMeta: { fileId: string; version: string; updatedAt: string } | null = null
    let ownerHasPreferences = false
    if (shouldInitReadme) {
      const personalFileCount = await countOwnerPersonalSpaceFiles(store, subject)
      ownerHasPreferences = await hasOwnerPreferences(store, subject)
      const starterMarkdown = buildStarterReadmeMarkdown({
        title: created.project.title,
        description,
        initialPrompt,
        personalFileCount,
        zeroFile: zeroFile || personalFileCount === 0,
        hasPreferences: ownerHasPreferences,
      })
      const written = await writeProjectReadme(store, {
        projectId: created.project.id,
        expectedAccess: access,
        rawBody: {
          markdown: starterMarkdown,
          version: 'v0.1',
          summary:
            zeroFile || personalFileCount === 0
              ? '零参考件直接立项，初始化工程仓库与 README.md'
              : '初始化工程仓库与项目简报 README.md',
          createSnapshot: true,
        },
        createdBy: 'system',
      })
      readmeMeta = { fileId: written.fileId, version: written.version, updatedAt: written.updatedAt }
    }

    const responseProject = readmeMeta
      ? ((await enrichProjectsForList(store, [created.project], access))[0] ?? created.project)
      : created.project

    sendJson(res, 201, {
      project: responseProject,
      ...(created.starterFile
        ? { starterFile: created.starterFile, openingEvent: created.openingEvent }
        : {}),
      ...(readmeMeta ? { readme: readmeMeta, hasPreferences: ownerHasPreferences } : {}),
    })
  } catch (err) {
    if (err instanceof HttpError && err.code === 'active_project_limit_reached') {
      await accessGate.recordExternalGateBlock({
        code: 'active_project_limit_reached',
        status: 403,
        subjectId: subject,
        scope: 'active_projects',
        current: Number(err.details?.activeCount ?? 0),
        limit: Number(err.details?.maxActiveProjects ?? 0),
        reason: 'create_project_limit',
      })
      sendActiveProjectLimitError(res, err)
      return true
    }
    throw err
  }
  return true
}
