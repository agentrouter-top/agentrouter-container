// Pure-TypeScript OOXML Lossless DOCX Template Patcher & Parity Verifier (`container_docx_patch`).
// Companion to `container_xlsx_preserve_sheets`: copies every untouched ZIP entry (styles, theme,
// numbering, media stamps/logos, comments, rels, content types, untouched headers/footers) 100%
// byte-for-byte identical, writes atomically inside the sandbox, and verifies SHA-256 parity.
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  parseXmlDocument,
  readZipEntries,
  serializeXmlDocument,
  writeZipEntries,
  type ZipEntry,
} from '../ooxml-zip-xml.ts'
import { assertPathSafelyInsideRoot } from '../path-safety.ts'
import {
  replacePlaceholdersInXmlRoot,
  scanRemainingPlaceholdersInXmlRoot,
  type RemainingPlaceholderHit,
} from './runs.ts'
import {
  applyDocxTablePatches,
  type DocxTablePatch,
  type DocxTablePatchReport,
} from './tables.ts'

export * from './runs.ts'
export * from './tables.ts'

export interface DocxPatchInput {
  sandboxDir: string
  mode: 'patch' | 'verify'
  originalPath: string
  outputPath?: string
  editedPath?: string
  replacements?: Record<string, string>
  tablePatches?: DocxTablePatch[]
  includeHeadersFooters?: boolean
  verifyAfterPatch?: boolean
}

export interface UntouchedPartsVerification {
  verified: boolean
  count: number
  mismatches: string[]
  missingParts: string[]
}

export interface DocxPatchResult {
  ok: boolean
  mode: 'patch' | 'verify'
  originalPath: string
  outputPath: string
  replacementsApplied: {
    total: number
    byKey: Record<string, number>
    byPart: Record<string, number>
  }
  tablesPatched: DocxTablePatchReport[]
  modifiedParts: string[]
  untouchedPartsVerified: UntouchedPartsVerification
  remainingPlaceholders: string[]
  remainingPlaceholderDetails: RemainingPlaceholderHit[]
  bytesWritten?: number
}

const HEADER_FOOTER_RE = /^word\/(?:header|footer)\d*\.xml$/i

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

async function resolveInsideSandbox(
  sandboxDir: string,
  relOrSubPath: string,
): Promise<{ absPath: string; relPath: string }> {
  const trimmed = String(relOrSubPath ?? '').trim()
  if (!trimmed || trimmed.includes('\0')) {
    throw new Error(`Invalid docx path: ${JSON.stringify(relOrSubPath)}`)
  }
  const absPath = path.resolve(sandboxDir, trimmed)
  await assertPathSafelyInsideRoot(sandboxDir, absPath)
  const relPath = path.relative(path.resolve(sandboxDir), absPath).replace(/\\/g, '/')
  return { absPath, relPath }
}

function verifyUntouchedParity(
  origEntries: readonly ZipEntry[],
  targetEntries: readonly ZipEntry[],
  allowedModifiedParts: ReadonlySet<string>,
): UntouchedPartsVerification {
  const targetMap = new Map<string, Buffer>()
  for (const e of targetEntries) targetMap.set(e.name, e.data)

  const mismatches: string[] = []
  const missingParts: string[] = []
  let checkedCount = 0

  for (const orig of origEntries) {
    if (allowedModifiedParts.has(orig.name)) continue
    checkedCount += 1
    const candidate = targetMap.get(orig.name)
    if (!candidate) {
      missingParts.push(orig.name)
      continue
    }
    if (candidate.length !== orig.data.length || sha256Hex(candidate) !== sha256Hex(orig.data)) {
      mismatches.push(orig.name)
    }
  }

  return {
    verified: mismatches.length === 0 && missingParts.length === 0,
    count: checkedCount,
    mismatches,
    missingParts,
  }
}

function scanAllRemainingPlaceholders(entries: readonly ZipEntry[]): {
  tokens: string[]
  details: RemainingPlaceholderHit[]
} {
  const details: RemainingPlaceholderHit[] = []
  const tokenSet = new Set<string>()
  const targets = entries
    .filter((e) => e.name === 'word/document.xml' || HEADER_FOOTER_RE.test(e.name))
    .sort((a, b) => a.name.localeCompare(b.name))

  for (const entry of targets) {
    try {
      const root = parseXmlDocument(entry.data.toString('utf8'))
      const hits = scanRemainingPlaceholdersInXmlRoot(root, entry.name)
      for (const h of hits) {
        details.push(h)
        tokenSet.add(h.token)
      }
    } catch {
      // Ignore malformed optional XML part during placeholder scan.
    }
  }

  return { tokens: [...tokenSet].sort(), details }
}

async function atomicWriteBuffer(targetAbsPath: string, data: Buffer): Promise<void> {
  await mkdir(path.dirname(targetAbsPath), { recursive: true })
  const tmpPath = `${targetAbsPath}.tmp-${randomUUID()}`
  try {
    await writeFile(tmpPath, data)
    await rename(tmpPath, targetAbsPath)
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {})
    throw err
  }
}

