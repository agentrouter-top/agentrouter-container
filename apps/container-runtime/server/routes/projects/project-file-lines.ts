// Customer line-level source citation slice route (`GET /api/container/v1/projects/:id/files/:fileId/lines`).

import type { ServerResponse } from 'node:http'
import { shouldHideWorkingArea } from '../../domains/shared/types.ts'
import { HttpError } from '../../errors.ts'
import {
  decodePathParam,
  sendJson,
  type CustomerRouteIdentity,
  type RouteContext,
} from '../helpers.ts'

const MAX_FILE_LINE_SLICE_SPAN = 200

function parsePositiveIntQueryParam(raw: string | null, name: string): number {
  const trimmed = String(raw ?? '').trim()
  if (!/^[1-9]\d*$/.test(trimmed)) {
    throw new HttpError(400, 'invalid_line_range', `${name} must be a positive integer`)
  }
  const parsed = Number(trimmed)
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new HttpError(400, 'invalid_line_range', `${name} must be a positive integer`)
  }
  return parsed
}

export async function tryRouteProjectFileLines(
  ctx: RouteContext,
  customer: CustomerRouteIdentity,
  projectId: string,
  rest: string,
  method: string,
  url: URL,
  res: ServerResponse,
): Promise<boolean> {
  if (method !== 'GET') return false
  const fileLinesMatch = rest.match(/^\/files\/([^/]+)\/lines$/)
  if (!fileLinesMatch) return false

  const { store } = ctx
  const { access } = customer
  const fileId = decodePathParam(fileLinesMatch[1]!)
  const project = await store.getProjectOrThrow(projectId, access)
  const startLine = parsePositiveIntQueryParam(url.searchParams.get('startLine'), 'startLine')
  const endLine = parsePositiveIntQueryParam(url.searchParams.get('endLine'), 'endLine')
  if (endLine < startLine) {
    throw new HttpError(400, 'invalid_line_range', 'endLine must be >= startLine')
  }
  if (endLine - startLine + 1 > MAX_FILE_LINE_SLICE_SPAN) {
    throw new HttpError(
      400,
      'invalid_line_range',
      `Requested line span exceeds maximum of ${MAX_FILE_LINE_SLICE_SPAN} lines`,
    )
  }
  const rawHeaderLine = url.searchParams.get('headerLine')
  const headerLine =
    rawHeaderLine !== null && rawHeaderLine.trim() !== ''
      ? parsePositiveIntQueryParam(rawHeaderLine, 'headerLine')
      : undefined
  if (headerLine !== undefined && headerLine >= startLine) {
    throw new HttpError(
      400,
      'invalid_line_range',
      'headerLine must be a positive integer less than startLine',
    )
  }

  const slice = await store.cloudText.readCloudSpaceTextFile(projectId, fileId, {
    startLine,
    endLine,
  })
  if (slice.area === 'working' && shouldHideWorkingArea(project, access)) {
    throw new HttpError(404, 'file_not_found', `Cloud space file not found: ${fileId}`)
  }
  if (slice.totalLines <= 0 || startLine > slice.totalLines || endLine > slice.totalLines) {
    throw new HttpError(
      400,
      'invalid_line_range',
      `Requested line range ${startLine}-${endLine} is out of bounds (totalLines=${slice.totalLines})`,
    )
  }
  const lines = slice.content.split(/\r?\n/)
  let headerText: string | undefined
  if (headerLine !== undefined) {
    const headerSlice = await store.cloudText.readCloudSpaceTextFile(projectId, fileId, {
      startLine: headerLine,
      endLine: headerLine,
    })
    headerText = headerSlice.content
  }
  sendJson(res, 200, {
    fileId: slice.fileId,
    filename: slice.filename,
    path: slice.path,
    area: slice.area,
    scope: slice.scope,
    startLine,
    endLine,
    totalLines: slice.totalLines,
    ...(headerLine !== undefined ? { headerLine, headerText } : {}),
    lines,
  })
  return true
}
