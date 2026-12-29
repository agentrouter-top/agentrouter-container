import { describe, expect, it } from 'vitest'
import {
  FileReceiptSchema,
  PostAgentEventInputSchema,
  TextEventBodySchema,
} from '../src/index.ts'

describe('V6 TextEventBodySchema: quote-reply (replyToSeq/replyToExcerpt) & fileReceipts', () => {
  it('stays 100% backward-compatible with legacy text payloads without V6 fields', () => {
    const parsed = TextEventBodySchema.parse({
      kind: 'text',
      body: '你好，已收到资料。',
    })
    expect(parsed.kind).toBe('text')
    expect(parsed.format).toBe('markdown')
    expect(parsed.attachments).toEqual([])
    expect(parsed.replyToSeq).toBeUndefined()
    expect(parsed.replyToExcerpt).toBeUndefined()
    expect(parsed.fileReceipts).toBeUndefined()
  })

  it('validates replyToSeq, replyToExcerpt, and fileReceipts cleanly on TextEventBodySchema & PostAgentEventInputSchema', () => {
    const payload = {
      kind: 'text' as const,
      body: '已按要求修订第三章报价表。',
      format: 'markdown' as const,
      replyToSeq: 42,
      replyToExcerpt: '请把第三章报价表里的交付周期改为 15 个工作日',
      fileReceipts: [
        { action: 'read' as const, filename: '招标文件.pdf', section: '第3章 商务条款', fileId: 'fil_001' },
        { action: 'write' as const, filename: '报价明细.xlsx', fileId: 'fil_002' },
        { action: 'archive' as const, filename: '旧版草稿.docx' },
      ],
    }

    const parsed = TextEventBodySchema.parse(payload)
    expect(parsed.replyToSeq).toBe(42)
    expect(parsed.replyToExcerpt).toBe(payload.replyToExcerpt)
    expect(parsed.fileReceipts).toHaveLength(3)
    expect(parsed.fileReceipts?.[0]).toEqual({
      action: 'read',
      filename: '招标文件.pdf',
      section: '第3章 商务条款',
      fileId: 'fil_001',
    })

    const bridgeInput = PostAgentEventInputSchema.parse({
      idempotencyKey: 'v6_quote_test_1',
      payload,
    })
    expect(bridgeInput.payload.kind).toBe('text')
  })

  it('rejects invalid replyToSeq, oversized replyToExcerpt (>240), invalid receipt actions, and >12 fileReceipts', () => {
    expect(() =>
      TextEventBodySchema.parse({ kind: 'text', body: 'hi', replyToSeq: 0 }),
    ).toThrow()
    expect(() =>
      TextEventBodySchema.parse({ kind: 'text', body: 'hi', replyToSeq: -5 }),
    ).toThrow()
    expect(() =>
      TextEventBodySchema.parse({ kind: 'text', body: 'hi', replyToSeq: 1.5 }),
    ).toThrow()
    expect(() =>
      TextEventBodySchema.parse({ kind: 'text', body: 'hi', replyToExcerpt: 'x'.repeat(241) }),
    ).toThrow()
    expect(() =>
      FileReceiptSchema.parse({ action: 'delete', filename: 'a.docx' }),
    ).toThrow()
    expect(() =>
      FileReceiptSchema.parse({ action: 'read', filename: '   ' }),
    ).toThrow()
    expect(() =>
      TextEventBodySchema.parse({
        kind: 'text',
        body: 'hi',
        fileReceipts: Array.from({ length: 13 }, (_, idx) => ({
          action: 'read',
          filename: `doc-${idx}.md`,
        })),
      }),
    ).toThrow()
  })
})
