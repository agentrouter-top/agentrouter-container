// HTTP Routes for XuZhang Studio Project Document Governance & Reusable Vault Audience Personas:
//   - GET  /api/container/v1/projects/:projectId/doc-governance
//   - PUT  /api/container/v1/projects/:projectId/doc-governance
//   - POST /api/container/v1/projects/:projectId/doc-governance/run-ci
//   - GET  /api/container/v1/vault/audience-personas
//   - POST /api/container/v1/vault/audience-personas
//   - DELETE /api/container/v1/vault/audience-personas/:itemId
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  decodePathParam,
  readJsonBody,
  sendJson,
  type CustomerRouteIdentity,
  type RouteContext,
} from '../../routes/helpers.ts'
import {
  createVaultAudiencePersona,
  deleteVaultAudiencePersona,
  getProjectDocGovernance,
  listVaultAudiencePersonas,
  runProjectDocCi,
  updateProjectDocGovernance,
} from './doc-governance-service.ts'

export async function tryRouteDocGovernance(
  ctx: RouteContext,
  customer: CustomerRouteIdentity,
  method: string,
  pathname: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const { config, store } = ctx
  const { subject, access } = customer

  // ---- Reusable Vault Audience Personas -----------------------------------------------------------------

  if (method === 'GET' && pathname === '/api/container/v1/vault/audience-personas') {
    const personas = await listVaultAudiencePersonas(store, subject)
    sendJson(res, 200, { personas })
    return true
  }

  if (method === 'POST' && pathname === '/api/container/v1/vault/audience-personas') {
    const rawBody = await readJsonBody(req)
    const persona = await createVaultAudiencePersona(store, subject, rawBody)
    sendJson(res, 201, { persona })
    return true
  }

  const deleteVaultPersonaMatch = pathname.match(
    /^\/api\/container\/v1\/vault\/audience-personas\/([^/]+)$/,
  )
  if (method === 'DELETE' && deleteVaultPersonaMatch) {
    const itemId = decodePathParam(deleteVaultPersonaMatch[1]!)
    const result = await deleteVaultAudiencePersona(store, subject, itemId)
    sendJson(res, 200, result)
    return true
  }

  // ---- Project Document Governance (`.docci.json`, `doc-project.json`, `vault-links.json`, CI run) ------

  const govMatch = pathname.match(
    /^\/api\/container\/v1\/projects\/([^/]+)\/doc-governance(\/run-ci)?$/,
  )
  if (!govMatch) return false

  const projectId = decodePathParam(govMatch[1]!)
  const isRunCi = govMatch[2] === '/run-ci'

  if (!isRunCi && method === 'GET') {
    const snapshot = await getProjectDocGovernance(store, projectId, access)
    sendJson(res, 200, snapshot)
    return true
  }

  if (!isRunCi && method === 'PUT') {
    const rawBody = await readJsonBody(req)
    const updated = await updateProjectDocGovernance(store, config, projectId, access, rawBody)
    sendJson(res, 200, updated)
    return true
  }

  if (isRunCi && method === 'POST') {
    const rawBody = await readJsonBody(req)
    const report = await runProjectDocCi(store, projectId, access, rawBody)
    sendJson(res, 200, report)
    return true
  }

  return false
}
