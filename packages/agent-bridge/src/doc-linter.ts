// Pure TypeScript 0-token Document Linter for Modular Document Engineering.
// Platform defaults are strictly DOMAIN-NEUTRAL structural checks (ZERO hardcoded opinionated word bans):
//   1. Unresolved placeholders (`TODO`, `TBD`, `FIXME`, `{{...}}` outside fenced code blocks)
//   2. Adjacent-entry character N-gram Jaccard semantic duplication
//   3. Adjacent-entry proper-noun / system-name list repetition (>=3 shared entities)
// Optional project/persona word bans (`forbiddenTerms`, `allowedTerms` exemptions, glossary
// `forbiddenVariants`) are enforced ONLY when supplied via `<sandboxDir>/.doc-ci.json`,
// Persona/Vault presets, or explicit tool arguments.
import { lstat, readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { assertPathSafelyInsideRoot, isPathSafelyInsideRoot } from './path-safety.ts'

/** Platform default forbidden terms is intentionally EMPTY (domain-neutral; no hardcoded word bans). */
export const DEFAULT_FORBIDDEN_TERMS: readonly string[] = [] as const

export const DOC_CI_CONFIG_FILENAME = '.doc-ci.json'
export const DOC_CI_ALT_CONFIG_FILENAME = '.docci.json'

const GENERIC_UPPER_NOISE = new Set([
  'ID', 'OK', 'NO', 'VS', 'TBD', 'TODO', 'FIXME', 'HTTP', 'HTTPS', 'JSON',
  'YAML', 'YML', 'HTML', 'XML', 'UTF', 'CSV', 'PDF', 'DOCX', 'XLSX', 'PPTX',
  'MD', 'TXT', 'CLI', 'URL', 'URI', 'UUID', 'SHA', 'SQL',
])

const GENERIC_CJK_ENTITY_NOISE = new Set([
  '该系统', '本系统', '各系统', '相关系统', '现有系统', '业务系统', '应用系统',
  '该平台', '本平台', '各平台', '相关平台', '该中心', '本中心', '该模块',
  '本模块', '该服务', '本服务',
])

const CJK_LEADING_NOISE_RE =
  /^(?:并向|并与|以及|及其|对接|集成|联动|打通|连接|接入|同步|通过|基于|围绕|针对|结合|包含|包括|涵盖|涉及|覆盖|支持|调用|访问|依赖|依托|使用|采用|面向|用于|实现|完成|建立|向|与|和|及|将|把|对|在|从|为|由|等|的)+/
const ASCII_ENTITY_RE =
  /(?<![A-Za-z0-9_-])([A-Z][A-Za-z0-9_-]{1,24}(?:系统|平台|中心|引擎|中台|网关|总线|库|服务)?)(?![A-Za-z0-9_-])/g
const CJK_ENTITY_RE =
  /([\u4e00-\u9fffA-Za-z0-9]{2,16}(?:系统|平台|中心|引擎|中台|网关|数据库|总线|门户|底座|应用|模块|服务))/g

const PLACEHOLDER_RE = /(?:\{\{[^}\r\n]{1,80}\}\}|(?<![A-Za-z0-9_])(?:TODO|TBD|FIXME)(?![A-Za-z0-9_]))/g
const BULLET_RE = /^\s*(?:[-*+]\s+|\d+[.)]\s+)(.*)$/
const HEADING_RE = /^\s*(#{1,6})\s+(.*)$/
const TABLE_ROW_RE = /^\s*\|(.+)\|\s*$/
const TABLE_SEP_RE = /^\s*\|(?:\s*:?-+:?\s*\|)+\s*$/
const FENCE_RE = /^\s*(```|~~~)/
const MD_LINK_RE = /\[([^\]]+)\]\([^)]+\)/g
const NORM_KEEP_RE = /[\u4e00-\u9fffA-Za-z0-9]+/g

const LINTABLE_EXTENSIONS = new Set(['.md', '.markdown', '.txt'])
const MAX_LINT_FILES = 200
const MAX_LINT_FILE_BYTES = 2 * 1024 * 1024

export interface GlossaryTermEntry {
  canonical: string
  aliases?: string[]
  forbiddenVariants?: string[]
}

export interface ProjectDocCiConfig {
  forbiddenTerms?: string[]
  allowedTerms?: string[]
  glossary?: Array<string | GlossaryTermEntry>
  maxAdjacentOverlap?: number
  minRepeatedEntities?: number
  preserveXlsxSheets?: string[]
}

export interface DocLintIssue {
  file: string
  line: number
  rule:
    | 'forbidden-term'
    | 'glossary-forbidden-variant'
    | 'unresolved-placeholder'
    | 'adjacent-ngram-overlap'
    | 'adjacent-entity-overlap'
    | 'file-not-found'
    | 'file-skipped'
  severity: 'error' | 'warning'
  message: string
  matched?: string
  prevLine?: number
  similarity?: number
  sharedEntities?: string[]
  snippet?: string
}

export interface DocLintOptions {
  sandboxDir: string
  paths: readonly string[]
  glossaryTerms?: readonly GlossaryTermEntry[]
  glossaryPath?: string
  forbiddenTerms?: readonly string[]
  allowedTerms?: readonly string[]
  ngramSize?: number
  ngramThreshold?: number
  entityOverlapMin?: number
  checkPlaceholders?: boolean
  strict?: boolean
}

export interface DocLintResult {
  ok: boolean
  strict: boolean
  configLoaded: boolean
  filesChecked: string[]
  summary: { errors: number; warnings: number; total: number }
  issues: DocLintIssue[]
}

interface DocItem {
  kind: 'bullet' | 'table_row' | 'paragraph'
  line: number
  text: string
}

function makeSnippet(text: string, maxLen = 80): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  return compact.length <= maxLen ? compact : `${compact.slice(0, maxLen - 1)}…`
}

function normalizeForNgrams(text: string): string {
  const matches = text.replace(MD_LINK_RE, '$1').match(NORM_KEEP_RE)
  return matches ? matches.join('').toLowerCase() : ''
}

function charNgrams(normText: string, n: number): Set<string> {
  const out = new Set<string>()
  for (let i = 0; i <= normText.length - n; i += 1) out.add(normText.slice(i, i + n))
  return out
}

function jaccardSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let inter = 0
  for (const g of a) if (b.has(g)) inter += 1
  return inter / (a.size + b.size - inter)
}

export function extractEntities(
  text: string,
  glossaryAliasToCanonical: ReadonlyMap<string, string>,
): Set<string> {
  const found = new Set<string>()
  for (const [term, canonical] of glossaryAliasToCanonical.entries()) {
    if (term && text.includes(term)) found.add(canonical)
  }
  for (const m of text.matchAll(ASCII_ENTITY_RE)) {
    const tok = m[1]
    if (tok && tok.length >= 2 && !GENERIC_UPPER_NOISE.has(tok.toUpperCase())) found.add(tok)
  }
  for (const m of text.matchAll(CJK_ENTITY_RE)) {
    const cleaned = (m[1] ?? '').replace(CJK_LEADING_NOISE_RE, '').trim()
    if (cleaned.length >= 3 && !GENERIC_CJK_ENTITY_NOISE.has(cleaned)) found.add(cleaned)
  }
  return found
}

function segmentMarkdownGroups(lines: readonly string[]): DocItem[][] {
  const groups: DocItem[][] = []
  let currentGroup: DocItem[] = []
  let currentKind: DocItem['kind'] | null = null
  let inFence = false

  const flushGroup = () => {
    if (currentGroup.length > 0) {
      groups.push(currentGroup)
      currentGroup = []
      currentKind = null
    }
  }

  let paraLines: string[] = []
  let paraStartLine: number | null = null
  const flushPara = () => {
    if (paraLines.length > 0 && paraStartLine !== null) {
      const text = paraLines.map((p) => p.trim()).filter(Boolean).join(' ')
      if (text) {
        if (currentKind !== 'paragraph') {
          flushGroup()
          currentKind = 'paragraph'
        }
        currentGroup.push({ kind: 'paragraph', line: paraStartLine, text })
      }
    }
    paraLines = []
    paraStartLine = null
  }

  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineNo = idx + 1
    const raw = lines[idx]!
    if (FENCE_RE.test(raw)) {
      flushPara()
      flushGroup()
      inFence = !inFence
      continue
    }
    if (inFence) continue

    const stripped = raw.trim()
    if (!stripped) {
      flushPara()
      if (currentKind === 'bullet' || currentKind === 'table_row') flushGroup()
      continue
    }
    if (HEADING_RE.test(raw)) {
      flushPara()
      flushGroup()
      continue
    }
    if (TABLE_SEP_RE.test(raw)) {
      flushPara()
      if (currentKind === 'table_row' && currentGroup.length === 1) currentGroup = []
      continue
    }
    const tm = TABLE_ROW_RE.exec(raw)
    if (tm) {
      flushPara()
      if (lines[idx + 1] !== undefined && TABLE_SEP_RE.test(lines[idx + 1]!)) {
        flushGroup()
        currentKind = 'table_row'
        continue
      }
      if (currentKind !== 'table_row') {
        flushGroup()
        currentKind = 'table_row'
      }
      currentGroup.push({
        kind: 'table_row',
        line: lineNo,
        text: tm[1]!.split('|').map((c) => c.trim()).join(' | '),
      })
      continue
    }
    const bm = BULLET_RE.exec(raw)
    if (bm) {
      flushPara()
      if (currentKind !== 'bullet') {
        flushGroup()
        currentKind = 'bullet'
      }
      currentGroup.push({ kind: 'bullet', line: lineNo, text: bm[1]!.trim() })
      continue
    }
    if (currentKind === 'bullet' && currentGroup.length > 0 && (raw.startsWith('  ') || raw.startsWith('\t'))) {
      currentGroup[currentGroup.length - 1]!.text += ` ${stripped}`
      continue
    }
    if (currentKind === 'bullet' || currentKind === 'table_row') flushGroup()
    if (paraStartLine === null) paraStartLine = lineNo
    paraLines.push(stripped)
  }

  flushPara()
  flushGroup()
  return groups
}

/** Load optional `<sandboxDir>/.doc-ci.json` or `.docci.json` (returns null if absent; rejects symlinks). */
export async function loadProjectDocCiConfig(sandboxDir: string): Promise<ProjectDocCiConfig | null> {
  const root = path.resolve(sandboxDir)
  let cfgPath = path.join(root, DOC_CI_CONFIG_FILENAME)
  let activeFilename = DOC_CI_CONFIG_FILENAME
  let st
  try {
    st = await lstat(cfgPath)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
    cfgPath = path.join(root, DOC_CI_ALT_CONFIG_FILENAME)
    activeFilename = DOC_CI_ALT_CONFIG_FILENAME
    try {
      st = await lstat(cfgPath)
    } catch (err2) {
      if ((err2 as NodeJS.ErrnoException)?.code === 'ENOENT') return null
      throw err2
    }
  }
  if (st.isSymbolicLink() || !(await isPathSafelyInsideRoot(root, cfgPath))) {
    throw new Error(`Refusing unsafe ${activeFilename} outside sandbox`)
  }
  const parsed = JSON.parse(await readFile(cfgPath, 'utf8')) as unknown
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${activeFilename} must be a JSON object`)
  }
  const obj = parsed as Record<string, unknown>
  const toStrArray = (v: unknown): string[] | undefined =>
    Array.isArray(v)
      ? v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim())
      : undefined
  const glossary = Array.isArray(obj.glossary)
    ? obj.glossary
        .map((item): string | GlossaryTermEntry | null => {
          if (typeof item === 'string' && item.trim()) return item.trim()
          if (item && typeof item === 'object' && !Array.isArray(item)) {
            const rec = item as Record<string, unknown>
            const canonical = typeof rec.canonical === 'string' ? rec.canonical.trim() : ''
            if (!canonical) return null
            return {
              canonical,
              aliases: toStrArray(rec.aliases),
              forbiddenVariants: toStrArray(rec.forbiddenVariants ?? rec.forbidden_variants),
            }
          }
          return null
        })
        .filter((x): x is string | GlossaryTermEntry => x !== null)
    : undefined

  return {
    ...(toStrArray(obj.forbiddenTerms) ? { forbiddenTerms: toStrArray(obj.forbiddenTerms) } : {}),
    ...(toStrArray(obj.allowedTerms) ? { allowedTerms: toStrArray(obj.allowedTerms) } : {}),
    ...(glossary ? { glossary } : {}),
    ...(typeof obj.maxAdjacentOverlap === 'number' && Number.isFinite(obj.maxAdjacentOverlap)
      ? { maxAdjacentOverlap: obj.maxAdjacentOverlap }
      : {}),
    ...(typeof obj.minRepeatedEntities === 'number' && Number.isFinite(obj.minRepeatedEntities)
      ? { minRepeatedEntities: Math.floor(obj.minRepeatedEntities) }
      : {}),
    ...(toStrArray(obj.preserveXlsxSheets) ? { preserveXlsxSheets: toStrArray(obj.preserveXlsxSheets) } : {}),
  }
}

