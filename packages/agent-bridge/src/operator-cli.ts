// Thin Operator Control Plane v1 CLI (`op-pulse`, `op-fleet`, `op-audit`, `op-users`,
// `op-projects`, `op-grant`, `op-override`, `op-control` / `op-project-control`, `op-mcp`).
// Strictly uses AR_OPERATOR_TOKEN / AR_ADMIN_TOKEN (via env or `--env-file <path>`); NEVER accepts AR_BRIDGE_TOKEN.
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  OPERATOR_AUDIT_ACTIONS,
  OPERATOR_AUDIT_TARGET_TYPES,
  OperatorGrantCreditsRequestSchema,
  OperatorLaneQuotaOverrideInputSchema,
  OperatorPatchProjectControlRequestSchema,
  OperatorPatchUserOverridesRequestSchema,
  OperatorProjectFilterStatusSchema,
  type OperatorAuditAction,
  type OperatorAuditListResponse,
  type OperatorAuditTargetType,
  type OperatorFleetLiveResponse,
  type OperatorGrantCreditsRequest,
  type OperatorGrantCreditsResponse,
  type OperatorPatchProjectControlRequest,
  type OperatorPatchProjectControlResponse,
  type OperatorPatchUserOverridesRequest,
  type OperatorPatchUserOverridesResponse,
  type OperatorProjectFilterStatus,
  type OperatorProjectsListResponse,
  type OperatorUserPulseResponse,
  type OperatorUsersListResponse,
} from '@agentrouter-top/container-protocol'
import {
  OperatorControlPlaneClient,
  resolveOperatorClientConfig,
  type OperatorAuditQuery,
  type OperatorFleetLiveQuery,
  type OperatorActivityDigestQuery,
  type OperatorActivityDigestResponse,
  type OperatorProjectsListQuery,
  type OperatorUserPulseQuery,
  type OperatorUsersListQuery,
} from './operator-client.ts'

export const OPERATOR_CLI_SUBCOMMANDS = [
  'op-pulse',
  'op-fleet',
  'op-audit',
  'op-users',
  'op-projects',
  'op-grant',
  'op-override',
  'op-control',
  'op-project-control',
  'op-mcp',
] as const

export type OperatorCliSubcommand = (typeof OPERATOR_CLI_SUBCOMMANDS)[number]

export function isOperatorCliSubcommand(cmd: string | undefined): cmd is OperatorCliSubcommand {
  return Boolean(cmd && (OPERATOR_CLI_SUBCOMMANDS as readonly string[]).includes(cmd))
}

export const OPERATOR_DIGEST_SUBCOMMANDS = ['digest', 'op-digest'] as const

export type OperatorDigestSubcommand = (typeof OPERATOR_DIGEST_SUBCOMMANDS)[number]

export function isOperatorDigestSubcommand(
  cmd: string | undefined,
): cmd is OperatorDigestSubcommand {
  return Boolean(cmd && (OPERATOR_DIGEST_SUBCOMMANDS as readonly string[]).includes(cmd))
}

export interface ParsedOperatorDigestCommand {
  mode: 'op-digest'
  connection: OperatorConnectionConfig
  query: OperatorActivityDigestQuery
  json: boolean
}

export interface OperatorConnectionConfig {
  baseUrl: string
  operatorToken: string
  actor: string
}

export type ParsedOperatorCliCommand =
  | {
      mode: 'op-pulse'
      connection: OperatorConnectionConfig
      subject: string
      query: OperatorUserPulseQuery
      json: boolean
    }
  | {
      mode: 'op-fleet'
      connection: OperatorConnectionConfig
      query: OperatorFleetLiveQuery
      json: boolean
    }
  | {
      mode: 'op-audit'
      connection: OperatorConnectionConfig
      query: OperatorAuditQuery
      json: boolean
    }
  | {
      mode: 'op-users'
      connection: OperatorConnectionConfig
      query: OperatorUsersListQuery
      json: boolean
    }
  | {
      mode: 'op-projects'
      connection: OperatorConnectionConfig
      query: OperatorProjectsListQuery
      json: boolean
    }
  | {
      mode: 'op-grant'
      connection: OperatorConnectionConfig
      subject: string
      body: OperatorGrantCreditsRequest
      json: boolean
    }
  | {
      mode: 'op-override'
      connection: OperatorConnectionConfig
      subject: string
      body: OperatorPatchUserOverridesRequest
      json: boolean
    }
  | {
      mode: 'op-control'
      connection: OperatorConnectionConfig
      projectId: string
      body: OperatorPatchProjectControlRequest
      json: boolean
    }
  | {
      mode: 'op-mcp'
      connection: OperatorConnectionConfig
    }

function parseStrictInt(raw: string, flagName: string): number {
  const n = Number(raw)
  if (!Number.isFinite(n) || !Number.isInteger(n)) {
    throw new Error(`Invalid integer value for ${flagName}: ${raw}`)
  }
  return n
}

function parseNullableBoolFlag(raw: string, flagName: string): boolean | null {
  const lower = raw.trim().toLowerCase()
  if (lower === 'clear' || lower === 'null' || lower === 'none') return null
  if (lower === 'true' || lower === '1') return true
  if (lower === 'false' || lower === '0') return false
  throw new Error(`Invalid value for ${flagName}: "${raw}" (expected true|false|clear)`)
}

