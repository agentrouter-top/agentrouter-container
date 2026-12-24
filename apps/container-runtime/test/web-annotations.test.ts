import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Node as TiptapNode, getSchema, mergeAttributes } from '@tiptap/core'
import { StarterKit } from '@tiptap/starter-kit'
import { Table } from '@tiptap/extension-table'
import { TableCell } from '@tiptap/extension-table-cell'
import { TableHeader } from '@tiptap/extension-table-header'
import { TableRow } from '@tiptap/extension-table-row'
import { marked } from 'marked'
// @ts-expect-error Untyped turndown package
import TurndownService from 'turndown'
// @ts-expect-error Untyped turndown-plugin-gfm package
import { gfm } from 'turndown-plugin-gfm'
import { describe, expect, it } from 'vitest'

// @ts-expect-error Untyped browser ESM module tested in Node
import { DEFAULT_ANNOTATION_PRESETS, buildFileCatalog } from '../web/modules/workspace-canvas.js'
import {
  findAnnotationRangesInDoc,
  prepareMarkdownForEditorHtml,
  serializeEditorHtmlToGfm,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/modules/viewers/doc-canvas-viewer.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const APP_DIR = path.resolve(__dirname, '..')

const TENDER_ROUNDTRIP_MD = `<!-- cover:start -->
# 智慧园区综合运维服务技术方案
## 投标响应文件封面

- **项目名称**：[待替换：招标项目全称]
- **招标编号**：ZB-2026-001
<!-- cover:end -->

<!-- pagebreak -->

# 文档控制与修订记录

| 版本号 | 修订人 | 状态 |
| :---: | :---: | :---: |
| v0.1 | 主笔人 | 已归档 |

<!-- pagebreak -->

# 目录

- 第1章 项目理解与需求剖析
- 第2章 SLA 响应矩阵

<!-- pagebreak -->

# 第1章 项目理解与需求剖析

本项目面向**智慧园区**与 \`SLA 99.95%\` 高可用运维要求，执行以下清单：

- [x] 完成资产盘点建库
- [ ] 完成终稿签章

> 核心承诺：7×24 小时本地驻场响应。

## 1.1 SLA 响应矩阵

| 故障级别 | 响应时限 | 恢复目标 |
| --- | :---: | --- |
| **P1 重大故障** | 10 分钟内 | 2 小时内 |
| **P2 一般故障** | 15 分钟内 | 4 小时内 |
`

describe('Web Annotations, Turndown GFM Round-Trip, Draft Pairing & Multi-Mark Matching', () => {
  it('bundles TurndownService, gfm, htmlToGfmMarkdown, Node, and mergeAttributes in tiptap-doc-bundle.min.js', async () => {
    const bundlePath = path.join(APP_DIR, 'web', 'vendor', 'tiptap-doc-bundle.min.js')
    const bundleCode = await readFile(bundlePath, 'utf8')
    expect(bundleCode.length).toBeGreaterThan(10_000)
    expect(bundleCode).toContain('TurndownService')
    expect(bundleCode).toContain('htmlToGfmMarkdown')
    expect(bundleCode).toContain('tenderPageBreak')
    expect(bundleCode).toContain('tenderCoverBlock')
  })

  it('round-trips cover markers, control/TOC blocks, pagebreaks, GFM tables, and task lists cleanly', () => {
    const editorHtml = prepareMarkdownForEditorHtml(TENDER_ROUNDTRIP_MD, marked)

    // Preserves structured print DOM wrappers & TenderPageBreak node markup
    expect(editorHtml).toContain('<div class="tender-cover-block" data-tender-block="cover">')
    expect(editorHtml).toContain('<div class="tender-control-block" data-tender-block="control">')
    expect(editorHtml).toContain('<div class="tender-toc-block" data-tender-block="toc">')
    expect(editorHtml).toContain('<hr class="page-break" data-pagebreak="true" />')

    // Simulate Tiptap-normalized HTML (colgroup + <p> inside <th>/<td>/<li>)
    const tiptapLikeHtml = editorHtml
      .replace(/<table>/g, '<table><colgroup><col /><col /><col /></colgroup>')
      .replace(/<th>([\s\S]*?)<\/th>/g, '<th><p>$1</p></th>')
      .replace(/<td>([\s\S]*?)<\/td>/g, '<td><p>$1</p></td>')

    const roundTripped = serializeEditorHtmlToGfm(tiptapLikeHtml, {
      TurndownService,
      gfm,
    })

    expect(roundTripped).toContain('<!-- cover:start -->')
    expect(roundTripped).toContain('<!-- cover:end -->')
    expect(roundTripped).toContain('[待替换：招标项目全称]')
    expect(roundTripped).toContain('<!-- pagebreak -->')
    expect(roundTripped).toContain('# 文档控制与修订记录')
    expect(roundTripped).toContain('# 目录')
    expect(roundTripped).toContain('# 第1章 项目理解与需求剖析')
    expect(roundTripped).toContain('| 故障级别 | 响应时限 | 恢复目标 |')
    expect(roundTripped).toContain('| **P1 重大故障** | 10 分钟内 | 2 小时内 |')
    expect(roundTripped).toContain('[x] 完成资产盘点建库')
    expect(roundTripped).toContain('[ ] 完成终稿签章')
    expect(roundTripped).not.toContain('<table>')
    expect(roundTripped).not.toContain('<div class="tender-')
  })

  it('registers TenderPageBreak and TenderBlock nodes cleanly in a Tiptap ProseMirror schema', () => {
    const TenderPageBreak = TiptapNode.create({
      name: 'tenderPageBreak',
      group: 'block',
      atom: true,
      parseHTML() {
        return [{ tag: 'hr[data-pagebreak="true"]' }, { tag: 'hr.page-break' }]
      },
      renderHTML({ HTMLAttributes }) {
        return ['hr', mergeAttributes(HTMLAttributes, { class: 'page-break', 'data-pagebreak': 'true' })]
      },
    })

    const TenderBlock = TiptapNode.create({
      name: 'tenderBlock',
      group: 'block',
      content: 'block+',
      defining: true,
      addAttributes() {
        return {
          blockKind: { default: 'cover' },
        }
      },
      parseHTML() {
        return [{ tag: 'div[data-tender-block]' }]
      },
      renderHTML({ node, HTMLAttributes }) {
        const kind = node.attrs.blockKind || 'cover'
        return [
          'div',
          mergeAttributes(HTMLAttributes, {
            class: `tender-${kind}-block`,
            'data-tender-block': kind,
          }),
          0,
        ]
      },
    })

    const schema = getSchema([
      StarterKit,
      Table,
      TableRow,
      TableHeader,
      TableCell,
      TenderPageBreak,
      TenderBlock,
    ])

    expect(schema.nodes.tenderPageBreak).toBeDefined()
    expect(schema.nodes.tenderBlock).toBeDefined()
    const doc = schema.node('doc', null, [
      schema.node('tenderBlock', { blockKind: 'cover' }, [
        schema.node('heading', { level: 1 }, [schema.text('投标文件封面')]),
      ]),
      schema.node('tenderPageBreak'),
      schema.node('heading', { level: 1 }, [schema.text('第1章 正文')]),
    ])
    expect(doc.childCount).toBe(3)
    expect(doc.child(1).type.name).toBe('tenderPageBreak')
  })

  it('pairs working-drafts/<stem> with v0.1 deliverables in buildFileCatalog for Version Diff', () => {
    const files = [
      {
        id: 'fil_v01',
        area: 'deliverables',
        path: 'v0.1/智慧园区运维技术标_范本.md',
        filename: '智慧园区运维技术标_范本.md',
        mimeType: 'text/markdown',
        bytes: 1024,
        version: 'v0.1',
        createdAt: '2026-12-23T10:00:00.000Z',
      },
      {
        id: 'fil_draft',
        area: 'working',
        path: 'working-drafts/智慧园区运维技术标_范本.md',
        filename: '智慧园区运维技术标_范本.md',
        mimeType: 'text/markdown',
        bytes: 1280,
        version: 'draft:fil_v01',
        createdAt: '2026-12-23T11:00:00.000Z',
      },
      {
        id: 'fil_stem_v01',
        area: 'deliverables',
        path: 'v0.1/独立方案_v0.1.md',
        filename: '独立方案_v0.1.md',
        mimeType: 'text/markdown',
        bytes: 512,
        version: 'v0.1',
        createdAt: '2026-12-23T09:00:00.000Z',
      },
      {
        id: 'fil_stem_draft',
        area: 'working',
        path: 'working-drafts/独立方案.md',
        filename: '独立方案.md',
        mimeType: 'text/markdown',
        bytes: 600,
        createdAt: '2026-12-23T09:30:00.000Z',
      },
    ]

    const catalog = buildFileCatalog(files, [], { studioFiles: [], customerFiles: [] })
    expect(catalog.groups).toHaveLength(2)

    const mainGroup = catalog.fileIdToGroup.get('fil_draft')
    expect(mainGroup).toBeDefined()
    expect(mainGroup.area).toBe('deliverables')
    expect(mainGroup.versions.map((v: { versionLabel: string }) => v.versionLabel)).toEqual([
      'v0.1',
      '草稿',
    ])
    expect(mainGroup.versions.map((v: { file: { id: string } }) => v.file.id)).toEqual([
      'fil_v01',
      'fil_draft',
    ])
    expect(mainGroup.latest.file.id).toBe('fil_draft')

    const stemGroup = catalog.fileIdToGroup.get('fil_stem_draft')
    expect(stemGroup).toBeDefined()
    expect(stemGroup.versions.map((v: { versionLabel: string }) => v.versionLabel)).toEqual([
      'v0.1',
      '草稿',
    ])
  })

  it('matches multi-mark spans, table cells, and disambiguates duplicates by sectionTitle + prefix/suffix', () => {
    const schema = getSchema([StarterKit, Table, TableRow, TableHeader, TableCell])
    const bold = schema.marks.bold!.create()
    const code = schema.marks.code!.create()

    const doc = schema.node('doc', null, [
      schema.node('heading', { level: 2 }, [schema.text('3.2 SLA 响应承诺')]),
      schema.node('paragraph', null, [
        schema.text('本项目面向'),
        schema.text('智慧园区', [bold]),
        schema.text('综合运维与 '),
        schema.text('SLA 99.95%', [code]),
        schema.text(' 要求，提供'),
        schema.text('7×24 小时响应'),
        schema.text('服务台支撑。'),
      ]),
      schema.node('table', null, [
        schema.node('tableRow', null, [
          schema.node('tableHeader', null, [schema.node('paragraph', null, [schema.text('故障级别')])]),
          schema.node('tableHeader', null, [schema.node('paragraph', null, [schema.text('响应时限')])]),
        ]),
        schema.node('tableRow', null, [
          schema.node('tableCell', null, [schema.node('paragraph', null, [schema.text('P1 重大故障')])]),
          schema.node('tableCell', null, [schema.node('paragraph', null, [schema.text('10 分钟内')])]),
        ]),
      ]),
      schema.node('heading', { level: 2 }, [schema.text('8.3 售后服务承诺')]),
      schema.node('paragraph', null, [
        schema.text('维保期内提供本地'),
        schema.text('7×24 小时响应'),
        schema.text('备件替换。'),
      ]),
    ])

    const matches = findAnnotationRangesInDoc(doc, [
      {
        id: 'ann_multimark',
        presetId: 'verify_fact',
        presetLabel: '数据待核',
        status: 'open',
        anchor: {
          targetKind: 'file',
          targetId: 'fil_1',
          locator: {
            kind: 'text_quote',
            exact: '面向智慧园区综合运维与 SLA 99.95% 要求',
            sectionTitle: '3.2 SLA 响应承诺',
          },
        },
      },
      {
        id: 'ann_table',
        presetId: 'rewrite',
        presetLabel: '需重写',
        status: 'open',
        anchor: {
          targetKind: 'file',
          targetId: 'fil_1',
          locator: {
            kind: 'text_quote',
            exact: 'P1 重大故障 10 分钟内',
            sectionTitle: '3.2 SLA 响应承诺',
          },
        },
      },
      {
        id: 'ann_dup_after_sales',
        presetId: 'risk_flag',
        presetLabel: '废标/偏离风险',
        status: 'open',
        anchor: {
          targetKind: 'file',
          targetId: 'fil_1',
          locator: {
            kind: 'text_quote',
            exact: '7×24 小时响应',
            prefix: '维保期内提供本地',
            suffix: '备件替换。',
            sectionTitle: '8.3 售后服务承诺',
          },
        },
      },
    ])

    expect(matches).toHaveLength(3)
    expect(matches[0].annotation.id).toBe('ann_multimark')
    expect(doc.textBetween(matches[0].from, matches[0].to, ' ')).toContain('智慧园区')
    expect(doc.textBetween(matches[0].from, matches[0].to, ' ')).toContain('SLA 99.95%')

    expect(matches[1].annotation.id).toBe('ann_table')
    expect(doc.textBetween(matches[1].from, matches[1].to, ' ')).toContain('P1 重大故障')
    expect(doc.textBetween(matches[1].from, matches[1].to, ' ')).toContain('10 分钟内')

    expect(matches[2].annotation.id).toBe('ann_dup_after_sales')
    expect(matches[2].sectionTitle).toBe('8.3 售后服务承诺')
    expect(doc.textBetween(matches[2].from, matches[2].to, ' ')).toBe('7×24 小时响应')
  })

  it('anchors inline annotation pins at enclosing textblock end (doc.resolve(to)) without splitting words and preserves requiresComment === false', async () => {
    for (const preset of DEFAULT_ANNOTATION_PRESETS) {
      expect(preset.requiresComment).toBe(false)
    }

    const viewerSrc = await readFile(
      path.join(APP_DIR, 'web', 'modules', 'viewers', 'doc-canvas-viewer.js'),
      'utf8',
    )
    expect(viewerSrc).toContain('resolved.node(d).isTextblock')
    expect(viewerSrc).toContain('pinPos = resolved.end(d)')

    const schema = getSchema([StarterKit, Table, TableRow, TableHeader, TableCell])
    const doc = schema.node('doc', null, [
      schema.node('paragraph', null, [schema.text('请提交商务响应文件与资质清单。')]),
      schema.node('table', null, [
        schema.node('tableRow', null, [
          schema.node('tableCell', null, [schema.node('paragraph', null, [schema.text('核心条款确认完毕')])]),
        ]),
      ]),
    ])

    const matches = findAnnotationRangesInDoc(doc, [
      {
        id: 'ann_mid_word',
        presetId: 'revise',
        presetLabel: '需修订',
        status: 'open',
        anchor: {
          targetKind: 'file',
          targetId: 'fil_1',
          locator: { kind: 'text_quote', exact: '商务响' },
        },
      },
      {
        id: 'ann_in_cell',
        presetId: 'verify',
        presetLabel: '待核实',
        status: 'open',
        anchor: {
          targetKind: 'file',
          targetId: 'fil_1',
          locator: { kind: 'text_quote', exact: '核心' },
        },
      },
    ])

    expect(matches).toHaveLength(2)
    for (const m of matches) {
      // Mid-word match ends strictly before the enclosing textblock end
      const resolved = doc.resolve(Math.min(m.to, doc.content.size))
      let pinPos = m.to
      for (let d = resolved.depth; d > 0; d -= 1) {
        if (resolved.node(d).isTextblock) {
          pinPos = resolved.end(d)
          break
        }
      }
      expect(pinPos).toBeGreaterThan(m.to)
      const atPin = doc.resolve(pinPos)
      expect(atPin.parent.isTextblock).toBe(true)
      expect(atPin.parentOffset).toBe(atPin.parent.content.size)
    }
  })
})
