// Unconditional protected-branch & force-push command scanner for `container_ssh_workspace` `exec`.
// Runs BEFORE `SshWorkspace.exec` so even `trusted_operator` cannot push/force-push to protected branches.
import {
  DevopsSafetyError,
  isProtectedBranchName,
  normalizeProtectedBranches,
} from './safety.ts'

function extractEmbeddedCommandSubstitutions(raw: string): string[] {
  const out: string[] = []
  // 1. Extract $(...) with balanced parenthesis tracking
  for (let i = 0; i < raw.length - 1; i += 1) {
    if (raw[i] === '$' && raw[i + 1] === '(') {
      let depth = 1
      let j = i + 2
      let quote: "'" | '"' | null = null
      while (j < raw.length && depth > 0) {
        const ch = raw[j]!
        if (quote) {
          if (ch === quote) quote = null
          else if (ch === '\\' && quote === '"' && j + 1 < raw.length) j += 1
        } else if (ch === "'" || ch === '"') {
          quote = ch
        } else if (ch === '(') {
          depth += 1
        } else if (ch === ')') {
          depth -= 1
        }
        j += 1
      }
      const inner = raw.slice(i + 2, depth === 0 ? j - 1 : j).trim()
      if (inner) {
        out.push(inner)
        out.push(...extractEmbeddedCommandSubstitutions(inner))
      }
    }
  }
  // 2. Extract backtick `...` substitutions
  let tickStart = -1
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] === '\\') {
      i += 1
      continue
    }
    if (raw[i] === '`') {
      if (tickStart < 0) tickStart = i + 1
      else {
        const inner = raw.slice(tickStart, i).trim()
        if (inner) out.push(inner)
        tickStart = -1
      }
    }
  }
  return out
}

function splitShellSegments(raw: string): string[] {
  const direct = raw
    .split(/(?:&&|\|\||;|\||\r?\n)/g)
    .map((s) => s.trim().replace(/^\(+/, '').replace(/\)+$/, '').trim())
    .filter(Boolean)
  const embedded = extractEmbeddedCommandSubstitutions(raw).flatMap((sub) =>
    sub
      .split(/(?:&&|\|\||;|\||\r?\n)/g)
      .map((s) => s.trim().replace(/^\(+/, '').replace(/\)+$/, '').trim())
      .filter(Boolean),
  )
  return [...direct, ...embedded]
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

const ENV_VALUE_FLAGS = new Set(['-u', '--unset', '-C', '--chdir', '-S', '--split-string'])
const SUDO_VALUE_FLAGS = new Set(['-u', '-g', '-C', '-p', '-r', '-t', '-U', '-h', '--user', '--group'])
const GIT_GLOBAL_VALUE_FLAGS = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--exec-path',
  '--config-env',
])

function skipWrapperPrefix(tokens: readonly string[]): number {
  let idx = 0
  while (idx < tokens.length) {
    const t = tokens[idx]!
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
      idx += 1
      continue
    }
    const base = t.split('/').pop()?.toLowerCase() ?? ''
    if (base === 'env') {
      idx += 1
      while (idx < tokens.length) {
        const a = tokens[idx]!
        if (a === '--') { idx += 1; break }
        if (ENV_VALUE_FLAGS.has(a)) { idx += 2; continue }
        if (a.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(a)) { idx += 1; continue }
        break
      }
      continue
    }
    if (base === 'sudo') {
      idx += 1
      while (idx < tokens.length) {
        const a = tokens[idx]!
        if (a === '--') { idx += 1; break }
        if (SUDO_VALUE_FLAGS.has(a)) { idx += 2; continue }
        if (a.startsWith('-')) { idx += 1; continue }
        break
      }
      continue
    }
    if (base === 'command' || base === 'nohup' || base === 'time') {
      idx += 1
      while (idx < tokens.length && tokens[idx]!.startsWith('-')) {
        const a = tokens[idx]!
        idx += 1
        if (a === '--') break
      }
      continue
    }
    if (base === 'nice') {
      idx += 1
      while (idx < tokens.length && tokens[idx]!.startsWith('-')) {
        const a = tokens[idx]!
        if (a === '-n' || a === '--adjustment') idx += 2
        else idx += 1
      }
      continue
    }
    if (base === 'timeout') {
      idx += 1
      while (idx < tokens.length && tokens[idx]!.startsWith('-')) {
        const a = tokens[idx]!
        if (a === '-s' || a === '--signal' || a === '-k' || a === '--kill-after') idx += 2
        else idx += 1
      }
      // Consume duration positional
      if (idx < tokens.length && /^\d+(?:\.\d+)?[smhd]?$/i.test(tokens[idx]!)) idx += 1
      continue
    }
    break
  }
  return idx
}

function checkGitPushTokens(tokens: readonly string[], protectedSet: ReadonlySet<string>): void {
  const idx = skipWrapperPrefix(tokens)
  if (idx >= tokens.length) return
  const bin = (tokens[idx] ?? '').split('/').pop()?.toLowerCase()
  if ((bin === 'sh' || bin === 'bash' || bin === 'zsh' || bin === 'dash') && idx + 2 < tokens.length && /^-[a-z]*c$/i.test(tokens[idx + 1]!)) {
    for (const seg of splitShellSegments(tokens[idx + 2]!)) {
      checkGitPushTokens(tokenizeCommandSegment(seg), protectedSet)
    }
    return
  }
  if (bin !== 'git') return

  let i = idx + 1
  while (i < tokens.length) {
    const tok = tokens[i]!
    if (!tok.startsWith('-')) break
    if (GIT_GLOBAL_VALUE_FLAGS.has(tok)) i += 2
    else i += 1
  }
  if (tokens[i] !== 'push') return

  const pushArgs = tokens.slice(i + 1)
  let hasForce = false
  let hasDelete = false
  let hasExplicitRepo = false
  const positionals: string[] = []
  for (let j = 0; j < pushArgs.length; j += 1) {
    const arg = pushArgs[j]!
    if (arg === '--all' || arg === '--mirror') {
      throw new DevopsSafetyError(
        'protected_branch_blocked',
        `Blocked \`git push ${arg}\` because it can overwrite or push protected branches (${[...protectedSet].join(', ')}).`,
      )
    }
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
    if (arg === '--repo') {
      hasExplicitRepo = true
      j += 1
      continue
    }
    if (arg.startsWith('--repo=')) {
      hasExplicitRepo = true
      continue
    }
    if (arg === '-o' || arg === '--push-option' || arg === '--receive-pack' || arg === '--exec') {
      j += 1
      continue
    }
    if (arg === '--') {
      positionals.push(...pushArgs.slice(j + 1))
      break
    }
    if (arg.startsWith('-')) continue
    positionals.push(arg)
  }

  // When `--repo` is set, EVERY positional is a refspec; otherwise positionals[0] is the remote.
  const refspecs = hasExplicitRepo
    ? positionals
    : positionals.length >= 2
      ? positionals.slice(1)
      : []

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
  if (refspecs.length === 0) {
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
    for (const arg of input.argv) {
      for (const sub of extractEmbeddedCommandSubstitutions(arg)) {
        for (const seg of splitShellSegments(sub)) {
          checkGitPushTokens(tokenizeCommandSegment(seg), protectedSet)
        }
      }
    }
  }
  if (input.command) {
    for (const seg of splitShellSegments(input.command)) {
      checkGitPushTokens(tokenizeCommandSegment(seg), protectedSet)
    }
  }
}
