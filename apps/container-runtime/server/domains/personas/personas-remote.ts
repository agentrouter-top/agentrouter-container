// Store remote HTTP transport, 60s unsupported-route probe cooldown, and Cloud Space
// `working/00-facts/audience-persona.md` snapshot materializer (SPEC.md §4.2).
import { createHash } from 'node:crypto'
import {
  PERSONA_MATERIALIZED_MAX_BYTES,
  PERSONA_MATERIALIZED_PATH,
  PERSONA_MATERIALIZED_REL_PATH,
  type PersonaBackendSource,
  type PersonaRelation,
  type ResolvedPersonaBinding,
} from '@agentrouter-top/container-protocol'
import type { PersonaStoreConfig, RuntimeConfig } from '../../config.ts'
import { HttpError } from '../../errors.ts'
import type { ContainerStore } from '../../store.ts'

export interface PersonaServiceContext {
  config: RuntimeConfig
  store: ContainerStore
  fetchImpl?: typeof fetch
}

export interface PersonaCallerContext {
  subject: string
  projectId: string
  actorId: string
}

export interface ResolvedRemoteTarget {
  enabled: true
  baseUrl: string
  prefix: string
  token: string
  cacheKey: string
}

const REMOTE_UNSUPPORTED_COOLDOWN_MS = 60_000
const remoteUnsupportedUntil = new Map<string, number>()

export function resetPersonaRemoteProbeCache(): void {
  remoteUnsupportedUntil.clear()
}

const DOMAIN_404_CODES = new Set([
  'PERSONA_NOT_FOUND',
  'PERSONA_VERSION_NOT_FOUND',
  'PROPOSAL_NOT_FOUND',
  'BINDING_NOT_FOUND',
])

class RemoteUnsupportedError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'RemoteUnsupportedError'
    this.status = status
  }
}

export function resolveRemoteTarget(cfg: PersonaStoreConfig): ResolvedRemoteTarget | null {
  if (cfg.mode === 'local') return null
  const baseUrl = cfg.baseUrl?.trim().replace(/\/+$/, '') || ''
  const token = cfg.token?.trim() || ''

  if (token && /^art_/i.test(token)) {
    if (cfg.mode === 'remote') {
      throw new HttpError(
        403,
        'TELEMETRY_TOKEN_SCOPE_INVALID',
        'STORE_PERSONAS_TOKEN must never use an art_* telemetry token',
      )
    }
    return null
  }

  if (!baseUrl || !token) {
    if (cfg.mode === 'remote') {
      throw new HttpError(
        503,
        'PERSONA_STORE_NOT_CONFIGURED',
        'STORE_PERSONAS_MODE=remote requires STORE_PERSONAS_BASE_URL and STORE_PERSONAS_TOKEN',
      )
    }
    return null
  }

  const explicitPrefix = cfg.pathPrefix?.trim()
  const prefix = explicitPrefix
    ? `/${explicitPrefix.replace(/^\/+|\/+$/g, '')}`
    : cfg.isPrivateControlUrl && !token.startsWith('nap_')
      ? '/v1/personas'
      : '/api/agentrouter/v1/operator/personas'

  return { enabled: true, baseUrl, prefix, token, cacheKey: `${baseUrl}${prefix}` }
}

function isInProbeCooldown(cacheKey: string): boolean {
  const until = remoteUnsupportedUntil.get(cacheKey)
  if (!until) return false
  if (Date.now() < until) return true
  remoteUnsupportedUntil.delete(cacheKey)
  return false
}

function extractRemoteError(
  parsed: unknown,
  fallbackStatus: number,
  fallbackText: string,
): { code: string; message: string; details?: Record<string, unknown> } {
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>
    const errObj =
      obj.error && typeof obj.error === 'object' ? (obj.error as Record<string, unknown>) : obj
    const code =
      typeof errObj.code === 'string' && errObj.code.trim()
        ? errObj.code.trim()
        : `http_${fallbackStatus}`
    const message =
      typeof errObj.message === 'string' && errObj.message.trim()
        ? errObj.message.trim()
        : fallbackText.slice(0, 300) || `Store Personas HTTP ${fallbackStatus}`
    const details =
      errObj.details && typeof errObj.details === 'object' && !Array.isArray(errObj.details)
        ? (errObj.details as Record<string, unknown>)
        : undefined
    return { code, message, ...(details ? { details } : {}) }
  }
  return {
    code: `http_${fallbackStatus}`,
    message: fallbackText.slice(0, 300) || `Store Personas HTTP ${fallbackStatus}`,
  }
}