/**
 * Parse a standard KEY=VALUE dotenv file without logging or echoing secret values.
 * Supports optional leading `export `, single/double-quoted values, and `#` comments.
 */
export function parseOperatorEnvFileContent(content: string): Record<string, string> {
  const out: Record<string, string> = {}
  const lines = content.split(/\r?\n/)
  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const line = trimmed.startsWith('export ') ? trimmed.slice('export '.length).trim() : trimmed
    const eqIdx = line.indexOf('=')
    if (eqIdx <= 0) continue
    const key = line.slice(0, eqIdx).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue
    let val = line.slice(eqIdx + 1).trim()
    if (val.length >= 2 && val.startsWith('"') && val.endsWith('"')) {
      val = val
        .slice(1, -1)
        .replace(/\\n/g, '\n')
        .replace(/\\r/g, '\r')
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\')
    } else if (val.length >= 2 && val.startsWith("'") && val.endsWith("'")) {
      val = val.slice(1, -1)
    } else {
      const commentIdx = val.search(/\s+#/)
      if (commentIdx >= 0) {
        val = val.slice(0, commentIdx).trim()
      }
    }
    out[key] = val
  }
  return out
}

export function loadOperatorEnvFile(filePath: string): Record<string, string> {
  const resolved = path.resolve(filePath)
  let raw: string
  try {
    raw = readFileSync(resolved, 'utf8')
  } catch (err) {
    const code = (err as { code?: string } | null)?.code
    throw new Error(
      `Failed to read --env-file "${filePath}"${code ? ` (${code})` : ''}`,
    )
  }
  return parseOperatorEnvFileContent(raw)
}

