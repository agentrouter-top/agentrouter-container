// Bounded remote search (`rg` with `grep` fallback, strictly POSIX-quoted) and policy-gated `ssh_exec`.
import {
  buildSafeEnvPrefix,
  posixShellQuote,
  resolveRemoteWorkspacePath,
} from './host-key-and-safety.ts'
import { assertSshActionAllowed, classifySshWorkspaceAction } from './policy.ts'
import type { SshWorkspaceContext } from './workspace-read-ops.ts'
import {
  SshWorkspaceError,
  type SshActionApproval,
  type SshExecResult,
} from './types.ts'

const DEFAULT_SEARCH_MAX_MATCHES = 100
const HARD_SEARCH_MAX_MATCHES = 500
const DEFAULT_EXEC_TIMEOUT_MS = 30_000
const HARD_EXEC_TIMEOUT_MS = 300_000
const DEFAULT_EXEC_MAX_OUTPUT_BYTES = 64 * 1024
const HARD_EXEC_MAX_OUTPUT_BYTES = 512 * 1024

export interface SshSearchInput {
  query: string
  path?: string
  glob?: string
  regex?: boolean
  caseSensitive?: boolean
  maxMatches?: number
  maxFileBytes?: number
}

export interface SshSearchMatch {
  file: string
  line: number
  column?: number
  text: string
}

export interface SshSearchResult {
  query: string
  searchRoot: string
  engine: 'rg' | 'grep'
  matches: SshSearchMatch[]
  truncated: boolean
}

export interface SshWorkspaceExecInput {
  command?: string
  argv?: readonly string[]
  cwd?: string
  env?: Record<string, string>
  timeoutMs?: number
  maxOutputBytes?: number
  signal?: AbortSignal
  approval?: SshActionApproval
}

function parseSearchOutput(
  stdout: string,
  workspaceRoot: string,
  maxMatches: number,
  hasColumn: boolean,
): { matches: SshSearchMatch[]; truncated: boolean } {
  const matches: SshSearchMatch[] = []
  let truncated = false
  const rootPrefix = workspaceRoot === '/' ? '/' : `${workspaceRoot}/`

  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine) continue
    if (matches.length >= maxMatches) {
      truncated = true
      break
    }
    const m = hasColumn
      ? rawLine.match(/^([^:]+):(\d+):(\d+):(.*)$/)
      : rawLine.match(/^([^:]+):(\d+):(.*)$/)
    if (!m) continue
    const rawFile = m[1]!
    const lineNum = Number(m[2])
    const colNum = hasColumn ? Number(m[3]) : undefined
    const text = hasColumn ? m[4]! : m[3]!
    const relFile = rawFile.startsWith(rootPrefix)
      ? rawFile.slice(rootPrefix.length)
      : rawFile.replace(/^\.\//, '')
    matches.push({
      file: relFile,
      line: lineNum,
      ...(colNum !== undefined && Number.isFinite(colNum) ? { column: colNum } : {}),
      text,
    })
  }
  return { matches, truncated }
}

