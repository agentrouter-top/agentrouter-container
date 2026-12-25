// Security-first sanitizers for Antigravity-CLI-grade live telemetry (`cli_thought` & `cli_action`).
//
// Invariant:
//   - NEVER leak secrets/tokens (`ar_brg_*`, `art_*`, `sk-*`, `Bearer`, `ghp_*`, JWT, custom secrets)
//   - NEVER leak local host paths (`C:\...`, `D:\...`, `/Users/...`, `/home/...`, `/tmp/...`, `file:///`, UNC)
//   - NEVER leak internal engineering jargon (`沙箱`, `本单文件`, `应用项目`, `中控台`, `working/specialists/`)
//   - DO preserve real human-readable thought summaries, expandable sanitized reasoning,
//     and safe customer document basenames (`南网2025规范.docx`, `需求规格V1.0.pdf`).
import path from 'node:path'
import type { SpecialistRoleProfile } from '@agentrouter-top/container-protocol'
import { redactSecrets } from '../edge-filter.ts'
import { sanitizeWatchCustomerSummary } from './prompt-safety.ts'

export interface SanitizedCliThought {
  summary: string
  liveExcerpt?: string
  fullText?: string
}

const DEFAULT_THOUGHT_SUMMARY_MAX_CHARS = 160
const DEFAULT_THOUGHT_EXCERPT_MAX_CHARS = 140
const DEFAULT_THOUGHT_FULL_MAX_CHARS = 1_200

const SAFE_CUSTOMER_DOC_EXTS = new Set([
  '.docx',
  '.doc',
  '.pdf',
  '.xlsx',
  '.xls',
  '.csv',
  '.pptx',
  '.ppt',
  '.md',
  '.txt',
  '.rtf',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.svg',
  '.zip',
])

const SENSITIVE_PATH_SEGMENT_RE =
  /(?:^|[/\\])(?:\.secrets?|\.gemini|\.system_generated|\.ssh|\.aws|\.kube|\.gnupg|\.git|windows|system32|program files(?:\s*\(x86\))?|node_modules|etc|private|apps|packages|server|scripts)(?:[/\\]|$)/i

export const SENSITIVE_TELEMETRY_BASENAME_RE =
  /^(?:\.env(?:\..*)?|.*\.(?:key|pem|p12|pfx|crt|cer|jks|kdbx|sqlite|db|ts|tsx|js|jsx|mjs|cjs|jsonl|json|sh|ps1|bat|cmd|log|yaml|yml|toml|ini|cfg|conf)|id_rsa(?:\..*)?|id_ed25519(?:\..*)?|passwd|shadow|credentials(?:\..*)?|secrets?(?:\..*)?|watch\.log|\.ar-.*|skill\.md|agents\.md)$/i

const SHELL_LINE_RE =
  /^\s*(?:\$|PS\s+[^>]+>|>\s*)?(?:git|npm|npx|node|pnpm|yarn|kubectl|docker|ssh|scp|curl|wget|pwsh|powershell|bash|sh|cmd|chmod|chown|mkdir|rm|cp|mv|ls|cat|grep|rg|sed|awk|python|python3|pip|vitest|tsc|gh|Get-ChildItem|Get-Content|Set-Location|Select-String|Remove-Item|Copy-Item)\b.*$/gim

const INLINE_SHELL_RE =
  /`(?:git|npm|npx|node|kubectl|docker|ssh|curl|pwsh|powershell|rm\s+-rf|cd\s+|gh\s+|vitest|tsc)[^`\n]{0,240}`/gi

const EXTRA_SECRET_TOKEN_RES: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{12,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /\b(?:ar_brg|art|nap|whsec)_[A-Za-z0-9._-]*\b/gi,
  /\bsk-[A-Za-z0-9._-]{4,}\b/gi,
  /\b(?:DATABASE_URL|API_KEY|ACCESS_TOKEN|SECRET_KEY|PASSWORD|PRIVATE_KEY|AR_[A-Z0-9_]*(?:TOKEN|SECRET|KEY))\s*[:=]\s*[A-Za-z0-9._~+/=:@-]+/gi,
]

const FORBIDDEN_TELEMETRY_JARGON_RE =
  /(?:可选执行沙箱|执行沙箱|应用存储资源|沙箱|本单文件|应用项目|中控台)/g

const CODE_FILENAME_RE =
  /`?[A-Za-z0-9_.-]+\.(?:jsonl|json|tsx|jsx|ts|js|mjs|cjs|sh|ps1|bat|cmd|log|env|pem|key)`?(?=$|[\s"'`<>()[\]（）【】《》，,。.;；！？!?])/gi

