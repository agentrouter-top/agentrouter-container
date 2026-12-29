// Linked Master Document section stitching, `{{fact.*}}` interpolation,
// `#181`-aligned unresolved placeholder scanning, and line-accurate sourceMap generation.

import path from 'node:path'
import {
  COMPLIANCE_MATRIX_TOKEN_RE,
  DATA_TABLE_TOKEN_RE,
  DATA_TOKEN_RE,
  DEFAULT_PLACEHOLDER_RE,
  renderComplianceMatrixMarkdown,
  renderMarkdownDataTable,
  type MasterDocSourceMapEntry,
  type RequirementRecord,
  type StructuredDataTable,
} from '@agentrouter-top/container-protocol'
import { stripMarkdownFrontmatter } from '../simple-yaml.ts'
import { asString, stripUtf8Bom } from './manifest-facts.ts'
import {
  MAX_UNRESOLVED_PLACEHOLDERS,
  type RawSectionInput,
} from './types.ts'

const FACT_REF_TOKEN_RE = /^\{\{\s*(?:fact|data)\.[\u4e00-\u9fffA-Za-z0-9_.-]+\s*\}\}$/

export function interpolateFacts(
  text: string,
  facts: Record<string, string>,
  unresolvedRefs: Set<string>,
  opts?: {
    dataScalars?: Record<string, string>
    dataTables?: ReadonlyMap<string, StructuredDataTable>
    requirements?: readonly RequirementRecord[]
  },
): { rendered: string; factsUsed: string[] } {
  const used = new Set<string>()
  let rendered = text.replace(/\{\{\s*fact\.([\u4e00-\u9fffA-Za-z0-9_.-]+)\s*\}\}/g, (full, key: string) => {
    if (Object.prototype.hasOwnProperty.call(facts, key)) {
      used.add(key)
      return facts[key]!
    }
    unresolvedRefs.add(`fact.${key}`)
    return full
  })
  const dataScalars = opts?.dataScalars
  rendered = rendered.replace(new RegExp(DATA_TOKEN_RE.source, DATA_TOKEN_RE.flags), (full, key: string) => {
    if (dataScalars && Object.prototype.hasOwnProperty.call(dataScalars, key)) {
      used.add(`data.${key}`)
      return dataScalars[key]!
    }
    if (Object.prototype.hasOwnProperty.call(facts, key)) {
      used.add(`data.${key}`)
      return facts[key]!
    }
    unresolvedRefs.add(`data.${key}`)
    return full
  })
  const dataTables = opts?.dataTables
  rendered = rendered.replace(
    new RegExp(DATA_TABLE_TOKEN_RE.source, DATA_TABLE_TOKEN_RE.flags),
    (full, name: string, colsRaw?: string) => {
      const tbl = dataTables?.get(name)
      if (!tbl) {
        unresolvedRefs.add(`data_table:${name}`)
        return full
      }
      const cols = colsRaw ? colsRaw.split(",").map((c) => c.trim()).filter(Boolean) : undefined
      used.add(`data_table:${name}`)
      return renderMarkdownDataTable(tbl, cols)
    },
  )
  rendered = rendered.replace(
    new RegExp(COMPLIANCE_MATRIX_TOKEN_RE.source, COMPLIANCE_MATRIX_TOKEN_RE.flags),
    (full, argRaw?: string) => {
      if (!opts?.requirements || opts.requirements.length === 0) {
        unresolvedRefs.add("compliance_matrix")
        return full
      }
      const arg = (argRaw ?? "").trim()
      const mandatoryOnly = arg === "mandatory"
      const category = arg.startsWith("category=") ? arg.slice("category=".length).trim() : undefined
      used.add("compliance_matrix")
      return renderComplianceMatrixMarkdown(opts.requirements, { mandatoryOnly, category }).trimEnd()
    },
  )
  return { rendered, factsUsed: [...used] }
}

/**
 * Scan rendered Markdown outside CommonMark fenced code blocks for unresolved placeholders
 * using `@agentrouter-top/container-protocol`'s `DEFAULT_PLACEHOLDER_RE` (aligned with #181:
 * `[待替换：...]`, `【待补充】`, `【待确认】`, `【待完善】`, `【待核实】`, `[TBD]`, `XX万元`, etc.).
 * Skips `{{fact.*}}` tokens because `interpolateFacts()` tracks those separately as `fact.<key>`.
 */