export async function runSandboxDocxPatch(input: DocxPatchInput): Promise<DocxPatchResult> {
  const orig = await resolveInsideSandbox(input.sandboxDir, input.originalPath)
  const origBuf = await readFile(orig.absPath)
  const origEntries = readZipEntries(origBuf)

  if (!origEntries.some((e) => e.name === 'word/document.xml')) {
    throw new Error(`Invalid .docx archive "${orig.relPath}": missing word/document.xml`)
  }

  if (input.mode === 'verify') {
    const targetRaw = input.editedPath ?? input.outputPath
    if (!targetRaw) {
      throw new Error('Either editedPath or outputPath is required when mode is "verify"')
    }
    const target = await resolveInsideSandbox(input.sandboxDir, targetRaw)
    const targetBuf = await readFile(target.absPath)
    const targetEntries = readZipEntries(targetBuf)

    const origMap = new Map(origEntries.map((e) => [e.name, e.data]))
    const modifiedParts: string[] = []
    const allowedEditableXml = new Set<string>()
    for (const te of targetEntries) {
      const isEditableXml = te.name === 'word/document.xml' || HEADER_FOOTER_RE.test(te.name)
      const origData = origMap.get(te.name)
      if (isEditableXml) {
        allowedEditableXml.add(te.name)
        if (!origData || origData.length !== te.data.length || sha256Hex(origData) !== sha256Hex(te.data)) {
          modifiedParts.push(te.name)
        }
      }
    }

    const untouchedPartsVerified = verifyUntouchedParity(origEntries, targetEntries, allowedEditableXml)
    const remaining = scanAllRemainingPlaceholders(targetEntries)

    return {
      ok: untouchedPartsVerified.verified,
      mode: 'verify',
      originalPath: orig.relPath,
      outputPath: target.relPath,
      replacementsApplied: { total: 0, byKey: {}, byPart: {} },
      tablesPatched: [],
      modifiedParts: modifiedParts.sort(),
      untouchedPartsVerified,
      remainingPlaceholders: remaining.tokens,
      remainingPlaceholderDetails: remaining.details,
    }
  }

  if (!input.outputPath) {
    throw new Error('outputPath is required when mode is "patch"')
  }
  const out = await resolveInsideSandbox(input.sandboxDir, input.outputPath)
  const includeHeadersFooters = input.includeHeadersFooters ?? true
  const verifyAfterPatch = input.verifyAfterPatch ?? true
  const replacements = input.replacements ?? {}
  const tablePatches = input.tablePatches ?? []

  const totalByKey: Record<string, number> = {}
  const byPart: Record<string, number> = {}
  let totalReplacements = 0
  let tablesPatched: DocxTablePatchReport[] = []
  const modifiedParts = new Set<string>()

  const outEntries: ZipEntry[] = origEntries.map((entry) => {
    const isDocXml = entry.name === 'word/document.xml'
    const isHfXml = includeHeadersFooters && HEADER_FOOTER_RE.test(entry.name)
    if (!isDocXml && !isHfXml) {
      // Exact untouched Buffer reference: 100% byte-for-byte lossless preservation.
      return { name: entry.name, data: entry.data }
    }

    const root = parseXmlDocument(entry.data.toString('utf8'))
    let partChanged = false

    const repSummary = replacePlaceholdersInXmlRoot(root, replacements)
    if (repSummary.total > 0) {
      partChanged = true
      totalReplacements += repSummary.total
      byPart[entry.name] = repSummary.total
      for (const [k, count] of Object.entries(repSummary.byKey)) {
        totalByKey[k] = (totalByKey[k] ?? 0) + count
      }
    }

    if (isDocXml && tablePatches.length > 0) {
      tablesPatched = applyDocxTablePatches(root, tablePatches)
      if (tablesPatched.some((r) => r.cellUpdatesApplied > 0 || r.rowsAppended > 0)) {
        partChanged = true
      }
    }

    if (!partChanged) {
      return { name: entry.name, data: entry.data }
    }

    modifiedParts.add(entry.name)
    return { name: entry.name, data: serializeXmlDocument(root) }
  })

  const outZipBuf = writeZipEntries(outEntries)
  await atomicWriteBuffer(out.absPath, outZipBuf)

  let verifiedEntries = outEntries
  let untouchedPartsVerified: UntouchedPartsVerification
  if (verifyAfterPatch) {
    const writtenBuf = await readFile(out.absPath)
    verifiedEntries = readZipEntries(writtenBuf)
    untouchedPartsVerified = verifyUntouchedParity(origEntries, verifiedEntries, modifiedParts)
  } else {
    untouchedPartsVerified = {
      verified: true,
      count: origEntries.length - modifiedParts.size,
      mismatches: [],
      missingParts: [],
    }
  }

  const remaining = scanAllRemainingPlaceholders(verifiedEntries)

  return {
    ok: untouchedPartsVerified.verified,
    mode: 'patch',
    originalPath: orig.relPath,
    outputPath: out.relPath,
    replacementsApplied: {
      total: totalReplacements,
      byKey: totalByKey,
      byPart,
    },
    tablesPatched,
    modifiedParts: [...modifiedParts].sort(),
    untouchedPartsVerified,
    remainingPlaceholders: remaining.tokens,
    remainingPlaceholderDetails: remaining.details,
    bytesWritten: outZipBuf.length,
  }
}
