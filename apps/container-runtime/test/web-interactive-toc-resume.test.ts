import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { marked } from 'marked'
import { describe, expect, it } from 'vitest'

import {
  buildTocChapterGroups,
  computeViewportScrollTarget,
  extractDirectListItemLabel,
  matchInDocTocLabelToHeadingIndex,
  normalizeHeadingLookupKey,
  prepareMarkdownForEditorHtml,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/modules/viewers/doc-canvas-viewer.js'
import {
  selectReturningUserState,
  truncateProjectTitle,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/modules/storefront.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { STARTER_TEMPLATES } from '../web/modules/templates.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.resolve(__dirname, '..', 'web')

function stripHtmlTags(html: string): string {
  return String(html || '')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
}

describe('Canvas TOC Stability, In-Doc TOC Jump Matching & Returning-User Resume Journey', () => {
  it('never mutates ProseMirror heading DOM id attributes in doc-canvas-viewer.js', async () => {
    const src = await readFile(
      path.join(WEB_DIR, 'modules', 'viewers', 'doc-canvas-viewer.js'),
      'utf8',
    )
    expect(src).not.toMatch(/\bh\.id\s*=/)
    expect(src).toContain('getLiveHeadings()')
    expect(src).toContain('scrollViewportToElement(')
    expect(src).toContain('matchInDocTocLabelToHeadingIndex(')
    expect(src).toContain('exportWordLink.href = ctx.getDocxExportUrl(ctx.file.id)')
    expect(src).toContain('downloadLink.href = ctx.getDownloadUrl(ctx.file.id)')
  })

  it('computes clamped explicit viewport scroll targets for start and center alignment', () => {
    // Target heading 2500px below viewport top while scrollTop=100 -> target=2576 with 24px offset
    expect(
      computeViewportScrollTarget({
        viewportScrollTop: 100,
        viewportClientHeight: 760,
        viewportScrollHeight: 20000,
        viewportRectTop: 85,
        targetRectTop: 2585,
        targetRectHeight: 36,
        offsetTop: 24,
        block: 'start',
      }),
    ).toBe(2576)

    // Clamps to 0 when target is near top
    expect(
      computeViewportScrollTarget({
        viewportScrollTop: 0,
        viewportClientHeight: 760,
        viewportScrollHeight: 20000,
        viewportRectTop: 85,
        targetRectTop: 90,
        targetRectHeight: 36,
        offsetTop: 24,
        block: 'start',
      }),
    ).toBe(0)

    // Clamps to maxScroll when target is at bottom
    expect(
      computeViewportScrollTarget({
        viewportScrollTop: 19000,
        viewportClientHeight: 760,
        viewportScrollHeight: 20000,
        viewportRectTop: 85,
        targetRectTop: 1500,
        targetRectHeight: 36,
        offsetTop: 24,
        block: 'start',
      }),
    ).toBe(19240)

    // Center block places element in middle of viewport
    expect(
      computeViewportScrollTarget({
        viewportScrollTop: 500,
        viewportClientHeight: 800,
        viewportScrollHeight: 10000,
        viewportRectTop: 100,
        targetRectTop: 1100,
        targetRectHeight: 40,
        block: 'center',
      }),
    ).toBe(1120)
  })

  it('extracts only the direct label of a nested <li> without pulling child <ul> text', () => {
    const fakeLi = {
      nodeType: 1,
      tagName: 'LI',
      childNodes: [
        {
          nodeType: 1,
          tagName: 'P',
          childNodes: [
            {
              nodeType: 1,
              tagName: 'STRONG',
              childNodes: [{ nodeType: 3, textContent: '第1章 项目理解与需求深度剖析' }],
            },
          ],
        },
        {
          nodeType: 1,
          tagName: 'UL',
          childNodes: [
            {
              nodeType: 1,
              tagName: 'LI',
              childNodes: [{ nodeType: 3, textContent: '1.1 子章节不应混入父标题' }],
            },
          ],
        },
      ],
    }

    expect(extractDirectListItemLabel(fakeLi)).toBe('第1章 项目理解与需求深度剖析')
    expect(normalizeHeadingLookupKey('  第1章   项目理解  ')).toBe('第1章 项目理解')
  })

  it('groups multi-chapter headings cleanly for collapsible TOC rail while handling single-H1 docs', () => {
    const multiChapter = buildTocChapterGroups([
      { idx: 0, level: 1, text: '封面标题' },
      { idx: 1, level: 2, text: '副标题' },
      { idx: 2, level: 1, text: '目录' },
      { idx: 3, level: 1, text: '第1章 概述' },
      { idx: 4, level: 2, text: '1.1 背景' },
      { idx: 5, level: 3, text: '1.1.1 现状' },
      { idx: 6, level: 1, text: '第2章 方案' },
      { idx: 7, level: 2, text: '2.1 架构' },
    ])
    expect(multiChapter.chapterLevel).toBe(1)
    expect(multiChapter.hasCollapsibleGroups).toBe(true)
    expect(multiChapter.groups).toHaveLength(4)
    expect(multiChapter.groups[2]?.root.text).toBe('第1章 概述')
    expect(multiChapter.groups[2]?.children.map((c: { text: string }) => c.text)).toEqual([
      '1.1 背景',
      '1.1.1 现状',
    ])

    const singleH1Doc = buildTocChapterGroups([
      { idx: 0, level: 1, text: '技术方案总标题' },
      { idx: 1, level: 2, text: '1. 项目概述' },
      { idx: 2, level: 3, text: '1.1 目标' },
      { idx: 3, level: 2, text: '2. SLA 矩阵' },
    ])
    expect(singleH1Doc.chapterLevel).toBe(2)
    expect(singleH1Doc.hasCollapsibleGroups).toBe(true)
    expect(singleH1Doc.groups).toHaveLength(3)
    expect(singleH1Doc.groups[0]?.isDocTitle).toBe(true)
    expect(singleH1Doc.groups[0]?.children).toEqual([])
    expect(singleH1Doc.groups[1]?.root.text).toBe('1. 项目概述')
    expect(singleH1Doc.groups[1]?.children).toHaveLength(1)
  })

  it('matches every in-document TOC entry across all 8 starter templates to a real non-TOC body heading', () => {
    expect(STARTER_TEMPLATES.length).toBeGreaterThanOrEqual(8)

    for (const tpl of STARTER_TEMPLATES) {
      const html = prepareMarkdownForEditorHtml(tpl.contentMarkdown, marked)
      const tocBlockMatch = html.match(
        /<div class="tender-toc-block" data-tender-block="toc">([\s\S]*?)<\/div>/,
      )
      expect(tocBlockMatch, `template ${tpl.id} should have .tender-toc-block`).toBeTruthy()
      const tocHtml = tocBlockMatch![1]!

      // Collect all h1/h2/h3 headings and flag whether they sit inside .tender-toc-block
      const tocStart = tocBlockMatch!.index!
      const tocEnd = tocStart + tocBlockMatch![0].length
      const headings: Array<{ idx: number; text: string; inTocBlock: boolean }> = []
      const headingRe = /<h([1-3])[^>]*>([\s\S]*?)<\/h\1>/gi
      let m: RegExpExecArray | null
      while ((m = headingRe.exec(html)) !== null) {
        headings.push({
          idx: headings.length,
          text: stripHtmlTags(m[2]!),
          inTocBlock: m.index >= tocStart && m.index < tocEnd,
        })
      }
      expect(headings.length).toBeGreaterThan(10)

      // Extract direct text of every <li> in the printed TOC block
      const liTexts: string[] = []
      const liRe = /<li>([\s\S]*?)(?=<ul|<ol|<\/li>)/gi
      let lm: RegExpExecArray | null
      while ((lm = liRe.exec(tocHtml)) !== null) {
        const clean = stripHtmlTags(lm[1]!)
        if (clean) liTexts.push(clean)
      }
      expect(liTexts.length).toBeGreaterThan(8)

      const unmatched: string[] = []
      for (const label of liTexts) {
        const matchedIdx = matchInDocTocLabelToHeadingIndex(label, headings)
        if (matchedIdx < 0 || headings[matchedIdx]?.inTocBlock) {
          unmatched.push(label)
        }
      }
      expect(unmatched, `template ${tpl.id} unmatched TOC labels`).toEqual([])
    }
  })

  it('accurately differentiates New Users vs Returning Users and prioritizes active & remembered projects', () => {
    // 1. Unauthenticated -> New user
    expect(selectReturningUserState({ me: { authenticated: false }, projects: [] })).toEqual({
      isReturningUser: false,
      latestProject: null,
      recentProjects: [],
      totalCount: 0,
    })

    // 2. Authenticated with 0 projects -> New user
    expect(selectReturningUserState({ me: { authenticated: true }, projects: [] })).toEqual({
      isReturningUser: false,
      latestProject: null,
      recentProjects: [],
      totalCount: 0,
    })

    // 3. Authenticated with only purged projects -> New user (nothing resumable)
    expect(
      selectReturningUserState({
        me: { authenticated: true },
        projects: [{ id: 'prj_purged', title: 'Old', status: 'purged', purgedAt: '2026-12-20T00:00:00Z' }],
      }).isReturningUser,
    ).toBe(false)

    // 4. Returning user with active + completed + remembered project
    const projects = [
      { id: 'prj_done', title: '已完成项目', status: 'completed', updatedAt: '2026-12-24T09:00:00Z' },
      { id: 'prj_a', title: '智慧园区技术标', status: 'in_progress', updatedAt: '2026-12-24T08:00:00Z' },
      { id: 'prj_b', title: '三甲医院信创标书', status: 'in_progress', updatedAt: '2026-12-24T10:00:00Z' },
      { id: 'prj_c', title: '金融等保三级方案', status: 'in_progress', updatedAt: '2026-12-23T12:00:00Z' },
      { id: 'prj_d', title: '第五个历史项目', status: 'in_progress', updatedAt: '2026-12-22T12:00:00Z' },
    ]

    // Without rememberedProjectId -> picks most recently updated active project (`prj_b`), not `prj_done`
    const resDefault = selectReturningUserState({
      me: { authenticated: true },
      projects,
    })
    expect(resDefault.isReturningUser).toBe(true)
    expect(resDefault.latestProject?.id).toBe('prj_b')
    expect(resDefault.recentProjects).toHaveLength(4)
    expect(resDefault.recentProjects[0]?.id).toBe('prj_b')
    expect(resDefault.totalCount).toBe(5)

    // With rememberedProjectId on an active project -> prioritizes remembered project first
    const resRemembered = selectReturningUserState({
      me: { authenticated: true },
      projects,
      rememberedProjectId: 'prj_a',
    })
    expect(resRemembered.latestProject?.id).toBe('prj_a')
    expect(resRemembered.recentProjects[0]?.id).toBe('prj_a')

    // Truncates long titles cleanly
    expect(truncateProjectTitle('短标题', 16)).toBe('短标题')
    expect(truncateProjectTitle('这是一个非常非常长的政企信息化综合运维标书项目名称', 14)).toBe(
      '这是一个非常非常长的政企信…',
    )
  })

  it('wires Storefront returning-user entry slots and Workroom URL deep-link sync in index.html and app.js', async () => {
    const [indexHtml, appJs] = await Promise.all([
      readFile(path.join(WEB_DIR, 'index.html'), 'utf8'),
      readFile(path.join(WEB_DIR, 'app.js'), 'utf8'),
    ])

    expect(indexHtml).toContain('id="btn-nav-new-project"')
    expect(indexHtml).toContain('id="btn-hero-new-project"')
    expect(indexHtml).toContain('id="sf-resume-section"')
    expect(indexHtml).toContain('id="sf-resume-grid"')
    expect(appJs).toContain('syncBrowserUrl')
    expect(appJs).toContain("params.get('project')")
    expect(appJs).toContain('updateReturningUserView')
  })
})
