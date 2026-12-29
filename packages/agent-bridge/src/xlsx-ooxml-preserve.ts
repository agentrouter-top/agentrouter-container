// Pure TypeScript OOXML Lossless Untouched-Sheet Preserver & Verifier for Excel (.xlsx).
// Thin public facade delegating to acyclic submodules under `./xlsx-preserve/`.
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { loadProjectDocCiConfig } from './doc-linter.ts'
import { assertPathSafelyInsideRoot } from './path-safety.ts'
import { restoreXlsxBuffers, type XlsxRestoreResult } from './xlsx-preserve/restore.ts'
import { verifyXlsxBuffers, type XlsxSheetVerifyReport, type XlsxVerifyResult } from './xlsx-preserve/verify.ts'

export { readZipEntries, writeZipEntries, type ZipEntry } from './ooxml-zip-xml.ts'
export { expandCellRange } from './xlsx-preserve/xml-shared.ts'
export { restoreXlsxBuffers, type XlsxRestoreResult } from './xlsx-preserve/restore.ts'
export { verifyXlsxBuffers, type XlsxSheetVerifyReport, type XlsxVerifyResult } from './xlsx-preserve/verify.ts'

function assertCleanSandboxRelPath(raw: string): string {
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

export async function runSandboxXlsxPreserveSheets(params: {
  sandboxDir: string
  mode: 'restore' | 'verify'
  originalPath: string
  editedPath: string
  outputPath?: string
  preserveSheets?: readonly string[]
  modifiedSheets?: readonly string[]
  verifyAfterRestore?: boolean
}): Promise<XlsxRestoreResult | XlsxVerifyResult> {
  const root = path.resolve(params.sandboxDir)
  const absOrig = path.resolve(root, assertCleanSandboxRelPath(params.originalPath))
  const absEdited = path.resolve(root, assertCleanSandboxRelPath(params.editedPath))
  await assertPathSafelyInsideRoot(root, absOrig)
  await assertPathSafelyInsideRoot(root, absEdited)

  let effectivePreserve = params.preserveSheets
  const effectiveModified = params.modifiedSheets
  if (!effectivePreserve?.length && !effectiveModified?.length) {
    const docCi = await loadProjectDocCiConfig(root)
    if (docCi?.preserveXlsxSheets?.length) effectivePreserve = docCi.preserveXlsxSheets
  }

  const [originalBytes, editedBytes] = await Promise.all([readFile(absOrig), readFile(absEdited)])

  if (params.mode === 'verify') {
    return verifyXlsxBuffers({
      originalBytes,
      candidateBytes: editedBytes,
      preserveSheets: effectivePreserve,
      modifiedSheets: effectiveModified,
    })
  }

  if (!params.outputPath?.trim()) throw new Error('outputPath is required when mode is "restore".')
  const cleanOutRel = assertCleanSandboxRelPath(params.outputPath)
  const absOut = path.resolve(root, cleanOutRel)
  await assertPathSafelyInsideRoot(root, absOut)

  const restored = restoreXlsxBuffers({
    originalBytes,
    editedBytes,
    preserveSheets: effectivePreserve,
    modifiedSheets: effectiveModified,
  })

  await mkdir(path.dirname(absOut), { recursive: true })
  await assertPathSafelyInsideRoot(root, absOut)
  const tmpPath = `${absOut}.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}`
  await writeFile(tmpPath, restored.outputBytes)
  try {
    await rename(tmpPath, absOut)
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {})
    throw err
  }

  const verification =
    params.verifyAfterRestore !== false
      ? verifyXlsxBuffers({
          originalBytes,
          candidateBytes: restored.outputBytes,
          preserveSheets: effectivePreserve,
          modifiedSheets: effectiveModified,
        })
      : undefined

  return {
    ok: verification ? verification.ok : true,
    mode: 'restore',
    preservedSheets: restored.preservedSheets,
    modifiedSheets: restored.modifiedSheets,
    addedSheets: restored.addedSheets,
    ...(restored.restoredDataValidationsOnModifiedSheets.length > 0
      ? { restoredDataValidationsOnModifiedSheets: restored.restoredDataValidationsOnModifiedSheets }
      : {}),
    outputPath: cleanOutRel.replace(/\\/g, '/'),
    ...(verification ? { verification } : {}),
  }
}
