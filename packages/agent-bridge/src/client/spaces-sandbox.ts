// Sandbox manifests, dual-space file CRUD, binary download/upload with SHA-256 integrity, and traffic telemetry.
import { createHash } from 'node:crypto'
import {
  BridgeProjectSpacesResponseSchema,
  BridgeSpaceOrganizeResponseSchema,
  BridgeSpacePatchTextResponseSchema,
  BridgeSpaceReadTextResponseSchema,
  BridgeSpaceWriteTextResponseSchema,
  PromoteProjectFileResponseSchema,
  SandboxManifestResponseSchema,
  SpacesIndexResponseSchema,
  TrafficSummaryResponseSchema,
  UploadSandboxFileResponseSchema,
  type BridgePromoteSpaceFileRequest,
  type BridgeProjectSpacesResponse,
  type BridgeSpaceOrganizeRequest,
  type BridgeSpaceOrganizeResponse,
  type BridgeSpacePatchTextRequest,
  type BridgeSpacePatchTextResponse,
  type BridgeSpaceReadTextResponse,
  type BridgeSpaceWriteTextRequest,
  type BridgeSpaceWriteTextResponse,
  type PromoteProjectFileResponse,
  type SandboxManifestResponse,
  type SpacesIndexResponse,
  type TrafficSummaryResponse,
  type UploadSandboxFileResponse,
} from '@agentrouter-top/container-protocol'
import type { BridgeClientTransport } from './transport.ts'
import { BridgeHttpError, type UploadFileInput } from './types.ts'

export async function getSandbox(
  transport: BridgeClientTransport,
  projectId: string,
): Promise<SandboxManifestResponse> {
  return transport.requestJson(
    'GET',
    `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/sandbox`,
    SandboxManifestResponseSchema,
  )
}

export async function getProjectSpaces(
  transport: BridgeClientTransport,
  projectId: string,
): Promise<BridgeProjectSpacesResponse> {
  return transport.requestJson(
    'GET',
    `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/spaces`,
    BridgeProjectSpacesResponseSchema,
  )
}

export async function getSpacesIndex(
  transport: BridgeClientTransport,
  projectId: string,
  options: { limit?: number } = {},
): Promise<SpacesIndexResponse | null> {
  const params = new URLSearchParams()
  if (options.limit !== undefined && Number.isFinite(options.limit)) {
    params.set('limit', String(Math.floor(options.limit)))
  }
  const qs = params.toString()
  try {
    return await transport.requestJson(
      'GET',
      `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/spaces-index${qs ? `?${qs}` : ''}`,
      SpacesIndexResponseSchema,
    )
  } catch (err) {
    if (err instanceof BridgeHttpError && err.status === 404) {
      return null
    }
    throw err
  }
}

export async function downloadSpaceFile(
  transport: BridgeClientTransport,
  fileId: string,
  expectedSha256?: string,
): Promise<{ bytes: Uint8Array; sha256: string; contentType: string }> {
  const url = `${transport.baseUrl}/api/bridge/v1/spaces/files/${encodeURIComponent(fileId)}/content`
  const response = await transport.fetchImpl(url, {
    method: 'GET',
    headers: transport.headers(),
  })
  if (!response.ok) {
    await transport.throwHttpError(response)
  }
  const bytes = new Uint8Array(await response.arrayBuffer())
  transport.recordTraffic(null, bytes.byteLength, 0)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  if (expectedSha256 && sha256 !== expectedSha256) {
    throw new Error(
      `SHA-256 mismatch for space file ${fileId}: expected ${expectedSha256}, got ${sha256}`,
    )
  }
  return {
    bytes,
    sha256,
    contentType: response.headers.get('content-type') ?? 'application/octet-stream',
  }
}

export async function promoteSpaceFile(
  transport: BridgeClientTransport,
  projectId: string,
  input: BridgePromoteSpaceFileRequest,
): Promise<PromoteProjectFileResponse> {
  return transport.requestJson(
    'POST',
    `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/spaces/promote`,
    PromoteProjectFileResponseSchema,
    input,
  )
}

export async function readSpaceFileText(
  transport: BridgeClientTransport,
  projectId: string,
  fileId: string,
  options: { startLine?: number; endLine?: number } = {},
): Promise<BridgeSpaceReadTextResponse> {
  const params = new URLSearchParams()
  if (options.startLine !== undefined) params.set('startLine', String(options.startLine))
  if (options.endLine !== undefined) params.set('endLine', String(options.endLine))
  const qs = params.toString()
  return transport.requestJson(
    'GET',
    `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/space/files/${encodeURIComponent(fileId)}/text${qs ? `?${qs}` : ''}`,
    BridgeSpaceReadTextResponseSchema,
  )
}

