// Local FS Document CI Adapter (`packages/agent-bridge/src/doc-ci/runner.ts`).
// Loads local sandbox files (extracting readable text for .docx/.xlsx/.pptx/.pdf via office-extract),
// Vault snapshots, and Audience Persona files safely from disk, then delegates 100% of 8-rule
// evaluation to the pure shared core (`evaluateDocCi`) in `@agentrouter-top/container-protocol`.
import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import path from 'node:path'
import {
  MAX_DOC_CI_FILE_BYTES,
  evaluateDocCi,
  resolveEffectiveDocCiRules,
  type DocCiDocument,
  type DocCiResolvedPersona,
  type DocCiResult,
  type DocCiRuleConfig,
  type DocCiVaultSnapshotInfo,
  type VaultLinkEntry,
} from '@agentrouter-top/container-protocol'
import {
  loadDocProjectConfig,
  loadFactsFromFile,
  loadVaultLinks,
  resolveSafeSandboxFile,
} from '../doc-assembler.ts'
import {
  MAX_ALLOWED_CHARS,
  MAX_OFFICE_FILE_BYTES,
  extractOfficeBuffer,
  type OfficeFormat,
} from '../office-extract/index.ts'
import { loadSandboxDataBindings } from '../doc-data-sources.ts'
import { DEFAULT_FACTS_LEDGER_PATH, loadFactsLedger } from '../facts-ledger/store.ts'
import { isPathSafelyInsideRoot } from '../path-safety.ts'
import {
  augmentDocCiWithRequirementsAndData,
  type AugmentedDocCiResult,
} from './requirement-and-data-gate.ts'
import {
  collectFilesInDir,
  initBaselineDocCiConfig,
  loadDocCiConfig,
  resolveAudiencePersona,
} from './config.ts'

export interface ExternalCiTextTarget {
  label: string
  content: string
}

export interface DocCiRunOptions {
  sandboxDir: string
  configPath?: string
  paths?: readonly string[]
  externalTargets?: readonly ExternalCiTextTarget[]
  rulesOverride?: readonly DocCiRuleConfig[]
  failOnWarn?: boolean
  initBaseline?: boolean
  requirementsPath?: string
  ledgerPath?: string
  failOnNonMandatoryGaps?: boolean
  emitComplianceMatrix?: boolean
  complianceMatrixOutputPath?: string
}

export interface SandboxDocCiResult extends AugmentedDocCiResult {
  baselineInitialized?: boolean
}

const OFFICE_EXT_TO_FORMAT: Readonly<Record<string, OfficeFormat>> = {
  '.docx': 'docx',
  '.xlsx': 'xlsx',
  '.pptx': 'pptx',
  '.pdf': 'pdf',
}

const MAX_OFFICE_DOC_CI_PAGES = 20

function formatMarkdownTableRow(cells: readonly (string | number | boolean | null | undefined)[]): string {
  return `| ${cells.map((c) => String(c ?? '').replace(/\r?\n/g, ' ').replace(/\|/g, '｜').trim()).join(' | ')} |`
}

