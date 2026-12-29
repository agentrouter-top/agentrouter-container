// Deterministic 2-tier safety policy (`read_only` vs `approval_required` + hard-deny critical ops)
// with pluggable approval verification seam for Phase 2 approval-card integration.
import {
  SshPolicyDeniedError,
  type SshActionApproval,
  type SshActionClassification,
  type SshApprovalVerifier,
  type SshPolicyMode,
  type SshWorkspaceTarget,
} from './types.ts'

const SHELL_CHAIN_OR_SUBST_RE = /[;|&<>`\r\n\0]|\$\(/
const HARD_DENY_PATTERNS: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  {
    pattern: /(?:^|[\s;|&])rm\s+(?:-[a-zA-Z]*[rf][a-zA-Z]*\s+|--recursive\s+|--force\s+)*\/(?:\*|\s|$)/,
    reason: 'Destructive root filesystem deletion (`rm -rf /`) is hard-blocked',
  },
  {
    pattern: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
    reason: 'Shell fork bomb pattern is hard-blocked',
  },
  {
    pattern: /(?:^|[\s;|&])(?:mkfs(?:\.[a-z0-9]+)?|wipefs)\b/,
    reason: 'Raw block-device formatting (`mkfs`/`wipefs`) is hard-blocked',
  },
  {
    pattern: /(?:^|[\s;|&])dd\b[^\n]*\bof=\/dev\/(?:sd|vd|nvme|xvd|hd|disk)/,
    reason: 'Raw block-device overwrite (`dd of=/dev/...`) is hard-blocked',
  },
]

const SIMPLE_READONLY_BINARIES = new Set([
  'uptime',
  'uname',
  'hostname',
  'whoami',
  'id',
  'date',
  'df',
  'free',
  'lsblk',
  'nproc',
  'lscpu',
  'ps',
  'stat',
  'wc',
  'head',
  'cat',
  'ls',
  'pwd',
  'which',
  'rg',
  'grep',
])

const SYSTEMCTL_READONLY_SUBCOMMANDS = new Set([
  'status',
  'is-active',
  'is-enabled',
  'is-failed',
  'show',
  'list-units',
  'list-unit-files',
  'list-timers',
])

const DOCKER_READONLY_SUBCOMMANDS = new Set([
  'ps',
  'inspect',
  'logs',
  'images',
  'info',
  'version',
])

const DOCKER_COMPOSE_READONLY_SUBCOMMANDS = new Set(['ps', 'logs', 'config', 'images', 'version'])

const GIT_READONLY_SUBCOMMANDS = new Set([
  'status',
  'log',
  'diff',
  'branch',
  'rev-parse',
  'show',
  'remote',
  'tag',
  'describe',
])

function tokenizeSimpleArgv(rawCommand: string): string[] | null {
  const trimmed = rawCommand.trim()
  if (!trimmed || SHELL_CHAIN_OR_SUBST_RE.test(trimmed)) return null
  const tokens: string[] = []
  let current = ''
  let quote: "'" | '"' | null = null
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!
    if (quote) {
      if (ch === quote) {
        quote = null
      } else if (ch === '\\' && quote === '"' && i + 1 < trimmed.length) {
        i += 1
        current += trimmed[i]!
      } else {
        current += ch
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current)
        current = ''
      }
      continue
    }
    if (ch === '\\') return null
    current += ch
  }
  if (quote !== null) return null
  if (current.length > 0) tokens.push(current)
  return tokens.length > 0 ? tokens : null
}

function isReadOnlyArgv(tokens: readonly string[]): { allowed: boolean; reason: string } {
  if (tokens.length === 0) return { allowed: false, reason: 'Empty command' }
  const cmd = tokens[0]!
  const args = tokens.slice(1)

  if (cmd === 'tail') {
    const follows = args.some((a) => a === '-f' || a === '-F' || a === '--follow' || /^-[a-zA-Z]*[fF]/.test(a))
    if (follows) return { allowed: false, reason: 'Unbounded streaming `tail -f` requires approval' }
    return { allowed: true, reason: 'Read-only bounded `tail` inspection' }
  }

  if (cmd === 'ss') {
    const kills = args.some((a) => a === '-K' || a === '--kill' || /^-[a-zA-Z]*K/.test(a))
    if (kills) return { allowed: false, reason: '`ss -K` closes sockets and requires approval' }
    return { allowed: true, reason: 'Read-only socket inspection (`ss`)' }
  }

  if (SIMPLE_READONLY_BINARIES.has(cmd)) {
    return { allowed: true, reason: `Allowlisted read-only inspection binary (\`${cmd}\`)` }
  }

  if (cmd === 'systemctl') {
    const sub = args.find((a) => !a.startsWith('-'))
    if (sub && SYSTEMCTL_READONLY_SUBCOMMANDS.has(sub)) {
      return { allowed: true, reason: `Read-only \`systemctl ${sub}\` inspection` }
    }
    return { allowed: false, reason: `Mutating or unrecognized \`systemctl\` subcommand (${sub ?? 'none'})` }
  }

  if (cmd === 'journalctl') {
    const follows = args.some((a) => a === '-f' || a === '--follow' || /^-[a-zA-Z]*f/.test(a))
    if (follows) return { allowed: false, reason: 'Streaming `journalctl -f` requires approval' }
    return { allowed: true, reason: 'Read-only bounded `journalctl` log inspection' }
  }

  if (cmd === 'nginx') {
    const safeFlags = new Set(['-t', '-T', '-v', '-V', '-c', '-p', '-q'])
    let hasSafeAction = false
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!
      if (a === '-s') return { allowed: false, reason: '`nginx -s` signal/reload requires approval' }
      if (a === '-t' || a === '-T' || a === '-v' || a === '-V') hasSafeAction = true
      if (a === '-c' || a === '-p') {
        i += 1
        continue
      }
      if (!safeFlags.has(a)) {
        return { allowed: false, reason: `Unrecognized nginx flag (${a}) requires approval` }
      }
    }
    return hasSafeAction
      ? { allowed: true, reason: 'Read-only `nginx` config/version check' }
      : { allowed: false, reason: 'Starting `nginx` daemon requires approval' }
  }

  if (cmd === 'caddy') {
    const sub = args[0]
    if (sub === 'version' || sub === 'validate') {
      return { allowed: true, reason: `Read-only \`caddy ${sub}\` check` }
    }
    return { allowed: false, reason: `\`caddy ${sub ?? ''}\` requires approval` }
  }

  if (cmd === 'certbot') {
    if (args[0] === 'certificates') {
      return { allowed: true, reason: 'Read-only `certbot certificates` check' }
    }
    return { allowed: false, reason: 'Mutating `certbot` operation requires approval' }
  }

  if (cmd === 'docker') {
    const sub = args[0]
    if (!sub) return { allowed: false, reason: 'Empty docker command' }
    if (sub === 'compose') {
      const cSub = args.slice(1).find((a) => !a.startsWith('-'))
      if (cSub && DOCKER_COMPOSE_READONLY_SUBCOMMANDS.has(cSub)) {
        const follows = args.includes('-f') || args.includes('--follow')
        if (cSub === 'logs' && follows) {
          return { allowed: false, reason: 'Streaming `docker compose logs -f` requires approval' }
        }
        return { allowed: true, reason: `Read-only \`docker compose ${cSub}\` inspection` }
      }
      return { allowed: false, reason: `Mutating \`docker compose ${cSub ?? ''}\` requires approval` }
    }
    if (sub === 'stats') {
      return args.includes('--no-stream')
        ? { allowed: true, reason: 'Read-only one-shot `docker stats --no-stream`' }
        : { allowed: false, reason: 'Streaming `docker stats` requires approval' }
    }
    if (DOCKER_READONLY_SUBCOMMANDS.has(sub)) {
      if (sub === 'logs' && (args.includes('-f') || args.includes('--follow'))) {
        return { allowed: false, reason: 'Streaming `docker logs -f` requires approval' }
      }
      return { allowed: true, reason: `Read-only \`docker ${sub}\` inspection` }
    }
    return { allowed: false, reason: `Mutating \`docker ${sub}\` operation requires approval` }
  }

  if (cmd === 'git') {
    if (args.some((a) => a === '-c' || a.startsWith('-c=') || a === '--exec-path' || a.startsWith('--upload-pack'))) {
      return { allowed: false, reason: 'Git config/exec override flags require approval' }
    }
    let idx = 0
    while (idx < args.length && (args[idx] === '-C' || args[idx] === '--no-pager')) {
      idx += args[idx] === '-C' ? 2 : 1
    }
    const sub = args[idx]
    if (!sub || !GIT_READONLY_SUBCOMMANDS.has(sub)) {
      return { allowed: false, reason: `Mutating or non-read-only \`git ${sub ?? ''}\` requires approval` }
    }
    if (sub === 'branch' && args.slice(idx + 1).some((a) => a === '-d' || a === '-D' || a === '-m' || a === '-M' || !a.startsWith('-'))) {
      return { allowed: false, reason: 'Mutating `git branch` operation requires approval' }
    }
    if (sub === 'remote' && args.slice(idx + 1).some((a) => !a.startsWith('-') && a !== 'show')) {
      return { allowed: false, reason: 'Mutating `git remote` operation requires approval' }
    }
    if (sub === 'tag' && args.slice(idx + 1).some((a) => a === '-d' || a === '-a' || !a.startsWith('-'))) {
      return { allowed: false, reason: 'Mutating `git tag` operation requires approval' }
    }
    return { allowed: true, reason: `Read-only \`git ${sub}\` inspection` }
  }

  if ((cmd === 'node' || cmd === 'npm' || cmd === 'python3') && args.length === 1 && (args[0] === '-v' || args[0] === '--version')) {
    return { allowed: true, reason: `Read-only version probe (\`${cmd} ${args[0]}\`)` }
  }

  return { allowed: false, reason: `Command \`${cmd}\` is not in the read-only inspection allowlist` }
}