export async function writeSpaceFileText(
  transport: BridgeClientTransport,
  projectId: string,
  input: BridgeSpaceWriteTextRequest,
): Promise<BridgeSpaceWriteTextResponse> {
  const watchLane = process.env.AR_WATCH_LANE?.trim()
  return transport.requestJson(
    'PUT',
    `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/space/files`,
    BridgeSpaceWriteTextResponseSchema,
    input,
    undefined,
    watchLane ? { 'X-Agent-Lane': watchLane } : undefined,
  )
}

export async function patchSpaceFileText(
  transport: BridgeClientTransport,
  projectId: string,
  fileId: string,
  input: BridgeSpacePatchTextRequest,
): Promise<BridgeSpacePatchTextResponse> {
  const watchLane = process.env.AR_WATCH_LANE?.trim()
  return transport.requestJson(
    'PATCH',
    `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/space/files/${encodeURIComponent(fileId)}`,
    BridgeSpacePatchTextResponseSchema,
    input,
    undefined,
    watchLane ? { 'X-Agent-Lane': watchLane } : undefined,
  )
}

export async function organizeProjectFiles(
  transport: BridgeClientTransport,
  projectId: string,
  input: BridgeSpaceOrganizeRequest,
): Promise<BridgeSpaceOrganizeResponse> {
  return transport.requestJson(
    'POST',
    `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/space/organize`,
    BridgeSpaceOrganizeResponseSchema,
    input,
  )
}

export async function downloadFile(
  transport: BridgeClientTransport,
  projectId: string,
  fileId: string,
  expectedSha256?: string,
): Promise<{ bytes: Uint8Array; sha256: string; contentType: string }> {
  const url = `${transport.baseUrl}/api/bridge/v1/projects/${encodeURIComponent(projectId)}/sandbox/files/${encodeURIComponent(fileId)}/content`
  const response = await transport.fetchImpl(url, {
    method: 'GET',
    headers: transport.headers(),
  })
  if (!response.ok) {
    await transport.throwHttpError(response)
  }
  const bytes = new Uint8Array(await response.arrayBuffer())
  transport.recordTraffic(projectId, bytes.byteLength, 0)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  if (expectedSha256 && sha256 !== expectedSha256) {
    throw new Error(
      `SHA-256 mismatch for file ${fileId}: expected ${expectedSha256}, got ${sha256}`,
    )
  }
  return {
    bytes,
    sha256,
    contentType: response.headers.get('content-type') ?? 'application/octet-stream',
  }
}

export async function downloadExternalRefFile(
  transport: BridgeClientTransport,
  projectId: string,
  refId: string,
  fileId: string,
  expectedSha256?: string,
): Promise<{ bytes: Uint8Array; sha256: string; contentType: string; readOnly: true }> {
  const url = `${transport.baseUrl}/api/bridge/v1/projects/${encodeURIComponent(projectId)}/external-refs/${encodeURIComponent(refId)}/files/${encodeURIComponent(fileId)}/content`
  const response = await transport.fetchImpl(url, {
    method: 'GET',
    headers: transport.headers(),
  })
  if (!response.ok) {
    await transport.throwHttpError(response)
  }
  const bytes = new Uint8Array(await response.arrayBuffer())
  transport.recordTraffic(projectId, bytes.byteLength, 0)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  if (expectedSha256 && sha256 !== expectedSha256.toLowerCase()) {
    throw new Error(
      `SHA-256 mismatch for external ref file ${refId}/${fileId}: expected ${expectedSha256}, got ${sha256}`,
    )
  }
  return {
    bytes,
    sha256,
    contentType: response.headers.get('content-type') ?? 'application/octet-stream',
    readOnly: true,
  }
}

