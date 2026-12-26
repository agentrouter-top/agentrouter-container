// HTML-Like Linked Master Document Resolver & OOXML (.docx) Compiler.
// Resolves declarative `document.yaml` / `doc-engineering/project.yaml` manifests strictly within
// a single project's allowed Cloud Space (`deliverables/` first, then `working/` when permitted),
// loads `facts_import` (`00-facts/*`) + linked `sections[]`, interpolates `{{fact.<key>}}`,
// stitches ONE cohesive Markdown document with section anchors + line-accurate `sourceMap`,
// and compiles publication-grade OOXML `.docx` via `markdownToDocxBuffer`.

import path from 'node:path'
import { z } from 'zod'
import {
  SafeRelativePathSchema,
  type MasterDocResponse,
  type MasterDocSourceMapEntry,
  type SandboxArea,
  type SandboxFile,
} from '@agentrouter-top/container-protocol'
import { markdownToDocxBuffer } from '../../docx-export.ts'
import { HttpError } from '../../errors.ts'
import {
  shouldHideWorkingArea,
  type ProjectAccessContext,
  type StoreDomainContext,
} from '../shared/types.ts'
import {
  FORBIDDEN_YAML_KEYS,
  MAX_YAML_DEPTH,
  createSafeRecord,
  parseSimpleYaml,
  sanitizeParsedJson,
  stripMarkdownFrontmatter,
} from './simple-yaml.ts'

export { parseSimpleYaml }

const DOCX_MIME =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

const MAX_SECTION_COUNT = 200
const MAX_FACT_FILES = 100
const MAX_FACT_ENTRIES = 10_000

const CompileMasterDocBodySchema = z
  .object({
    manifestPath: z.string().trim().min(1).max(256).optional(),
    saveToDeliverables: z.boolean().optional().default(false),
    filename: z.string().trim().min(1).max(180).optional(),
  })
  .default({ saveToDeliverables: false })

interface SpaceFileRecord {
  id: string
  area: SandboxArea
  path: string
  filename: string
  mimeType: string
  sha256: string
  storageRelPath: string
  updatedAtMs: number
}

interface ParsedSectionDecl {
  moduleId?: string
  title?: string
  path: string
}

interface ParsedManifest {
  docId?: string
  title?: string
  version?: string
  factsImport: string[]
  inlineFacts: Record<string, unknown>
  sections: ParsedSectionDecl[]
  linkedManifestPath?: string
}

// ---- Strict Project-Space Path Safety & Resolution ------------------------------------------------------

function assertNoDangerousPathSyntax(raw: string, label: string): string {
  const trimmed = raw.trim()
  if (
    !trimmed ||
    trimmed.includes('\0') ||
    trimmed.includes('\\') ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('~') ||
    /^[A-Za-z]:/.test(trimmed) ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ||
    /^file:/i.test(trimmed)
  ) {
    throw new HttpError(400, 'path_traversal_blocked', `Disallowed path in ${label}: "${raw}"`)
  }
  return trimmed
}

