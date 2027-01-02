import { describe, expect, it } from 'vitest'
import {
  BID_DELIVERY_RECIPE_V1,
  ContainerDefinitionSchema,
  GENERAL_WORKSPACE_RECIPE_V1,
  PLATFORM_CAPABILITY_CATALOG,
  ShowcaseDetailSchema,
  ShowcaseItemSchema,
  createGeneralWorkspaceRecipe,
  validateContainerManifest,
  validateShowcasePreviewUrl,
} from '../src/index.ts'

describe('general-workspace-v1 recipe & legacy compatibility', () => {
  it('validates against ContainerDefinitionSchema and PLATFORM_CAPABILITY_CATALOG with zero bidding framing', () => {
    const parsed = ContainerDefinitionSchema.parse(GENERAL_WORKSPACE_RECIPE_V1)
    expect(parsed.id).toBe('general-workspace-v1')
    expect(parsed.branding.locale).toBe('zh-CN')
    expect(validateContainerManifest(parsed, PLATFORM_CAPABILITY_CATALOG)).toEqual({
      valid: true,
      errors: [],
      enabledPrimitives: ['frontdoor', 'sandbox_storage', 'collab_channel', 'billing_credits'],
    })

    const serialized = JSON.stringify(parsed)
    expect(serialized).not.toMatch(/标书|招标|投标|废标|弱电|青禾|小书桌/)
  })

  it('retains a strict superset of bid-delivery-v1 annotationPresets and keeps bid-delivery-v1 intact', () => {
    expect(BID_DELIVERY_RECIPE_V1.id).toBe('bid-delivery-v1')
    const bidPresetIds = BID_DELIVERY_RECIPE_V1.annotationPresets.map((p) => p.id)
    const generalPresetIds = new Set(GENERAL_WORKSPACE_RECIPE_V1.annotationPresets.map((p) => p.id))

    expect(bidPresetIds).toEqual(['rewrite', 'verify_fact', 'risk_flag', 'need_evidence', 'confirm_ok'])
    for (const id of bidPresetIds) {
      expect(generalPresetIds.has(id), `general-workspace-v1 missing legacy preset "${id}"`).toBe(true)
    }
    expect(generalPresetIds.size).toBeGreaterThan(bidPresetIds.length)
  })

  it('supports configurable brand title via createGeneralWorkspaceRecipe', () => {
    const custom = createGeneralWorkspaceRecipe({
      title: '星辰 AI 工作台',
      subtitle: '团队创作与自动化空间',
      accentColor: '#0f766e',
    })
    expect(custom.id).toBe('general-workspace-v1')
    expect(custom.branding.title).toBe('星辰 AI 工作台')
    expect(custom.branding.subtitle).toBe('团队创作与自动化空间')
    expect(custom.branding.accentColor).toBe('#0f766e')
    expect(custom.metadata.brandName).toBe('星辰 AI 工作台')
  })
})

describe('Showcase protocol schemas & external preview URL security guard', () => {
  it('accepts isolated external https preview origin and rejects XSS / self-origin / non-HTTPS URLs', () => {
    const ok = validateShowcasePreviewUrl('https://dev-app-ad-aoe.agentrouter.art/')
    expect(ok.ok).toBe(true)
    if (ok.ok) {
      expect(ok.origin).toBe('https://dev-app-ad-aoe.agentrouter.art')
    }

    const forbiddenSamples = [
      'https://desk.agentrouter.top/',
      'https://desk.agentrouter.top/inline-game.html',
      'https://dev-app-ad-doc.agentrouter.art/',
      'http://dev-app-ad-aoe.agentrouter.art/',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'https://user:pass@dev-app-ad-aoe.agentrouter.art/',
      'https://127.0.0.1/game',
      'https://localhost/game',
      'https://evil.example.com/game',
      'https://dev-app-ad-aoe.agentrouter.art/\nSet-Cookie: a=1',
    ]
    for (const bad of forbiddenSamples) {
      const check = validateShowcasePreviewUrl(bad)
      expect(check.ok, `expected "${bad}" to be rejected`).toBe(false)
    }

    // Dynamic forbidden host (e.g., runtime self origin) overrides allowlist
    const selfBlocked = validateShowcasePreviewUrl('https://dev-app-ad-aoe.agentrouter.art/', {
      forbiddenHosts: ['dev-app-ad-aoe.agentrouter.art'],
    })
    expect(selfBlocked.ok).toBe(false)
  })

  it('enforces previewMode <-> previewUrl coupling in ShowcaseItemSchema and ShowcaseDetailSchema', () => {
    const validGame = ShowcaseItemSchema.parse({
      slug: 'bronze-empire-rts',
      title: '青铜帝国',
      tagline: '即时战略原型',
      description: '实时策略小游戏原型',
      category: 'game',
      tags: ['RTS'],
      coverImageUrl: null,
      previewUrl: 'https://dev-app-ad-aoe.agentrouter.art/',
      previewMode: 'iframe_sandbox',
      starterPrompt: '扩展一个新兵种',
      authorLabel: '官方精选',
      featured: true,
      forkCount: 3,
      updatedAt: '2027-01-02T00:00:00.000Z',
    })
    expect(validGame.slug).toBe('bronze-empire-rts')

    expect(() =>
      ShowcaseItemSchema.parse({
        ...validGame,
        previewMode: 'iframe_sandbox',
        previewUrl: null,
      }),
    ).toThrow(/previewUrl is required/)

    expect(() =>
      ShowcaseItemSchema.parse({
        ...validGame,
        previewMode: 'markdown',
        previewUrl: 'https://dev-app-ad-aoe.agentrouter.art/',
      }),
    ).toThrow(/previewUrl must be null/)

    expect(() =>
      ShowcaseItemSchema.parse({
        ...validGame,
        previewMode: 'iframe_sandbox',
        previewUrl: 'https://desk.agentrouter.top/game.html',
      }),
    ).toThrow(/forbidden/)

    const detail = ShowcaseDetailSchema.parse({
      ...validGame,
      previewMode: 'markdown',
      previewUrl: null,
      previewMarkdown: '# Preview',
      starterFiles: [
        {
          path: 'README.md',
          area: 'inputs',
          mimeType: 'text/markdown; charset=utf-8',
          bytes: 42,
          summary: '项目说明',
        },
      ],
    })
    expect(detail.starterFiles).toHaveLength(1)
    expect(detail.starterFiles[0]?.area).toBe('inputs')
  })
})
