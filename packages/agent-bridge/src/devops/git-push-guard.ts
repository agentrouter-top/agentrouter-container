// Unconditional protected-branch & force-push command scanner for `container_ssh_workspace` `exec`.
// Runs BEFORE `SshWorkspace.exec` so even `trusted_operator` cannot push/force-push to protected branches.
import {
  DevopsSafetyError,
  isProtectedBranchName,
  normalizeProtectedBranches,
} from './safety.ts'

function splitShellSegments(raw: string): string[] {
  return raw
    .split(/(?:&&|\|\||;|\||\r?\n)/g)
    .map((s) => s.trim())
    .filter(Boolean)
}

function tokenizeCommandSegment(segment: string): string[] {
  const tokens: string[] = []
  let cur = ''
  let quote: "'" | '"' | null = null
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!
    if (quote) {
      if (ch === quote) quote = null
      else if (ch === '\\' && quote === '"' && i + 1 < segment.length) {
        i += 1
        cur += segment[i]!
      } else cur += ch
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur)
        cur = ''
      }
      continue
    }
    cur += ch
  }
  if (cur) tokens.push(cur)
  return tokens
}

function checkGitPushTokens(tokens: readonly string[], protectedSet: ReadonlySet<string>): void {
  let idx = 0
  while (idx < tokens.length) {
    const t = tokens[idx]!
    if (t === 'env' || t === 'sudo' || /^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
      idx += 1
      continue
    }
    if (
      (t === 'sh' || t === 'bash' || t === '/bin/sh' || t === '/bin/bash') &&
      idx + 2 < tokens.length &&
      /^-[a-z]*c$/i.test(tokens[idx + 1]!)
    ) {
      for (const seg of splitShellSegments(tokens[idx + 2]!)) {
        checkGitPushTokens(tokenizeCommandSegment(seg), protectedSet)
      }
      return
    }
    break
  }
  const bin = (tokens[idx] ?? '').split('/').pop()?.toLowerCase()
  if (bin !== 'git') return

  let i = idx + 1
  while (i < tokens.length) {
    const tok = tokens[i]!
    if (!tok.startsWith('-')) break
    if (tok === '-C' || tok === '-c' || tok === '--git-dir' || tok === '--work-tree') i += 2
    else i += 1
  }
  if (tokens[i] !== 'push') return

  const pushArgs = tokens.slice(i + 1)
  let hasForce = false
  let hasDelete = false
  const positionals: string[] = []
  for (let j = 0; j < pushArgs.length; j += 1) {
    const arg = pushArgs[j]!
    if (
      arg === '-f' ||
      arg === '--force' ||
      arg === '--force-with-lease' ||
      arg.startsWith('--force-with-lease=') ||
      arg === '--force-if-includes' ||
      /^-[a-zA-Z]*f[a-zA-Z]*$/.test(arg)
    ) {
      hasForce = true
      continue
    }
    if (arg === '-d' || arg === '--delete') {
      hasDelete = true
      continue
    }
    if (arg === '--repo' || arg === '-o' || arg === '--push-option' || arg === '--receive-pack') {
      j += 1
      continue
    }
    if (arg.startsWith('-')) continue
    positionals.push(arg)
  }

  const refspecs = positionals.length >= 2 ? positionals.slice(1) : positionals
  for (const ref of refspecs) {
    const isPlusForce = ref.startsWith('+')
    const cleaned = isPlusForce ? ref.slice(1) : ref
    if (isPlusForce) hasForce = true
    if (cleaned.startsWith(':')) {
      const deletedTarget = cleaned.slice(1)
      if (isProtectedBranchName(deletedTarget, protectedSet)) {
        throw new DevopsSafetyError(
          'protected_branch_blocked',
          `Blocked deleting protected remote branch "${deletedTarget}" via git push.`,
        )
      }
    }
    if (isProtectedBranchName(cleaned, protectedSet)) {
      throw new DevopsSafetyError(
        hasForce ? 'force_push_blocked' : 'protected_branch_blocked',
        `Blocked ${hasForce ? 'force ' : ''}push to protected branch "${cleaned}" (${[...protectedSet].join(', ')}).`,
      )
    }
  }
  if (hasForce) {
    throw new DevopsSafetyError(
      'force_push_blocked',
      'Force pushes (`--force` / `-f` / `--force-with-lease` / `+refspec`) are blocked by DevOps branch-protection policy.',
    )
  }
  if (positionals.length <= 1) {
    throw new DevopsSafetyError(
      'protected_branch_blocked',
      'Ambiguous bare `git push` without an explicit non-protected branch refspec is blocked; specify the feature branch explicitly or use `container_git_workspace` action="push_branch".',
    )
  }
  if (hasDelete && refspecs.some((r) => isProtectedBranchName(r, protectedSet))) {
    throw new DevopsSafetyError(
      'protected_branch_blocked',
      'Blocked deleting a protected branch via `git push --delete`.',
    )
  }
}

export function assertSshCommandNotProtectedGitPush(
  input: { command?: string; argv?: readonly string[] },
  protectedBranches?: readonly string[] | ReadonlySet<string>,
): void {
  const protectedSet =
    protectedBranches instanceof Set
      ? protectedBranches
      : normalizeProtectedBranches(protectedBranches ? [...protectedBranches] : undefined)
  if (input.argv && input.argv.length > 0) {
    checkGitPushTokens(input.argv, protectedSet)
  }
  if (input.command) {
    for (const seg of splitShellSegments(input.command)) {
      checkGitPushTokens(tokenizeCommandSegment(seg), protectedSet)
    }
  }
}