function resolveRefCandidates(input: {
  rawRef: string
  manifestArea: SandboxArea
  manifestRelPath: string
  hideWorking: boolean
  label: string
}): {
  explicitArea: SandboxArea | null
  isGlobDir: boolean
  candidates: string[]
} {
  const trimmed = assertNoDangerousPathSyntax(input.rawRef, input.label)

  let explicitArea: SandboxArea | null = null
  let workRef = trimmed
  if (workRef.startsWith('inputs/') || workRef === 'inputs') {
    throw new HttpError(
      400,
      'path_traversal_blocked',
      `Reference to inputs/ is not permitted in ${input.label}: "${input.rawRef}"`,
    )
  }
  if (workRef.startsWith('working/')) {
    if (input.hideWorking) {
      throw new HttpError(
        403,
        'working_area_hidden',
        'Working area references are forbidden in manual_release mode',
      )
    }
    explicitArea = 'working'
    workRef = workRef.slice('working/'.length)
  } else if (workRef.startsWith('deliverables/')) {
    explicitArea = 'deliverables'
    workRef = workRef.slice('deliverables/'.length)
  }

  let isGlobDir = false
  if (workRef.endsWith('/*')) {
    isGlobDir = true
    workRef = workRef.slice(0, -2)
  } else if (workRef.endsWith('/')) {
    isGlobDir = true
    workRef = workRef.slice(0, -1)
  }

  const rawSegments = workRef.split('/')
  const hasParentTraversal = rawSegments.some((s) => s === '..')
  const manifestDirSegments = input.manifestRelPath.includes('/')
    ? input.manifestRelPath.split('/').slice(0, -1)
    : []

  const stack = explicitArea ? [] : [...manifestDirSegments]
  for (const seg of rawSegments) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      if (stack.length === 0) {
        throw new HttpError(
          400,
          'path_traversal_blocked',
          `Path traversal outside project space blocked in ${input.label}: "${input.rawRef}"`,
        )
      }
      stack.pop()
      continue
    }
    if (seg.includes('*') && !isGlobDir) {
      throw new HttpError(
        400,
        'path_traversal_blocked',
        `Unsupported wildcard in ${input.label}: "${input.rawRef}"`,
      )
    }
    stack.push(seg)
  }

  const resolvedFromManifest = stack.join('/')
  const candidates: string[] = []
  const pushUnique = (p: string) => {
    if (p && !candidates.includes(p)) candidates.push(p)
  }

  if (resolvedFromManifest) pushUnique(resolvedFromManifest)

  if (!hasParentTraversal && !explicitArea) {
    const directClean = rawSegments.filter((s) => s && s !== '.').join('/')
    pushUnique(directClean)
    const modIdx = manifestDirSegments.indexOf('02-modules')
    if (modIdx > 0) {
      const rootPrefix = manifestDirSegments.slice(0, modIdx).join('/')
      pushUnique(`${rootPrefix}/${directClean}`)
    }
  }

  return { explicitArea, isGlobDir, candidates }
}

// ---- Fact Flattening & Manifest Parsing -----------------------------------------------------------------

function flattenFactsValue(
  value: unknown,
  prefix: string,
  target: Record<string, string>,
  depth = 0,
): void {
  if (depth > MAX_YAML_DEPTH || Object.keys(target).length >= MAX_FACT_ENTRIES) return
  if (value === null || value === undefined) return
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    if (prefix) target[prefix] = String(value)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (Object.keys(target).length >= MAX_FACT_ENTRIES) break
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const rec = item as Record<string, unknown>
        const rawId = rec.id ?? rec.key ?? rec.code
        if (typeof rawId === 'string' && rawId.trim()) {
          const id = rawId.trim()
          const primaryVal = rec.value ?? rec.title ?? rec.name ?? rec.label
          if (
            typeof primaryVal === 'string' ||
            typeof primaryVal === 'number' ||
            typeof primaryVal === 'boolean'
          ) {
            target[id] = String(primaryVal)
            if (prefix) target[`${prefix}.${id}`] = String(primaryVal)
          }
          for (const [k, v] of Object.entries(rec)) {
            if (FORBIDDEN_YAML_KEYS.has(k)) continue
            flattenFactsValue(v, `${id}.${k}`, target, depth + 1)
            if (prefix) flattenFactsValue(v, `${prefix}.${id}.${k}`, target, depth + 1)
          }
        }
      }
    }
    return
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_YAML_KEYS.has(k)) continue
      const nextPrefix = prefix ? `${prefix}.${k}` : k
      flattenFactsValue(v, nextPrefix, target, depth + 1)
    }
  }
}

function asString(val: unknown): string | undefined {
  if (typeof val === 'string' && val.trim()) return val.trim()
  if (typeof val === 'number' || typeof val === 'boolean') return String(val)
  return undefined
}

