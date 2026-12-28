import { describe, expect, it } from 'vitest'
import {
  ASSET_BLOBS_BATCH_MAX_ITEMS,
  AssetBlobsBatchRequestSchema,
  AssetBlobsBatchResponseSchema,
  BridgeProjectAssetLockResponseSchema,
  CANONICAL_PLATFORM_SIGNAL_TOPICS,
  CanonicalPlatformSignalTopicSchema,
  CognitiveAssetKindSchema,
  LocalAssetLockFileSchema,
  ProjectAssetLockResponseSchema,
  RULE_BUDGET_MAX_BYTES,
  ResolvedLockAssetItemSchema,
} from '../src/index.ts'

const SHA_A = 'a'.repeat(64)
const SHA_B = 'b'.repeat(64)
const SHA_PACK = 'c'.repeat(64)
const SHA_LOCK = 'd'.repeat(64)

describe('Cognitive Assets & Project Asset-Lock Protocol Contracts', () => {
  it('registers asset_lock.updated in CANONICAL_PLATFORM_SIGNAL_TOPICS', () => {
    expect(CANONICAL_PLATFORM_SIGNAL_TOPICS).toContain('asset_lock.updated')
    expect(CanonicalPlatformSignalTopicSchema.safeParse('asset_lock.updated').success).toBe(true)
  })

  it('validates CognitiveAssetKindSchema and ResolvedLockAssetItemSchema strictly', () => {
    expect(CognitiveAssetKindSchema.parse('persona')).toBe('persona')
    expect(CognitiveAssetKindSchema.parse('rule')).toBe('rule')
    expect(CognitiveAssetKindSchema.parse('skill')).toBe('skill')
    expect(CognitiveAssetKindSchema.safeParse('prompt').success).toBe(false)

    const validItem = ResolvedLockAssetItemSchema.parse({
      assetId: 'ast_1234567890ab',
      kind: 'skill',
      slug: 'intake-triage',
      scope: 'platform',
      version: 2,
      sha256: SHA_A,
      byteSize: 1024,
      meta: { priority: 10 },
    })
    expect(validItem.slug).toBe('intake-triage')

    // Rejects path-traversal slugs and non-hex hashes
    expect(
      ResolvedLockAssetItemSchema.safeParse({ ...validItem, slug: '../escape' }).success,
    ).toBe(false)
    expect(
      ResolvedLockAssetItemSchema.safeParse({ ...validItem, slug: 'bad/slash' }).success,
    ).toBe(false)
    expect(
      ResolvedLockAssetItemSchema.safeParse({ ...validItem, sha256: 'not-a-sha' }).success,
    ).toBe(false)
  })

  it('validates ProjectAssetLockResponseSchema, 16 KiB rule budget cap, and Bridge union', () => {
    const lock = ProjectAssetLockResponseSchema.parse({
      ok: true,
      projectId: 'prj_demo_001',
      lockVersion: 3,
      lockSha256: SHA_LOCK,
      pack: {
        id: 'cpk_1234567890ab',
        slug: 'doc-default',
        version: 1,
        packSha256: SHA_PACK,
      },
      totalRuleBytes: RULE_BUDGET_MAX_BYTES,
      assets: [
        {
          assetId: 'ast_rule00000001',
          kind: 'rule',
          slug: 'workspace-guide',
          scope: 'platform',
          version: 1,
          sha256: SHA_A,
          byteSize: 4096,
        },
        {
          assetId: 'ast_skil00000001',
          kind: 'skill',
          slug: 'intake-triage',
          scope: 'platform',
          version: 1,
          sha256: SHA_B,
          byteSize: 900,
        },
      ],
      updatedAt: '2026-12-28T10:00:00.000Z',
    })
    expect(lock.lockVersion).toBe(3)
    expect(lock.assets).toHaveLength(2)

    expect(
      ProjectAssetLockResponseSchema.safeParse({
        ...lock,
        totalRuleBytes: RULE_BUDGET_MAX_BYTES + 1,
      }).success,
    ).toBe(false)

    const cloudEnvelope = BridgeProjectAssetLockResponseSchema.parse({
      ok: true,
      mode: 'cloud_lock',
      lock,
    })
    expect(cloudEnvelope.mode).toBe('cloud_lock')

    const fallbackEnvelope = BridgeProjectAssetLockResponseSchema.parse({
      ok: true,
      mode: 'local_fallback',
      lock: null,
    })
    expect(fallbackEnvelope.mode).toBe('local_fallback')
  })

  it('validates AssetBlobsBatchRequestSchema (1..64 items) and AssetBlobsBatchResponseSchema', () => {
    const req = AssetBlobsBatchRequestSchema.parse({
      items: [{ assetId: 'ast_skil00000001', version: 1 }],
    })
    expect(req.items).toHaveLength(1)

    expect(AssetBlobsBatchRequestSchema.safeParse({ items: [] }).success).toBe(false)
    expect(
      AssetBlobsBatchRequestSchema.safeParse({
        items: Array.from({ length: ASSET_BLOBS_BATCH_MAX_ITEMS + 1 }, (_, i) => ({
          assetId: `ast_${i}`,
          version: 1,
        })),
      }).success,
    ).toBe(false)

    const resp = AssetBlobsBatchResponseSchema.parse({
      ok: true,
      blobs: [
        {
          assetId: 'ast_skil00000001',
          kind: 'skill',
          slug: 'intake-triage',
          scope: 'platform',
          version: 1,
          sha256: SHA_B,
          byteSize: 42,
          bodyMd: '---\nname: intake-triage\n---\n# Body\n',
        },
      ],
    })
    expect(resp.blobs[0]?.slug).toBe('intake-triage')
  })

  it('validates LocalAssetLockFileSchema (.agents/asset-lock.json)', () => {
    const localLock = LocalAssetLockFileSchema.parse({
      schemaVersion: 1,
      projectId: 'prj_demo_001',
      lockVersion: 1,
      lockSha256: SHA_LOCK,
      syncedAt: '2026-12-28T10:30:00.000Z',
      pack: null,
      assets: [],
    })
    expect(localLock.schemaVersion).toBe(1)
    expect(
      LocalAssetLockFileSchema.safeParse({ ...localLock, schemaVersion: 2 }).success,
    ).toBe(false)
  })
})
