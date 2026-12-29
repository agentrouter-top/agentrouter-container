import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
// @ts-expect-error Untyped browser ESM module tested in Node
import { STARTER_TEMPLATES, countTemplatePlaceholders } from '../web/modules/templates.js'

interface StarterTemplate {
  id: string
  excerpt: { heading: string; body: string }
  contentMarkdown: string
}

const TEMPLATES = STARTER_TEMPLATES as StarterTemplate[]
const TEMPLATES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'web', 'modules', 'templates')

function collectBodyStructure(markdown: string) {
  const lines = markdown.split('\n')
  const chapterNums = new Set<number>()
  const sectionNums = new Set<string>()
  const tocChapters: number[] = []
  const tocSections: string[] = []
  const bodyLines: string[] = []

  let inToc = false
  for (const raw of lines) {
    const line = raw.trim()
    if (/^##?\s*目\s*录/.test(line)) {
      inToc = true
      continue
    }
    if (inToc && /^<!--\s*pagebreak\s*-->$/i.test(line)) {
      inToc = false
      continue
    }
    if (inToc) {
      const ch = line.match(/第\s*(\d+)\s*章/)
      if (ch?.[1]) tocChapters.push(Number(ch[1]))
      const sec = line.match(/^[-*]\s+(\d+\.\d+)\s+/)
      if (sec?.[1]) tocSections.push(sec[1])
      continue
    }

    bodyLines.push(raw)
    const hm = line.match(/^(#{1,4})\s+(.+)$/)
    if (!hm) continue
    const text = hm[2]!.replace(/\*\*/g, '').trim()
    const ch = text.match(/^第\s*(\d+)\s*章/)
    if (ch?.[1]) chapterNums.add(Number(ch[1]))
    const sec = text.match(/^(\d+\.\d+(?:\.\d+)?)\s+/)
    if (sec?.[1]) sectionNums.add(sec[1])
  }

  return { chapterNums, sectionNums, tocChapters, tocSections, bodyLines }
}

function collectSectionCrossRefs(bodyLines: string[]): string[] {
  const refs = new Set<string>()
  for (const raw of bodyLines) {
    const line = raw.trim()
    if (!line || /^#{1,4}\s/.test(line)) continue
    for (const m of line.matchAll(/(\d+)\.(\d+)(?:\s*[–\-~]\s*(\d+)\.(\d+))?(?:[\/、](\d+)\.(\d+))*\s*节/g)) {
      const c1 = Number(m[1])
      const s1 = Number(m[2])
      if (m[3] && m[4] && Number(m[3]) === c1) {
        const s2 = Number(m[4])
        for (let s = s1; s <= s2; s += 1) refs.add(`${c1}.${s}`)
      } else {
        refs.add(`${c1}.${s1}`)
      }
      if (m[5] && m[6]) refs.add(`${m[5]}.${m[6]}`)
    }
  }
  return [...refs].sort()
}

function collectAttachmentLedgers(markdown: string) {
  const lines = markdown.split('\n')
  const manifestLine = lines.find((l) => /^\s*[-*]\s*\*\*附件清单\*\*[：:]/.test(l)) ?? ''
  const manifestCodes = new Set<string>()

  for (const m of manifestLine.matchAll(/([A-Z])-(\d{2})[~～\-–]([A-Z])?-?(\d{2})/g)) {
    const prefix = m[1]!
    for (let n = Number(m[2]); n <= Number(m[4]); n += 1) {
      manifestCodes.add(`${prefix}-${String(n).padStart(2, '0')}`)
    }
  }
  for (const m of manifestLine.matchAll(/([A-Z])-(\d{2})(?![~～\-–])/g)) {
    manifestCodes.add(`${m[1]!}-${m[2]!}`)
  }

  const referencedCodes = new Set<string>()
  for (const raw of lines) {
    if (/^\s*[-*]\s*\*\*附件清单\*\*[：:]/.test(raw)) continue
    for (const m of raw.matchAll(/附件\s*([A-Z])-(\d{2})(?:[~～\-–]([A-Z])?-?(\d{2}))?/g)) {
      const prefix = m[1]!
      const start = Number(m[2])
      const end = m[4] ? Number(m[4]) : start
      for (let n = start; n <= end; n += 1) {
        referencedCodes.add(`${prefix}-${String(n).padStart(2, '0')}`)
      }
    }
  }

  return {
    manifestLine,
    manifestCodes: [...manifestCodes].sort(),
    referencedCodes: [...referencedCodes].sort(),
    ghostAttachments: [...referencedCodes].filter((c) => !manifestCodes.has(c)).sort(),
    unusedManifest: [...manifestCodes].filter((c) => !referencedCodes.has(c)).sort(),
  }
}

describe('Starter Templates Four-Ledger Integrity (TOC, Headings, Cross-Refs, Attachments & SLA)', () => {
  it('ensures every TOC chapter/section and every in-body section cross-reference resolves to a real heading across all 8 templates', () => {
    expect(TEMPLATES).toHaveLength(8)

    for (const tpl of TEMPLATES) {
      const { chapterNums, sectionNums, tocChapters, tocSections, bodyLines } = collectBodyStructure(
        tpl.contentMarkdown,
      )
      expect(tocChapters.length, `${tpl.id}: TOC chapters`).toBeGreaterThanOrEqual(8)
      expect(tocSections.length, `${tpl.id}: TOC sections`).toBeGreaterThanOrEqual(16)

      const missingTocChapters = tocChapters.filter((c) => !chapterNums.has(c))
      const missingTocSections = tocSections.filter((s) => !sectionNums.has(s))
      expect(missingTocChapters, `${tpl.id}: missing TOC chapters`).toEqual([])
      expect(missingTocSections, `${tpl.id}: missing TOC sections`).toEqual([])

      const crossRefs = collectSectionCrossRefs(bodyLines)
      const danglingCrossRefs = crossRefs.filter((r) => !sectionNums.has(r))
      expect(danglingCrossRefs, `${tpl.id}: dangling section cross-refs`).toEqual([])
    }
  })

  it('ensures zero ghost attachments across all 8 starter templates (every scoring/body 附件 X-NN exists in 附件清单)', () => {
    for (const tpl of TEMPLATES) {
      const ledger = collectAttachmentLedgers(tpl.contentMarkdown)
      expect(ledger.manifestLine, `${tpl.id}: must declare 附件清单`).toBeTruthy()
      expect(ledger.referencedCodes.length, `${tpl.id}: must reference attachments`).toBeGreaterThanOrEqual(6)
      expect(ledger.ghostAttachments, `${tpl.id}: ghost attachments missing from 附件清单`).toEqual([])
      expect(ledger.unusedManifest, `${tpl.id}: unreferenced attachment manifest entries`).toEqual([])
    }
  })

  it('keeps case-smart-park excerpt SLA aligned with JS-02 positive deviation and preserves exact placeholder counts & <420L ceiling', async () => {
    const smartPark = TEMPLATES.find((t) => t.id === 'case-smart-park')
    expect(smartPark).toBeTruthy()
    expect(smartPark!.excerpt.body).toContain('10 分钟内响应')
    expect(smartPark!.excerpt.body).toContain('20 分钟内到场')
    expect(smartPark!.excerpt.body).toContain('15 分钟响应/30 分钟到场基准')

    const expectedPlaceholderCounts: Record<string, number> = {
      'case-smart-park': 60,
      'case-hospital-xinchuang': 61,
      'case-data-governance': 51,
      'case-auto-factory': 53,
      'case-microgrid': 60,
      'case-finance-mlps': 50,
      'case-compute-hub': 54,
      'case-esg-report': 62,
    }
    for (const tpl of TEMPLATES) {
      expect(countTemplatePlaceholders(tpl.contentMarkdown), `${tpl.id} placeholderCount`).toBe(
        expectedPlaceholderCounts[tpl.id],
      )
      const fileSrc = await readFile(path.join(TEMPLATES_DIR, `${tpl.id}.js`), 'utf8')
      expect(fileSrc.split('\n').length, `${tpl.id}.js line count`).toBeLessThan(420)
    }
  })
})
