#!/usr/bin/env node
// Builds self-hosted, zero-CDN ESM vendor bundles for the Workspace Document Canvas.
// Run from repo root or apps/container-runtime:
//   npm run build:vendors --workspace @agentrouter-top/container-runtime

import { copyFile, mkdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const appDir = path.resolve(__dirname, '..')
const repoRoot = path.resolve(appDir, '..', '..')
const vendorDir = path.join(appDir, 'web', 'vendor')
const pdfjsOutDir = path.join(vendorDir, 'pdfjs')

async function formatSize(filePath) {
  const info = await stat(filePath)
  if (info.size < 1024) return `${info.size} B`
  if (info.size < 1024 * 1024) return `${(info.size / 1024).toFixed(1)} KB`
  return `${(info.size / (1024 * 1024)).toFixed(2)} MB`
}

async function main() {
  await mkdir(vendorDir, { recursive: true })
  await mkdir(pdfjsOutDir, { recursive: true })

  // 1. Tiptap + Marked + Diff unified ESM bundle
  const tiptapOut = path.join(vendorDir, 'tiptap-doc-bundle.min.js')
  await build({
    stdin: {
      contents: `
        export { Editor, Extension } from '@tiptap/core'
        export { Plugin, PluginKey } from '@tiptap/pm/state'
        export { Decoration, DecorationSet } from '@tiptap/pm/view'
        export { StarterKit } from '@tiptap/starter-kit'
        export { Table } from '@tiptap/extension-table'
        export { TableRow } from '@tiptap/extension-table-row'
        export { TableCell } from '@tiptap/extension-table-cell'
        export { TableHeader } from '@tiptap/extension-table-header'
        export { marked } from 'marked'
        export { diffLines, diffWords } from 'diff'
      `,
      resolveDir: appDir,
      loader: 'js',
    },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: ['es2022'],
    minify: true,
    sourcemap: false,
    legalComments: 'none',
    outfile: tiptapOut,
    banner: {
      js: '/* Self-hosted Document Canvas bundle: Tiptap (MIT), marked (MIT), diff (BSD-3-Clause) */',
    },
  })

  // 2. JSZip + docx-preview unified ESM bundle
  const docxPreviewOut = path.join(vendorDir, 'docx-preview-bundle.min.js')
  await build({
    stdin: {
      contents: `
        import JSZip from 'jszip'
        import { renderAsync as rawRenderAsync, defaultOptions } from 'docx-preview'
        export { JSZip, defaultOptions }
        export async function renderAsync(data, bodyContainer, styleContainer, userOptions) {
          if (typeof globalThis !== 'undefined' && !globalThis.JSZip) {
            globalThis.JSZip = JSZip
          }
          return rawRenderAsync(data, bodyContainer, styleContainer, userOptions)
        }
      `,
      resolveDir: appDir,
      loader: 'js',
    },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: ['es2022'],
    minify: true,
    sourcemap: false,
    legalComments: 'none',
    outfile: docxPreviewOut,
    banner: {
      js: '/* Self-hosted DOCX preview bundle: docx-preview (Apache-2.0), jszip (MIT/GPLv3) */',
    },
  })

  // 3. Official PDF.js ESM core + worker (lazy-loaded only when a user opens a .pdf file)
  const pdfjsBuildDir = path.join(repoRoot, 'node_modules', 'pdfjs-dist', 'build')
  const pdfCoreSrc = path.join(pdfjsBuildDir, 'pdf.min.mjs')
  const pdfWorkerSrc = path.join(pdfjsBuildDir, 'pdf.worker.min.mjs')
  const pdfCoreOut = path.join(pdfjsOutDir, 'pdf.min.mjs')
  const pdfWorkerOut = path.join(pdfjsOutDir, 'pdf.worker.min.mjs')

  await copyFile(pdfCoreSrc, pdfCoreOut)
  await copyFile(pdfWorkerSrc, pdfWorkerOut)

  console.log('Built self-hosted web vendor bundles:')
  console.log(`  - ${path.relative(appDir, tiptapOut)} (${await formatSize(tiptapOut)})`)
  console.log(`  - ${path.relative(appDir, docxPreviewOut)} (${await formatSize(docxPreviewOut)})`)
  console.log(`  - ${path.relative(appDir, pdfCoreOut)} (${await formatSize(pdfCoreOut)})`)
  console.log(`  - ${path.relative(appDir, pdfWorkerOut)} (${await formatSize(pdfWorkerOut)})`)
}

main().catch((err) => {
  console.error('Failed to build web vendors:', err)
  process.exit(1)
})