async function extractOfficeTextForDocCi(
  absFile: string,
  label: string,
  format: OfficeFormat,
): Promise<{ content: string; skipDetail?: string }> {
  const buf = await readFile(absFile)
  const lines: string[] = []

  if (format === 'docx') {
    let startIndex = 0
    let firstPage = true
    for (let page = 0; page < MAX_OFFICE_DOC_CI_PAGES; page += 1) {
      const res = extractOfficeBuffer(buf, label, 'docx', {
        startIndex,
        limit: 500,
        maxTableRows: 500,
        maxChars: MAX_ALLOWED_CHARS,
        includeComments: firstPage,
        includeHeadersFooters: firstPage,
      })
      if (res.format !== 'docx') break
      for (const p of res.paragraphs) {
        const txt = p.text.trim()
        if (!txt) continue
        if (p.headingLevel !== null && p.headingLevel >= 1 && p.headingLevel <= 6) {
          lines.push(`${'#'.repeat(p.headingLevel)} ${txt}`)
        } else {
          lines.push(txt)
        }
      }
      if (firstPage) {
        for (const tbl of res.tables) {
          if (tbl.headers.length > 0) {
            lines.push(formatMarkdownTableRow(tbl.headers))
            lines.push(`| ${tbl.headers.map(() => '---').join(' | ')} |`)
          }
          for (const row of tbl.rows) {
            lines.push(formatMarkdownTableRow(row))
          }
        }
        for (const hf of res.headersFooters) {
          if (hf.text.trim()) lines.push(hf.text.trim())
        }
        for (const c of res.comments) {
          if (c.text.trim()) lines.push(c.text.trim())
        }
        firstPage = false
      }
      const nextIdx = res.nextCursor?.startIndex
      if (!res.pagination.hasMore || nextIdx === undefined || nextIdx <= startIndex) break
      startIndex = nextIdx
    }
    return { content: lines.join('\n') }
  }

  if (format === 'xlsx') {
    const res = extractOfficeBuffer(buf, label, 'xlsx', {
      rowStart: 1,
      rowLimit: 500,
      maxCols: 200,
      maxChars: MAX_ALLOWED_CHARS,
    })
    if (res.format === 'xlsx') {
      for (const sheet of res.sheets) {
        lines.push(`## ${sheet.name}`)
        for (let rIdx = 0; rIdx < sheet.rows.length; rIdx += 1) {
          const row = sheet.rows[rIdx]!
          lines.push(formatMarkdownTableRow(row.values))
          if (rIdx === 0 && row.values.length > 0) {
            lines.push(`| ${row.values.map(() => '---').join(' | ')} |`)
          }
        }
      }
    }
    return { content: lines.join('\n') }
  }

  if (format === 'pptx') {
    const res = extractOfficeBuffer(buf, label, 'pptx', {
      slideStart: 1,
      maxChars: MAX_ALLOWED_CHARS,
    })
    if (res.format === 'pptx') {
      for (const slide of res.slides) {
        if (slide.title.trim()) lines.push(`## ${slide.title.trim()}`)
        for (const block of slide.textBlocks) {
          if (block.trim()) lines.push(block.trim())
        }
        for (const tbl of slide.tables) {
          if (tbl.headers.length > 0) {
            lines.push(formatMarkdownTableRow(tbl.headers))
            lines.push(`| ${tbl.headers.map(() => '---').join(' | ')} |`)
          }
          for (const row of tbl.rows) lines.push(formatMarkdownTableRow(row))
        }
        if (slide.speakerNotes.trim()) lines.push(slide.speakerNotes.trim())
      }
    }
    return { content: lines.join('\n') }
  }

  const res = extractOfficeBuffer(buf, label, 'pdf', {
    pageStart: 1,
    maxChars: MAX_ALLOWED_CHARS,
  })
  if (res.format === 'pdf') {
    if (res.error) {
      return { content: '', skipDetail: `Could not extract PDF text for ${label}: ${res.error}` }
    }
    for (const page of res.pages) {
      if (page.text.trim()) lines.push(page.text.trim())
    }
  }
  return { content: lines.join('\n') }
}

async function resolveLocalVaultSnapshots(
  sandboxRoot: string,
  vaultById: ReadonlyMap<string, VaultLinkEntry>,
): Promise<Map<string, DocCiVaultSnapshotInfo>> {
  const out = new Map<string, DocCiVaultSnapshotInfo>()
  for (const [id, entry] of vaultById) {
    if (!entry.localSnapshotPath) continue
    let absPath: string
    try {
      const resolved = await resolveSafeSandboxFile(sandboxRoot, entry.localSnapshotPath)
      absPath = resolved.absPath
    } catch {
      out.set(id, { exists: false, sha256: null, unsafe: true })
      continue
    }
    try {
      const st = await lstat(absPath)
      if (st.isSymbolicLink() || !(await isPathSafelyInsideRoot(sandboxRoot, absPath))) {
        out.set(id, { exists: false, sha256: null, unsafe: true })
      } else if (entry.sha256) {
        const actualSha = createHash('sha256').update(await readFile(absPath)).digest('hex')
        out.set(id, { exists: true, sha256: actualSha })
      } else {
        out.set(id, { exists: true, sha256: null })
      }
    } catch {
      out.set(id, { exists: false, sha256: null })
    }
  }
  return out
}

