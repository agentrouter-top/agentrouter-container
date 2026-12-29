import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  CHINESE_BUCKET_PREFIX_MAP,
  FINAL_ROOT_SEGMENTS,
  INTERNAL_PROCESS_DIR_LABELS,
  MAX_DELIVERABLE_REL_PATH_LEN,
  MAX_SANDBOX_SEGMENT_LEN,
  WINDOWS_RESERVED_NAMES,
  classifyProjectFileBucket,
  extractSegmentExtname,
  getVisualRelativePath,
  hasLikelyFileExtension,
  isHiddenProjectFile,
  isPinnedReadmeFile,
  localizeInternalDirSegment,
  normalizePathWithoutAreaPrefix,
  normalizePosixRelativePath,
  resolveEffectiveBucket,
  safeEntitySegment,
  safeProjectDirName,
  sanitizeDeliverableFilename,
  sanitizeDeliverableRelativePath,
  sanitizeRelativeSegments,
  sanitizeSegment,
} from '../src/index.ts'

const HERE = path.dirname(fileURLToPath(import.meta.url))

describe('container-protocol SSOT: path-safety (zero-node purity & cross-platform invariants)', () => {
  it('path-safety.ts and tree-taxonomy.ts have strictly zero node:* imports', () => {
    const pathSafetySrc = readFileSync(path.resolve(HERE, '../src/path-safety.ts'), 'utf8')
    const taxonomySrc = readFileSync(path.resolve(HERE, '../src/tree-taxonomy.ts'), 'utf8')
    expect(pathSafetySrc).not.toMatch(/from\s+['"]node:/)
    expect(taxonomySrc).not.toMatch(/from\s+['"]node:/)
  })

  it('extractSegmentExtname matches POSIX extname semantics without node:path', () => {
    expect(extractSegmentExtname('report.pdf')).toBe('.pdf')
    expect(extractSegmentExtname('archive.tar.gz')).toBe('.gz')
    expect(extractSegmentExtname('dir/sub/file.docx')).toBe('.docx')
    expect(extractSegmentExtname('dir\\sub\\file.xlsx')).toBe('.xlsx')
    expect(extractSegmentExtname('.gitignore')).toBe('')
    expect(extractSegmentExtname('.env.local')).toBe('.local')
    expect(extractSegmentExtname('Makefile')).toBe('')
    expect(extractSegmentExtname('.')).toBe('')
    expect(extractSegmentExtname('..')).toBe('')
    expect(extractSegmentExtname('')).toBe('')
  })

  it('sanitizeSegment neutralizes control chars, Windows illegal chars, reserved device names, and long names', () => {
    expect(sanitizeSegment('  report:final*draft?.docx  ')).toBe('report_final_draft_.docx')
    expect(sanitizeSegment('bad\x00name\x1f.txt')).toBe('bad_name_.txt')
    expect(sanitizeSegment('trailing-dots...   ')).toBe('trailing-dots')
    expect(sanitizeSegment('')).toBe('file')
    expect(sanitizeSegment('.')).toBe('file')
    expect(sanitizeSegment('..')).toBe('file')

    for (const reserved of ['CON', 'prn', 'aux.txt', 'NUL.md', 'COM1', 'LPT9.log']) {
      expect(sanitizeSegment(reserved)).toBe(`_${reserved}`)
    }
    expect(WINDOWS_RESERVED_NAMES.has('NUL')).toBe(true)

    const longName = `${'a'.repeat(160)}.docx`
    const capped = sanitizeSegment(longName)
    expect(capped.length).toBe(MAX_SANDBOX_SEGMENT_LEN)
    expect(capped.endsWith('.docx')).toBe(true)

    const longExt = `${'a'.repeat(130)}.${'x'.repeat(25)}`
    expect(sanitizeSegment(longExt).length).toBe(MAX_SANDBOX_SEGMENT_LEN)
  })

  it('safeEntitySegment and safeProjectDirName produce deterministic safe folder tokens', () => {
    expect(safeEntitySegment('usr/123:abc')).toBe('usr_123_abc')
    expect(safeEntitySegment('...hidden')).toBe('hidden')
    expect(safeEntitySegment('...', 'tenant')).toBe('tenant')
    expect(safeEntitySegment('', 'fallback')).toBe('fallback')
    expect(safeEntitySegment('a'.repeat(200)).length).toBe(96)

    expect(safeProjectDirName('abc-123')).toBe('prj_abc-123')
    expect(safeProjectDirName('prj_already')).toBe('prj_already')
    expect(safeProjectDirName('///')).toBe('prj_unknown')
  })

  it('sanitizeRelativeSegments and normalizePosixRelativePath reject absolute paths, null bytes, and traversal', () => {
    expect(sanitizeRelativeSegments('inputs\\docs/report:v1.pdf')).toEqual([
      'inputs',
      'docs',
      'report_v1.pdf',
    ])
    expect(normalizePosixRelativePath('reports\\q4/summary.md')).toBe('reports/q4/summary.md')

    for (const bad of ['', 'a\0b.txt', '/etc/passwd', '\\windows\\sys', 'C:\\evil.txt', '../up', 'a/../b', './dot', '///']) {
      expect(() => sanitizeRelativeSegments(bad)).toThrow()
    }
  })

  it('hasLikelyFileExtension distinguishes real extensions from numeric version & numbered CJK folders', () => {
    expect(hasLikelyFileExtension('方案_V1.4.pptx')).toBe(true)
    expect(hasLikelyFileExtension('archive.7z')).toBe(true)
    expect(hasLikelyFileExtension('video.3gp')).toBe(true)
    expect(hasLikelyFileExtension('v1.4')).toBe(false)
    expect(hasLikelyFileExtension('01.正式件')).toBe(false)
    expect(hasLikelyFileExtension('deliverables')).toBe(false)
    expect(hasLikelyFileExtension('.gitignore')).toBe(false)
  })

  it('sanitizeDeliverableFilename and sanitizeDeliverableRelativePath enforce collision & reserved-name guards', () => {
    expect(sanitizeDeliverableFilename('report.docx')).toBe('report.docx')
    expect(() => sanitizeDeliverableFilename('README.md')).toThrow()
    expect(sanitizeDeliverableFilename('README.md', { allowPinnedReadmeName: true })).toBe('README.md')
    for (const bad of ['', '.ar-meta.json', 'a/b.txt', 'a\\b.txt', '..', 'C:foo.txt', 'bad\x01.txt']) {
      expect(() => sanitizeDeliverableFilename(bad)).toThrow()
    }

    // Bare directory auto-joins fallback filename cleanly
    expect(sanitizeDeliverableRelativePath('deliverables', 'a.docx')).toEqual({
      remotePath: 'deliverables/a.docx',
      filename: 'a.docx',
    })
    expect(sanitizeDeliverableRelativePath('01.正式件/', '方案.pptx')).toEqual({
      remotePath: '01.正式件/方案.pptx',
      filename: '方案.pptx',
    })
    // Full file path preserved
    expect(sanitizeDeliverableRelativePath('reports/custom.md', 'other.md')).toEqual({
      remotePath: 'reports/custom.md',
      filename: 'custom.md',
    })
    // Rejects traversal, reserved `.ar-*`, pinned README.md, and >256 length
    for (const bad of ['../x.md', '/abs.md', 'C:a.md', '.ar-internal/a.md', 'README.md', 'deliverables/README.md']) {
      expect(() => sanitizeDeliverableRelativePath(bad, 'a.md')).toThrow()
    }
    expect(() => sanitizeDeliverableRelativePath('dir/')).toThrow()
    // Rejects raw relativePath > 256 chars directly
    expect(() =>
      sanitizeDeliverableRelativePath(`${'a'.repeat(100)}/${'b'.repeat(100)}/${'c'.repeat(70)}.md`),
    ).toThrow(/Unsafe deliverable relativePath/)
    // Rejects joined remotePath > 256 chars when fallbackFilename pushes length over cap
    expect(() =>
      sanitizeDeliverableRelativePath(
        `${'a'.repeat(110)}/${'b'.repeat(110)}`,
        `${'c'.repeat(40)}.md`,
      ),
    ).toThrow(new RegExp(String(MAX_DELIVERABLE_REL_PATH_LEN)))
  })
})

describe('container-protocol SSOT: tree-taxonomy (4-bucket classifier & localization)', () => {
  it('normalizes legacy area prefixes and strips synthetic display wrapper segments', () => {
    expect(normalizePathWithoutAreaPrefix('/inputs\\docs/spec.pdf/')).toBe('docs/spec.pdf')
    expect(normalizePathWithoutAreaPrefix('WORKING/00-facts/ledger.md')).toBe('00-facts/ledger.md')
    expect(normalizePathWithoutAreaPrefix('deliverables/正式交付/终稿.docx')).toBe('正式交付/终稿.docx')

    expect(getVisualRelativePath('inputs/项目原件/需求.pdf')).toBe('需求.pdf')
    expect(getVisualRelativePath('deliverables/交付成稿/主文档.docx')).toBe('主文档.docx')
    expect(getVisualRelativePath('输入材料/附件/规范.pdf')).toBe('附件/规范.pdf')
    expect(getVisualRelativePath('普通目录/方案.docx')).toBe('普通目录/方案.docx')
  })

  it('detects hidden files and pinned root README.md deterministically', () => {
    expect(isHiddenProjectFile({ filename: '.ar-state.json', path: '.ar-state.json' })).toBe(true)
    expect(isHiddenProjectFile({ filename: 'x.txt', path: 'sub/.ar-cache/x.txt' })).toBe(true)
    expect(isHiddenProjectFile({ filename: 'clip.webm', path: 'voice/clip.webm' })).toBe(true)
    expect(isHiddenProjectFile({ filename: 'rec.wav', path: 'misc/rec.wav', mimeType: 'audio/wav' })).toBe(true)
    expect(isHiddenProjectFile({ filename: 'spec.pdf', path: 'inputs/spec.pdf', mimeType: 'application/pdf' })).toBe(false)

    expect(isPinnedReadmeFile({ filename: 'README.md', path: 'README.md' })).toBe(true)
    expect(isPinnedReadmeFile({ filename: 'readme.md', path: 'deliverables/README.md' })).toBe(true)
    expect(isPinnedReadmeFile({ filename: 'README.md', path: 'sub/README.md' })).toBe(false)
    expect(isPinnedReadmeFile({ filename: 'notes.md', path: 'notes.md' })).toBe(false)
  })

  it('classifies all 4 buckets strictly top-to-bottom and localizes internal directories', () => {
    expect(classifyProjectFileBucket({ area: 'deliverables', path: 'README.md', filename: 'README.md' })).toBe('pinned_readme')
    expect(resolveEffectiveBucket({ area: 'deliverables', path: 'README.md', filename: 'README.md' })).toBeNull()
    expect(resolveEffectiveBucket({ area: 'inputs', path: '.ar-x.json', filename: '.ar-x.json' })).toBeNull()

    // Explicit lifecycleBucket wins over path & area
    expect(
      classifyProjectFileBucket({
        area: 'inputs',
        path: '01-governance/rules.md',
        filename: 'rules.md',
        lifecycleBucket: 'final',
      }),
    ).toBe('final')

    // Chinese bucket root prefixes
    for (const [prefix, bucket] of Object.entries(CHINESE_BUCKET_PREFIX_MAP)) {
      expect(classifyProjectFileBucket({ area: 'inputs', path: `${prefix}/file.docx`, filename: 'file.docx' })).toBe(bucket)
    }

    // All 14 internal directories map to `process` and localize
    for (const [dir, label] of Object.entries(INTERNAL_PROCESS_DIR_LABELS)) {
      expect(classifyProjectFileBucket({ area: 'inputs', path: `${dir}/x.md`, filename: 'x.md' })).toBe('process')
      expect(localizeInternalDirSegment(dir)).toBe(label)
      expect(localizeInternalDirSegment(dir.toUpperCase())).toBe(label)
    }
    expect(localizeInternalDirSegment('客户原件')).toBeNull()

    // Deliverables output vs final split
    expect(classifyProjectFileBucket({ area: 'deliverables', path: '草稿/方案_v1.docx', filename: '方案_v1.docx' })).toBe('output')
    for (const rootSeg of FINAL_ROOT_SEGMENTS) {
      expect(classifyProjectFileBucket({ area: 'deliverables', path: `${rootSeg}/doc.docx`, filename: 'doc.docx' })).toBe('final')
    }
    expect(classifyProjectFileBucket({ area: 'deliverables', path: '章节/方案_终稿.docx', filename: '方案_终稿.docx' })).toBe('final')
    expect(classifyProjectFileBucket({ area: 'deliverables', path: '章节/a.docx', filename: 'a.docx', isAcceptedFinal: true })).toBe('final')

    // Area fallback
    expect(classifyProjectFileBucket({ area: 'working', path: 'notes/a.md', filename: 'a.md' })).toBe('process')
    expect(classifyProjectFileBucket({ area: 'inputs', path: 'raw/a.pdf', filename: 'a.pdf' })).toBe('input')
  })
})
