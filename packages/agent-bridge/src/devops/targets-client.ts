// Standalone typed HTTP client aligned 1:1 with Track 1 DevOps Target Binding Bridge routes:
// - `GET  /api/bridge/v1/projects/:id/devops-targets[?kind=...]` -> `{ targets: DevopsTargetRecord[] }`
// - `POST /api/bridge/v1/projects/:id/devops-targets/:targetId/resolve` -> `{ target: DevopsTargetRecord, secret: KindSecret | null }`
// Operates directly against `AgentBridgeClient.{baseUrl, token, agentId}` with ZERO edits to `client.ts`.
import { ABP_PROTOCOL_VERSION, BridgeErrorResponseSchema } from '@agentrouter-top/container-protocol'
import { BridgeHttpError, type AgentBridgeClient } from '../client.ts'
import type { SshPolicyMode } from '../ssh-workspace/types.ts'
import { redactDevopsSecrets } from './safety.ts'

export type DevopsTargetKind = 'git_repo' | 'ssh_host' | 'agentdeploy_app'

export interface GitRepoTargetConfig {
  repoUrl: string
  defaultBranch: string
  workBranchPrefix: string
  protectedBranches: string[]
  authKind?: 'none' | 'pat' | 'ssh_key' | string
}

export interface SshHostTargetConfig {
  host: string
  port: number
  user: string
  workspaceRoot: string
  knownHostsEntries: string[]
  pinnedFingerprints: string[]
  policyMode: SshPolicyMode
  authKind?: 'agent' | 'private_key' | 'password' | string
}

export interface AgentDeployAppTargetConfig {
  providerBaseUrl: string
  appId: string
  previewUrl: string | null
  port: number
  healthPath: string
  environmentScope: 'preview' | 'staging' | 'production'
  registryAddress: string | null
}

export type DevopsTargetConfigByKind = {
  git_repo: GitRepoTargetConfig
  ssh_host: SshHostTargetConfig
  agentdeploy_app: AgentDeployAppTargetConfig
}

export interface DevopsTargetSummary<K extends DevopsTargetKind = DevopsTargetKind> {
  id: string
  projectId: string
  kind: K
  label: string
  config: DevopsTargetConfigByKind[K]
  hasSecret: boolean
  secretHint: string | null
  secretUpdatedAt?: string | null
  createdAt?: string
  updatedAt?: string
}

export interface ResolvedDevopsSecret {
  /** Git PAT (`git_repo`). */
  token?: string
  /** Optional Git HTTPS username (`git_repo`). */
  username?: string
  /** Optional Git SSH private key + passphrase (`git_repo`). */
  sshPrivateKey?: string
  sshPassphrase?: string
  /** SSH private key PEM / OpenSSH format (`ssh_host`). */
  privateKey?: string
  /** Optional SSH key passphrase or password (`ssh_host`). */
  passphrase?: string
  password?: string
  privateKeyPath?: string
  /** AgentDeploy `sk-...` call key (`agentdeploy_app`). */
  apiKey?: string
  /** Optional private registry credentials (`agentdeploy_app`). */
  registryUsername?: string
  registryPassword?: string
  /** Raw fallback string if provided as plain text. */
  raw?: string
}

export interface ResolvedDevopsTarget<K extends DevopsTargetKind = DevopsTargetKind>
  extends DevopsTargetSummary<K> {
  secret: ResolvedDevopsSecret | null
}

export type DevopsTargetsClientTarget = Pick<AgentBridgeClient, 'baseUrl' | 'token' | 'agentId'>

export interface DevopsTargetsRequestOptions {
  fetchImpl?: typeof fetch
  requestTimeoutMs?: number
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.map((v) => String(v ?? '').trim()).filter(Boolean)
}