export function parseOperatorCliArgs(
  subcommand: OperatorCliSubcommand,
  args: string[],
  env?: Record<string, string | undefined>,
): ParsedOperatorCliCommand
export function parseOperatorCliArgs(
  subcommand: OperatorDigestSubcommand,
  args: string[],
  env?: Record<string, string | undefined>,
): ParsedOperatorDigestCommand
export function parseOperatorCliArgs(
  subcommand: OperatorCliSubcommand | OperatorDigestSubcommand,
  args: string[],
  env: Record<string, string | undefined> = process.env,
): ParsedOperatorCliCommand | ParsedOperatorDigestCommand {
  let url: string | undefined
  let operatorToken: string | undefined
  let actor: string | undefined
  let envFile: string | undefined
  let json = false
  const positionals: string[] = []

  // Query & mutation fields
  let projectLimit: number | undefined
  let includeArchived: boolean | undefined
  let gateWindowHours: number | undefined
  let signalLimit: number | undefined
  let deliverableLimit: number | undefined
  let activeWindowMinutes: number | undefined
  let windowMinutes: number | undefined
  let digestHours: number | undefined
  let digestProjectId: string | undefined
  let digestSubject: string | undefined
  let digestMaxMessages: number | undefined
  let searchQuery: string | undefined
  let projectListStatuses: OperatorProjectFilterStatus[] | undefined

  let auditActor: string | undefined
  let auditAction: OperatorAuditAction | undefined
  let auditTargetType: OperatorAuditTargetType | undefined
  let auditTargetId: string | undefined
  let auditSince: string | undefined
  let auditUntil: string | undefined
  let auditBeforeSeq: number | undefined
  let auditOffset: number | undefined
  let auditLimit: number | undefined

  let reason: string | undefined
  let idempotencyKey: string | undefined
  let billingAccountId: string | undefined
  let credits: number | undefined
  let direction: 'credit' | 'debit' = 'credit'

  let maxActiveProjects: number | null | undefined
  let dailyTokenCapExempt: boolean | null | undefined
  let autoRelease: boolean | null | undefined
  let laneQuotaOverride: OperatorPatchUserOverridesRequest['laneQuotaOverride']

  let releaseMode: 'auto' | 'manual_release' | undefined
  let projectStatus: 'in_progress' | 'archived' | undefined
  let releaseStaleLease = false

  const nextVal = (flag: string, idx: number): string => {
    const v = args[idx + 1]
    if (v === undefined) {
      throw new Error(`Missing value for ${flag}`)
    }
    return v
  }

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!
    if (arg === '--token' || arg.startsWith('--token=')) {
      throw new Error(
        'Use --operator-token (or AR_OPERATOR_TOKEN / AR_ADMIN_TOKEN) for operator commands; --token / AR_BRIDGE_TOKEN is strictly rejected.',
      )
    }
    if (arg.startsWith('--operator-token=')) {
      const val = arg.slice('--operator-token='.length)
      if (!val.trim()) {
        throw new Error('Missing value for --operator-token')
      }
      operatorToken = val
    } else if (arg.startsWith('--env-file=')) {
      const val = arg.slice('--env-file='.length).trim()
      if (!val) {
        throw new Error('Missing value for --env-file')
      }
      envFile = val
    } else if (arg === '--env-file') {
      const val = nextVal(arg, i).trim()
      if (!val) {
        throw new Error('Missing value for --env-file')
      }
      envFile = val
      i += 1
    } else if (arg === '--url') {
      url = nextVal(arg, i)
      i += 1
    } else if (arg === '--operator-token') {
      operatorToken = nextVal(arg, i)
      i += 1
    } else if (arg === '--actor') {
      const val = nextVal(arg, i)
      if (subcommand === 'op-audit') auditActor = val
      else actor = val
      i += 1
    } else if (arg === '--operator-actor') {
      actor = nextVal(arg, i)
      i += 1
    } else if (arg === '--json') {
      json = true
    } else if (arg === '--project-limit') {
      projectLimit = parseStrictInt(nextVal(arg, i), arg)
      i += 1
    } else if (arg === '--no-archived') {
      includeArchived = false
    } else if (arg === '--gate-hours') {
      gateWindowHours = parseStrictInt(nextVal(arg, i), arg)
      i += 1
    } else if (arg === '--signal-limit') {
      signalLimit = parseStrictInt(nextVal(arg, i), arg)
      i += 1
    } else if (arg === '--deliverable-limit') {
      deliverableLimit = parseStrictInt(nextVal(arg, i), arg)
      i += 1
    } else if (arg === '--active-minutes') {
      activeWindowMinutes = parseStrictInt(nextVal(arg, i), arg)
      i += 1
    } else if (arg === '--window-minutes') {
      windowMinutes = parseStrictInt(nextVal(arg, i), arg)
      i += 1
    } else if (arg === '--hours') {
      digestHours = parseStrictInt(nextVal(arg, i), arg)
      if (digestHours < 1 || digestHours > 168) {
        throw new Error(`Invalid --hours value "${digestHours}" (expected integer 1..168)`)
      }
      i += 1
    } else if (arg === '--project-id') {
      digestProjectId = nextVal(arg, i).trim()
      if (!digestProjectId) throw new Error('Missing value for --project-id')
      i += 1
    } else if (arg === '--subject') {
      digestSubject = nextVal(arg, i).trim()
      if (!digestSubject) throw new Error('Missing value for --subject')
      i += 1
    } else if (arg === '--max-messages') {
      digestMaxMessages = parseStrictInt(nextVal(arg, i), arg)
      if (digestMaxMessages < 1 || digestMaxMessages > 50) {
        throw new Error(`Invalid --max-messages value "${digestMaxMessages}" (expected integer 1..50)`)
      }
      i += 1
    } else if (arg === '--action') {
      const val = nextVal(arg, i).trim()
      if (!(OPERATOR_AUDIT_ACTIONS as readonly string[]).includes(val)) {
        throw new Error(`Invalid --action "${val}" (expected ${OPERATOR_AUDIT_ACTIONS.join('|')})`)
      }
      auditAction = val as OperatorAuditAction
      i += 1
    } else if (arg === '--target-type') {
      const val = nextVal(arg, i).trim()
      if (!(OPERATOR_AUDIT_TARGET_TYPES as readonly string[]).includes(val)) {
        throw new Error(
          `Invalid --target-type "${val}" (expected ${OPERATOR_AUDIT_TARGET_TYPES.join('|')})`,
        )
      }
      auditTargetType = val as OperatorAuditTargetType
      i += 1
    } else if (arg === '--target-id') {
      auditTargetId = nextVal(arg, i).trim()
      i += 1
    } else if (arg === '--since') {
      auditSince = nextVal(arg, i).trim()
      i += 1
    } else if (arg === '--until') {
      auditUntil = nextVal(arg, i).trim()
      i += 1
    } else if (arg === '--before-seq') {
      auditBeforeSeq = parseStrictInt(nextVal(arg, i), arg)
      i += 1
    } else if (arg === '--offset') {
      auditOffset = parseStrictInt(nextVal(arg, i), arg)
      i += 1
    } else if (arg === '--limit') {
      auditLimit = parseStrictInt(nextVal(arg, i), arg)
      i += 1
    } else if (arg === '--reason') {
      reason = nextVal(arg, i)
      i += 1
    } else if (arg === '--idempotency-key') {
      idempotencyKey = nextVal(arg, i).trim()
      i += 1
    } else if (arg === '--billing-account-id') {
      billingAccountId = nextVal(arg, i).trim()
      i += 1
    } else if (arg === '--credits') {
      credits = parseStrictInt(nextVal(arg, i), arg)
      i += 1
    } else if (arg === '--direction') {
      const val = nextVal(arg, i).trim().toLowerCase()
      if (val !== 'credit' && val !== 'debit') {
        throw new Error(`Invalid --direction "${val}" (expected credit|debit)`)
      }
      direction = val
      i += 1
    } else if (arg === '--max-active-projects') {
      const val = nextVal(arg, i).trim().toLowerCase()
      maxActiveProjects =
        val === 'clear' || val === 'null' || val === 'none' ? null : parseStrictInt(val, arg)
      i += 1
    } else if (arg === '--daily-token-cap-exempt') {
      dailyTokenCapExempt = parseNullableBoolFlag(nextVal(arg, i), arg)
      i += 1
    } else if (arg === '--auto-release') {
      autoRelease = parseNullableBoolFlag(nextVal(arg, i), arg)
      i += 1
    } else if (arg === '--lane-quota-json') {
      const val = nextVal(arg, i).trim()
      if (val.toLowerCase() === 'clear' || val.toLowerCase() === 'null') {
        laneQuotaOverride = null
      } else {
        let parsedJson: unknown
        try {
          parsedJson = JSON.parse(val)
        } catch (err) {
          throw new Error(
            `Invalid JSON for --lane-quota-json: ${err instanceof Error ? err.message : String(err)}`,
          )
        }
        laneQuotaOverride = OperatorLaneQuotaOverrideInputSchema.parse(parsedJson)
      }
      i += 1
    } else if (arg === '--release-mode') {
      const val = nextVal(arg, i).trim()
      if (val !== 'auto' && val !== 'manual_release') {
        throw new Error(`Invalid --release-mode "${val}" (expected auto|manual_release)`)
      }
      releaseMode = val
      i += 1
    } else if (arg === '--q' || arg === '--query') {
      searchQuery = nextVal(arg, i).trim()
      i += 1
    } else if (arg === '--status') {
      const val = nextVal(arg, i).trim()
      if (subcommand === 'op-projects') {
        const parts = val
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
        const validated: OperatorProjectFilterStatus[] = []
        for (const p of parts) {
          const parsed = OperatorProjectFilterStatusSchema.safeParse(p)
          if (!parsed.success) {
            throw new Error(`Invalid --status value "${p}"`)
          }
          validated.push(parsed.data)
        }
        projectListStatuses = validated
      } else {
        if (val !== 'in_progress' && val !== 'archived') {
          throw new Error(`Invalid --status "${val}" (expected in_progress|archived)`)
        }
        projectStatus = val
      }
      i += 1
    } else if (arg === '--release-stale-lease') {
      releaseStaleLease = true
    } else if (arg.startsWith('-')) {
      const safeFlag = arg.split('=')[0] || arg
      throw new Error(`Unknown flag for ${subcommand}: ${safeFlag}`)
    } else {
      positionals.push(arg)
    }
  }

  let effectiveEnv: Record<string, string | undefined> = env
  if (envFile) {
    // Isolate site URL & credential keys strictly to the requested --env-file so ambient
    // process.env (e.g. prod AR_OPERATOR_URL or AR_OPERATOR_TOKEN) can NEVER cross-contaminate
    // a site profile that sets AR_BRIDGE_URL or AR_ADMIN_TOKEN, or bypass bridge-only rejection.
    const {
      AR_OPERATOR_URL: _dropOpUrl,
      AR_BRIDGE_URL: _dropBridgeUrl,
      AR_OPERATOR_TOKEN: _dropOpToken,
      AR_ADMIN_TOKEN: _dropAdminToken,
      AR_BRIDGE_TOKEN: _dropBridgeToken,
      ...ambientWithoutSiteCreds
    } = env
    effectiveEnv = { ...ambientWithoutSiteCreds, ...loadOperatorEnvFile(envFile) }
  }
  const connection = resolveOperatorClientConfig({ url, operatorToken, actor }, effectiveEnv)

  if (subcommand === 'op-mcp') {
    return { mode: 'op-mcp', connection }
  }

  if (subcommand === 'op-users') {
    if (auditLimit !== undefined && (auditLimit < 1 || auditLimit > 100)) {
      throw new Error(`Invalid --limit value "${auditLimit}" (expected integer 1..100)`)
    }
    const q = searchQuery ?? positionals[0]?.trim()
    return {
      mode: 'op-users',
      connection,
      query: {
        ...(q ? { q } : {}),
        ...(auditLimit !== undefined ? { limit: auditLimit } : {}),
      },
      json,
    }
  }

  if (subcommand === 'op-projects') {
    if (auditLimit !== undefined && (auditLimit < 1 || auditLimit > 200)) {
      throw new Error(`Invalid --limit value "${auditLimit}" (expected integer 1..200)`)
    }
    return {
      mode: 'op-projects',
      connection,
      query: {
        ...(digestSubject ? { subject: digestSubject } : {}),
        ...(projectListStatuses && projectListStatuses.length > 0
          ? { status: projectListStatuses }
          : {}),
        ...(searchQuery ? { q: searchQuery } : {}),
        ...(includeArchived !== undefined ? { includeArchived } : {}),
        ...(auditLimit !== undefined ? { limit: auditLimit } : {}),
      },
      json,
    }
  }

  if (subcommand === 'digest' || subcommand === 'op-digest') {
    if (auditLimit !== undefined && (auditLimit < 1 || auditLimit > 100)) {
      throw new Error(`Invalid --limit value "${auditLimit}" (expected integer 1..100)`)
    }
    return {
      mode: 'op-digest',
      connection,
      query: {
        ...(digestHours !== undefined ? { hours: digestHours } : {}),
        ...(digestProjectId ? { projectId: digestProjectId } : {}),
        ...(digestSubject ? { subject: digestSubject } : {}),
        ...(auditLimit !== undefined ? { limit: auditLimit } : {}),
        ...(digestMaxMessages !== undefined ? { maxMessagesPerProject: digestMaxMessages } : {}),
      },
      json,
    }
  }

  if (subcommand === 'op-pulse') {
    const subject = positionals[0]?.trim()
    if (!subject) throw new Error('op-pulse requires <subject> positional argument')
    return {
      mode: 'op-pulse',
      connection,
      subject,
      query: {
        ...(projectLimit !== undefined ? { projectLimit } : {}),
        ...(includeArchived !== undefined ? { includeArchived } : {}),
        ...(gateWindowHours !== undefined ? { gateWindowHours } : {}),
        ...(signalLimit !== undefined ? { signalLimit } : {}),
        ...(deliverableLimit !== undefined ? { deliverableLimit } : {}),
      },
      json,
    }
  }

  if (subcommand === 'op-fleet') {
    return {
      mode: 'op-fleet',
      connection,
      query: {
        ...(activeWindowMinutes !== undefined ? { activeWindowMinutes } : {}),
        ...(windowMinutes !== undefined ? { windowMinutes } : {}),
      },
      json,
    }
  }

  if (subcommand === 'op-audit') {
    return {
      mode: 'op-audit',
      connection,
      query: {
        ...(auditLimit !== undefined ? { limit: auditLimit } : {}),
        ...(auditBeforeSeq !== undefined ? { beforeSeq: auditBeforeSeq } : {}),
        ...(auditOffset !== undefined ? { offset: auditOffset } : {}),
        ...(auditActor ? { actor: auditActor } : {}),
        ...(auditAction ? { action: auditAction } : {}),
        ...(auditTargetType ? { targetType: auditTargetType } : {}),
        ...(auditTargetId ? { targetId: auditTargetId } : {}),
        ...(auditSince ? { since: auditSince } : {}),
        ...(auditUntil ? { until: auditUntil } : {}),
      },
      json,
    }
  }

  if (subcommand === 'op-grant') {
    const subject = positionals[0]?.trim()
    if (!subject) throw new Error('op-grant requires <subject> positional argument')
    if (credits === undefined) throw new Error('op-grant requires --credits <positive-int>')
    if (!reason) throw new Error('op-grant requires --reason <text> (3..500 chars)')
    const body = OperatorGrantCreditsRequestSchema.parse({
      amountCredits: credits,
      direction,
      ...(billingAccountId ? { billingAccountId } : {}),
      reason,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    })
    return { mode: 'op-grant', connection, subject, body, json }
  }

  if (subcommand === 'op-override') {
    const subject = positionals[0]?.trim()
    if (!subject) throw new Error('op-override requires <subject> positional argument')
    if (!reason) throw new Error('op-override requires --reason <text> (3..500 chars)')
    const body = OperatorPatchUserOverridesRequestSchema.parse({
      ...(maxActiveProjects !== undefined ? { maxActiveProjects } : {}),
      ...(dailyTokenCapExempt !== undefined ? { dailyTokenCapExempt } : {}),
      ...(autoRelease !== undefined ? { autoRelease } : {}),
      ...(laneQuotaOverride !== undefined ? { laneQuotaOverride } : {}),
      ...(billingAccountId ? { billingAccountId } : {}),
      reason,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    })
    return { mode: 'op-override', connection, subject, body, json }
  }

  // op-control / op-project-control
  const projectId = positionals[0]?.trim()
  if (!projectId) throw new Error(`${subcommand} requires <projectId> positional argument`)
  if (!reason) throw new Error(`${subcommand} requires --reason <text> (3..500 chars)`)
  const body = OperatorPatchProjectControlRequestSchema.parse({
    ...(releaseMode !== undefined ? { deliveryReleaseMode: releaseMode } : {}),
    ...(projectStatus !== undefined ? { status: projectStatus } : {}),
    ...(releaseStaleLease ? { releaseStaleLease: true as const } : {}),
    reason,
    ...(idempotencyKey ? { idempotencyKey } : {}),
  })
  return { mode: 'op-control', connection, projectId, body, json }
}