export function detectUnresolvedPlaceholders(markdown: string): string[] {
  const found: string[] = []
  const seen = new Set<string>()
  const normalized = stripUtf8Bom(markdown).replace(/\r\n?/g, '\n')
  const re = new RegExp(DEFAULT_PLACEHOLDER_RE.source, DEFAULT_PLACEHOLDER_RE.flags)

  let activeFenceChar = ''
  let activeFenceLen = 0

  for (const line of normalized.split('\n')) {
    const trimmed = line.trimStart()
    if (!activeFenceChar) {
      const openMatch = trimmed.match(/^(`{3,}|~{3,})/)
      if (openMatch?.[1]) {
        activeFenceChar = openMatch[1][0]!
        activeFenceLen = openMatch[1].length
        continue
      }
    } else {
      const closeRe = new RegExp(`^${activeFenceChar === '`' ? '`' : '~'}{${activeFenceLen},}\\s*$`)
      if (closeRe.test(trimmed)) {
        activeFenceChar = ''
        activeFenceLen = 0
      }
      continue
    }

    re.lastIndex = 0
    for (const m of line.matchAll(re)) {
      const token = m[0]?.trim()
      if (!token || FACT_REF_TOKEN_RE.test(token)) continue
      if (seen.has(token)) continue
      seen.add(token)
      found.push(token)
      if (found.length >= MAX_UNRESOLVED_PLACEHOLDERS) return found
    }
  }

  return found
}

export function extractFirstHeading(markdown: string): string | null {
  for (const rawLine of stripUtf8Bom(markdown).split('\n')) {
    const match = rawLine.trim().match(/^#{1,6}\s+(.+?)\s*#*$/)
    if (match?.[1]) return match[1].trim()
  }
  return null
}

export function sanitizeCommentAttr(val: string): string {
  return val.replace(/["<>]/g, '').replace(/--/g, '-').trim()
}

export function sanitizeDocxBasename(raw: string): string {
  const cleaned = raw
    .replace(/\.docx$/i, '')
    .replace(/[/\\:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/\.\./g, '_')
    .trim()
  return (cleaned || 'master-document').slice(0, 100)
}

export function deriveSlugFromPath(relPath: string): string {
  const dir = path.posix.dirname(relPath)
  const base =
    dir && dir !== '.'
      ? path.posix.basename(dir)
      : path.posix.basename(relPath, path.posix.extname(relPath))
  return base.replace(/[^A-Za-z0-9._-]/g, '-').replace(/^-+|-+$/g, '') || 'master-doc'
}

export function stitchMasterDocSections(input: {
  docTitle: string
  sections: RawSectionInput[]
  facts: Record<string, string>
  unresolvedRefs: Set<string>
  dataScalars?: Record<string, string>
  dataTables?: ReadonlyMap<string, StructuredDataTable>
  requirements?: readonly RequirementRecord[]
}): {
  markdown: string
  sourceMap: MasterDocSourceMapEntry[]
} {
  const { docTitle, sections, facts, unresolvedRefs, dataScalars, dataTables, requirements } = input
  const parsedSections = sections.map((sec) => {
    const cleanedRaw = stripUtf8Bom(sec.rawText)
    const { frontmatter, body } = stripMarkdownFrontmatter(cleanedRaw)
    return {
      decl: sec.decl,
      file: sec.file,
      frontmatter,
      body: stripUtf8Bom(body).trim(),
    }
  })

  const lines: string[] = []
  const sourceMap: MasterDocSourceMapEntry[] = []

  const firstBodyStartsWithH1 =
    parsedSections.length > 0 && /^#\s+/.test(parsedSections[0]!.body)
  if (!firstBodyStartsWithH1) {
    lines.push(`# ${docTitle}`, '')
  }

  for (let i = 0; i < parsedSections.length; i += 1) {
    const entry = parsedSections[i]!
    const { rendered: renderedBody, factsUsed } = interpolateFacts(
      entry.body,
      facts,
      unresolvedRefs,
      { dataScalars, dataTables, requirements },
    )
    const moduleId =
      entry.decl.moduleId ??
      asString(entry.frontmatter.module_id) ??
      asString(entry.frontmatter.moduleId) ??
      path.posix.basename(entry.file.path, path.posix.extname(entry.file.path))
    const rawSectionTitle =
      entry.decl.title ??
      asString(entry.frontmatter.title) ??
      extractFirstHeading(renderedBody) ??
      moduleId
    const { rendered: sectionTitle } = interpolateFacts(rawSectionTitle, facts, unresolvedRefs)
    const fullSectionPath = `${entry.file.area}/${entry.file.path}`

    for (const placeholder of detectUnresolvedPlaceholders(renderedBody)) {
      unresolvedRefs.add(`placeholder:${placeholder}`)
    }

    const startLine = lines.length + 1
    lines.push(
      `<!-- master-doc:section moduleId="${sanitizeCommentAttr(moduleId)}" path="${sanitizeCommentAttr(fullSectionPath)}" -->`,
    )
    if (!/^#{1,6}\s+/.test(renderedBody)) {
      lines.push(`## ${sectionTitle}`, '')
    }
    if (renderedBody.length > 0) {
      for (const bodyLine of renderedBody.split('\n')) {
        lines.push(bodyLine)
      }
    }
    const endLine = lines.length

    sourceMap.push({
      moduleId,
      path: fullSectionPath,
      title: sectionTitle,
      startLine,
      endLine,
      factsUsed,
    })

    if (i < parsedSections.length - 1) {
      lines.push('')
    }
  }

  return {
    markdown: `${lines.join('\n').trimEnd()}\n`,
    sourceMap,
  }
}