function parseGlossaryFileContent(raw: string): { terms: GlossaryTermEntry[]; forbiddenTerms: string[] } {
  const trimmed = raw.trim()
  if (!trimmed) return { terms: [], forbiddenTerms: [] }
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>
      const terms: GlossaryTermEntry[] = []
      if (Array.isArray(obj.terms)) {
        for (const item of obj.terms) {
          if (!item || typeof item !== 'object') continue
          const rec = item as Record<string, unknown>
          const canonical = typeof rec.canonical === 'string' ? rec.canonical.trim() : ''
          if (!canonical) continue
          const toArr = (v: unknown) =>
            Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && Boolean(x.trim())).map((x) => x.trim()) : []
          terms.push({
            canonical,
            aliases: toArr(rec.aliases),
            forbiddenVariants: toArr(rec.forbiddenVariants ?? rec.forbidden_variants),
          })
        }
      }
      const rawFt = obj.forbiddenTerms ?? obj.forbidden_terms
      const forbiddenTerms = Array.isArray(rawFt)
        ? rawFt.filter((x): x is string => typeof x === 'string' && Boolean(x.trim())).map((x) => x.trim())
        : []
      return { terms, forbiddenTerms }
    } catch {
      // fall through
    }
  }
  const unquote = (s: string) => s.trim().replace(/^["']|["']$/g, '')
  const parseArr = (s: string) =>
    s.trim().startsWith('[') && s.trim().endsWith(']')
      ? s.trim().slice(1, -1).split(',').map(unquote).filter(Boolean)
      : []

  const terms: GlossaryTermEntry[] = []
  const forbiddenTerms: string[] = []
  let section: 'none' | 'terms' | 'forbidden' = 'none'
  let sub: 'none' | 'aliases' | 'fv' = 'none'
  let cur: GlossaryTermEntry | null = null

  for (const rawLine of trimmed.replace(/\r\n/g, '\n').split('\n')) {
    const line = rawLine.replace(/(^|\s)#.*$/, '').trimEnd()
    if (!line.trim()) continue
    const indent = line.length - line.trimStart().length
    const text = line.trim()
    if (indent === 0) {
      sub = 'none'
      cur = null
      if (/^terms\s*:/.test(text)) section = 'terms'
      else if (/^(?:forbidden_terms|forbiddenTerms)\s*:/.test(text)) {
        section = 'forbidden'
        forbiddenTerms.push(...parseArr(text.slice(text.indexOf(':') + 1)))
      } else section = 'none'
      continue
    }
    if (section === 'forbidden' && text.startsWith('- ')) {
      const val = unquote(text.slice(2))
      if (val) forbiddenTerms.push(val)
    } else if (section === 'terms') {
      if (text.startsWith('- ') && indent <= 4) {
        sub = 'none'
        const rest = text.slice(2).trim()
        const mCan = rest.match(/^canonical\s*:\s*(.+)$/)
        if (mCan?.[1]) {
          cur = { canonical: unquote(mCan[1]), aliases: [], forbiddenVariants: [] }
          terms.push(cur)
        } else if (rest.startsWith('{') && rest.endsWith('}')) {
          const can = rest.match(/canonical\s*:\s*("[^"]*"|'[^']*'|[^,}]+)/)?.[1]
          if (can) {
            cur = {
              canonical: unquote(can),
              aliases: parseArr(rest.match(/aliases\s*:\s*(\[[^\]]*\])/)?.[1] ?? ''),
              forbiddenVariants: parseArr(rest.match(/(?:forbidden_variants|forbiddenVariants)\s*:\s*(\[[^\]]*\])/)?.[1] ?? ''),
            }
            terms.push(cur)
          }
        }
      } else if (cur) {
        if (/^canonical\s*:/.test(text)) cur.canonical = unquote(text.slice(text.indexOf(':') + 1))
        else if (/^aliases\s*:/.test(text)) {
          const after = text.slice(text.indexOf(':') + 1).trim()
          if (after.startsWith('[')) {
            cur.aliases = parseArr(after)
            sub = 'none'
          } else sub = 'aliases'
        } else if (/^(?:forbidden_variants|forbiddenVariants)\s*:/.test(text)) {
          const after = text.slice(text.indexOf(':') + 1).trim()
          if (after.startsWith('[')) {
            cur.forbiddenVariants = parseArr(after)
            sub = 'none'
          } else sub = 'fv'
        } else if (text.startsWith('- ')) {
          const val = unquote(text.slice(2))
          if (val && sub === 'aliases') (cur.aliases ??= []).push(val)
          if (val && sub === 'fv') (cur.forbiddenVariants ??= []).push(val)
        }
      }
    }
  }
  return { terms: terms.filter((t) => Boolean(t.canonical)), forbiddenTerms }
}

export function lintMarkdownText(params: {
  fileLabel: string
  content: string
  forbiddenTerms: readonly string[]
  glossaryAliasMap: ReadonlyMap<string, string>
  forbiddenVariants: ReadonlyArray<readonly [string, string]>
  ngramSize: number
  ngramThreshold: number
  entityOverlapMin: number
  checkPlaceholders: boolean
}): DocLintIssue[] {
  const issues: DocLintIssue[] = []
  const lines = params.content.replace(/\r\n/g, '\n').split('\n')

  let inFence = false
  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1
    const line = lines[i]!
    if (FENCE_RE.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue

    if (params.checkPlaceholders) {
      for (const m of line.matchAll(PLACEHOLDER_RE)) {
        const token = m[0]
        issues.push({
          file: params.fileLabel,
          line: lineNo,
          rule: 'unresolved-placeholder',
          severity: 'error',
          matched: token,
          message: `Unresolved placeholder detected: '${token}'`,
          snippet: makeSnippet(line),
        })
      }
    }

    for (const phrase of params.forbiddenTerms) {
      if (phrase && line.includes(phrase)) {
        issues.push({
          file: params.fileLabel,
          line: lineNo,
          rule: 'forbidden-term',
          severity: 'error',
          matched: phrase,
          message: `Forbidden term detected: '${phrase}'`,
          snippet: makeSnippet(line),
        })
      }
    }

    for (const [variant, canonical] of params.forbiddenVariants) {
      if (variant && line.includes(variant)) {
        issues.push({
          file: params.fileLabel,
          line: lineNo,
          rule: 'glossary-forbidden-variant',
          severity: 'error',
          matched: variant,
          message: `Forbidden glossary variant '${variant}' (use canonical '${canonical}')`,
          snippet: makeSnippet(line),
        })
      }
    }
  }

  const groups = segmentMarkdownGroups(lines)
  const severeNgramThreshold = Math.max(params.ngramThreshold + 0.15, 0.6)
  const minNormChars = Math.max(params.ngramSize + 1, 12)

  for (const group of groups) {
    for (let i = 1; i < group.length; i += 1) {
      const prev = group[i - 1]!
      const curr = group[i]!

      const normPrev = normalizeForNgrams(prev.text)
      const normCurr = normalizeForNgrams(curr.text)
      if (normPrev.length >= minNormChars && normCurr.length >= minNormChars) {
        const sim = jaccardSimilarity(
          charNgrams(normPrev, params.ngramSize),
          charNgrams(normCurr, params.ngramSize),
        )
        if (sim >= params.ngramThreshold) {
          issues.push({
            file: params.fileLabel,
            line: curr.line,
            prevLine: prev.line,
            rule: 'adjacent-ngram-overlap',
            severity: sim >= severeNgramThreshold ? 'error' : 'warning',
            similarity: Number(sim.toFixed(3)),
            message: `Adjacent ${curr.kind}s (lines ${prev.line} & ${curr.line}) have high ${params.ngramSize}-gram Jaccard overlap (${sim.toFixed(2)} >= ${params.ngramThreshold.toFixed(2)})`,
            snippet: makeSnippet(curr.text),
          })
        }
      }

      const prevEnts = extractEntities(prev.text, params.glossaryAliasMap)
      const currEnts = extractEntities(curr.text, params.glossaryAliasMap)
      const shared = [...prevEnts].filter((e) => currEnts.has(e)).sort()
      if (shared.length >= params.entityOverlapMin) {
        issues.push({
          file: params.fileLabel,
          line: curr.line,
          prevLine: prev.line,
          rule: 'adjacent-entity-overlap',
          severity: 'error',
          sharedEntities: shared,
          message: `Adjacent ${curr.kind}s (lines ${prev.line} & ${curr.line}) repeat ${shared.length} entities/systems: ${shared.join(', ')}`,
          snippet: makeSnippet(curr.text),
        })
      }
    }
  }

  return issues
}

function assertCleanRelativePath(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.includes('\0') || /^[a-zA-Z]:/.test(trimmed) || path.isAbsolute(trimmed)) {
    throw new Error(`Path must be relative inside project sandbox: ${JSON.stringify(raw)}`)
  }
  const segments = trimmed.split(/[\\/]+/).filter(Boolean)
  if (segments.length === 0 || segments.some((s) => s === '..')) {
    throw new Error(`Path traversal is not allowed: ${JSON.stringify(raw)}`)
  }
  return trimmed
}