function parseManifestObject(raw: unknown): ParsedManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(
      400,
      'invalid_master_doc_manifest',
      'Master document manifest must be a YAML mapping',
    )
  }
  const rec = raw as Record<string, unknown>
  const docId = asString(rec.doc_id) ?? asString(rec.docId) ?? asString(rec.id)
  const title = asString(rec.title) ?? asString(rec.name)
  const version = asString(rec.version)

  const factsImportRaw = rec.facts_import ?? rec.factsImport ?? []
  const factsImport: string[] = []
  if (typeof factsImportRaw === 'string' && factsImportRaw.trim()) {
    factsImport.push(factsImportRaw.trim())
  } else if (Array.isArray(factsImportRaw)) {
    for (const entry of factsImportRaw) {
      if (typeof entry === 'string' && entry.trim()) {
        factsImport.push(entry.trim())
      } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const p =
          asString((entry as Record<string, unknown>).path) ??
          asString((entry as Record<string, unknown>).file)
        if (p) factsImport.push(p)
      }
    }
  }

  const inlineFacts =
    rec.facts && typeof rec.facts === 'object' && !Array.isArray(rec.facts)
      ? (rec.facts as Record<string, unknown>)
      : createSafeRecord()

  const rawSections = rec.sections ?? rec.modules ?? []
  const sections: ParsedSectionDecl[] = []
  if (Array.isArray(rawSections)) {
    for (const entry of rawSections.slice(0, MAX_SECTION_COUNT)) {
      if (typeof entry === 'string' && entry.trim()) {
        sections.push({ path: entry.trim() })
      } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const s = entry as Record<string, unknown>
        const secPath = asString(s.path) ?? asString(s.file) ?? asString(s.src)
        if (!secPath) continue
        sections.push({
          moduleId: asString(s.moduleId) ?? asString(s.module_id) ?? asString(s.id),
          title: asString(s.title) ?? asString(s.label),
          path: secPath,
        })
      }
    }
  }

  let linkedManifestPath =
    asString(rec.master_doc) ?? asString(rec.masterDoc) ?? asString(rec.manifest)
  if (!linkedManifestPath && Array.isArray(rec.documents)) {
    for (const d of rec.documents) {
      if (typeof d === 'string' && /\.ya?ml$/i.test(d.trim())) {
        linkedManifestPath = d.trim()
        break
      }
      if (d && typeof d === 'object' && !Array.isArray(d)) {
        const dRec = d as Record<string, unknown>
        const candidate = asString(dRec.manifest) ?? asString(dRec.path)
        if (candidate && /\.ya?ml$/i.test(candidate)) {
          linkedManifestPath = candidate
          break
        }
      }
    }
  }

  return {
    docId,
    title,
    version,
    factsImport: factsImport.slice(0, MAX_FACT_FILES),
    inlineFacts,
    sections,
    linkedManifestPath,
  }
}

function interpolateFacts(
  text: string,
  facts: Record<string, string>,
  unresolvedRefs: Set<string>,
): { rendered: string; factsUsed: string[] } {
  const used = new Set<string>()
  const rendered = text.replace(/\{\{\s*fact\.([A-Za-z0-9_.-]+)\s*\}\}/g, (full, key: string) => {
    if (Object.prototype.hasOwnProperty.call(facts, key)) {
      used.add(key)
      return facts[key]!
    }
    unresolvedRefs.add(`fact.${key}`)
    return full
  })
  return { rendered, factsUsed: [...used] }
}