// ---- Concise 1-Screen Terminal Formatters ----------------------------------------------------------------

export function formatPulseSummary(p: OperatorUserPulseResponse): string {
  const b = p.billing
  const lq = b.laneQuota
  const td = b.usageBreakdown.today
  const lines: string[] = [
    `[op-pulse] ${p.user.subject} (${p.user.username ?? p.user.displayName ?? 'no-username'}) | app=${p.appId} container=${p.containerId}`,
    `  AccessGate : mode=${p.user.accessGate.mode} allowed=${p.user.accessGate.allowed} reason=${p.user.accessGate.reason} invite=${p.user.accessGate.inviteCode ?? '-'}`,
    `  Wallet     : balance=${b.balanceCredits}cr (¥${(b.balanceCredits / 100).toFixed(2)}) held=${b.heldCredits}cr acct=${b.activeAccountId} (${b.activeAccountType})`,
    `  LaneQuota  : state=${lq.workerQuotaState} spendable=${lq.workerSpendableCredits}cr avail=${lq.workerAvailableCredits}cr floor=${lq.protectedFloorCredits}cr leases=${lq.activeWorkerLeases} arrears=${lq.totalWorkerArrearsCredits}cr src=${lq.policySource}`,
    `  Today(${b.usageBreakdown.todayUtcDay}): FD=${td.frontdesk.billableTokens}tok (cache ${(td.frontdesk.cacheHitRatio * 100).toFixed(1)}%) | WK=${td.worker.billableTokens}tok (cache ${(td.worker.cacheHitRatio * 100).toFixed(1)}%) | total=${td.total.billableTokens}tok`,
    `  Overrides  : maxActive=${p.overrides.effective.maxActiveProjects} (${p.overrides.effective.maxActiveProjectsSource}) capExempt=${p.overrides.effective.dailyTokenCapExempt} release=${p.overrides.effective.deliveryReleaseModeDefault}`,
    `  Projects   : active=${p.projectQuota.activeCount}/${p.projectQuota.maxActiveProjects || '∞'} archived=${p.projectQuota.archivedCount} shown=${p.projects.length}`,
  ]
  for (const prj of p.projects.slice(0, 8)) {
    lines.push(
      `    - ${prj.id} [${prj.status}/${prj.deliveryReleaseMode}/${prj.quotaStatus}] lease=${prj.claimedBy ?? '-'} studio=${prj.studioStatus?.state ?? 'idle'} deliv=${prj.deliverableCount} "${prj.title.slice(0, 40)}"`,
    )
  }
  lines.push(
    `  GateRejects(${p.recentGateRejections.windowHours}h): total=${p.recentGateRejections.totalCount} | Signals: pending=${p.signalsAndThreads.pendingSignalCount} openThreads=${p.signalsAndThreads.openThreadCount} unread=${p.signalsAndThreads.unreadByPlatformTotal}`,
  )
  return lines.join('\n')
}

