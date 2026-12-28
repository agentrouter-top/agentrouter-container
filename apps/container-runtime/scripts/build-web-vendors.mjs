#!/usr/bin/env node
// Builds self-hosted, zero-CDN ESM vendor bundles for the Workspace Document Canvas.
// Run from repo root or apps/container-runtime:
//   npm run build:vendors --workspace @agentrouter-top/container-runtime

import { copyFile, mkdir, readdir, rm, stat } from 'node:fs/promises'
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

  // 1. Tiptap + Marked + Diff + Turndown GFM unified ESM bundle
  const tiptapOut = path.join(vendorDir, 'tiptap-doc-bundle.min.js')
  await build({
    stdin: {
      contents: `
        import TurndownService from 'turndown'
        import { gfm, highlightedCodeBlock, strikethrough, tables, taskListItems } from 'turndown-plugin-gfm'

        export { Editor, Extension, Node, mergeAttributes } from '@tiptap/core'
        export { Plugin, PluginKey } from '@tiptap/pm/state'
        export { Decoration, DecorationSet } from '@tiptap/pm/view'
        export { StarterKit } from '@tiptap/starter-kit'
        export { Table } from '@tiptap/extension-table'
        export { TableRow } from '@tiptap/extension-table-row'
        export { TableCell } from '@tiptap/extension-table-cell'
        export { TableHeader } from '@tiptap/extension-table-header'
        export { marked } from 'marked'
        export { diffLines, diffWords } from 'diff'
        export { TurndownService, gfm, highlightedCodeBlock, strikethrough, tables, taskListItems }

        function getElementChildren(node) {
          if (!node || !node.childNodes) return []
          return Array.from(node.childNodes).filter((c) => c && c.nodeType === 1)
        }

        function isTiptapHeadingRow(tr) {
          if (!tr || !tr.parentNode) return false
          const parent = tr.parentNode
          if (parent.nodeName === 'THEAD') return true
          const cells = getElementChildren(tr)
          if (cells.length === 0 || !cells.every((c) => c.nodeName === 'TH')) return false
          if (parent.nodeName === 'TABLE') {
            const firstRowParent = getElementChildren(parent).find((c) => c.nodeName === 'TR')
            return firstRowParent === tr
          }
          if (parent.nodeName === 'TBODY') {
            const table = parent.parentNode
            const nonColSibs = getElementChildren(table).filter(
              (c) => c.nodeName !== 'COLGROUP' && c.nodeName !== 'CAPTION' && !(c.nodeName === 'THEAD' && !String(c.textContent || '').trim()),
            )
            if (nonColSibs[0] !== parent) return false
            const firstTr = getElementChildren(parent).find((c) => c.nodeName === 'TR')
            return firstTr === tr
          }
          return false
        }

        function formatGfmTableCell(content, node) {
          const rowCells = getElementChildren(node.parentNode)
          const idx = rowCells.indexOf(node)
          const cleaned = String(content || '')
            .replace(/\\r?\\n+/g, ' ')
            .replace(/\\s{2,}/g, ' ')
            .trim()
            .replace(/\\|/g, '\\\\|')
          return (idx === 0 ? '| ' : ' ') + cleaned + ' |'
        }

        export function createGfmTurndownService() {
          const service = new TurndownService({
            headingStyle: 'atx',
            hr: '---',
            bulletListMarker: '-',
            codeBlockStyle: 'fenced',
            emDelimiter: '*',
            strongDelimiter: '**',
          })
          service.use(gfm)

          service.addRule('tenderPageBreak', {
            filter(node) {
              if (node.nodeName !== 'HR') return false
              const cls = node.getAttribute?.('class') || ''
              return node.getAttribute?.('data-pagebreak') === 'true' || /(?:^|\\s)page-break(?:\\s|$)/.test(cls)
            },
            replacement() {
              return '\\n\\n<!-- pagebreak -->\\n\\n'
            },
          })

          service.addRule('tenderCoverBlock', {
            filter(node) {
              if (node.nodeName !== 'DIV') return false
              const kind = node.getAttribute?.('data-tender-block') || ''
              const cls = node.getAttribute?.('class') || ''
              return kind === 'cover' || /(?:^|\\s)tender-cover-block(?:\\s|$)/.test(cls)
            },
            replacement(content) {
              const trimmed = String(content || '').trim()
              return trimmed ? '\\n\\n<!-- cover:start -->\\n' + trimmed + '\\n<!-- cover:end -->\\n\\n' : ''
            },
          })

          service.addRule('tenderStructureBlock', {
            filter(node) {
              if (node.nodeName !== 'DIV') return false
              const kind = node.getAttribute?.('data-tender-block') || ''
              const cls = node.getAttribute?.('class') || ''
              return (
                kind === 'control' ||
                kind === 'toc' ||
                /(?:^|\\s)tender-(?:control|toc)-block(?:\\s|$)/.test(cls)
              )
            },
            replacement(content) {
              const trimmed = String(content || '').trim()
              return trimmed ? '\\n\\n' + trimmed + '\\n\\n' : ''
            },
          })

          service.addRule('tableColgroup', {
            filter: ['colgroup', 'col'],
            replacement() {
              return ''
            },
          })

          service.addRule('tiptapTableCell', {
            filter: ['th', 'td'],
            replacement(content, node) {
              return formatGfmTableCell(content, node)
            },
          })

          service.addRule('tiptapTableRow', {
            filter: 'tr',
            replacement(content, node) {
              let borderCells = ''
              const alignMap = { left: ':---', right: '---:', center: ':---:' }
              if (isTiptapHeadingRow(node)) {
                const cells = getElementChildren(node)
                for (let i = 0; i < cells.length; i += 1) {
                  const cell = cells[i]
                  const alignAttr = (cell.getAttribute?.('align') || '').toLowerCase()
                  const styleAttr = cell.getAttribute?.('style') || ''
                  const styleMatch = styleAttr.match(/text-align:\\s*(left|center|right)/i)
                  const align = alignAttr || (styleMatch ? styleMatch[1].toLowerCase() : '')
                  const border = alignMap[align] || '---'
                  borderCells += formatGfmTableCell(border, cell)
                }
              }
              return '\\n' + content + (borderCells ? '\\n' + borderCells : '')
            },
          })

          service.addRule('tiptapTable', {
            filter(node) {
              if (node.nodeName !== 'TABLE') return false
              const rows = node.querySelectorAll ? Array.from(node.querySelectorAll('tr')) : Array.from(node.rows || [])
              return rows.length > 0 && isTiptapHeadingRow(rows[0])
            },
            replacement(content) {
              const cleaned = String(content || '').replace(/\\n\\n+/g, '\\n').trim()
              return cleaned ? '\\n\\n' + cleaned + '\\n\\n' : ''
            },
          })

          service.addRule('tiptapListItem', {
            filter: 'li',
            replacement(content, node, options) {
              const cleaned = String(content || '')
                .replace(/^\\n+/, '')
                .replace(/\\n+$/, '')
                .replace(/\\n/gm, '\\n  ')
                .replace(/^(\\[[ xX]\\])\\s+/, '$1 ')
              const parent = node.parentNode
              let prefix = options.bulletListMarker + ' '
              if (parent && parent.nodeName === 'OL') {
                const start = parent.getAttribute?.('start')
                const items = getElementChildren(parent).filter((c) => c.nodeName === 'LI')
                const idx = items.indexOf(node)
                prefix = (start ? Number(start) + idx : idx + 1) + '. '
              }
              const nextEl = node.nextSibling
              return prefix + cleaned + (nextEl && !/\\n$/.test(cleaned) ? '\\n' : '')
            },
          })

          return service
        }

        export function htmlToGfmMarkdown(html) {
          const service = createGfmTurndownService()
          const md = service
            .turndown(String(html || ''))
            .replace(/\\\\\\[((?:待替换|待确认)[：:][^\\]\\\\\\n]{1,120})\\\\\\]/g, '[$1]')
          return md.replace(/\\n{3,}/g, '\\n\\n').trim() + (md.trim() ? '\\n' : '')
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
    outfile: tiptapOut,
    banner: {
      js: '/* Self-hosted Document Canvas bundle: Tiptap (MIT), marked (MIT), diff (BSD-3-Clause), turndown (MIT), turndown-plugin-gfm (MIT) */',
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

  // 3. Official PDF.js legacy ESM core + worker (lazy-loaded only when a user opens a .pdf / Office preview)
  // MUST use `legacy/build` (includes core-js polyfills for Map.prototype.getOrInsertComputed,
  // WeakMap.prototype.getOrInsertComputed, Math.sumPrecise, Uint8Array.fromBase64, etc.).
  // Non-legacy `build/` in pdfjs-dist@6.x requires Chrome/Edge >= 145, Firefox >= 144, Safari >= 26.2
  // and throws `TypeError: ...getOrInsertComputed is not a function` on every `page.render()` in
  // older Chromium/Safari/WeChat/360/QQ browsers.
  const pdfjsPkgDir = path.join(repoRoot, 'node_modules', 'pdfjs-dist')
  const pdfjsBuildDir = path.join(pdfjsPkgDir, 'legacy', 'build')
  const pdfCoreSrc = path.join(pdfjsBuildDir, 'pdf.min.mjs')
  const pdfWorkerSrc = path.join(pdfjsBuildDir, 'pdf.worker.min.mjs')
  const pdfCoreOut = path.join(pdfjsOutDir, 'pdf.min.mjs')
  const pdfWorkerOut = path.join(pdfjsOutDir, 'pdf.worker.min.mjs')

  await copyFile(pdfCoreSrc, pdfCoreOut)
  await copyFile(pdfWorkerSrc, pdfWorkerOut)

  // Copy self-hosted CMap, Standard Font, WASM image/color decoder & ICC assets so multi-slide
  // CJK PPTX->PDF decks with CID fonts, JPEG2000/JBIG2 images, or CMYK ICC profiles never fail page.render().
  const pdfAuxDirs = [
    { name: 'cmaps', filter: (f) => f.endsWith('.bcmap') },
    { name: 'standard_fonts', filter: (f) => /\.(?:pfb|ttf)$/i.test(f) },
    {
      name: 'wasm',
      filter: (f) =>
        /^(?:openjpeg|jbig2|qcms_bg)/i.test(f) && /\.(?:wasm|js)$/i.test(f),
    },
    { name: 'iccs', filter: (f) => f.endsWith('.icc') },
  ]
  const pdfAuxCounts = {}
  for (const { name, filter } of pdfAuxDirs) {
    const srcDir = path.join(pdfjsPkgDir, name)
    const destDir = path.join(pdfjsOutDir, name)
    await rm(destDir, { recursive: true, force: true })
    await mkdir(destDir, { recursive: true })
    const entries = await readdir(srcDir, { withFileTypes: true })
    let copied = 0
    for (const entry of entries) {
      if (!entry.isFile() || !filter(entry.name)) continue
      await copyFile(path.join(srcDir, entry.name), path.join(destDir, entry.name))
      copied += 1
    }
    pdfAuxCounts[name] = copied
  }

  // 4. Spreadsheet Engine unified ESM bundle (@borgar/xlsx-convert + numfmt + papaparse)
  // Lazy-loaded on demand by web/modules/sheet-ooxml.js -> 0 KB overhead on initial app.bundle.js.
  const sheetEngineOut = path.join(vendorDir, 'sheet-engine-bundle.min.js')
  await build({
    stdin: {
      contents: `
        export { convertBinary } from '@borgar/xlsx-convert'
        export {
          format as formatNumfmt,
          getFormatInfo,
          isDateFormat,
          isPercentFormat,
        } from 'numfmt'
        export { default as Papa } from 'papaparse'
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
    outfile: sheetEngineOut,
    banner: {
      js: '/* Self-hosted Spreadsheet Engine bundle: @borgar/xlsx-convert (MIT), numfmt (MIT), papaparse (MIT) */',
    },
  })

  // 5. Pure-ESM marked GFM Lexer bundle inlined into app.bundle.js (zero 2nd-hop waterfall, works in Node Vitest & unbundled dev)
  const markedKitOut = path.join(appDir, 'web', 'kit', 'marked.esm.js')
  await build({
    stdin: {
      contents: `export { marked, Lexer } from 'marked'\n`,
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
    outfile: markedKitOut,
    banner: {
      js: '/* Self-hosted GFM Markdown Lexer: marked (MIT) — generated by scripts/build-web-vendors.mjs */',
    },
  })

  console.log('Built self-hosted web vendor bundles:')
  console.log(`  - ${path.relative(appDir, tiptapOut)} (${await formatSize(tiptapOut)})`)
  console.log(`  - ${path.relative(appDir, docxPreviewOut)} (${await formatSize(docxPreviewOut)})`)
  console.log(`  - ${path.relative(appDir, pdfCoreOut)} (${await formatSize(pdfCoreOut)})`)
  console.log(`  - ${path.relative(appDir, pdfWorkerOut)} (${await formatSize(pdfWorkerOut)})`)
  console.log(
    `  - web/vendor/pdfjs/{cmaps:${pdfAuxCounts.cmaps}, standard_fonts:${pdfAuxCounts.standard_fonts}, wasm:${pdfAuxCounts.wasm}, iccs:${pdfAuxCounts.iccs}}`,
  )
  console.log(`  - ${path.relative(appDir, sheetEngineOut)} (${await formatSize(sheetEngineOut)})`)
  console.log(`  - ${path.relative(appDir, markedKitOut)} (${await formatSize(markedKitOut)})`)
}

main().catch((err) => {
  console.error('Failed to build web vendors:', err)
  process.exit(1)
})