function normalizeTargetSummary(raw: unknown, fallbackProjectId: string): DevopsTargetSummary {
  const rec = asRecord(raw)
  const id = asString(rec.id) ?? asString(rec.targetId) ?? ''
  const projectId = asString(rec.projectId) ?? fallbackProjectId
  const kindRaw = asString(rec.kind)
  if (kindRaw !== 'git_repo' && kindRaw !== 'ssh_host' && kindRaw !== 'agentdeploy_app') {
    throw new Error(`Unsupported DevOps target kind: ${JSON.stringify(kindRaw)}`)
  }
  const label = asString(rec.label) ?? id
  const cfgRaw = asRecord(rec.config ?? rec.configJson)
  let config: DevopsTargetConfigByKind[DevopsTargetKind]

  if (kindRaw === 'git_repo') {
    config = {
      repoUrl: asString(cfgRaw.repoUrl) ?? '',
      defaultBranch: asString(cfgRaw.defaultBranch) ?? 'main',
      workBranchPrefix: asString(cfgRaw.workBranchPrefix) ?? 'xgf/',
      protectedBranches: asStringArray(cfgRaw.protectedBranches),
      authKind: asString(cfgRaw.authKind),
    }
  } else if (kindRaw === 'ssh_host') {
    const pm = asString(cfgRaw.policyMode)
    const policyMode: SshPolicyMode =
      pm === 'read_only' || pm === 'trusted_operator' ? pm : 'approval_gated'
    const portNum = Number(cfgRaw.port ?? 22)
    config = {
      host: asString(cfgRaw.host) ?? '',
      port: Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535 ? portNum : 22,
      user: asString(cfgRaw.user ?? cfgRaw.username) ?? 'deploy',
      workspaceRoot: asString(cfgRaw.workspaceRoot) ?? '/workspace',
      knownHostsEntries: asStringArray(cfgRaw.knownHostsEntries),
      pinnedFingerprints: asStringArray(cfgRaw.pinnedFingerprints ?? cfgRaw.pinnedHostKeyFingerprints),
      policyMode,
      authKind: asString(cfgRaw.authKind),
    }
  } else {
    const envRaw = asString(cfgRaw.environmentScope)?.toLowerCase()
    const environmentScope: 'preview' | 'staging' | 'production' =
      envRaw === 'preview' ? 'preview' : envRaw === 'staging' ? 'staging' : 'production'
    const portNum = Number(cfgRaw.port ?? 3000)
    config = {
      providerBaseUrl: asString(cfgRaw.providerBaseUrl) ?? '',
      appId: asString(cfgRaw.appId) ?? '',
      previewUrl: asString(cfgRaw.previewUrl) ?? null,
      port: Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535 ? portNum : 3000,
      healthPath: asString(cfgRaw.healthPath) ?? '/healthz',
      environmentScope,
      registryAddress: asString(cfgRaw.registryAddress) ?? null,
    }
  }

  return {
    id,
    projectId,
    kind: kindRaw,
    label,
    config,
    hasSecret: Boolean(rec.hasSecret ?? rec.secretPresent ?? rec.secret),
    secretHint: asString(rec.secretHint) ?? null,
    secretUpdatedAt: asString(rec.secretUpdatedAt) ?? null,
    createdAt: asString(rec.createdAt),
    updatedAt: asString(rec.updatedAt),
  }
}