export async function runSandboxDocCi(options: DocCiRunOptions): Promise<SandboxDocCiResult> {
  const startedAt = Date.now()
  const sandboxRoot = path.resolve(options.sandboxDir)
  let baselineInitialized: boolean | undefined
  if (options.initBaseline) {
    const initRes = await initBaselineDocCiConfig(sandboxRoot, options.configPath)
    baselineInitialized = initRes.created
  }
  const loadedCfg = await loadDocCiConfig(sandboxRoot, options.configPath)

  const projectConfigPath = loadedCfg?.config.projectConfigPath
  const loadedProject = await loadDocProjectConfig(sandboxRoot, projectConfigPath).catch(() => null)
  const vaultLinksPath =
    loadedCfg?.config.vaultLinksPath ?? loadedProject?.config.vaultLinksPath
  const loadedVault = await loadVaultLinks(sandboxRoot, vaultLinksPath).catch(() => null)

  const effectiveRules = resolveEffectiveDocCiRules(
    loadedCfg?.config ?? null,
    options.rulesOverride,
  )
  const activeRules = effectiveRules.filter((r) => r.enabled && r.severity !== 'off')

  const documents: DocCiDocument[] = []
  const missingTargets: string[] = []
  const skippedTargets: Array<{ label: string; bytes?: number; maxBytes?: number; detail?: string }> = []
  const seenAbs = new Set<string>()

  const relPathsToCheck: string[] =
    options.paths && options.paths.length > 0
      ? [...options.paths]
      : loadedCfg?.config.targets && loadedCfg.config.targets.length > 0
        ? [...loadedCfg.config.targets]
        : loadedProject?.config.outputPath
          ? [loadedProject.config.outputPath]
          : []

  const collectedAbs: string[] = []
  for (const rel of relPathsToCheck) {
    const { cleanRel, absPath } = await resolveSafeSandboxFile(sandboxRoot, rel)
    let st
    try {
      st = await lstat(absPath)
    } catch {
      missingTargets.push(cleanRel)
      continue
    }
    if (st.isSymbolicLink()) {
      throw new Error(`Symlink target is not allowed: ${cleanRel}`)
    }
    if (st.isDirectory()) {
      await collectFilesInDir(sandboxRoot, absPath, collectedAbs, seenAbs)
    } else if (st.isFile() && !seenAbs.has(absPath)) {
      seenAbs.add(absPath)
      collectedAbs.push(absPath)
    }
  }

  for (const absFile of collectedAbs) {
    const label = path.relative(sandboxRoot, absFile).replace(/\\/g, '/')
    const st = await lstat(absFile)
    const ext = path.extname(absFile).toLowerCase()
    const officeFormat = OFFICE_EXT_TO_FORMAT[ext]
    if (officeFormat) {
      if (st.size > MAX_OFFICE_FILE_BYTES) {
        skippedTargets.push({ label, bytes: st.size, maxBytes: MAX_OFFICE_FILE_BYTES })
        continue
      }
      const extracted = await extractOfficeTextForDocCi(absFile, label, officeFormat)
      if (extracted.skipDetail) {
        skippedTargets.push({ label, detail: extracted.skipDetail })
        continue
      }
      documents.push({ label, content: extracted.content })
      continue
    }
    if (st.size > MAX_DOC_CI_FILE_BYTES) {
      skippedTargets.push({ label, bytes: st.size, maxBytes: MAX_DOC_CI_FILE_BYTES })
      continue
    }
    const content = await readFile(absFile, 'utf8')
    documents.push({ label, content })
  }

  for (const ext of options.externalTargets ?? []) {
    if (Buffer.byteLength(ext.content, 'utf8') > MAX_DOC_CI_FILE_BYTES) {
      skippedTargets.push({
        label: ext.label,
        detail: `Skipped oversized publish target (${ext.label})`,
      })
      continue
    }
    documents.push({ label: ext.label, content: ext.content })
  }

  // Pre-resolve local Vault snapshots only if a `vault_ref_integrity` rule is active
  const needsVaultSnapshots = activeRules.some(
    (r) => r.type === 'vault_ref_integrity' && r.options.verifyLocalSnapshot !== false,
  )
  const vaultSnapshotInfo =
    needsVaultSnapshots && loadedVault
      ? await resolveLocalVaultSnapshots(sandboxRoot, loadedVault.byId)
      : new Map<string, DocCiVaultSnapshotInfo>()

  // Pre-resolve default and rule-specific Audience Persona cards only if `audience_persona_check` is active
  const personaRules = activeRules.filter((r) => r.type === 'audience_persona_check')
  let defaultPersona: { card: DocCiResolvedPersona['card'] | null; source: string | null } = {
    card: null,
    source: null,
  }
  const personaByPath = new Map<string, DocCiResolvedPersona>()

  if (personaRules.length > 0) {
    defaultPersona = await resolveAudiencePersona({
      sandboxRoot,
      personaPath: loadedCfg?.config.personaPath,
      projectConfigPersona: loadedProject?.config.audiencePersona,
      projectConfigPersonaPath: loadedProject?.config.personaPath,
    })
    for (const rule of personaRules) {
      const rulePath =
        typeof rule.options.personaPath === 'string' ? rule.options.personaPath.trim() : ''
      if (rulePath && !personaByPath.has(rulePath)) {
        const resolved = await resolveAudiencePersona({ sandboxRoot, personaPath: rulePath })
        if (resolved.card && resolved.source) {
          personaByPath.set(rulePath, { card: resolved.card, source: resolved.source })
        }
      }
    }
  }

  const mergedProjectFacts: Record<string, string | number | boolean> = {
    ...(loadedProject?.config.facts ?? {}),
  }
  const ledgerFacts = await loadFactsLedger(sandboxRoot, options.ledgerPath ?? DEFAULT_FACTS_LEDGER_PATH).catch(() => null)
  if (ledgerFacts?.exists) {
    for (const f of ledgerFacts.ledger.facts) mergedProjectFacts[f.key] = f.value
  }
  const dataBindingsForCi = await loadSandboxDataBindings({ sandboxRoot }).catch(() => null)
  if (dataBindingsForCi) {
    for (const [k, v] of dataBindingsForCi.scalars) {
      if (!(k in mergedProjectFacts)) mergedProjectFacts[k] = v
    }
  }
  if (loadedProject?.config.factsFiles?.length) {
    const fileFacts = new Map<string, string>()
    for (const fPath of loadedProject.config.factsFiles) {
      await loadFactsFromFile(sandboxRoot, fPath, fileFacts).catch(() => {})
    }
    for (const [k, v] of fileFacts) {
      mergedProjectFacts[k] = v
    }
  }

  const result = evaluateDocCi({
    configLoaded: loadedCfg !== null,
    configPath: loadedCfg?.configPath ?? null,
    config: loadedCfg?.config ?? null,
    rulesOverride: options.rulesOverride,
    failOnWarn: options.failOnWarn,
    locale: 'en',
    includeSuggestions: false,
    projectFacts: mergedProjectFacts,
    audiencePersona: defaultPersona.card,
    audiencePersonaSource: defaultPersona.source,
    personaByPath,
    vaultLinksLoaded: loadedVault !== null,
    vaultById: loadedVault?.byId,
    vaultSnapshotInfo,
    documents,
    missingTargets,
    skippedTargets,
    startedAtMs: startedAt,
  })
  const augmented = await augmentDocCiWithRequirementsAndData({
    sandboxRoot,
    result,
    activeRules,
    documents,
    targetRelPaths: collectedAbs.map((a) => path.relative(sandboxRoot, a).replace(/\\/g, '/')),
    requirementsPath: options.requirementsPath ?? loadedProject?.config.requirementsPath,
    ledgerPath: options.ledgerPath,
    failOnNonMandatoryGaps: options.failOnNonMandatoryGaps,
    emitComplianceMatrix: options.emitComplianceMatrix,
    complianceMatrixOutputPath: options.complianceMatrixOutputPath,
    failOnWarn: options.failOnWarn,
    prePublishGate: loadedCfg?.config.prePublishGate ?? true,
  })
  return baselineInitialized !== undefined ? { ...augmented, baselineInitialized } : augmented
}