export async function callRemoteStoreJson<T>(
  svc: PersonaServiceContext,
  target: ResolvedRemoteTarget,
  caller: PersonaCallerContext,
  method: 'GET' | 'POST' | 'DELETE',
  relativePath: string,
  body?: unknown,
): Promise<T> {
  const fetchFn = svc.fetchImpl ?? globalThis.fetch
  const url = `${target.baseUrl}${target.prefix}${relativePath}`
  const headers: Record<string, string> = {
    Authorization: `Bearer ${target.token}`,
    Accept: 'application/json',
    'X-Agent-Id': caller.actorId,
    'X-AgentRouter-Actor': caller.actorId,
    'X-AgentRouter-Actor-Kind': 'agent',
  }
  let serialized: string | undefined
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json'
    serialized = JSON.stringify(body)
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), svc.config.personaStore.timeoutMs)
  timer.unref?.()

  let res: Response
  try {
    res = await fetchFn(url, { method, headers, body: serialized, signal: controller.signal })
  } catch (err) {
    if (svc.config.personaStore.mode === 'remote') {
      throw new HttpError(
        502,
        'PERSONA_STORE_UNAVAILABLE',
        `Store Personas request failed: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    throw new RemoteUnsupportedError(
      503,
      `Store Personas unreachable: ${err instanceof Error ? err.message : String(err)}`,
    )
  } finally {
    clearTimeout(timer)
  }

  const text = await res.text()
  let parsed: unknown = null
  if (text) {
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = null
    }
  }

  if (res.ok) return (parsed ?? {}) as T

  const errInfo = extractRemoteError(parsed, res.status, text)
  if (res.status === 501) {
    remoteUnsupportedUntil.set(target.cacheKey, Date.now() + REMOTE_UNSUPPORTED_COOLDOWN_MS)
    throw new RemoteUnsupportedError(501, errInfo.message)
  }
  if (res.status === 404) {
    if (DOMAIN_404_CODES.has(errInfo.code)) {
      throw new HttpError(404, errInfo.code, errInfo.message, errInfo.details)
    }
    remoteUnsupportedUntil.set(target.cacheKey, Date.now() + REMOTE_UNSUPPORTED_COOLDOWN_MS)
    throw new RemoteUnsupportedError(404, errInfo.message)
  }
  if (res.status === 400 || res.status === 401 || res.status === 403 || res.status === 409 || res.status === 422) {
    throw new HttpError(res.status, errInfo.code, errInfo.message, errInfo.details)
  }
  if (svc.config.personaStore.mode === 'remote') {
    throw new HttpError(res.status >= 500 ? 502 : res.status, errInfo.code, errInfo.message)
  }
  throw new RemoteUnsupportedError(res.status, errInfo.message)
}

export async function runDualBackend<T>(
  svc: PersonaServiceContext,
  remoteFn: (target: ResolvedRemoteTarget) => Promise<T>,
  localFn: () => Promise<T>,
): Promise<{ data: T; backend: PersonaBackendSource }> {
  const cfg = svc.config.personaStore
  const target = resolveRemoteTarget(cfg)
  if (!target) return { data: await localFn(), backend: 'local_only' }
  if (cfg.mode === 'auto' && isInProbeCooldown(target.cacheKey)) {
    return { data: await localFn(), backend: 'local_fallback' }
  }
  try {
    return { data: await remoteFn(target), backend: 'store_remote' }
  } catch (err) {
    if (err instanceof RemoteUnsupportedError && cfg.mode === 'auto') {
      return { data: await localFn(), backend: 'local_fallback' }
    }
    if (err instanceof RemoteUnsupportedError) {
      throw new HttpError(err.status === 501 ? 501 : 502, 'PERSONA_STORE_UNSUPPORTED', err.message)
    }
    throw err
  }
}

// ---- Project Snapshot Auto-Materialization (Zero KV-Cache Churn) ---------------------------------------

const RELATION_SORT_ORDER: Record<PersonaRelation, number> = {
  primary_reviewer: 0,
  secondary_reviewer: 1,
  audience: 2,
  challenger: 3,
  counterparty: 4,
  owner_pref: 5,
}

const TRUNCATION_FOOTER =
  '\n\n> [Truncated at 64 KiB snapshot limit; inspect full cards via persona tools.]\n'

function truncateUtf8Bytes(input: string, maxBytes: number): string {
  const buf = Buffer.from(input, 'utf8')
  if (buf.byteLength <= maxBytes) return input
  const budget = Math.max(64, maxBytes - Buffer.byteLength(TRUNCATION_FOOTER, 'utf8'))
  let out = ''
  let used = 0
  for (const ch of input) {
    const chBytes = Buffer.byteLength(ch, 'utf8')
    if (used + chBytes > budget) break
    out += ch
    used += chBytes
  }
  return `${out.trimEnd()}${TRUNCATION_FOOTER}`
}

export function renderAudiencePersonaSnapshotMarkdown(
  bindings: readonly ResolvedPersonaBinding[],
): string {
  if (bindings.length === 0) {
    return [
      '<!-- persona-snapshot:v1 bindings=0 -->',
      '# 受众与审查画像（未绑定）',
      '',
      '当前项目尚未绑定受众或审查者画像。如需按特定评审专家、高管或客户视角对齐风格与开展预交付红蓝审查，请为本项目绑定相应画像卡片。',
      '',
    ].join('\n')
  }

  const sorted = [...bindings].sort((a, b) => {
    const relDiff = RELATION_SORT_ORDER[a.relation] - RELATION_SORT_ORDER[b.relation]
    if (relDiff !== 0) return relDiff
    const slugDiff = a.persona.slug.localeCompare(b.persona.slug)
    return slugDiff !== 0 ? slugDiff : a.id.localeCompare(b.id)
  })

  const headerLines: string[] = [
    `<!-- persona-snapshot:v1 bindings=${sorted.length} -->`,
    '# 受众与审查画像快照（项目锁定版）',
    '',
    '| Relation | Slug | Persona ID | Version | SHA-256 |',
    '| --- | --- | --- | --- | --- |',
  ]
  for (const item of sorted) {
    const pinLabel =
      item.pinnedVersion !== null ? `v${item.effectiveVersion} (pinned)` : `v${item.effectiveVersion}`
    headerLines.push(
      `| ${item.relation} | \`${item.persona.slug}\` | \`${item.personaId}\` | ${pinLabel} | \`${item.effectiveSha256.slice(0, 16)}\` |`,
    )
  }

  const sections: string[] = [headerLines.join('\n')]
  for (const item of sorted) {
    const metaComment = `<!-- personaId=${item.personaId} slug=${item.persona.slug} version=${item.effectiveVersion} sha256=${item.effectiveSha256} relation=${item.relation} -->`
    sections.push(`${metaComment}\n${(item.bodyMd ?? item.persona.summary ?? '').trim()}`)
  }

  return truncateUtf8Bytes(`${sections.join('\n\n---\n\n')}\n`, PERSONA_MATERIALIZED_MAX_BYTES)
}

export async function materializeProjectSnapshot(
  svc: PersonaServiceContext,
  caller: PersonaCallerContext,
  bindings: readonly ResolvedPersonaBinding[],
): Promise<{ materializedPath: string; sha256: string; boundCount: number }> {
  const content = renderAudiencePersonaSnapshotMarkdown(bindings)
  const expectedSha = createHash('sha256').update(content, 'utf8').digest('hex')
  const writeRes = await svc.store.writeCloudSpaceTextFile(
    caller.projectId,
    caller.actorId,
    {
      area: 'working',
      path: PERSONA_MATERIALIZED_REL_PATH,
      filename: 'audience-persona.md',
      mimeType: 'text/markdown; charset=utf-8',
      content,
    },
    svc.config.maxUploadBytes,
    undefined,
    svc.config.maxProjectStorageBytes,
  )
  return {
    materializedPath: PERSONA_MATERIALIZED_PATH,
    sha256: writeRes?.file?.sha256 || expectedSha,
    boundCount: bindings.length,
  }
}