export function formatFleetSummary(f: OperatorFleetLiveResponse): string {
  const r = f.runtime
  const a = f.activeNow
  const e = f.executors
  const err = f.recentErrors
  const lines: string[] = [
    `[op-fleet] app=${f.appId} recipe=${r.recipe} v${r.version} auth=${r.authMode} gate=${r.aiAccessGateMode} db=${r.dbOk ? 'ok' : 'FAIL'} storage=${r.storageOk ? 'ok' : 'FAIL'} draining=${r.draining} uptime=${r.uptimeSeconds}s sse=${r.activeSseConnections}`,
    `  Active(${a.windowMinutes}m): users=${a.activeUsersCount} projects=${a.activeProjectsCount} running=${a.runningProjectsCount} blocked=${a.blockedProjectsCount} reserveOnly=${a.reserveOnlyProjectsCount} inFlightFD=${a.inFlightFrontdeskTurns}`,
    `  Executors  : online=${e.summary.online} draining=${e.summary.draining} offline=${e.summary.offline} runs=${e.summary.totalActiveRuns}/${e.summary.totalMaxConcurrent}`,
  ]
  for (const ex of e.items.slice(0, 10)) {
    lines.push(
      `    - ${ex.executorId} status=${ex.status}${ex.stale ? ' (STALE)' : ''} runs=${ex.activeRuns}/${ex.maxConcurrent} pid=${ex.pid ?? '-'} runner=${ex.runner ?? '-'} age=${Math.round(ex.heartbeatAgeMs / 1000)}s`,
    )
  }
  lines.push(
    `  Errors(${err.windowMinutes}m): 429=${err.gate429} 403=${err.gate403} 402=${err.gate402} 503=${err.gate503} 5xx=${err.http5xx} (${err.http5xxScope})`,
    `  Signals    : pending=${f.signals.pendingCount} (crit=${f.signals.criticalPendingCount} high=${f.signals.highPendingCount}) openThreads=${f.signals.openThreadsCount} unread=${f.signals.unreadByPlatformTotal}`,
  )
  return lines.join('\n')
}

