// Windows `.cmd`/`.bat` runner hardening against OS command injection (`cmd.exe` metacharacters).
// Layer 1: Resolve standard npm/pnpm/yarn `.cmd` shims directly to their Node.js entrypoint (`shell: false`).
// Layer 2: When a non-Node `.cmd`/`.bat` wrapper requires `shell: true`, never pass promptText/project.title
//          on the command line (pipe via stdin or AR_PROMPT_FILE) and strictly validate all remaining CLI args.
import fs from 'node:fs'
import path from 'node:path'
import type { BuiltRunnerCommand, RunnerTurnRequest } from './types.ts'

export interface SafeBuiltRunnerCommand extends BuiltRunnerCommand {
  /** Optional UTF-8 prompt payload piped via child `stdin` (keeps prompt bytes off OS argv / cmd.exe). */
  stdinText?: string
}

export interface ResolveWindowsShimOptions {
  platform?: NodeJS.Platform
  pathEnv?: string
  nodeExecPath?: string
  existsSync?: (targetPath: string) => boolean
  statSync?: (targetPath: string) => { isFile(): boolean }
  readFileText?: (targetPath: string) => string
}

export interface ResolvedWindowsNodeShim {
  command: string
  prefixArgs: string[]
  shimPath: string
  scriptPath: string
}

export interface BuildRunnerCommandOptions {
  platform?: NodeJS.Platform
  shimOptions?: ResolveWindowsShimOptions
}