function extractFirstHeading(markdown: string): string | null {
  for (const rawLine of markdown.split('\n')) {
    const match = rawLine.trim().match(/^#{1,6}\s+(.+?)\s*#*$/)
    if (match?.[1]) return match[1].trim()
  }
  return null
}

function sanitizeCommentAttr(val: string): string {
  return val.replace(/["<>]/g, '').replace(/--/g, '-').trim()
}

function sanitizeDocxBasename(raw: string): string {
  const cleaned = raw
    .replace(/\.docx$/i, '')
    .replace(/[/\\:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/\.\./g, '_')
    .trim()
  return (cleaned || 'master-document').slice(0, 100)
}

function deriveSlugFromPath(relPath: string): string {
  const dir = path.posix.dirname(relPath)
  const base =
    dir && dir !== '.'
      ? path.posix.basename(dir)
      : path.posix.basename(relPath, path.posix.extname(relPath))
  return base.replace(/[^A-Za-z0-9._-]/g, '-').replace(/^-+|-+$/g, '') || 'master-doc'
}

// ---- Domain Service -------------------------------------------------------------------------------------

export class MasterDocCompilerDomain {
  private readonly ctx: StoreDomainContext

  constructor(ctx: StoreDomainContext) {
    this.ctx = ctx
  }

  private async loadAllowedSpaceFiles(
    projectId: string,
    hideWorking: boolean,
  ): Promise<SpaceFileRecord[]> {
    const allowedAreas: SandboxArea[] = hideWorking
      ? ['deliverables']
      : ['deliverables', 'working']
    const { rows } = await this.ctx.pool.query(
      `SELECT id, area, path, filename, mime_type, sha256, storage_rel_path,
              COALESCE(updated_at, created_at) AS sort_ts
       FROM sandbox_files
       WHERE project_id = $1
         AND purged_at IS NULL
         AND deleted_at IS NULL
         AND area = ANY($2::text[])
       ORDER BY COALESCE(updated_at, created_at) DESC, created_at DESC`,
      [projectId, allowedAreas],
    )
    return rows.map((r) => ({
      id: String(r.id),
      area: String(r.area) as SandboxArea,
      path: String(r.path).replace(/^\/+/, ''),
      filename: String(r.filename),
      mimeType: String(r.mime_type),
      sha256: String(r.sha256),
      storageRelPath: String(r.storage_rel_path),
      updatedAtMs: r.sort_ts ? new Date(String(r.sort_ts)).getTime() : 0,
    }))
  }

  private findManifestRecord(
    files: SpaceFileRecord[],
    hideWorking: boolean,
    requestedManifestPath?: string,
  ): SpaceFileRecord | null {
    const areaPriority: SandboxArea[] = hideWorking
      ? ['deliverables']
      : ['deliverables', 'working']

    if (requestedManifestPath !== undefined) {
      const trimmed = assertNoDangerousPathSyntax(requestedManifestPath, 'manifestPath')
      if (trimmed.split('/').some((seg) => seg === '..')) {
        throw new HttpError(
          400,
          'path_traversal_blocked',
          `Path traversal blocked in manifestPath: "${requestedManifestPath}"`,
        )
      }
      if (trimmed.startsWith('inputs/')) {
        throw new HttpError(
          400,
          'path_traversal_blocked',
          'Master document manifest cannot live in inputs/',
        )
      }
      if (trimmed.startsWith('working/') && hideWorking) {
        throw new HttpError(
          403,
          'working_area_hidden',
          'Working area manifest is hidden in manual_release mode',
        )
      }
      let explicitArea: SandboxArea | null = null
      let rel = trimmed
      if (rel.startsWith('deliverables/')) {
        explicitArea = 'deliverables'
        rel = rel.slice('deliverables/'.length)
      } else if (rel.startsWith('working/')) {
        explicitArea = 'working'
        rel = rel.slice('working/'.length)
      }
      const searchAreas = explicitArea ? [explicitArea] : areaPriority
      for (const area of searchAreas) {
        const hit = files.find((f) => f.area === area && f.path === rel)
        if (hit) return hit
      }
      return null
    }

    const pickBest = (candidates: SpaceFileRecord[]): SpaceFileRecord | null => {
      if (candidates.length === 0) return null
      const sorted = [...candidates].sort((a, b) => {
        if (b.updatedAtMs !== a.updatedAtMs) return b.updatedAtMs - a.updatedAtMs
        if (a.path.length !== b.path.length) return a.path.length - b.path.length
        return a.path.localeCompare(b.path)
      })
      return sorted[0] ?? null
    }

    for (const area of areaPriority) {
      const inArea = files.filter((f) => f.area === area)
      const docManifests = inArea.filter((f) => /(?:^|\/)document\.ya?ml$/i.test(f.path))
      const bestDoc = pickBest(docManifests)
      if (bestDoc) return bestDoc

      const projectManifests = inArea.filter((f) =>
        /(?:^|\/)doc-engineering\/project\.ya?ml$/i.test(f.path),
      )
      const bestProject = pickBest(projectManifests)
      if (bestProject) return bestProject
    }

    return null
  }

  private lookupFilesForRef(
    files: SpaceFileRecord[],
    manifestArea: SandboxArea,
    manifestRelPath: string,
    rawRef: string,
    hideWorking: boolean,
    label: string,
  ): SpaceFileRecord[] {
    const { explicitArea, isGlobDir, candidates } = resolveRefCandidates({
      rawRef,
      manifestArea,
      manifestRelPath,
      hideWorking,
      label,
    })
    const areaOrder: SandboxArea[] = explicitArea
      ? [explicitArea]
      : hideWorking
        ? ['deliverables']
        : manifestArea === 'working'
          ? ['working', 'deliverables']
          : ['deliverables', 'working']

    if (isGlobDir) {
      const matched: SpaceFileRecord[] = []
      const seenPaths = new Set<string>()
      for (const area of areaOrder) {
        for (const prefix of candidates) {
          const dirPrefix = `${prefix}/`
          const hits = files
            .filter((f) => f.area === area && f.path.startsWith(dirPrefix))
            .sort((a, b) => a.path.localeCompare(b.path))
          for (const hit of hits) {
            if (!seenPaths.has(hit.path)) {
              seenPaths.add(hit.path)
              matched.push(hit)
            }
          }
        }
        if (matched.length > 0) break
      }
      return matched
    }

    for (const area of areaOrder) {
      for (const candidate of candidates) {
        const hit = files.find((f) => f.area === area && f.path === candidate)
        if (hit) return [hit]
      }
    }
    return []
  }

  private async readTextFile(file: SpaceFileRecord): Promise<string> {
    const bytes = await this.ctx.storage.readStoredFile(file.storageRelPath, file.sha256)
    return Buffer.from(bytes).toString('utf8')
  }

  async resolveProjectMasterDoc(
    projectId: string,
    expectedSubject?: string | ProjectAccessContext,
    options: { manifestPath?: string } = {},
  ): Promise<MasterDocResponse> {
    const project = await this.ctx.getProjectOrThrow(projectId, expectedSubject)
    const hideWorking = shouldHideWorkingArea(project, expectedSubject)
    const allowedFiles = await this.loadAllowedSpaceFiles(project.id, hideWorking)

    let manifestFile = this.findManifestRecord(allowedFiles, hideWorking, options.manifestPath)
    if (!manifestFile) {
      return {
        available: false,
        manifestPath: null,
        docId: null,
        title: null,
        version: null,
        markdown: '',
        sourceMap: [],
        facts: {},
        factsCount: 0,
        unresolvedRefs: [],
      }
    }

    let manifestRaw = parseSimpleYaml(await this.readTextFile(manifestFile))
    let manifest = parseManifestObject(manifestRaw)

    if (manifest.sections.length === 0 && manifest.linkedManifestPath) {
      const linkedHits = this.lookupFilesForRef(
        allowedFiles,
        manifestFile.area,
        manifestFile.path,
        manifest.linkedManifestPath,
        hideWorking,
        'master_doc',
      )
      if (linkedHits[0]) {
        manifestFile = linkedHits[0]
        manifestRaw = parseSimpleYaml(await this.readTextFile(manifestFile))
        manifest = parseManifestObject(manifestRaw)
      }
    }

    const facts: Record<string, string> = createSafeRecord() as Record<string, string>
    const unresolvedRefs = new Set<string>()

    for (const factRef of manifest.factsImport) {
      const matchedFactFiles = this.lookupFilesForRef(
        allowedFiles,
        manifestFile.area,
        manifestFile.path,
        factRef,
        hideWorking,
        'facts_import',
      )
      if (matchedFactFiles.length === 0) {
        unresolvedRefs.add(`facts_import:${factRef}`)
        continue
      }
      for (const ff of matchedFactFiles) {
        const text = await this.readTextFile(ff)
        const ext = path.posix.extname(ff.path).toLowerCase()
        if (ext === '.json') {
          try {
            flattenFactsValue(sanitizeParsedJson(JSON.parse(text), 0), '', facts)
          } catch {
            unresolvedRefs.add(`invalid_fact_file:${ff.area}/${ff.path}`)
          }
        } else if (ext === '.md' || ext === '.markdown') {
          const { frontmatter } = stripMarkdownFrontmatter(text)
          flattenFactsValue(frontmatter, '', facts)
        } else {
          try {
            flattenFactsValue(parseSimpleYaml(text), '', facts)
          } catch {
            unresolvedRefs.add(`invalid_fact_file:${ff.area}/${ff.path}`)
          }
        }
      }
    }

    flattenFactsValue(manifest.inlineFacts, '', facts)

    const rawDocTitle = manifest.title ?? project.title
    const { rendered: docTitle } = interpolateFacts(rawDocTitle, facts, unresolvedRefs)
    const docId = manifest.docId ?? deriveSlugFromPath(manifestFile.path)
    const version = manifest.version ?? 'v1.0'
    const manifestFullPath = `${manifestFile.area}/${manifestFile.path}`

    const lines: string[] = []
    const sourceMap: MasterDocSourceMapEntry[] = []

    const resolvedSections: Array<{
      decl: ParsedSectionDecl
      file: SpaceFileRecord
      frontmatter: Record<string, unknown>
      body: string
    }> = []

    for (const secDecl of manifest.sections) {
      const hits = this.lookupFilesForRef(
        allowedFiles,
        manifestFile.area,
        manifestFile.path,
        secDecl.path,
        hideWorking,
        'sections',
      )
      if (!hits[0]) {
        unresolvedRefs.add(`section:${secDecl.path}`)
        continue
      }
      const { frontmatter, body } = stripMarkdownFrontmatter(await this.readTextFile(hits[0]))
      resolvedSections.push({
        decl: secDecl,
        file: hits[0],
        frontmatter,
        body: body.trim(),
      })
    }

    const firstBodyStartsWithH1 =
      resolvedSections.length > 0 && /^#\s+/.test(resolvedSections[0]!.body)
    if (!firstBodyStartsWithH1) {
      lines.push(`# ${docTitle}`, '')
    }

    for (let i = 0; i < resolvedSections.length; i += 1) {
      const entry = resolvedSections[i]!
      const { rendered: renderedBody, factsUsed } = interpolateFacts(
        entry.body,
        facts,
        unresolvedRefs,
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

      if (i < resolvedSections.length - 1) {
        lines.push('')
      }
    }

    const plainFacts: Record<string, string> = {}
    for (const [k, v] of Object.entries(facts)) {
      plainFacts[k] = v
    }

    const markdown = `${lines.join('\n').trimEnd()}\n`
    return {
      available: true,
      manifestPath: manifestFullPath,
      docId,
      title: docTitle,
      version,
      markdown,
      sourceMap,
      facts: plainFacts,
      factsCount: Object.keys(plainFacts).length,
      unresolvedRefs: [...unresolvedRefs],
    }
  }

  async compileProjectMasterDoc(
    projectId: string,
    expectedSubject: string | ProjectAccessContext,
    rawBody: unknown,
    options: {
      saveForJson?: boolean
      maxProjectStorageBytes?: number
    } = {},
  ): Promise<{
    docxBuffer: Buffer
    filename: string
    manifestPath: string
    title: string
    version: string | null
    file: SandboxFile | null
    downloadUrl: string | null
  }> {
    const body = CompileMasterDocBodySchema.parse(rawBody ?? {})
    const project = await this.ctx.getProjectOrThrow(projectId, expectedSubject)
    const resolved = await this.resolveProjectMasterDoc(projectId, expectedSubject, {
      manifestPath: body.manifestPath,
    })

    if (!resolved.available || !resolved.manifestPath) {
      throw new HttpError(
        404,
        'master_doc_not_found',
        'No linked master document manifest found in this project',
      )
    }

    const title = resolved.title || project.title
    const version = resolved.version ?? 'v1.0'
    const docxBuffer = await markdownToDocxBuffer({
      markdown: resolved.markdown,
      title,
      version,
    })
    const filename = `${sanitizeDocxBasename(body.filename || title || resolved.docId || 'master-document')}.docx`

    let savedFile: SandboxFile | null = null
    let downloadUrl: string | null = null
    const shouldSave = Boolean(body.saveToDeliverables || options.saveForJson)

    if (shouldSave) {
      const projRes = await this.ctx.pool.query(`SELECT purged_at FROM projects WHERE id = $1`, [
        projectId,
      ])
      if (projRes.rows[0]?.purged_at) {
        throw new HttpError(409, 'project_purged', `Project ${projectId} has been purged`)
      }
      const targetArea: SandboxArea =
        project.deliveryReleaseMode === 'manual_release' ? 'working' : 'deliverables'
      const safeVersionSeg = version.replace(/[^A-Za-z0-9._-]/g, '_') || 'v1.0'
      const relativePath = SafeRelativePathSchema.parse(`compiled/${safeVersionSeg}/${filename}`)
      savedFile = await this.ctx.uploadFile({
        projectId,
        expectedSubject,
        area: targetArea,
        relativePath,
        filename,
        mimeType: DOCX_MIME,
        version,
        uploadedBy: 'agent',
        data: docxBuffer,
        allowLockedConsultUpload: true,
        maxProjectStorageBytes: options.maxProjectStorageBytes,
      })
      downloadUrl = `/api/container/v1/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(savedFile.id)}/download`
    }

    return {
      docxBuffer,
      filename,
      manifestPath: resolved.manifestPath,
      title,
      version,
      file: savedFile,
      downloadUrl,
    }
  }
}