export function classifyShellCommand(
  input: { command?: string; argv?: readonly string[] },
): SshActionClassification {
  const display = input.argv ? input.argv.join(' ') : (input.command ?? '').trim()
  const preview = display.length > 140 ? `${display.slice(0, 139)}…` : display

  for (const rule of HARD_DENY_PATTERNS) {
    if (rule.pattern.test(display)) {
      return {
        action: 'ssh_exec',
        tier: 'denied',
        riskLevel: 'critical',
        reason: rule.reason,
        previewSummary: preview,
      }
    }
  }

  const tokens = input.argv ? [...input.argv] : tokenizeSimpleArgv(display)
  if (tokens) {
    const check = isReadOnlyArgv(tokens)
    if (check.allowed) {
      return {
        action: 'ssh_exec',
        tier: 'read_only',
        riskLevel: 'low',
        reason: check.reason,
        previewSummary: preview,
      }
    }
    return {
      action: 'ssh_exec',
      tier: 'approval_required',
      riskLevel: 'high',
      reason: check.reason,
      previewSummary: preview,
    }
  }

  return {
    action: 'ssh_exec',
    tier: 'approval_required',
    riskLevel: 'high',
    reason: 'Shell metacharacters, piping, chaining, or complex syntax require explicit approval',
    previewSummary: preview,
  }
}