export async function downloadMeshAttachmentFile(
  transport: BridgeClientTransport,
  projectId: string,
  fileId: string,
  options: { deliveryId?: string; expectedSha256?: string } = {},
): Promise<{
  bytes: Uint8Array
  sha256: string
  contentType: string
  readOnly: true
  refId: string | null
  sourceProjectId: string | null
  deliveryId: string | null
  filename: string | null
}> {
  const qs = options.deliveryId ? `?deliveryId=${encodeURIComponent(options.deliveryId)}` : ''
  const url = `${transport.baseUrl}/api/bridge/v1/projects/${encodeURIComponent(projectId)}/mesh/attachments/${encodeURIComponent(fileId)}/content${qs}`
  const response = await transport.fetchImpl(url, {
    method: 'GET',
    headers: transport.headers(),
  })
  if (!response.ok) {
    await transport.throwHttpError(response)
  }
  const bytes = new Uint8Array(await response.arrayBuffer())
  transport.recordTraffic(projectId, bytes.byteLength, 0)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  if (options.expectedSha256 && sha256 !== options.expectedSha256.toLowerCase()) {
    throw new Error(
      `SHA-256 mismatch for mesh attachment ${fileId}: expected ${options.expectedSha256}, got ${sha256}`,
    )
  }
  const disp = response.headers.get('content-disposition') ?? ''
  const utf8Match = disp.match(/filename\*=UTF-8''([^;]+)/i)
  const asciiMatch = disp.match(/filename="([^"]+)"/i)
  let filename: string | null = null
  if (utf8Match?.[1]) {
    try {
      filename = decodeURIComponent(utf8Match[1].trim())
    } catch {
      filename = utf8Match[1].trim()
    }
  } else if (asciiMatch?.[1]) {
    filename = asciiMatch[1].trim()
  }
  return {
    bytes,
    sha256,
    contentType: response.headers.get('content-type') ?? 'application/octet-stream',
    readOnly: true,
    refId: response.headers.get('x-external-ref-id'),
    sourceProjectId: response.headers.get('x-source-project-id'),
    deliveryId: response.headers.get('x-mesh-delivery-id'),
    filename,
  }
}

export async function uploadFile(
  transport: BridgeClientTransport,
  projectId: string,
  input: UploadFileInput,
): Promise<UploadSandboxFileResponse> {
  const sha256 = createHash('sha256').update(input.data).digest('hex')
  const url = `${transport.baseUrl}/api/bridge/v1/projects/${encodeURIComponent(projectId)}/sandbox/files`
  const leaseEpoch = transport.getProjectLeaseEpoch(projectId)
  const headers: Record<string, string> = transport.headers({
    'Content-Type': 'application/octet-stream',
    'X-Sandbox-Area': input.area,
    'X-Sandbox-Path': encodeURIComponent(input.path),
    'X-Sandbox-Filename': encodeURIComponent(input.filename),
    'X-Sandbox-Mime-Type': input.mimeType ?? 'application/octet-stream',
    'X-Sandbox-Sha256': sha256,
    ...(leaseEpoch !== undefined ? { 'X-Lease-Epoch': String(leaseEpoch) } : {}),
  })
  if (input.version) {
    headers['X-Sandbox-Version'] = encodeURIComponent(input.version)
  }
  if (input.versionMode) {
    headers['X-Sandbox-Version-Mode'] = input.versionMode
  }

  const bodyBytes = Buffer.from(input.data)
  const response = await transport.fetchImpl(url, {
    method: 'POST',
    headers,
    body: bodyBytes,
  })
  if (!response.ok) {
    transport.recordTraffic(projectId, 0, bodyBytes.byteLength)
    await transport.throwHttpError(response, projectId)
  }
  let json: unknown
  let respBytes = 0
  if (typeof response.text === 'function') {
    const rawText = await response.text()
    respBytes = Buffer.byteLength(rawText, 'utf8')
    json = JSON.parse(rawText)
  } else {
    json = await response.json()
    respBytes = Buffer.byteLength(JSON.stringify(json), 'utf8')
  }
  transport.recordTraffic(projectId, respBytes, bodyBytes.byteLength)
  return UploadSandboxFileResponseSchema.parse(json)
}

export async function getTrafficSummary(
  transport: BridgeClientTransport,
  options: { projectId?: string; days?: number } = {},
): Promise<TrafficSummaryResponse> {
  const params = new URLSearchParams()
  if (options.projectId) params.set('projectId', options.projectId)
  if (options.days !== undefined) params.set('days', String(options.days))
  const qs = params.toString()
  return transport.requestJson(
    'GET',
    `/api/bridge/v1/telemetry/traffic${qs ? `?${qs}` : ''}`,
    TrafficSummaryResponseSchema,
  )
}
