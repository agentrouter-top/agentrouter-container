// Deterministic 2-tier safety policy (`read_only` vs `approval_required` + hard-deny critical ops)
// with pluggable approval verification seam for Phase 2 approval-card integration.
import { isReadOnlyArgv } from './policy-readonly-checkers.ts'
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
    pattern:
      /(?:^|[\s;|&])rm\s+(?:(?:-[a-zA-Z]*[rf][a-zA-Z]*|--recursive|--force|--no-preserve-root)\s+)*\/(?:\*|\s|$)/,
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

function tokenizeSimpleArgv(rawCommand: string): string[] | null {
  const trimmed = rawCommand.trim()
  if (!trimmed || SHELL_CHAIN_OR_SUBST_RE.test(trimmed)) return null
  const tokens: string[] = []
  let current = ''
  let quote: "'" | '"' | null = null
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!
    if (quote) {
      if (ch === quote) quote = null
      else if (ch === '\\' && quote === '"' && i + 1 < trimmed.length) {
        i += 1
        current += trimmed[i]!
      } else current += ch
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

export function classifyShellCommand(input: { command?: string; argv?: readonly string[] }): SshActionClassification {
  const display = input.argv ? input.argv.join(' ') : (input.command ?? '').trim()
  const preview = display.length > 140 ? `${display.slice(0, 139)}…` : display
  for (const rule of HARD_DENY_PATTERNS) {
    if (rule.pattern.test(display)) {
      return { action: 'ssh_exec', tier: 'denied', riskLevel: 'critical', reason: rule.reason, previewSummary: preview }
    }
  }
  const tokens = input.argv ? [...input.argv] : tokenizeSimpleArgv(display)
  if (tokens) {
    const check = isReadOnlyArgv(tokens)
    return {
      action: 'ssh_exec',
      tier: check.allowed ? 'read_only' : 'approval_required',
      riskLevel: check.allowed ? 'low' : 'high',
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
  context: { path?: string; dryRun?: boolean; command?: string; argv?: readonly string[] } = {},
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
    return context.dryRun
      ? {
          action,
          tier: 'read_only',
          riskLevel: 'low',
          reason: `Dry-run preview of \`${action}\` performs zero remote writes`,
          previewSummary: `${action} (dryRun) ${context.path ?? ''}`.trim(),
        }
      : {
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
    throw new SshPolicyDeniedError('policy_denied', `Blocked by ssh-workspace safety policy: ${classification.reason}`, classification)
  }
  if (classification.tier === 'read_only') return
  if (policyMode === 'read_only') {
    throw new SshPolicyDeniedError('policy_read_only', `Workspace is in read_only mode; mutating action denied: ${classification.reason}`, classification)
  }
  if (policyMode === 'trusted_operator') return

  const token = approval?.token?.trim() ?? ''
  if (!token) {
    throw new SshPolicyDeniedError('approval_required', `Approval required before running ${classification.action}: ${classification.reason}`, classification)
  }
  if (!approvalVerifier) {
    throw new SshPolicyDeniedError('approval_rejected', 'Approval token provided, but no approvalVerifier is configured on this workspace (fail-closed)', classification)
  }
  const verdict = await approvalVerifier({
    target: { id: target.id, host: target.host, port: target.port ?? 22, username: target.username, workspaceRoot: target.workspaceRoot },
    classification,
    approval: { ...approval!, token },
  })
  if (!verdict?.approved) {
    throw new SshPolicyDeniedError('approval_rejected', `Approval rejected for ${classification.action}: ${verdict?.reason ?? 'invalid approval token'}`, classification)
  }
}