function normalizeResolvedSecret(kind: DevopsTargetKind, rawSecret: unknown): ResolvedDevopsSecret | null {
  if (rawSecret === null || rawSecret === undefined) return null
  if (typeof rawSecret === 'string') {
    const trimmed = rawSecret.trim()
    if (!trimmed) return null
    return {
      raw: trimmed,
      ...(kind === 'git_repo' ? { token: trimmed } : {}),
      ...(kind === 'ssh_host' ? { privateKey: trimmed } : {}),
      ...(kind === 'agentdeploy_app' ? { apiKey: trimmed } : {}),
    }
  }
  const rec = asRecord(rawSecret)
  const token = asString(rec.token ?? rec.pat ?? rec.gitToken ?? rec.accessToken)
  const username = asString(rec.username)
  const sshPrivateKey =
    typeof rec.sshPrivateKey === 'string' && rec.sshPrivateKey.trim() ? rec.sshPrivateKey : undefined
  const sshPassphrase =
    typeof rec.sshPassphrase === 'string' && rec.sshPassphrase.length > 0 ? rec.sshPassphrase : undefined
  const privateKey =
    typeof rec.privateKey === 'string' && rec.privateKey.trim() ? rec.privateKey : undefined
  const passphrase =
    typeof rec.passphrase === 'string' && rec.passphrase.length > 0 ? rec.passphrase : undefined
  const password =
    typeof rec.password === 'string' && rec.password.length > 0 ? rec.password : undefined
  const privateKeyPath = asString(rec.privateKeyPath)
  const apiKey = asString(rec.apiKey ?? rec.callKey ?? rec.deployKey ?? rec.token)
  const registryUsername = asString(rec.registryUsername ?? asRecord(rec.registry).username)
  const registryPassword =
    typeof rec.registryPassword === 'string' && rec.registryPassword.length > 0
      ? rec.registryPassword
      : typeof asRecord(rec.registry).password === 'string' && String(asRecord(rec.registry).password).length > 0
        ? String(asRecord(rec.registry).password)
        : undefined
  const raw = asString(rec.secret ?? rec.value)
  const out: ResolvedDevopsSecret = {
    ...(raw ? { raw } : {}),
    ...(token ? { token } : raw && kind === 'git_repo' ? { token: raw } : {}),
    ...(username ? { username } : {}),
    ...(sshPrivateKey ? { sshPrivateKey } : {}),
    ...(sshPassphrase ? { sshPassphrase } : {}),
    ...(privateKey ? { privateKey } : raw && kind === 'ssh_host' ? { privateKey: raw } : {}),
    ...(passphrase ? { passphrase } : {}),
    ...(password ? { password } : {}),
    ...(privateKeyPath ? { privateKeyPath } : {}),
    ...(apiKey ? { apiKey } : raw && kind === 'agentdeploy_app' ? { apiKey: raw } : {}),
    ...(registryUsername ? { registryUsername } : {}),
    ...(registryPassword ? { registryPassword } : {}),
  }
  return Object.keys(out).length > 0 ? out : null
}

export function collectSecretsForRedaction(secret: ResolvedDevopsSecret | null | undefined): string[] {
  if (!secret) return []
  const candidates = [
    secret.raw,
    secret.token,
    secret.sshPrivateKey,
    secret.sshPassphrase,
    secret.privateKey,
    secret.passphrase,
    secret.password,
    secret.apiKey,
    secret.registryPassword,
  ]
  return candidates.filter((v): v is string => typeof v === 'string' && v.length >= 4)
}

async function devopsTargetsRequest<T>(
  target: DevopsTargetsClientTarget,
  projectId: string,
  method: 'GET' | 'POST',
  endpointPath: string,
  body?: unknown,
  options: DevopsTargetsRequestOptions = {},
): Promise<T> {
  const internal = target as unknown as { fetchImpl?: typeof fetch; requestTimeoutMs?: number }
  const fetchFn = options.fetchImpl ?? internal.fetchImpl ?? globalThis.fetch
  const timeoutMs = options.requestTimeoutMs ?? internal.requestTimeoutMs ?? 30_000
  const baseUrl = target.baseUrl.replace(/\/+$/, '')
  const url = `${baseUrl}${endpointPath}`

  const headers: Record<string, string> = {
    Authorization: `Bearer ${target.token}`,
    'X-Agent-Id': target.agentId,
    'X-Bridge-Protocol-Version': ABP_PROTOCOL_VERSION,
    'X-Bridge-Project-Id': projectId,
    Accept: 'application/json',
  }
  let serializedBody: string | undefined
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json'
    serializedBody = JSON.stringify(body)
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()

  try {
    const res = await fetchFn(url, { method, headers, body: serializedBody, signal: controller.signal })
    const text = await res.text()
    let parsed: unknown = null
    if (text) {
      try {
        parsed = JSON.parse(text)
      } catch {
        parsed = null
      }
    }
    if (!res.ok) {
      const errParsed = BridgeErrorResponseSchema.safeParse(parsed)
      if (errParsed.success) {
        throw new BridgeHttpError(
          res.status,
          errParsed.data.error.code,
          redactDevopsSecrets(errParsed.data.error.message),
          errParsed.data.error.details,
        )
      }
      throw new BridgeHttpError(
        res.status,
        'http_error',
        redactDevopsSecrets(text.slice(0, 300) || res.statusText || `HTTP ${res.status}`),
      )
    }
    return parsed as T
  } finally {
    clearTimeout(timer)
  }
}