export function formatAuditSummary(a: OperatorAuditListResponse): string {
  const lines: string[] = [
    `[op-audit] app=${a.appId} count=${a.items.length} hasMore=${a.pagination.hasMore} nextBeforeSeq=${a.pagination.nextBeforeSeq ?? '-'}`,
  ]
  for (const item of a.items) {
    lines.push(
      `  #${item.seq} ${item.createdAt} ${item.action} ${item.targetType}:${item.targetId} by=${item.actor} (${item.actorKind}) reason="${item.reason}"`,
    )
  }
  return lines.join('\n')
}

export function formatUsersListSummary(u: OperatorUsersListResponse): string {
  const lines: string[] = [
    `[op-users] app=${u.appId} count=${u.items.length} hasMore=${u.pagination.hasMore}${u.filters.q ? ` q=${JSON.stringify(u.filters.q)}` : ''}`,
  ]
  for (const item of u.items) {
    const label = item.accountName ? `${item.accountName} (${item.subject})` : item.subject
    lines.push(
      `  - ${label} | bal=${item.balanceCredits}cr held=${item.heldCredits}cr | projects=${item.activeProjectCount}act/${item.archivedProjectCount}arch | last=${item.lastActivityAt ?? '-'}`,
    )
  }
  return lines.join('\n')
}

export function formatProjectsListSummary(p: OperatorProjectsListResponse): string {
  const lines: string[] = [
    `[op-projects] app=${p.appId} count=${p.items.length} hasMore=${p.pagination.hasMore}${p.filters.subject ? ` subject=${p.filters.subject}` : ''}`,
  ]
  for (const item of p.items) {
    const who = item.accountName ? `${item.accountName} (${item.subject})` : item.subject
    lines.push(
      `  - ${item.projectId} [${item.status}/${item.deliveryReleaseMode}/${item.quotaStatus}] ${who} | lease=${item.claimedBy ?? '-'} studio=${item.studioState ?? 'idle'} seq=${item.lastEventSeq} "${item.title.slice(0, 48)}"`,
    )
  }
  return lines.join('\n')
}