export async function runSshSearch(
  ctx: SshWorkspaceContext,
  input: SshSearchInput,
): Promise<SshSearchResult> {
  const query = input.query ?? ''
  if (!query.trim()) {
    throw new SshWorkspaceError('invalid_path', 'ssh_search requires a non-empty query')
  }
  const resolved = resolveRemoteWorkspacePath(ctx.target.workspaceRoot, input.path ?? '.', {
    allowRoot: true,
  })
  const maxMatches = Math.max(1, Math.min(HARD_SEARCH_MAX_MATCHES, input.maxMatches ?? DEFAULT_SEARCH_MAX_MATCHES))
  const maxFileBytes = Math.max(1024, Math.min(10 * 1024 * 1024, input.maxFileBytes ?? 1024 * 1024))

  const rgArgs = [
    'rg',
    '--no-heading',
    '--with-filename',
    '--line-number',
    '--column',
    '--color=never',
    `--max-count=${maxMatches}`,
    `--max-filesize=${maxFileBytes}`,
  ]
  if (!input.regex) rgArgs.push('--fixed-strings')
  if (input.caseSensitive === false) rgArgs.push('--ignore-case')
  if (input.glob) rgArgs.push('--glob', input.glob)
  rgArgs.push('--', query, resolved.absolutePath)

  const grepArgs = ['grep', '-rnI', '--color=never', '-m', String(maxMatches)]
  if (!input.regex) grepArgs.push('-F')
  if (input.caseSensitive === false) grepArgs.push('-i')
  if (input.glob) grepArgs.push(`--include=${input.glob}`)
  grepArgs.push('--', query, resolved.absolutePath)

  const rgCmd = rgArgs.map(posixShellQuote).join(' ')
  const grepCmd = grepArgs.map(posixShellQuote).join(' ')

  return ctx.pool.withSession(
    ctx.target,
    async (session) => {
      const rgRes = await session.exec(rgCmd, {
        timeoutMs: 20_000,
        maxOutputBytes: 256 * 1024,
        extraSecrets: ctx.extraSecrets,
      })
      if (rgRes.exitCode === 0 || rgRes.exitCode === 1) {
        const parsed = parseSearchOutput(rgRes.stdout, ctx.target.workspaceRoot, maxMatches, true)
        return {
          query,
          searchRoot: resolved.relativePath,
          engine: 'rg',
          matches: parsed.matches,
          truncated: parsed.truncated || rgRes.truncated,
        }
      }
      const rgMissing =
        rgRes.exitCode === 127 || /rg:.*not found|command not found/i.test(rgRes.stderr)
      if (!rgMissing) {
        throw new SshWorkspaceError(
          'exec_error',
          `ssh_search (rg) failed (exit=${rgRes.exitCode}): ${rgRes.stderr.trim() || rgRes.stdout.trim()}`,
        )
      }
      const grepRes = await session.exec(grepCmd, {
        timeoutMs: 20_000,
        maxOutputBytes: 256 * 1024,
        extraSecrets: ctx.extraSecrets,
      })
      if (grepRes.exitCode !== 0 && grepRes.exitCode !== 1) {
        throw new SshWorkspaceError(
          'exec_error',
          `ssh_search failed (exit=${grepRes.exitCode}): ${grepRes.stderr.trim()}`,
        )
      }
      const parsed = parseSearchOutput(grepRes.stdout, ctx.target.workspaceRoot, maxMatches, false)
      return {
        query,
        searchRoot: resolved.relativePath,
        engine: 'grep',
        matches: parsed.matches,
        truncated: parsed.truncated || grepRes.truncated,
      }
    },
    { idempotent: true },
  )
}

export async function runSshExec(
  ctx: SshWorkspaceContext,
  input: SshWorkspaceExecInput,
): Promise<SshExecResult> {
  if (!input.argv?.length && !input.command?.trim()) {
    throw new SshWorkspaceError('exec_error', 'ssh_exec requires either `argv` or `command`')
  }
  const classification = classifySshWorkspaceAction('ssh_exec', {
    command: input.command,
    argv: input.argv,
  })
  await assertSshActionAllowed({
    policyMode: ctx.policyMode,
    classification,
    target: ctx.target,
    approval: input.approval,
    approvalVerifier: ctx.approvalVerifier,
  })

  const resolvedCwd = resolveRemoteWorkspacePath(ctx.target.workspaceRoot, input.cwd ?? '.', {
    allowRoot: true,
  })
  const envPrefix = buildSafeEnvPrefix(input.env)
  const innerCommand = input.argv?.length
    ? input.argv.map(posixShellQuote).join(' ')
    : input.command!.trim()
  const fullCommand = `cd ${posixShellQuote(resolvedCwd.absolutePath)} && env ${envPrefix} sh -c ${posixShellQuote(innerCommand)}`

  const timeoutMs = Math.max(100, Math.min(HARD_EXEC_TIMEOUT_MS, input.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS))
  const maxOutputBytes = Math.max(
    256,
    Math.min(HARD_EXEC_MAX_OUTPUT_BYTES, input.maxOutputBytes ?? DEFAULT_EXEC_MAX_OUTPUT_BYTES),
  )

  return ctx.pool.withSession(
    ctx.target,
    (session) =>
      session.exec(fullCommand, {
        timeoutMs,
        maxOutputBytes,
        signal: input.signal,
        extraSecrets: ctx.extraSecrets,
      }),
    { idempotent: classification.tier === 'read_only' },
  )
}