export async function listBridgeDevopsTargets(
  client: DevopsTargetsClientTarget,
  projectId: string,
  kind?: DevopsTargetKind,
  options?: DevopsTargetsRequestOptions,
): Promise<DevopsTargetSummary[]> {
  const qs = kind ? `?kind=${encodeURIComponent(kind)}` : ''
  const raw = await devopsTargetsRequest<unknown>(
    client,
    projectId,
    'GET',
    `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/devops-targets${qs}`,
    undefined,
    options,
  )
  const rec = asRecord(raw)
  const items = Array.isArray(raw) ? raw : Array.isArray(rec.targets) ? rec.targets : []
  return items.map((item) => normalizeTargetSummary(item, projectId))
}

export async function resolveBridgeDevopsTarget<K extends DevopsTargetKind = DevopsTargetKind>(
  client: DevopsTargetsClientTarget,
  projectId: string,
  targetId: string,
  expectedKind?: K,
  options?: DevopsTargetsRequestOptions,
): Promise<ResolvedDevopsTarget<K>> {
  const raw = await devopsTargetsRequest<unknown>(
    client,
    projectId,
    'POST',
    `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/devops-targets/${encodeURIComponent(targetId)}/resolve`,
    {},
    options,
  )
  const rec = asRecord(raw)
  const targetNode = rec.target && typeof rec.target === 'object' ? rec.target : rec
  const summary = normalizeTargetSummary(targetNode, projectId)
  if (expectedKind && summary.kind !== expectedKind) {
    throw new Error(`DevOps target "${targetId}" has kind "${summary.kind}", expected "${expectedKind}".`)
  }
  const rawSecret = rec.secret !== undefined ? rec.secret : asRecord(targetNode).secret
  return {
    ...(summary as DevopsTargetSummary<K>),
    secret: normalizeResolvedSecret(summary.kind, rawSecret),
  }
}

export async function resolveProjectDevopsTargetByKind<K extends DevopsTargetKind>(
  client: DevopsTargetsClientTarget,
  projectId: string,
  kind: K,
  targetId?: string,
  options?: DevopsTargetsRequestOptions,
): Promise<ResolvedDevopsTarget<K>> {
  const cleanId = targetId?.trim()
  if (cleanId) {
    return resolveBridgeDevopsTarget(client, projectId, cleanId, kind, options)
  }
  const matching = (await listBridgeDevopsTargets(client, projectId, kind, options)).filter(
    (t) => t.kind === kind,
  )
  if (matching.length === 0) {
    throw new Error(`No "${kind}" DevOps target is bound to project "${projectId}". Bind one in 「接入配置」 first.`)
  }
  if (matching.length > 1) {
    const ids = matching.map((t) => `${t.id} (${t.label})`).join(', ')
    throw new Error(`Multiple "${kind}" DevOps targets are bound to project "${projectId}". Pass targetId explicitly: ${ids}`)
  }
  return resolveBridgeDevopsTarget(client, projectId, matching[0]!.id, kind, options)
}