export function parseOperatorDigestArgs(
  args: string[],
  env: Record<string, string | undefined> = process.env,
): ParsedOperatorDigestCommand {
  return parseOperatorCliArgs('digest', args, env)
}

export function formatActivityDigestSummary(d: OperatorActivityDigestResponse): string {
  const s = d.summary
  const extParts: string[] = []
  if ((s.externalIngestBatches ?? 0) > 0 || (s.meshDeliveriesTotal ?? 0) > 0 || (s.spaceFilesInWindow ?? 0) > 0) {
    extParts.push(
      `extBatches=${s.externalIngestBatches ?? 0}(${s.externalIngestItems ?? 0}items) mesh=${s.meshDeliveriesAcked ?? 0}ack/${s.meshDeliveriesDelivered ?? 0}deliv/${s.meshDeliveriesFailed ?? 0}fail spaceFiles=${s.spaceFilesInWindow ?? 0}`,
    )
  }
  if ((s.totalRunsInWindow ?? 0) > 0) {
    extParts.push(`runs=${s.totalRunsInWindow ?? 0}(${s.totalBillableTokensInWindow ?? 0}tok)`)
  }
  if (d.watchWorkers) {
    const w = d.watchWorkers
    extParts.push(
      `workers=${w.online} online/${w.draining} draining/${w.offline} offline (${w.totalActiveRuns}/${w.totalMaxConcurrency} runs)`,
    )
  }
  const lines: string[] = [
    `[op-digest] app=${d.appId} window=${d.windowHours}h active=${s.activeProjectCount} turns=${s.totalCustomerTurns} deliv=${s.totalDeliverablesPublished} lowRatings=${s.lowRatingCount} pendingFb=${s.pendingFeedbackCount} docCi=${s.projectsWithDocCi} chatFirst=${s.projectsInChatFirst}${extParts.length > 0 ? ` | ${extParts.join(' | ')}` : ''}`,
  ]
  if (d.projects.length === 0) {
    lines.push(`  (no active projects in the last ${d.windowHours}h)`)
    return lines.join('\n')
  }
  for (const prj of d.projects) {
    const hints = prj.feedbackAndFriction.frictionHints
    const hintTag = hints.length > 0 ? ` friction=[${hints.join(',')}]` : ''
    const who = prj.accountName ? `${prj.accountName} (${prj.subject})` : prj.subject
    lines.push(
      `  - ${prj.projectId} | ${who} | ${prj.status}/${prj.collaborationMode} | last=${prj.lastActivityAt}${hintTag} | "${prj.title.slice(0, 48)}"`,
    )
    const m = prj.methodologyAdoption
    const methFlags = [
      m.hasDocCiConfig ? 'doc-ci' : null,
      m.hasDocProjectManifest ? 'manifest' : null,
      m.hasVaultLinks ? 'vault' : null,
      m.hasFactsLedger ? 'facts' : null,
    ].filter(Boolean)
    const usageTag =
      prj.usage && prj.usage.runsInWindow > 0
        ? ` | runs=${prj.usage.runsInWindow} (${prj.usage.totalBillableTokens}tok${prj.usage.models.length > 0 ? ` [${prj.usage.models.join(',')}]` : ''})`
        : ''
    lines.push(
      `      deliv=${prj.deliverables.countInWindow}${prj.deliverables.latestVersionLabel ? ` (${prj.deliverables.latestVersionLabel})` : ''} files=${prj.deliverables.latestFiles.length} | method=[${methFlags.join(',') || 'none'}] personas=${m.boundPersonaCount} verify=${m.officeVerifyCountInWindow}${usageTag}`,
    )
    if (prj.externalActivity) {
      const ex = prj.externalActivity
      const hasAnyExt =
        ex.batchesInWindow > 0 ||
        ex.meshDeliveriesInWindow > 0 ||
        ex.ownerSpaceFilesInWindow > 0 ||
        ex.ownerUnpinnedBatchesInWindow > 0 ||
        ex.ownerUnpinnedMeshDeliveriesInWindow > 0
      if (hasAnyExt) {
        const errTag = ex.latestMeshErrorCode ? ` err=${ex.latestMeshErrorCode}` : ''
        lines.push(
          `      external: batches=${ex.batchesInWindow}(${ex.itemsInWindow}items,fail=${ex.failedBatches}) mesh=${ex.meshAckedCount}ack/${ex.meshDeliveredCount}deliv/${ex.meshFailedCount}fail${errTag} | ownerSpaceFiles=${ex.ownerSpaceFilesInWindow} unpinned=${ex.ownerUnpinnedBatchesInWindow}b/${ex.ownerUnpinnedItemsInWindow}i`,
        )
      }
    }
    if (prj.feedbackAndFriction.ratings.length > 0 || prj.feedbackAndFriction.openSignals.length > 0) {
      const ratingSummary = prj.feedbackAndFriction.ratings
        .map((r) => `${r.rating}★(${r.category})${r.isLowRating ? '!' : ''}`)
        .join(', ')
      lines.push(
        `      feedback: ratings=[${ratingSummary || '-'}] openSignals=${prj.feedbackAndFriction.openSignals.length}`,
      )
    }
    for (const t of prj.customerTurns) {
      const att = t.hasAttachment ? ' [att]' : ''
      lines.push(`      #${t.seq} ${t.createdAt} ${t.preview.slice(0, 140)}${att}`)
    }
  }
  return lines.join('\n')
}

