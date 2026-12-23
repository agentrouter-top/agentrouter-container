import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Node as TiptapNode, getSchema, mergeAttributes } from '@tiptap/core'
import { StarterKit } from '@tiptap/starter-kit'
import { Table } from '@tiptap/extension-table'
import { TableCell } from '@tiptap/extension-table-cell'
import { TableHeader } from '@tiptap/extension-table-header'
import { TableRow } from '@tiptap/extension-table-row'
// @ts-expect-error Untyped domino package
import domino from '@mixmark-io/domino'
import { marked } from 'marked'
import { DOMParser as PmDOMParser, DOMSerializer as PmDOMSerializer } from 'prosemirror-model'
// @ts-expect-error Untyped turndown package
import TurndownService from 'turndown'
// @ts-expect-error Untyped turndown-plugin-gfm package
import { gfm } from 'turndown-plugin-gfm'
import { describe, expect, it } from 'vitest'

import {
  prepareMarkdownForEditorHtml,
  serializeEditorHtmlToGfm,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/modules/viewers/doc-canvas-viewer.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const APP_DIR = path.resolve(__dirname, '..')

function buildViewerExtensionsFromSource(viewerSrc: string) {
  const startMarker = '// Custom Tiptap Nodes preserving formal tender pagination & cover/control/TOC structures'
  const endMarker = '// ProseMirror Plugin 1:'
  const startIdx = viewerSrc.indexOf(startMarker)
  const endIdx = viewerSrc.indexOf(endMarker)
  if (startIdx < 0 || endIdx <= startIdx) {
    throw new Error('Could not locate customNodes block in doc-canvas-viewer.js')
  }
  const customNodesCode = viewerSrc.slice(startIdx, endIdx)

  const extMatch = viewerSrc.match(/extensions:\s*\[([\s\S]*?)\],\s*\n\s*content:\s*safeHtml/)
  if (!extMatch) {
    throw new Error('Could not locate Editor extensions array in doc-canvas-viewer.js')
  }

  const fn = new Function(
    'TiptapNode',
    'mergeAttributes',
    'StarterKit',
    'Table',
    'TableRow',
    'TableHeader',
    'TableCell',
    `${customNodesCode}
     const pluginExtensions = [];
     return [${extMatch[1]}];`,
  )
  return fn(TiptapNode, mergeAttributes, StarterKit, Table, TableRow, TableHeader, TableCell)
}

describe('Gate 2 Regression: TenderPageBreak parse precedence in Tiptap', () => {
  it('preserves tenderPageBreak nodes and <!-- pagebreak --> markers when mounting & round-tripping case-smart-park through doc-canvas-viewer extensions', async () => {
    const viewerSrc = await readFile(
      path.join(APP_DIR, 'web', 'modules', 'viewers', 'doc-canvas-viewer.js'),
      'utf8',
    )
    const extensions = buildViewerExtensionsFromSource(viewerSrc)
    const schema = getSchema(extensions)

    const { STARTER_TEMPLATES } = (await import(
      pathToFileURL(path.join(APP_DIR, 'web', 'modules', 'templates.js')).href
    )) as { STARTER_TEMPLATES: Array<{ id: string; contentMarkdown: string }> }
    const smartPark = STARTER_TEMPLATES.find((t) => t.id === 'case-smart-park')!
    const origPagebreaks = (smartPark.contentMarkdown.match(/<!--\s*pagebreak\s*-->/g) || []).length
    expect(origPagebreaks).toBe(3)

    const editorHtml = prepareMarkdownForEditorHtml(smartPark.contentMarkdown, marked)
    const win = domino.createWindow(editorHtml)
    const pmDoc = PmDOMParser.fromSchema(schema).parse(win.document.body)

    let pageBreakNodes = 0
    pmDoc.descendants((node) => {
      if (node.type.name === 'tenderPageBreak') pageBreakNodes += 1
    })
    expect(pageBreakNodes).toBe(origPagebreaks)

    const outDoc = domino.createDocument()
    const frag = PmDOMSerializer.fromSchema(schema).serializeFragment(pmDoc.content, {
      document: outDoc,
    })
    const container = outDoc.createElement('div')
    container.appendChild(frag)

    const roundTripped = serializeEditorHtmlToGfm(container.innerHTML, { TurndownService, gfm })
    const rtPagebreaks = (roundTripped.match(/<!--\s*pagebreak\s*-->/g) || []).length
    expect(rtPagebreaks).toBe(origPagebreaks)
  })
})