const MAX_SHIM_READ_BYTES = 16 * 1024
const CMD_FORBIDDEN_META_RE = /[\r\n\0&|<>^%!'"`$;]/
const CMD_PATH_FORBIDDEN_RE = /[\r\n\0&|<>^%!'"`$;()]/
const SAFE_CLI_TOKEN_RE = /^[A-Za-z0-9._:@/+\-]{1,160}$/
const SAFE_MODEL_ARG_RE = /^[A-Za-z0-9._:@/+\- ()]{1,160}$/
const SAFE_NODE_FLAG_RE = /^--[A-Za-z0-9][A-Za-z0-9-]{0,60}$/
const SAFE_SCRIPT_EXT_RE = /\.(?:mjs|cjs|js)$/i

export function shouldUseShellForBinary(
  command: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== 'win32') return false
  return /\.(cmd|bat)$/i.test(command.trim())
}

export function sanitizePromptTitle(title: string): string {
  const cleaned = String(title ?? '')
    .replace(/[\x00-\x1F\x7F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned.length > 120 ? cleaned.slice(0, 120) : cleaned
}

export function assertSafeWin32ShellToken(value: string, label: string): string {
  const trimmed = value.trim()
  if (!SAFE_CLI_TOKEN_RE.test(trimmed)) {
    throw new Error(
      `Refusing to pass unsafe ${label} to Windows shell runner (contains disallowed characters).`,
    )
  }
  return trimmed
}

export function assertSafeWin32ModelArg(value: string): string {
  const trimmed = value.trim()
  if (!trimmed || CMD_FORBIDDEN_META_RE.test(trimmed) || !SAFE_MODEL_ARG_RE.test(trimmed)) {
    throw new Error(
      'Refusing to pass unsafe model argument to Windows shell runner (contains disallowed characters).',
    )
  }
  return /[ ()]/.test(trimmed) ? `"${trimmed}"` : trimmed
}

export function isSafeWin32PathArg(value: string): boolean {
  const trimmed = value.trim()
  return trimmed.length > 0 && trimmed.length <= 1024 && !CMD_PATH_FORBIDDEN_RE.test(trimmed)
}

export function assertSafeWin32PathArg(value: string, label: string): string {
  const trimmed = value.trim()
  if (!isSafeWin32PathArg(trimmed)) {
    throw new Error(
      `Refusing to pass unsafe ${label} path to Windows shell runner (contains cmd.exe metacharacters).`,
    )
  }
  return `"${trimmed}"`
}

export function buildSafeWin32AgyPointerPrompt(req: RunnerTurnRequest): string {
  const safeReason = assertSafeWin32ShellToken(req.reason, 'turn reason')
  const safeProjectId = assertSafeWin32ShellToken(req.project.id, 'project id')
  const promptLocation = isSafeWin32PathArg(req.promptFile)
    ? req.promptFile.trim()
    : 'env var AR_PROMPT_FILE'
  const inner = `Process turn (${safeReason}) for project ${safeProjectId}. Read instructions from ${promptLocation} and exit without calling container_wait_reply.`
  if (CMD_FORBIDDEN_META_RE.test(inner)) {
    throw new Error('Refusing to pass unsafe pointer prompt to Windows shell runner.')
  }
  return `"${inner}"`
}

function readBoundedShimText(targetPath: string): string {
  const fd = fs.openSync(targetPath, 'r')
  try {
    const buf = Buffer.allocUnsafe(MAX_SHIM_READ_BYTES)
    const bytesRead = fs.readSync(fd, buf, 0, MAX_SHIM_READ_BYTES, 0)
    return buf.subarray(0, bytesRead).toString('utf8')
  } finally {
    fs.closeSync(fd)
  }
}

function isRegularFile(
  targetPath: string,
  existsSync: (p: string) => boolean,
  statSync: (p: string) => { isFile(): boolean },
): boolean {
  try {
    return existsSync(targetPath) && statSync(targetPath).isFile()
  } catch {
    return false
  }
}

function joinPathForStyle(dir: string, rel: string): string {
  const cleanRel = rel.replace(/^[\\/]+/, '')
  if (dir.includes('\\') && !dir.startsWith('/')) {
    return path.win32.resolve(dir, cleanRel.replace(/\//g, '\\'))
  }
  return path.posix.resolve(dir, cleanRel.replace(/\\/g, '/'))
}

function dirnameForStyle(filePath: string): string {
  if (filePath.includes('\\') && !filePath.startsWith('/')) {
    return path.win32.dirname(filePath)
  }
  return path.posix.dirname(filePath)
}

function locateShimFile(
  command: string,
  pathEnv: string,
  existsSync: (p: string) => boolean,
  statSync: (p: string) => { isFile(): boolean },
): string | null {
  const trimmed = command.trim()
  if (!trimmed) return null
  if (/[\\/]/.test(trimmed)) {
    return isRegularFile(trimmed, existsSync, statSync) ? trimmed : null
  }
  const delimiter = pathEnv.includes(';') ? ';' : path.delimiter
  for (const rawEntry of pathEnv.split(delimiter)) {
    const dir = rawEntry.trim().replace(/^"+|"+$/g, '')
    if (!dir) continue
    const candidate = joinPathForStyle(dir, trimmed)
    if (isRegularFile(candidate, existsSync, statSync)) {
      return candidate
    }
  }
  return null
}

/**
 * Parse a standard npm / pnpm / yarn / corepack `.cmd`/`.bat` shim and extract its Node.js entrypoint.
 * Returns `null` if the shim is non-standard or unsafe so the caller falls back cleanly.
 */
export function parseWindowsNodeShimContent(
  shimContent: string,
): { nodeFlags: string[]; relativeScriptPath: string } | null {
  const lines = shimContent.split(/\r?\n/)
  const nodeInvocationRe =
    /(?:^|[&|]\s*)(?:@)?(?:"(?:%_prog%|node(?:\.exe)?|(?:%dp0%|%~dp0)(?:[\\/])?node\.exe)"|%_prog%|node(?:\.exe)?)\s+((?:--[A-Za-z0-9][A-Za-z0-9-]{0,60}\s+)*)"(?:%dp0%|%~dp0)(?:[\\/])?([^"]+)"\s+%\*\s*$/i

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line || /^(@?rem\b|::)/i.test(line)) continue
    const match = nodeInvocationRe.exec(line)
    if (!match) continue

    const rawFlags = (match[1] ?? '').trim()
    const rawRelPath = (match[2] ?? '').trim()
    if (!rawRelPath || !SAFE_SCRIPT_EXT_RE.test(rawRelPath)) continue
    if (CMD_FORBIDDEN_META_RE.test(rawRelPath)) continue

    const nodeFlags = rawFlags ? rawFlags.split(/\s+/).filter(Boolean) : []
    if (nodeFlags.some((f) => !SAFE_NODE_FLAG_RE.test(f))) continue

    return { nodeFlags, relativeScriptPath: rawRelPath }
  }
  return null
}

/**
 * Resolve a Windows `.cmd`/`.bat` npm shim directly to `[nodeExecPath, ...flags, script.js]`
 * so the runner can be spawned with `shell: false` (eliminating `cmd.exe` entirely).
 */
export function resolveWindowsNodeShim(
  command: string,
  opts: ResolveWindowsShimOptions = {},
): ResolvedWindowsNodeShim | null {
  const platform = opts.platform ?? process.platform
  if (!shouldUseShellForBinary(command, platform)) {
    return null
  }
  const existsSync = opts.existsSync ?? fs.existsSync
  const statSync = opts.statSync ?? fs.statSync
  const readFileText = opts.readFileText ?? readBoundedShimText
  const pathEnv = opts.pathEnv ?? process.env.PATH ?? process.env.Path ?? ''
  const nodeExecPath = opts.nodeExecPath ?? process.execPath

  const shimPath = locateShimFile(command, pathEnv, existsSync, statSync)
  if (!shimPath) return null

  let content = ''
  try {
    content = readFileText(shimPath)
  } catch {
    return null
  }
  const parsed = parseWindowsNodeShimContent(content)
  if (!parsed) return null

  const shimDir = dirnameForStyle(shimPath)
  const scriptPath = joinPathForStyle(shimDir, parsed.relativeScriptPath)
  if (!isRegularFile(scriptPath, existsSync, statSync)) {
    return null
  }

  return {
    command: nodeExecPath,
    prefixArgs: [...parsed.nodeFlags, scriptPath],
    shimPath,
    scriptPath,
  }
}
