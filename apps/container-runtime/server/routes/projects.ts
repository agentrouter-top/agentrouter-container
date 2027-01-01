// Thin Customer Projects HTTP route dispatcher & public export barrel.
// Delegates in exact historical precedence order to `./projects/*` and sibling feature sub-routers.

import type { IncomingMessage, ServerResponse } from 'node:http'
import { tryRouteDocGovernance } from '../domains/projects/doc-governance-routes.ts'
import { tryRouteProjectArtifacts } from './artifacts.ts'
import {
  decodePathParam,
  type CustomerRouteIdentity,
  type RouteContext,
} from './helpers.ts'
import { tryRouteProjectMeetings } from './meetings.ts'
import { tryRouteProjectDevopsTargets } from './projects/devops-targets.ts'
import { tryRouteProjectFileLines } from './projects/project-file-lines.ts'
import { tryRouteProjectFilesAndVoice } from './projects/project-files-and-voice.ts'
import { tryRouteProjectIntakeAndPersonalization } from './projects/project-intake-and-personalization.ts'
import {
  tryRouteProjectCollection,
  tryRouteProjectEarlyEndpoints,
  tryRouteProjectLifecycleTail,
} from './projects/project-lifecycle.ts'
import { tryRouteProjectMessagesAndEvents } from './projects/project-messages-and-events.ts'
import {
  SERVER_ALLOWED_SLASH_COMMANDS,
  SLASH_COMMAND_BLOCKED_MESSAGE,
  buildLowRatingFollowupText,
  parseServerLeadingSlashCommand,
  validateCustomerMessageSlashCommand,
  type ServerSlashCommand,
} from './projects/slash-and-intake.ts'
import { tryRouteProjectShares } from './shares.ts'
import { tryRouteProjectTreeCrud } from './tree-crud.ts'
import { tryRouteProjectVoiceLive } from './voice-live.ts'
import { tryRouteProjectVoiceTranscribe } from './voice-transcribe.ts'

export {
  SERVER_ALLOWED_SLASH_COMMANDS,
  SLASH_COMMAND_BLOCKED_MESSAGE,
  buildLowRatingFollowupText,
  parseServerLeadingSlashCommand,
  validateCustomerMessageSlashCommand,
  type ServerSlashCommand,
}

export async function tryRouteCustomerProjects(
  ctx: RouteContext,
  customer: CustomerRouteIdentity,
  method: string,
  pathname: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
  routeOptions: { isV5AliasRoute?: boolean } = {},
): Promise<boolean> {
  if (await tryRouteDocGovernance(ctx, customer, method, pathname, req, res)) {
    return true
  }

  if (
    await tryRouteProjectCollection(ctx, customer, method, pathname, req, res, {
      ...routeOptions,
      url,
    })
  ) {
    return true
  }

  const projectMatch = pathname.match(/^\/api\/container\/v1\/projects\/([^/]+)(\/.*)?$/)
  if (!projectMatch) {
    return false
  }
  const projectId = decodePathParam(projectMatch[1]!)
  const rest = projectMatch[2] ?? ''

  if (await tryRouteProjectEarlyEndpoints(ctx, customer, projectId, rest, method, url, req, res)) {
    return true
  }

  if (await tryRouteProjectDevopsTargets(ctx, customer, projectId, rest, method, url, req, res)) {
    return true
  }

  if (await tryRouteProjectArtifacts(ctx, customer, projectId, rest, method, url, req, res)) {
    return true
  }

  if (await tryRouteProjectShares(ctx, customer, projectId, rest, method, req, res)) {
    return true
  }

  if (await tryRouteProjectTreeCrud(ctx, customer, projectId, rest, method, url, req, res)) {
    return true
  }

  if (await tryRouteProjectVoiceLive(ctx, customer, projectId, rest, method, req, res)) {
    return true
  }

  if (await tryRouteProjectVoiceTranscribe(ctx, customer, projectId, rest, method, req, res)) {
    return true
  }

  if (await tryRouteProjectMeetings(ctx, customer, projectId, rest, method, url, req, res)) {
    return true
  }

  if (await tryRouteProjectIntakeAndPersonalization(ctx, customer, projectId, rest, method, req, res)) {
    return true
  }

  if (await tryRouteProjectLifecycleTail(ctx, customer, projectId, rest, method, url, req, res)) {
    return true
  }

  if (await tryRouteProjectFileLines(ctx, customer, projectId, rest, method, url, res)) {
    return true
  }

  if (await tryRouteProjectFilesAndVoice(ctx, customer, projectId, rest, method, url, req, res)) {
    return true
  }

  if (await tryRouteProjectMessagesAndEvents(ctx, customer, projectId, rest, method, url, req, res)) {
    return true
  }

  return false
}