async function resolveSafeTargetPath(sandboxDir: string, relPath: string): Promise<string> {
  const resolved = path.resolve(sandboxDir, assertCleanRelativePath(relPath))
  await assertPathSafelyInsideRoot(sandboxDir, resolved)
  return resolved
}

async function collectFilesUnderDir(
  sandboxDir: string,
  dirPath: string,
  out: string[],
  seen: Set<string>,
): Promise<void> {
  if (out.length >= MAX_LINT_FILES) return
  const entries = (await readdir(dirPath, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    if (out.length >= MAX_LINT_FILES) break
    if (entry.name.startsWith('.')) continue
    const full = path.join(dirPath, entry.name)
    if (!(await isPathSafelyInsideRoot(sandboxDir, full))) continue
    if (entry.isDirectory()) {
      await collectFilesUnderDir(sandboxDir, full, out, seen)
    } else if (entry.isFile() && LINTABLE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      if (!seen.has(full)) {
        seen.add(full)
        out.push(full)
      }
    }
  }
}

export async function runSandboxDocLint(options: DocLintOptions): Promise<DocLintResult> {
  const sandboxRoot = path.resolve(options.sandboxDir)
  const projectConfig = await loadProjectDocCiConfig(sandboxRoot)
  const ngramSize = Math.max(2, options.ngramSize ?? 3)
  const ngramThreshold = options.ngramThreshold ?? projectConfig?.maxAdjacentOverlap ?? 0.45
  const entityOverlapMin = Math.max(2, options.entityOverlapMin ?? projectConfig?.minRepeatedEntities ?? 3)
  const checkPlaceholders = options.checkPlaceholders !== false
  const strict = Boolean(options.strict)

  const configGlossaryTerms: GlossaryTermEntry[] = (projectConfig?.glossary ?? []).map((item) =>
    typeof item === 'string' ? { canonical: item } : item,
  )
  const allGlossaryTerms: GlossaryTermEntry[] = [...configGlossaryTerms, ...(options.glossaryTerms ?? [])]
  const glossaryForbiddenTerms: string[] = []

  if (options.glossaryPath) {
    const absGlossary = await resolveSafeTargetPath(sandboxRoot, options.glossaryPath)
    const parsed = parseGlossaryFileContent(await readFile(absGlossary, 'utf8'))
    allGlossaryTerms.push(...parsed.terms)
    glossaryForbiddenTerms.push(...parsed.forbiddenTerms)
  }

  const glossaryAliasMap = new Map<string, string>()
  const forbiddenVariants: Array<[string, string]> = []
  for (const entry of allGlossaryTerms) {
    const canonical = entry.canonical.trim()
    if (!canonical) continue
    glossaryAliasMap.set(canonical, canonical)
    for (const alias of entry.aliases ?? []) if (alias.trim()) glossaryAliasMap.set(alias.trim(), canonical)
    for (const fv of entry.forbiddenVariants ?? []) if (fv.trim()) forbiddenVariants.push([fv.trim(), canonical])
  }

  const allowedSet = new Set(
    [...(projectConfig?.allowedTerms ?? []), ...(options.allowedTerms ?? [])].map((s) => s.trim()).filter(Boolean),
  )
  const mergedForbidden = [
    ...DEFAULT_FORBIDDEN_TERMS,
    ...(projectConfig?.forbiddenTerms ?? []),
    ...glossaryForbiddenTerms,
    ...(options.forbiddenTerms ?? []).map((s) => s.trim()).filter(Boolean),
  ].filter((term) => term && !allowedSet.has(term))
  const forbiddenTerms = [...new Set(mergedForbidden)]

  const issues: DocLintIssue[] = []
  const targetFiles: string[] = []
  const seen = new Set<string>()

  for (const rel of options.paths) {
    const abs = await resolveSafeTargetPath(sandboxRoot, rel)
    let st
    try {
      st = await lstat(abs)
    } catch {
      issues.push({
        file: rel.replace(/\\/g, '/'),
        line: 1,
        rule: 'file-not-found',
        severity: 'error',
        message: `Target path does not exist: ${rel}`,
      })
      continue
    }
    if (st.isSymbolicLink()) throw new Error(`Symlink target is not allowed: ${rel}`)
    if (st.isDirectory()) await collectFilesUnderDir(sandboxRoot, abs, targetFiles, seen)
    else if (st.isFile() && !seen.has(abs)) {
      seen.add(abs)
      targetFiles.push(abs)
    }
  }

  const filesChecked: string[] = []
  for (const absFile of targetFiles) {
    const relLabel = path.relative(sandboxRoot, absFile).replace(/\\/g, '/')
    const st = await lstat(absFile)
    if (st.size > MAX_LINT_FILE_BYTES) {
      issues.push({
        file: relLabel,
        line: 1,
        rule: 'file-skipped',
        severity: 'warning',
        message: `Skipped oversized file (${st.size} bytes > ${MAX_LINT_FILE_BYTES} bytes)`,
      })
      continue
    }
    filesChecked.push(relLabel)
    issues.push(
      ...lintMarkdownText({
        fileLabel: relLabel,
        content: await readFile(absFile, 'utf8'),
        forbiddenTerms,
        glossaryAliasMap,
        forbiddenVariants,
        ngramSize,
        ngramThreshold,
        entityOverlapMin,
        checkPlaceholders,
      }),
    )
  }

  const errors = issues.filter((i) => i.severity === 'error').length
  const warnings = issues.filter((i) => i.severity === 'warning').length
  return {
    ok: errors === 0 && (!strict || warnings === 0),
    strict,
    configLoaded: projectConfig !== null,
    filesChecked,
    summary: { errors, warnings, total: issues.length },
    issues,
  }
}