export function classifySshWorkspaceAction(
  action: SshActionClassification['action'],
  context: {
    path?: string
    dryRun?: boolean
    command?: string
    argv?: readonly string[]
  } = {},
): SshActionClassification {
  if (action === 'ssh_read_file' || action === 'ssh_list_dir' || action === 'ssh_search') {
    return {
      action,
      tier: 'read_only',
      riskLevel: 'low',
      reason: `Non-mutating workspace inspection (\`${action}\`)`,
      previewSummary: `${action}${context.path ? ` ${context.path}` : ''}`,
    }
  }

  if (action === 'ssh_edit_file' || action === 'ssh_write_file') {
    if (context.dryRun) {
      return {
        action,
        tier: 'read_only',
        riskLevel: 'low',
        reason: `Dry-run preview of \`${action}\` performs zero remote writes`,
        previewSummary: `${action} (dryRun) ${context.path ?? ''}`.trim(),
      }
    }
    return {
      action,
      tier: 'approval_required',
      riskLevel: 'medium',
      reason: `Remote file mutation (\`${action}\`) requires explicit approval`,
      previewSummary: `${action} ${context.path ?? ''}`.trim(),
    }
  }

  return classifyShellCommand({ command: context.command, argv: context.argv })
}

export async function assertSshActionAllowed(params: {
  policyMode: SshPolicyMode
  classification: SshActionClassification
  target: SshWorkspaceTarget
  approval?: SshActionApproval
  approvalVerifier?: SshApprovalVerifier
}): Promise<void> {
  const { policyMode, classification, target, approval, approvalVerifier } = params

  if (classification.tier === 'denied') {
    throw new SshPolicyDeniedError(
      'policy_denied',
      `Blocked by ssh-workspace safety policy: ${classification.reason}`,
      classification,
    )
  }

  if (classification.tier === 'read_only') {
    return
  }

  if (policyMode === 'read_only') {
    throw new SshPolicyDeniedError(
      'policy_read_only',
      `Workspace is in read_only mode; mutating action denied: ${classification.reason}`,
      classification,
    )
  }

  if (policyMode === 'trusted_operator') {
    return
  }

  const token = approval?.token?.trim() ?? ''
  if (!token) {
    throw new SshPolicyDeniedError(
      'approval_required',
      `Approval required before running ${classification.action}: ${classification.reason}`,
      classification,
    )
  }

  if (!approvalVerifier) {
    throw new SshPolicyDeniedError(
      'approval_rejected',
      'Approval token provided, but no approvalVerifier is configured on this workspace (fail-closed)',
      classification,
    )
  }

  const verdict = await approvalVerifier({
    target: {
      id: target.id,
      host: target.host,
      port: target.port ?? 22,
      username: target.username,
      workspaceRoot: target.workspaceRoot,
    },
    classification,
    approval: { ...approval!, token },
  })
  if (!verdict?.approved) {
    throw new SshPolicyDeniedError(
      'approval_rejected',
      `Approval rejected for ${classification.action}: ${verdict?.reason ?? 'invalid approval token'}`,
      classification,
    )
  }
}