function truncateCodePoints(text: string, maxChars: number): string {
  const chars = Array.from(text)
  if (chars.length <= maxChars) return text
  if (maxChars <= 1) return chars.slice(0, Math.max(0, maxChars)).join('')
  return `${chars.slice(0, maxChars - 1).join('').trimEnd()}…`
}

/**
 * Extract the newest active reasoning sentence/clause from already-sanitized thought lines
 * so long thinking phases dynamically update the live M1 shimmer excerpt instead of staying
 * frozen on the opening sentence.
 */
export function extractLiveThoughtExcerpt(
  cleanedLines: readonly string[],
  maxChars = DEFAULT_THOUGHT_EXCERPT_MAX_CHARS,
): string {
  if (cleanedLines.length === 0) return ''
  const limit = Math.max(24, maxChars)

  // Prefer the tailmost substantive clause/sentence (split on CJK/ASCII sentence punctuation)
  const tailLines = cleanedLines.slice(-4)
  const clauses: string[] = []
  for (const line of tailLines) {
    const parts = line
      .split(/(?<=[。！？；!?;])\s*|\s*[—–]{2,}\s*/)
      .map((p) => p.trim())
      .filter((p) => p.length >= 4 && !/^[^\p{L}\p{N}]+$/u.test(p))
    if (parts.length > 0) {
      clauses.push(...parts)
    } else if (line.length >= 2) {
      clauses.push(line)
    }
  }

  if (clauses.length === 0) {
    return truncateCodePoints(cleanedLines[cleanedLines.length - 1] ?? '', limit)
  }

  // Always spotlight the freshest active reasoning clause; only prepend the prior clause if the newest is very short (< 24 chars)
  let selected = clauses[clauses.length - 1]!
  const selectedLen = Array.from(selected).length
  if (selectedLen > limit) {
    // Keep the freshest tail segment cleanly aligned at a word/punctuation boundary
    const chars = Array.from(selected)
    const slice = chars.slice(chars.length - (limit - 1)).join('')
    const boundaryIdx = slice.search(/[\s，,、：:；;（(《]/)
    const cleanTail =
      boundaryIdx > 0 && boundaryIdx < Math.floor(limit / 3)
        ? slice.slice(boundaryIdx + 1).trimStart()
        : slice.trimStart()
    return cleanTail ? `…${cleanTail}` : truncateCodePoints(selected, limit)
  }

  if (selectedLen < 24 && clauses.length >= 2) {
    const prev = clauses[clauses.length - 2]!
    const candidate = `${prev} ${selected}`
    if (Array.from(candidate).length <= limit) {
      selected = candidate
    }
  }
  return selected
}

/**
 * Extract ONLY a safe customer-facing document basename from a local or relative path.
 * Returns `''` for any path inside sensitive/system/repo directories or non-document/secret extensions.
 */
export function extractSafeCustomerBasename(rawPath: string | null | undefined): string {
  if (!rawPath) return ''
  const trimmed = String(rawPath)
    .replace(/^file:\/\/\/?/i, '')
    .trim()
  if (!trimmed) return ''
  if (SENSITIVE_PATH_SEGMENT_RE.test(trimmed)) return ''

  const segments = trimmed.split(/[/\\]+/).filter(Boolean)
  const last = (segments[segments.length - 1] ?? '').replace(
    /^[`"'([（【《]+|[`"'.)\]）】》,，。.;；:：!?！？]+$/g,
    '',
  )
  if (!last || last.includes('..') || last.includes(':')) return ''

  const lower = last.toLowerCase()
  if (SENSITIVE_TELEMETRY_BASENAME_RE.test(lower)) return ''
  if (/(?:ar_brg_|art_|sk-|bearer)/i.test(lower)) return ''

  const ext = path.extname(lower)
  if (!ext || !SAFE_CUSTOMER_DOC_EXTS.has(ext)) return ''
  return truncateCodePoints(last, 72)
}

function scrubAllSecretsAndTokens(text: string, secrets?: readonly string[]): string {
  let out = text
  for (const re of EXTRA_SECRET_TOKEN_RES) {
    out = out.replace(re, ' ')
  }
  out = redactSecrets(out, secrets)
  out = out.replace(/\bBearer\s+\[REDACTED\]/gi, ' ')
  out = out.replace(/\[REDACTED\]/g, ' ')
  out = out.replace(/\bBearer\b/gi, ' ')
  return out
}

function scrubHostPathsPreservingDocBasenames(text: string): string {
  let out = text

  // 1. Unwrap markdown links pointing to local paths (keep display label only)
  out = out.replace(
    /\[([^\]]+)\]\((?:file:\/\/\/[^)\r\n]+|[A-Za-z]:[/\\][^)\r\n]+|\/(?:Users|home|tmp|var|etc|opt|app|private|root)\/[^)\r\n]+)\)/gi,
    '$1',
  )

  // 2. file:/// URIs
  out = out.replace(
    /file:\/\/\/(?:[^\s)\]>）"'`<>[\]（【】《》，,。.;；！？!?、]|\.(?=[A-Za-z0-9_\\/-]))+/gi,
    (m) => {
      const safe = extractSafeCustomerBasename(m)
      return safe ? ` ${safe} ` : ' '
    },
  )

  // 3. UNC network paths (always stripped completely, including file extensions like .env)
  out = out.replace(
    /\\\\[A-Za-z0-9._-]+\\(?:[^\s"'`<>()[\]（）【】《》，,。.;；！？!?、]|\.(?=[A-Za-z0-9_\\/-]))+/g,
    ' ',
  )

  // 4. Windows paths with spaces under known system/user roots terminating at final extension
  out = out.replace(
    /[A-Za-z]:(?:\\|\/)(?:Users|Windows|Program Files(?: \(x86\))?|AgentTeam(?:-Worktrees)?|Documents|Desktop|Downloads|tmp|temp|home|var|opt|app)(?:\\|\/)[^\r\n"'`<>()[\]（）【】《》，,。;；！？!?、]*?\.[A-Za-z0-9]{1,12}(?!\.[A-Za-z0-9])(?=$|[\s"'`<>()[\]（）【】《》，,。.;；！？!?、])/gi,
    (m) => {
      const safe = extractSafeCustomerBasename(m)
      return safe ? ` ${safe} ` : ' '
    },
  )

  // 5. General Windows drive paths without spaces
  out = out.replace(
    /[A-Za-z]:(?:\\|\/)(?:[^\s"'`<>()[\]（）【】《》，,。.;；！？!?、]|\.(?=[A-Za-z0-9_\\/-]))+/g,
    (m) => {
      const safe = extractSafeCustomerBasename(m)
      return safe ? ` ${safe} ` : ' '
    },
  )

  // 6. POSIX paths with spaces under known roots terminating at final extension
  out = out.replace(
    /(?:^|(?<=[\s"'`([{:：=（【《、]))\/(?:Users|home|tmp|var|etc|opt|app|private|root)\/[^\r\n"'`<>()[\]（）【】《》，,。;；！？!?、]*?\.[A-Za-z0-9]{1,12}(?!\.[A-Za-z0-9])(?=$|[\s"'`<>()[\]（）【】《》，,。.;；！？!?、])/gi,
    (m) => {
      const safe = extractSafeCustomerBasename(m)
      return safe ? ` ${safe} ` : ' '
    },
  )

  // 7. General POSIX paths without spaces
  out = out.replace(
    /(?:^|(?<=[\s"'`([{:：=（【《、]))\/(?:Users|home|tmp|var|etc|opt|app|private|root)\/(?:[^\s"'`<>()[\]（）【】《》，,。.;；！？!?、]|\.(?=[A-Za-z0-9_/-]))+/gi,
    (m) => {
      const safe = extractSafeCustomerBasename(m)
      return safe ? ` ${safe} ` : ' '
    },
  )

  // 8. Final paranoid sweep for any leftover host path prefixes, .system_generated, .gemini, repo dirs
  out = out.replace(/[A-Za-z]:[/\\][^\s"'`<>()[\]（）【】《》，,。.;；！？!?、]*/g, ' ')
  out = out.replace(
    /\/(?:Users|home|tmp|var|etc|opt|app|private|root)\/[^\s"'`<>()[\]（）【】《》，,。.;；！？!?、]*/gi,
    ' ',
  )
  out = out.replace(
    /`?[A-Za-z0-9_./\\-]*\.(?:system_generated|gemini|secrets?)[^\s"'`<>()[\]（）【】《》，,。.;；！？!?、]*`?/gi,
    ' ',
  )
  out = out.replace(/`?(?:apps|packages|server|scripts)\/[A-Za-z0-9_./\\*-]+`?/gi, ' ')
  out = out.replace(/\bworking\/specialists\/[^\s"'`<>()[\]（）【】《》，,。.;；！？!?、]*/gi, '协作草稿')
  out = out.replace(/\bworking\/specialists\/?/gi, '协作草稿')

  return out
}

/**
 * Final mandatory security gate for any single-line telemetry field (`verb`, `target`, `detail`).
 */
export function sanitizeCliTelemetryField(
  raw: string | null | undefined,
  options: {
    secrets?: readonly string[]
    specialists?: readonly Pick<SpecialistRoleProfile, 'id' | 'label'>[]
    maxChars?: number
  } = {},
): string {
  if (!raw) return ''
  let text = String(raw)
  text = text.replace(/<\/?(?:think|thought)\b[^>]*>/gi, ' ')
  text = text.replace(/```[\s\S]*?```/g, ' ')
  text = text.replace(/<<<\s*TOOL_RESULT\s*>>>[\s\S]*?<<<\s*END_TOOL_RESULT\s*>>>/gi, ' ')
  text = scrubAllSecretsAndTokens(text, options.secrets)
  text = scrubHostPathsPreservingDocBasenames(text)
  text = text.replace(CODE_FILENAME_RE, ' ')
  text = text.replace(FORBIDDEN_TELEMETRY_JARGON_RE, '')
  text = text.replace(/\bcontainer_[a-z_]+\b/gi, '')
  text = text.replace(/\b(?:prj|fil|ann|crd|hld|loc|gst|wave|dispatch|node)_[A-Za-z0-9_-]{3,}\b/g, '')
  text = text.replace(/\[路径已隐藏\]/g, '')
  text = sanitizeWatchCustomerSummary(text, undefined, options.specialists)
  text = text
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .replace(/\(\s*[,;·•\s-]*\)/g, '')
    .replace(/（\s*[,;，；·•\s-]*）/g, '')
    .replace(/^[·•—–\-:：，,；;\s]+|[·•—–\-:：，,；;\s]+$/g, '')
    .trim()

  if (!text) return ''
  return truncateCodePoints(text, options.maxChars ?? 140)
}

/**
 * Sanitize raw `<thought>` / `thinking` / reasoning text WITHOUT erasing the thought content!
 * Unwraps `<thought>`/`<think>` wrapper tags, strictly scrubs ALL secrets/tokens and host paths
 * (keeping only safe customer document basenames), and returns a concise 1-line `summary`
 * plus an optional expandable multi-line `fullText`.
 */
export function sanitizeCliThoughtText(
  raw: string | null | undefined,
  options: {
    secrets?: readonly string[]
    specialists?: readonly Pick<SpecialistRoleProfile, 'id' | 'label'>[]
    maxSummaryChars?: number
    maxFullChars?: number
    includeFullText?: boolean
  } = {},
): SanitizedCliThought {
  if (!raw || !String(raw).trim()) {
    return { summary: '' }
  }

  let text = String(raw)

  // 1. Remove ONLY <think>/<thought> wrapper tags — KEEP the reasoning prose inside!
  text = text.replace(/<\/?(?:think|thought)\b[^>]*>/gi, '\n')

  // 2. Strip fenced code dumps, shell command lines, and raw tool result markers
  text = text.replace(/```[\s\S]*?```/g, ' ')
  text = text.replace(SHELL_LINE_RE, ' ')
  text = text.replace(INLINE_SHELL_RE, ' ')
  text = text.replace(/<<<\s*TOOL_RESULT\s*>>>[\s\S]*?<<<\s*END_TOOL_RESULT\s*>>>/gi, ' ')

  // 3. Strictly scrub ALL secrets/tokens and local host paths
  text = scrubAllSecretsAndTokens(text, options.secrets)
  text = scrubHostPathsPreservingDocBasenames(text)

  // 4. Strip internal code filenames, raw IDs, URLs, and forbidden jargon
  text = text.replace(/https?:\/\/[^\s)）\]>]+/gi, '')
  text = text.replace(CODE_FILENAME_RE, ' ')
  text = text.replace(FORBIDDEN_TELEMETRY_JARGON_RE, '')
  text = text.replace(/\bcontainer_[a-z_]+\b/gi, '')
  text = text.replace(/\b(?:prj|fil|ann|crd|hld|loc|gst|wave|dispatch|node)_[A-Za-z0-9_-]{3,}\b/g, '')
  text = text.replace(/\[路径已隐藏\]/g, '')
  text = text.replace(/^#{1,6}\s+/gm, '')
  text = text.replace(/\*\*([^*]+)\*\*/g, '$1')
  text = text.replace(/`([^`]+)`/g, '$1')

  // 5. Normalize customer-facing labels while preserving line breaks
  text = sanitizeWatchCustomerSummary(text, undefined, options.specialists)

  const cleanedLines = text
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/^\s*[-*•]\s+/, '')
        .replace(/\(\s*[,;·•\s-]*\)/g, '')
        .replace(/（\s*[,;，；·•\s-]*）/g, '')
        .replace(/[ \t]{2,}/g, ' ')
        .trim(),
    )
    .filter((line) => line.length >= 2 && !/^[^\p{L}\p{N}]+$/u.test(line))

  if (cleanedLines.length === 0) {
    return { summary: '' }
  }

  const fullRaw = cleanedLines.join('\n').replace(/\n{3,}/g, '\n\n').trim()
  const singleLine = cleanedLines.join(' ').replace(/\s{2,}/g, ' ').trim()

  const maxSummaryChars = Math.max(24, options.maxSummaryChars ?? DEFAULT_THOUGHT_SUMMARY_MAX_CHARS)
  const maxExcerptChars = Math.min(maxSummaryChars, DEFAULT_THOUGHT_EXCERPT_MAX_CHARS)
  const maxFullChars = Math.max(maxSummaryChars, options.maxFullChars ?? DEFAULT_THOUGHT_FULL_MAX_CHARS)

  const summary = truncateCodePoints(singleLine, maxSummaryChars)
  if (!summary) return { summary: '' }

  const liveExcerpt = extractLiveThoughtExcerpt(cleanedLines, maxExcerptChars) || summary
  const includeFullText = options.includeFullText !== false
  const fullText = includeFullText ? truncateCodePoints(fullRaw, maxFullChars) : undefined

  return {
    summary,
    liveExcerpt,
    ...(fullText ? { fullText } : {}),
  }
}
