// Cognitive Assets & Project Asset-Lock Control Plane contracts (PR-B).
// 100% wire-compatible with `agentrouter-store/core/cognitive-assets/contracts.ts` (PR-A).
import { z } from 'zod'

export const RULE_BUDGET_MAX_BYTES = 16 * 1024 // 16384 bytes
export const ASSET_BLOBS_BATCH_MAX_ITEMS = 64

export const COGNITIVE_ASSET_SLUG_REGEX = /^[a-z0-9][a-z0-9_-]{1,63}$/
export const COGNITIVE_ASSET_SHA256_REGEX = /^[0-9a-f]{64}$/
export const LOCAL_ASSET_LOCK_REL_PATH = '.agents/asset-lock.json'

export const COGNITIVE_ASSET_KINDS = ['persona', 'rule', 'skill'] as const
export const CognitiveAssetKindSchema = z.enum(COGNITIVE_ASSET_KINDS)
export type CognitiveAssetKind = z.infer<typeof CognitiveAssetKindSchema>

export const COGNITIVE_ASSET_SCOPES = ['platform', 'account', 'project'] as const
export const CognitiveAssetScopeSchema = z.enum(COGNITIVE_ASSET_SCOPES)
export type CognitiveAssetScope = z.infer<typeof CognitiveAssetScopeSchema>

export const CognitiveAssetSlugSchema = z
  .string()
  .regex(
    COGNITIVE_ASSET_SLUG_REGEX,
    'Slug must be 2-64 chars of lowercase [a-z0-9_-], starting with [a-z0-9]',
  )

export const CognitiveAssetSha256Schema = z
  .string()
  .regex(COGNITIVE_ASSET_SHA256_REGEX, 'Expected 64-char lowercase hex sha256')

export const CognitivePackRefSchema = z.object({
  id: z.string().min(1).max(64),
  slug: CognitiveAssetSlugSchema,
  version: z.number().int().positive(),
  packSha256: CognitiveAssetSha256Schema,
})
export type CognitivePackRef = z.infer<typeof CognitivePackRefSchema>

export const ResolvedLockAssetItemSchema = z.object({
  assetId: z.string().min(1).max(64),
  kind: CognitiveAssetKindSchema,
  slug: CognitiveAssetSlugSchema,
  scope: CognitiveAssetScopeSchema,
  version: z.number().int().positive(),
  sha256: CognitiveAssetSha256Schema,
  byteSize: z.number().int().nonnegative(),
  meta: z.record(z.string(), z.unknown()).optional(),
})
export type ResolvedLockAssetItem = z.infer<typeof ResolvedLockAssetItemSchema>

export const ProjectAssetLockResponseSchema = z.object({
  ok: z.literal(true),
  projectId: z.string().min(1).max(128),
  lockVersion: z.number().int().positive(),
  lockSha256: CognitiveAssetSha256Schema,
  pack: CognitivePackRefSchema.nullable(),
  totalRuleBytes: z.number().int().nonnegative().max(RULE_BUDGET_MAX_BYTES),
  assets: z.array(ResolvedLockAssetItemSchema),
  updatedAt: z.string().min(1),
})
export type ProjectAssetLockResponse = z.infer<typeof ProjectAssetLockResponseSchema>

export const BridgeProjectAssetLockResponseSchema = z.discriminatedUnion('mode', [
  z.object({
    ok: z.literal(true),
    mode: z.literal('cloud_lock'),
    lock: ProjectAssetLockResponseSchema,
  }),
  z.object({
    ok: z.literal(true),
    mode: z.literal('local_fallback'),
    lock: z.null(),
  }),
])
export type BridgeProjectAssetLockResponse = z.infer<
  typeof BridgeProjectAssetLockResponseSchema
>

export const AssetBlobsBatchItemRequestSchema = z.object({
  assetId: z.string().min(1).max(64),
  version: z.number().int().positive(),
})
export type AssetBlobsBatchItemRequest = z.infer<typeof AssetBlobsBatchItemRequestSchema>

export const AssetBlobsBatchRequestSchema = z.object({
  subject: z.string().min(1).max(256).optional(),
  items: z.array(AssetBlobsBatchItemRequestSchema).min(1).max(ASSET_BLOBS_BATCH_MAX_ITEMS),
})
export type AssetBlobsBatchRequest = z.input<typeof AssetBlobsBatchRequestSchema>

export const AssetBlobItemSchema = z.object({
  assetId: z.string().min(1).max(64),
  kind: CognitiveAssetKindSchema,
  slug: CognitiveAssetSlugSchema,
  scope: CognitiveAssetScopeSchema,
  version: z.number().int().positive(),
  sha256: CognitiveAssetSha256Schema,
  byteSize: z.number().int().nonnegative(),
  bodyMd: z.string(),
  meta: z.record(z.string(), z.unknown()).optional(),
})
export type AssetBlobItem = z.infer<typeof AssetBlobItemSchema>

export const AssetBlobsBatchResponseSchema = z.object({
  ok: z.literal(true),
  blobs: z.array(AssetBlobItemSchema),
})
export type AssetBlobsBatchResponse = z.infer<typeof AssetBlobsBatchResponseSchema>

export const LocalAssetLockFileSchema = z.object({
  schemaVersion: z.literal(1),
  projectId: z.string().min(1).max(128),
  lockVersion: z.number().int().positive(),
  lockSha256: CognitiveAssetSha256Schema,
  syncedAt: z.string().min(1),
  pack: CognitivePackRefSchema.nullable(),
  assets: z.array(ResolvedLockAssetItemSchema),
})
export type LocalAssetLockFile = z.infer<typeof LocalAssetLockFileSchema>