export async function executeOperatorCli(
  command: Exclude<ParsedOperatorCliCommand, { mode: 'op-mcp' }> | ParsedOperatorDigestCommand,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<{
  output: string
  data:
    | OperatorUserPulseResponse
    | OperatorFleetLiveResponse
    | OperatorAuditListResponse
    | OperatorUsersListResponse
    | OperatorProjectsListResponse
    | OperatorGrantCreditsResponse
    | OperatorPatchUserOverridesResponse
    | OperatorPatchProjectControlResponse
    | OperatorActivityDigestResponse
}> {
  const client = new OperatorControlPlaneClient({
    baseUrl: command.connection.baseUrl,
    operatorToken: command.connection.operatorToken,
    actor: command.connection.actor,
    fetchImpl: options.fetchImpl,
  })

  switch (command.mode) {
    case 'op-pulse': {
      const data = await client.getUserPulse(command.subject, command.query)
      return { output: command.json ? JSON.stringify(data, null, 2) : formatPulseSummary(data), data }
    }
    case 'op-fleet': {
      const data = await client.getFleetLive(command.query)
      return { output: command.json ? JSON.stringify(data, null, 2) : formatFleetSummary(data), data }
    }
    case 'op-digest': {
      const data = await client.getActivityDigest(command.query)
      return {
        output: command.json ? JSON.stringify(data, null, 2) : formatActivityDigestSummary(data),
        data,
      }
    }
    case 'op-audit': {
      const data = await client.listAuditLogs(command.query)
      return { output: command.json ? JSON.stringify(data, null, 2) : formatAuditSummary(data), data }
    }
    case 'op-users': {
      const data = await client.listUsers(command.query)
      return {
        output: command.json ? JSON.stringify(data, null, 2) : formatUsersListSummary(data),
        data,
      }
    }
    case 'op-projects': {
      const data = await client.listProjects(command.query)
      return {
        output: command.json ? JSON.stringify(data, null, 2) : formatProjectsListSummary(data),
        data,
      }
    }
    case 'op-grant': {
      const data = await client.grantOrAdjustCredits(command.subject, command.body)
      const output = command.json
        ? JSON.stringify(data, null, 2)
        : `[op-grant] ok=${data.ok} deduplicated=${data.deduplicated} subject=${data.subject} ${data.direction}=${data.amountCredits}cr balance=${data.balanceBeforeCredits}->${data.balanceAfterReconcileCredits}cr audit=${data.auditEntry.id} (#${data.auditEntry.seq})`
      return { output, data }
    }
    case 'op-override': {
      const data = await client.patchUserOverrides(command.subject, command.body)
      const eff = data.overrides.effective
      const output = command.json
        ? JSON.stringify(data, null, 2)
        : `[op-override] ok=${data.ok} deduplicated=${data.deduplicated} subject=${data.subject} maxActive=${eff.maxActiveProjects} capExempt=${eff.dailyTokenCapExempt} release=${eff.deliveryReleaseModeDefault} laneSrc=${eff.laneQuotaSource} audit=${data.auditEntry.id} (#${data.auditEntry.seq})`
      return { output, data }
    }
    case 'op-control': {
      const data = await client.controlProject(command.projectId, command.body)
      const p = data.project
      const output = command.json
        ? JSON.stringify(data, null, 2)
        : `[op-control] ok=${data.ok} deduplicated=${data.deduplicated} project=${p.id} status=${p.status} archived=${p.archived} release=${p.deliveryReleaseMode} releasedLease=${data.releasedStaleLease} workerLeases=${data.releasedWorkerLeasesCount} audit=${data.auditEntry.id} (#${data.auditEntry.seq})`
      return { output, data }
    }
  }
}

export async function runOperatorCliEntrypoint(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<{ output: string }> {
  const normalized = argv[0] === 'operator' ? argv.slice(1) : argv
  const cmd = normalized[0]
  const rest = normalized.slice(1)
  if (isOperatorDigestSubcommand(cmd)) {
    const parsed = parseOperatorCliArgs(cmd, rest, env)
    return executeOperatorCli(parsed, options)
  }
  if (isOperatorCliSubcommand(cmd) && cmd !== 'op-mcp') {
    const parsed = parseOperatorCliArgs(cmd, rest, env)
    if (parsed.mode === 'op-mcp') {
      throw new Error('Use agentrouter-bridge op-mcp to start the Operator MCP server.')
    }
    return executeOperatorCli(parsed, options)
  }
  throw new Error(
    `Unknown operator subcommand "${cmd ?? ''}". Expected digest | op-digest | ${OPERATOR_CLI_SUBCOMMANDS.join(' | ')}`,
  )
}

const isDirectEntrypoint =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))

if (isDirectEntrypoint) {
  runOperatorCliEntrypoint(process.argv.slice(2))
    .then((res) => {
      process.stdout.write(`${res.output}\n`)
    })
    .catch((err) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
      process.exitCode = 1
    })
}
