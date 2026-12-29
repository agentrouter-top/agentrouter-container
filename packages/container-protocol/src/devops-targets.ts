// Per-Project DevOps Target Bindings Protocol (Track 1: 「小工坊」 Phase 2)
// - Supports `git_repo`, `ssh_host`, and `agentdeploy_app` per-project target configs.
// - Enforces strict write-only secret separation (secrets NEVER appear in `config` or `DevopsTargetRecord`).
// - Always preserves mandatory protected Git branches (`main`, `master`, `production`).
import { z } from 'zod'

export const DevopsTargetKindSchema = z.enum(['git_repo', 'ssh_host', 'agentdeploy_app'])
export type DevopsTargetKind = z.infer<typeof DevopsTargetKindSchema>

export const MANDATORY_GIT_PROTECTED_BRANCHES = ['main', 'master', 'production'] as const
export const GitRepoAuthKindSchema = z.enum(['none', 'pat', 'ssh_key'])
export type GitRepoAuthKind = z.infer<typeof GitRepoAuthKindSchema>
export const SshHostPolicyModeSchema = z.enum(['read_only', 'approval_gated', 'trusted_operator'])
export type SshHostPolicyMode = z.infer<typeof SshHostPolicyModeSchema>
export const SshHostAuthKindSchema = z.enum(['agent', 'private_key', 'password'])
export type SshHostAuthKind = z.infer<typeof SshHostAuthKindSchema>
export const AgentDeployEnvironmentScopeSchema = z.enum(['preview', 'staging', 'production'])
export type AgentDeployEnvironmentScope = z.infer<typeof AgentDeployEnvironmentScopeSchema>

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/
const SHELL_META_RE = /[;|&`$'"<>(){}\\]/
const WHITESPACE_RE = /\s/
const DEVOPS_TARGET_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{1,63}$/
const POSIX_USER_RE = /^[a-zA-Z_][a-zA-Z0-9._-]{0,63}$/
const HOSTNAME_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9.-]{0,251}[a-zA-Z0-9])?$/
const IPV6_LITERAL_RE = /^[0-9a-fA-F:]{2,45}$/
const SCP_GIT_URL_RE =
  /^([a-zA-Z_][a-zA-Z0-9._-]{0,63})@([a-zA-Z0-9](?:[a-zA-Z0-9.-]{0,251}[a-zA-Z0-9])?):([a-zA-Z0-9._/-]{1,512})$/
const APP_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/
const REGISTRY_ADDR_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,254}$/

export const DevopsTargetIdSchema = z.string().trim().regex(DEVOPS_TARGET_ID_RE, 'Target ID must be 2-64 alphanumeric, underscore, or hyphen characters')

export const DevopsTargetLabelSchema = z.string().trim().min(1, 'Target label is required').max(120, 'Target label must be at most 120 characters').refine((v) => !CONTROL_CHARS_RE.test(v), 'Target label must not contain control characters')

function isSafeGitRef(value: string, allowTrailingSlash: boolean): boolean {
  if (!value || CONTROL_CHARS_RE.test(value) || WHITESPACE_RE.test(value) || SHELL_META_RE.test(value)) {
    return false
  }
  if (value.startsWith('-') || value.startsWith('/') || value.startsWith('.')) return false
  if (!allowTrailingSlash && value.endsWith('/')) return false
  if (value.endsWith('.') || value.endsWith('.lock')) return false
  if (value.includes('..') || value.includes('//') || value.includes('@{')) return false
  return !/[~^:?*[\]]/.test(value)
}

export const GitBranchRefSchema = z.string().trim().min(1).max(128).refine((v) => isSafeGitRef(v, false), 'Invalid Git branch name')

export const GitWorkBranchPrefixSchema = z.string().trim().min(1).max(64).refine((v) => isSafeGitRef(v, true), 'Invalid Git branch prefix')

export function normalizeGitProtectedBranches(branches?: readonly string[]): string[] {
  const seen = new Set<string>(MANDATORY_GIT_PROTECTED_BRANCHES)
  const result: string[] = [...MANDATORY_GIT_PROTECTED_BRANCHES]
  for (const raw of branches ?? []) {
    const trimmed = raw.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }
  return result
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase()
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '[::1]' || lower === '::1'
}

export function isValidGitRepoUrl(raw: string): boolean {
  if (!raw || raw.length > 2048 || CONTROL_CHARS_RE.test(raw) || WHITESPACE_RE.test(raw) || SHELL_META_RE.test(raw) || /(?:^|\/|\\)\.\.(?:\/|\\|$)/.test(raw)) {
    return false
  }
  if (raw.startsWith('https://')) {
    try {
      const parsed = new URL(raw)
      if (parsed.protocol !== 'https:' || !parsed.hostname) return false
      if (parsed.username !== '' || parsed.password !== '') return false
      if (parsed.search !== '' || parsed.hash !== '') return false
      return Boolean(parsed.pathname && parsed.pathname !== '/' && !parsed.pathname.includes('..'))
    } catch {
      return false
    }
  }
  if (raw.startsWith('ssh://')) {
    try {
      const parsed = new URL(raw)
      if (parsed.protocol !== 'ssh:' || !parsed.hostname || parsed.password !== '') return false
      if (parsed.username && !POSIX_USER_RE.test(parsed.username)) return false
      if (parsed.search !== '' || parsed.hash !== '') return false
      return Boolean(parsed.pathname && parsed.pathname !== '/' && !parsed.pathname.includes('..'))
    } catch {
      return false
    }
  }
  const scp = SCP_GIT_URL_RE.exec(raw)
  if (scp) {
    const repoPath = scp[3]!
    return !repoPath.startsWith('/') && !repoPath.includes('..') && !repoPath.includes('//')
  }
  return false
}

export const GitRepoUrlSchema = z.string().trim().min(1).max(2048).refine(
    isValidGitRepoUrl,
    'repoUrl must be a valid https://, ssh://, or SCP-style git@host:org/repo.git URL without embedded credentials',
  )

export const GitRepoTargetConfigSchema = z
  .object({
    repoUrl: GitRepoUrlSchema,
    defaultBranch: GitBranchRefSchema.default('main'),
    workBranchPrefix: GitWorkBranchPrefixSchema.default('xgf/'),
    protectedBranches: z
      .array(GitBranchRefSchema)
      .max(32)
      .default([...MANDATORY_GIT_PROTECTED_BRANCHES])
      .transform((branches) => normalizeGitProtectedBranches(branches)),
    authKind: GitRepoAuthKindSchema.default('none'),
  })
  .strict()

export type GitRepoTargetConfigInput = z.input<typeof GitRepoTargetConfigSchema>
export type GitRepoTargetConfig = z.output<typeof GitRepoTargetConfigSchema>

export const SshHostNameSchema = z.string().trim().min(1).max(253).refine(
    (v) =>
      !CONTROL_CHARS_RE.test(v) &&
      !WHITESPACE_RE.test(v) &&
      !SHELL_META_RE.test(v) &&
      !v.startsWith('-') &&
      (HOSTNAME_RE.test(v) || (v.includes(':') && IPV6_LITERAL_RE.test(v))),
    'host must be a valid hostname, IPv4, or IPv6 address',
  )

export const SshWorkspaceRootSchema = z.string().trim().min(1).max(512).refine(
    (v) =>
      v.startsWith('/') &&
      !CONTROL_CHARS_RE.test(v) &&
      !WHITESPACE_RE.test(v) &&
      !SHELL_META_RE.test(v) &&
      !v.split('/').some((seg) => seg === '..'),
    'workspaceRoot must be an absolute POSIX path without traversal (..), whitespace, or shell metacharacters',
  )

const KnownHostEntrySchema = z.string().trim().min(1).max(1024).refine((v) => !CONTROL_CHARS_RE.test(v), 'knownHostsEntries must be single-line entries without control characters')

const PinnedFingerprintSchema = z.string().trim().min(1).max(128).refine(
    (v) => !CONTROL_CHARS_RE.test(v) && !WHITESPACE_RE.test(v) && !SHELL_META_RE.test(v),
    'pinnedFingerprints must not contain whitespace or control characters',
  )

export const SshHostTargetConfigSchema = z
  .object({
    host: SshHostNameSchema,
    port: z.number().int().min(1).max(65535).default(22),
    user: z.string().trim().regex(POSIX_USER_RE, 'user must be a valid POSIX username'),
    workspaceRoot: SshWorkspaceRootSchema,
    knownHostsEntries: z.array(KnownHostEntrySchema).max(16).default([]),
    pinnedFingerprints: z.array(PinnedFingerprintSchema).max(16).default([]),
    policyMode: SshHostPolicyModeSchema.default('approval_gated'),
    authKind: SshHostAuthKindSchema.default('private_key'),
  })
  .strict()

export type SshHostTargetConfigInput = z.input<typeof SshHostTargetConfigSchema>
export type SshHostTargetConfig = z.output<typeof SshHostTargetConfigSchema>

function parseSafeHttpsOrLoopbackUrl(raw: string, allowQueryOrHash: boolean): string | null {
  if (!raw || raw.length > 2048 || CONTROL_CHARS_RE.test(raw) || WHITESPACE_RE.test(raw) || /(?:^|\/|\\)\.\.(?:\/|\\|$)/.test(raw)) return null
  try {
    const parsed = new URL(raw)
    if (parsed.username !== '' || parsed.password !== '') return null
    const okProto =
      parsed.protocol === 'https:'
        ? Boolean(parsed.hostname)
        : parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname)
    if (!okProto) return null
    if (!allowQueryOrHash && (parsed.search !== '' || parsed.hash !== '')) return null
    return parsed.toString().replace(/\/+$/, '')
  } catch {
    return null
  }
}

export const AgentDeployBaseUrlSchema = z.string().trim().min(1).max(2048).transform((val, ctx) => {
    const normalized = parseSafeHttpsOrLoopbackUrl(val, false)
    if (!normalized) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'providerBaseUrl must be an https:// URL (or loopback http://localhost) without credentials, query, or hash',
      })
      return z.NEVER
    }
    return normalized
  })

export const AgentDeployPreviewUrlSchema = z.string().trim().min(1).max(2048).transform((val, ctx) => {
    const normalized = parseSafeHttpsOrLoopbackUrl(val, true)
    if (!normalized) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'previewUrl must be an https:// URL (or loopback http://localhost) without embedded credentials',
      })
      return z.NEVER
    }
    return normalized
  })

export const AgentDeployHealthPathSchema = z.string().trim().min(1).max(256).refine(
    (v) =>
      v.startsWith('/') &&
      !CONTROL_CHARS_RE.test(v) &&
      !WHITESPACE_RE.test(v) &&
      !v.split('/').some((seg) => seg === '..'),
    'healthPath must start with "/" and contain no whitespace, control characters, or ".." segments',
  )

export const AgentDeployAppTargetConfigSchema = z
  .object({
    providerBaseUrl: AgentDeployBaseUrlSchema,
    appId: z.string().trim().regex(APP_ID_RE, 'appId must be 1-128 safe identifier characters'),
    previewUrl: AgentDeployPreviewUrlSchema.nullable().default(null),
    port: z.number().int().min(1).max(65535).default(3000),
    healthPath: AgentDeployHealthPathSchema.default('/healthz'),
    environmentScope: AgentDeployEnvironmentScopeSchema.default('preview'),
    registryAddress: z
      .string()
      .trim()
      .regex(REGISTRY_ADDR_RE, 'registryAddress must be a valid registry host/path without credentials')
      .refine((v) => !v.includes('://') && !v.includes('@') && !v.includes('..'), 'Invalid registryAddress')
      .nullable()
      .default(null),
  })
  .strict()

export type AgentDeployAppTargetConfigInput = z.input<typeof AgentDeployAppTargetConfigSchema>
export type AgentDeployAppTargetConfig = z.output<typeof AgentDeployAppTargetConfigSchema>

const NonEmptySecretShort = z.string().min(1).max(4096)
const NonEmptySecretKey = z.string().min(1).max(16384)

export const GitRepoSecretInputSchema = z
  .object({
    token: NonEmptySecretShort.optional(),
    username: z.string().trim().min(1).max(256).optional(),
    sshPrivateKey: NonEmptySecretKey.optional(),
    sshPassphrase: NonEmptySecretShort.optional(),
  })
  .strict()
  .refine(
    (s) => Boolean(s.token || s.sshPrivateKey || s.sshPassphrase || s.username),
    'Git secret payload must include at least one credential field; pass null or clearSecret: true to clear',
  )
export type GitRepoSecretInput = z.infer<typeof GitRepoSecretInputSchema>

export const SshHostSecretInputSchema = z
  .object({
    privateKey: NonEmptySecretKey.optional(),
    passphrase: NonEmptySecretShort.optional(),
    password: NonEmptySecretShort.optional(),
  })
  .strict()
  .refine(
    (s) => Boolean(s.privateKey || s.passphrase || s.password),
    'SSH secret payload must include at least one credential field; pass null or clearSecret: true to clear',
  )
export type SshHostSecretInput = z.infer<typeof SshHostSecretInputSchema>

export const AgentDeploySecretInputSchema = z
  .object({
    apiKey: NonEmptySecretShort.optional(),
    registryUsername: z.string().trim().min(1).max(256).optional(),
    registryPassword: NonEmptySecretShort.optional(),
  })
  .strict()
  .refine(
    (s) => Boolean(s.apiKey || s.registryUsername || s.registryPassword),
    'AgentDeploy secret payload must include at least one credential field; pass null or clearSecret: true to clear',
  )
export type AgentDeploySecretInput = z.infer<typeof AgentDeploySecretInputSchema>

export type DevopsTargetSecretInput =
  | GitRepoSecretInput
  | SshHostSecretInput
  | AgentDeploySecretInput

const UpsertDevopsTargetBaseFields = {
  id: DevopsTargetIdSchema.optional(),
  label: DevopsTargetLabelSchema,
  clearSecret: z.boolean().optional(),
}

export const UpsertDevopsTargetRequestSchema = z
  .discriminatedUnion('kind', [
    z
      .object({
        ...UpsertDevopsTargetBaseFields,
        kind: z.literal('git_repo'),
        config: GitRepoTargetConfigSchema,
        secret: GitRepoSecretInputSchema.nullable().optional(),
      })
      .strict(),
    z
      .object({
        ...UpsertDevopsTargetBaseFields,
        kind: z.literal('ssh_host'),
        config: SshHostTargetConfigSchema,
        secret: SshHostSecretInputSchema.nullable().optional(),
      })
      .strict(),
    z
      .object({
        ...UpsertDevopsTargetBaseFields,
        kind: z.literal('agentdeploy_app'),
        config: AgentDeployAppTargetConfigSchema,
        secret: AgentDeploySecretInputSchema.nullable().optional(),
      })
      .strict(),
  ])
  .refine(
    (v) => !(v.clearSecret === true && v.secret !== undefined && v.secret !== null),
    'clearSecret: true cannot be combined with a non-null secret payload',
  )

export type UpsertDevopsTargetRequestInput = z.input<typeof UpsertDevopsTargetRequestSchema>
export type UpsertDevopsTargetRequest = z.output<typeof UpsertDevopsTargetRequestSchema>

const DevopsTargetRecordMetaFields = {
  id: z.string().min(1),
  projectId: z.string().min(1),
  label: z.string().min(1),
  hasSecret: z.boolean(),
  secretHint: z.string().nullable(),
  secretUpdatedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
}

const GitRepoTargetRecordSchema = z.object({
  ...DevopsTargetRecordMetaFields,
  kind: z.literal('git_repo'),
  config: GitRepoTargetConfigSchema,
})
const SshHostTargetRecordSchema = z.object({
  ...DevopsTargetRecordMetaFields,
  kind: z.literal('ssh_host'),
  config: SshHostTargetConfigSchema,
})
const AgentDeployTargetRecordSchema = z.object({
  ...DevopsTargetRecordMetaFields,
  kind: z.literal('agentdeploy_app'),
  config: AgentDeployAppTargetConfigSchema,
})

export const DevopsTargetRecordSchema = z.discriminatedUnion('kind', [
  GitRepoTargetRecordSchema,
  SshHostTargetRecordSchema,
  AgentDeployTargetRecordSchema,
])
export type DevopsTargetRecord = z.infer<typeof DevopsTargetRecordSchema>

export const DevopsTargetListResponseSchema = z.object({
  targets: z.array(DevopsTargetRecordSchema),
})
export type DevopsTargetListResponse = z.infer<typeof DevopsTargetListResponseSchema>

export const UpsertDevopsTargetResponseSchema = z.object({
  target: DevopsTargetRecordSchema,
  created: z.boolean(),
})
export type UpsertDevopsTargetResponse = z.infer<typeof UpsertDevopsTargetResponseSchema>

export const DeleteDevopsTargetResponseSchema = z.object({
  ok: z.literal(true),
  deleted: z.literal(true),
  targetId: z.string().min(1),
})
export type DeleteDevopsTargetResponse = z.infer<typeof DeleteDevopsTargetResponseSchema>

export const ResolvedDevopsTargetResponseSchema = z.union([
  z.object({ target: GitRepoTargetRecordSchema, secret: GitRepoSecretInputSchema.nullable() }),
  z.object({ target: SshHostTargetRecordSchema, secret: SshHostSecretInputSchema.nullable() }),
  z.object({ target: AgentDeployTargetRecordSchema, secret: AgentDeploySecretInputSchema.nullable() }),
])
export type ResolvedDevopsTargetResponse = z.infer<typeof ResolvedDevopsTargetResponseSchema>
