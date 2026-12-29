import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  SERVER_ALLOWED_SLASH_COMMANDS,
  SLASH_COMMAND_BLOCKED_MESSAGE,
  buildLowRatingFollowupText,
  parseServerLeadingSlashCommand,
  tryRouteCustomerProjects,
  validateCustomerMessageSlashCommand,
} from '../server/routes/projects.ts'
import { sanitizeVoiceUploadFilename } from '../server/routes/projects/project-files-and-voice.ts'
import {
  applyServerQuotePrefix,
  clampEventsQueryLimit,
} from '../server/routes/projects/project-message-guards.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROUTES_DIR = path.resolve(__dirname, '..', 'server', 'routes')

describe('Customer Projects Route Hardening & Modular Decomposition', () => {
  it('1. Deduplicates 【讨论章节】 / 【引用修订】 / 【引用共享空间】 quotes server-side without double-wrapping', () => {
    const quote = {
      filename: '技术方案.md',
      sectionTitle: '第三章 架构设计',
      selectedText: '支持多活容灾与秒级切换',
      spaceScope: 'project',
    }

    // Section discussion quote already prefixed by composer-ui.js MUST NOT be wrapped twice
    const preSection = '> 【讨论章节】文件：技术方案.md｜章节：第三章 架构设计\n> 原文片段：“支持多活容灾”\n\n请补充 RPO 指标'
    const resSection = applyServerQuotePrefix(preSection, 'markdown', quote)
    expect(resSection.finalBody).toBe(preSection)
    expect(resSection.finalBody.match(/【讨论章节】/g)).toHaveLength(1)
    expect(resSection.finalBody).not.toContain('【引用修订】')

    // Pre-wrapped 【引用修订】 and 【引用共享空间】 also skip re-wrapping
    const preRev = '> 【引用修订】文件：技术方案.md\n\n调整报价'
    expect(applyServerQuotePrefix(preRev, 'markdown', quote).finalBody).toBe(preRev)
    const preShared = '> 【引用共享空间】文件：资质.pdf\n\n引用最新证书'
    expect(applyServerQuotePrefix(preShared, 'markdown', { ...quote, spaceScope: 'shared_customer' }).finalBody).toBe(preShared)

    // Unwrapped body gets clean single prefix
    const wrapped = applyServerQuotePrefix('补充预算明细', 'plain', quote)
    expect(wrapped.finalFormat).toBe('markdown')
    expect(wrapped.finalBody).toContain('> 【引用修订】文件：技术方案.md｜章节：第三章 架构设计')
    expect(wrapped.finalBody).toContain('用户修改意见：补充预算明细')
  })

  it('2. Sanitizes POST /voice filenames via validateSafeNodeName and clamps GET /events limit to [1, 500]', () => {
    const now = 1_700_000_000_000
    expect(sanitizeVoiceUploadFilename('meeting-note.webm', '.webm', now)).toBe('meeting-note.webm')
    expect(sanitizeVoiceUploadFilename('voice/clip-01.m4a', '.m4a', now)).toBe('clip-01.m4a')

    // Traversal, control chars, NUL bytes, oversized, and empty fall back cleanly to voice-<ts><ext>
    expect(sanitizeVoiceUploadFilename('', '.webm', now)).toBe(`voice-${now}.webm`)
    expect(sanitizeVoiceUploadFilename('..', '.webm', now)).toBe(`voice-${now}.webm`)
    expect(sanitizeVoiceUploadFilename('../../etc/passwd', '.webm', now)).toBe(`voice-${now}.webm`)
    expect(sanitizeVoiceUploadFilename('bad\x00name.webm', '.webm', now)).toBe(`voice-${now}.webm`)
    expect(sanitizeVoiceUploadFilename('bad\r\nheader.webm', '.webm', now)).toBe(`voice-${now}.webm`)
    expect(sanitizeVoiceUploadFilename(`${'a'.repeat(280)}.webm`, '.webm', now)).toBe(`voice-${now}.webm`)

    // GET /events limit clamp [1, 500] with 100 fallback for NaN / non-positive / empty
    expect(clampEventsQueryLimit(null)).toBe(100)
    expect(clampEventsQueryLimit('')).toBe(100)
    expect(clampEventsQueryLimit('NaN')).toBe(100)
    expect(clampEventsQueryLimit('abc')).toBe(100)
    expect(clampEventsQueryLimit('0')).toBe(100)
    expect(clampEventsQueryLimit('-25')).toBe(100)
    expect(clampEventsQueryLimit('0.5')).toBe(1)
    expect(clampEventsQueryLimit('1')).toBe(1)
    expect(clampEventsQueryLimit('250')).toBe(250)
    expect(clampEventsQueryLimit('999999')).toBe(500)
  })

  it('3. Preserves 100% export parity, <190L dispatcher, <340L submodules, and 0 circular imports', async () => {
    expect(Array.isArray(SERVER_ALLOWED_SLASH_COMMANDS)).toBe(true)
    expect(typeof SLASH_COMMAND_BLOCKED_MESSAGE).toBe('string')
    expect(typeof parseServerLeadingSlashCommand).toBe('function')
    expect(typeof validateCustomerMessageSlashCommand).toBe('function')
    expect(typeof buildLowRatingFollowupText).toBe('function')
    expect(typeof tryRouteCustomerProjects).toBe('function')

    const subFiles = [
      'projects/slash-and-intake.ts',
      'projects/project-collection.ts',
      'projects/project-lifecycle.ts',
      'projects/project-files-and-voice.ts',
      'projects/project-message-guards.ts',
      'projects/project-messages-and-events.ts',
    ]
    const allFiles = ['projects.ts', ...subFiles]
    const graph = new Map<string, string[]>()

    for (const rel of allFiles) {
      const src = await readFile(path.join(ROUTES_DIR, rel), 'utf8')
      const lines = src.trimEnd().split('\n').length
      if (rel === 'projects.ts') {
        expect(lines, `${rel} is ${lines}L`).toBeLessThan(190)
      } else {
        expect(lines, `${rel} is ${lines}L`).toBeLessThan(340)
      }
      const deps: string[] = []
      for (const m of src.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
        const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(rel), m[1]!))
        if (allFiles.includes(resolved)) deps.push(resolved)
      }
      graph.set(rel, deps)
    }

    const visiting = new Set<string>()
    const visited = new Set<string>()
    const visit = (node: string) => {
      if (visiting.has(node)) throw new Error(`Circular import detected at ${node}`)
      if (visited.has(node)) return
      visiting.add(node)
      for (const dep of graph.get(node) ?? []) visit(dep)
      visiting.delete(node)
      visited.add(node)
    }
    for (const f of allFiles) visit(f)
  })
})
