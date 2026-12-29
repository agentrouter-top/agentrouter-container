// HTML-Like Linked Master Document Resolver & OOXML (.docx) Compiler facade.
// Orchestrates project-space manifest discovery, fact loading, BOM-safe chapter stitching,
// `#181`-aligned placeholder scanning, and `.docx` compilation via modular `./master-doc/*` helpers.

import {
  SafeRelativePathSchema,
  type MasterDocResponse,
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
import { createSafeRecord, parseSimpleYaml } from './simple-yaml.ts'
import {
  flattenFactsValue,
  parseFactFileText,
  parseManifestObject,
  stripUtf8Bom,
} from './master-doc/manifest-facts.ts'
import { loadCloudMasterDocDataBindings } from './master-doc/data-binding.ts'
import { findManifestRecord, lookupFilesForRef } from './master-doc/path-resolver.ts'
import { resolveMasterDocRefFiles } from './master-doc/vault-ref-resolver.ts'
import {
  deriveSlugFromPath,
  detectUnresolvedPlaceholders,
  interpolateFacts,
  sanitizeDocxBasename,
  stitchMasterDocSections,
} from './master-doc/stitcher.ts'
import {
  CompileMasterDocBodySchema,
  DOCX_MIME,
  makeEmptyMasterDocResponse,
  type RawSectionInput,
  type SpaceFileRecord,
} from './master-doc/types.ts'

export { parseSimpleYaml, stripUtf8Bom, detectUnresolvedPlaceholders }

export class MasterDocCompilerDomain {
  private readonly ctx: StoreDomainContext

  constructor(ctx: StoreDomainContext) {
    this.ctx = ctx
  }

  private async loadAllowedSpaceFiles(projectId: string, hideWorking: boolean): Promise<SpaceFileRecord[]> {
    const allowedAreas: SandboxArea[] = hideWorking ? ['deliverables'] : ['deliverables', 'working']
    const { rows } = await this.ctx.pool.query(
      `SELECT id, area, path, filename, mime_type, sha256, storage_rel_path,
              COALESCE(updated_at, created_at) AS sort_ts
       FROM sandbox_files
       WHERE project_id = $1 AND purged_at IS NULL AND deleted_at IS NULL AND area = ANY($2::text[])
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

  private async readTextFile(file: SpaceFileRecord): Promise<string> {
    const bytes = await this.ctx.storage.readStoredFile(file.storageRelPath, file.sha256)
    return stripUtf8Bom(Buffer.from(bytes).toString('utf8'))
  }

  async resolveProjectMasterDoc(
    projectId: string,
    expectedSubject?: string | ProjectAccessContext,
    options: { manifestPath?: string } = {},
  ): Promise<MasterDocResponse> {
    const project = await this.ctx.getProjectOrThrow(projectId, expectedSubject)
    const hideWorking = shouldHideWorkingArea(project, expectedSubject)
    const allowedFiles = await this.loadAllowedSpaceFiles(project.id, hideWorking)

    let manifestFile = findManifestRecord(allowedFiles, hideWorking, options.manifestPath)
    if (!manifestFile) return makeEmptyMasterDocResponse()

    let manifest = parseManifestObject(parseSimpleYaml(await this.readTextFile(manifestFile)))
    if (manifest.sections.length === 0 && manifest.linkedManifestPath) {
      const linked = lookupFilesForRef(
        allowedFiles, manifestFile.area, manifestFile.path,
        manifest.linkedManifestPath, hideWorking, 'master_doc',
      )
      if (linked[0]) {
        manifestFile = linked[0]
        manifest = parseManifestObject(parseSimpleYaml(await this.readTextFile(manifestFile)))
      }
    }

    const facts: Record<string, string> = createSafeRecord() as Record<string, string>
    const unresolvedRefs = new Set<string>()
    const refBase = {
      ctx: this.ctx, ownerSubject: project.subject, allowedFiles,
      manifestArea: manifestFile.area, manifestRelPath: manifestFile.path,
      hideWorking, unresolvedRefs,
    }
    for (const factRef of manifest.factsImport) {
      const matched = await resolveMasterDocRefFiles({ ...refBase, rawRef: factRef, allowGlob: true, label: 'facts_import' })
      if (matched.length === 0) {
        if (!unresolvedRefs.has(`vault_draft_ref:${factRef.trim()}`)) unresolvedRefs.add(`facts_import:${factRef}`)
        continue
      }
      for (const ff of matched) parseFactFileText(ff, await this.readTextFile(ff), facts, unresolvedRefs)
    }
    flattenFactsValue(manifest.inlineFacts, '', facts)

    const cloudData = await loadCloudMasterDocDataBindings(allowedFiles, (f) => this.readTextFile(f))
    const { rendered: docTitle } = interpolateFacts(manifest.title ?? project.title, facts, unresolvedRefs, { dataScalars: cloudData.dataScalars })
    const docId = manifest.docId ?? deriveSlugFromPath(manifestFile.path)
    const version = manifest.version ?? 'v1.0'
    const rawSections: RawSectionInput[] = []
    for (const secDecl of manifest.sections) {
      const hits = await resolveMasterDocRefFiles({ ...refBase, rawRef: secDecl.path, allowGlob: false, label: 'sections' })
      if (!hits[0]) {
        if (!unresolvedRefs.has(`vault_draft_ref:${secDecl.path.trim()}`)) unresolvedRefs.add(`section:${secDecl.path}`)
        continue
      }
      rawSections.push({ decl: secDecl, file: hits[0], rawText: await this.readTextFile(hits[0]) })
    }

    const { markdown, sourceMap } = stitchMasterDocSections({
      docTitle, sections: rawSections, facts, unresolvedRefs,
      dataScalars: cloudData.dataScalars,
      dataTables: cloudData.dataTables,
      requirements: cloudData.requirements,
    })
    const plainFacts: Record<string, string> = {}
    for (const [k, v] of Object.entries(facts)) plainFacts[k] = v

    return {
      available: true,
      manifestPath: `${manifestFile.area}/${manifestFile.path}`,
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
    options: { saveForJson?: boolean; maxProjectStorageBytes?: number } = {},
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
      throw new HttpError(404, 'master_doc_not_found', 'No linked master document manifest found in this project')
    }

    const title = resolved.title || project.title
    const version = resolved.version ?? 'v1.0'
    const docxBuffer = await markdownToDocxBuffer({ markdown: resolved.markdown, title, version })
    const filename = `${sanitizeDocxBasename(body.filename || title || resolved.docId || 'master-document')}.docx`

    let savedFile: SandboxFile | null = null
    let downloadUrl: string | null = null
    if (Boolean(body.saveToDeliverables || options.saveForJson)) {
      const projRes = await this.ctx.pool.query(`SELECT purged_at FROM projects WHERE id = $1`, [projectId])
      if (projRes.rows[0]?.purged_at) {
        throw new HttpError(409, 'project_purged', `Project ${projectId} has been purged`)
      }
      const targetArea: SandboxArea =
        project.deliveryReleaseMode === 'manual_release' ? 'working' : 'deliverables'
      savedFile = await this.ctx.uploadFile({
        projectId,
        expectedSubject,
        area: targetArea,
        relativePath: SafeRelativePathSchema.parse(`compiled/${filename}`),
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
