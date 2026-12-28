// Canonical 4-Tier Model-Weighted Metering (`flash` / `standard` / `pro` / `ultra`).
// ZERO hardcoded commercial prices or default commercial discounts:
// unconfigured weights ALWAYS stay neutral `10_000` bps (`1.0x`), while Store's
// `control.app_meter_tariffs` owns centralized dynamic tariff pricing per `ag_tokens_<tier>`.
import { z } from 'zod'

export const MODEL_BILLING_TIERS = ['flash', 'standard', 'pro', 'ultra'] as const
export const ModelBillingTierSchema = z.enum(MODEL_BILLING_TIERS)
export type ModelBillingTier = z.infer<typeof ModelBillingTierSchema>

export const DEFAULT_MODEL_TIER_WEIGHT_BPS = 10_000 as const
export const MIN_MODEL_TIER_WEIGHT_BPS = 100 as const
export const MAX_MODEL_TIER_WEIGHT_BPS = 100_000 as const

export const ModelTierWeightBpsSchema = z
  .number()
  .int()
  .min(MIN_MODEL_TIER_WEIGHT_BPS)
  .max(MAX_MODEL_TIER_WEIGHT_BPS)

const FORBIDDEN_OBJECT_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
])

function hasOnlySafePlainObjectKeys(val: unknown): val is Record<string, unknown> {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false
  for (const key of Object.keys(val)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key) || FORBIDDEN_OBJECT_KEYS.has(key.trim())) {
      return false
    }
  }
  return true
}

export const ModelTierWeightsBpsSchema = z
  .custom<Record<string, unknown>>(hasOnlySafePlainObjectKeys, {
    message: 'Invalid model tier weights: expected plain object with safe keys',
  })
  .pipe(
    z
      .object({
        flash: ModelTierWeightBpsSchema.optional(),
        standard: ModelTierWeightBpsSchema.optional(),
        pro: ModelTierWeightBpsSchema.optional(),
        ultra: ModelTierWeightBpsSchema.optional(),
      })
      .strict(),
  )
export type ModelTierWeightsBps = z.infer<typeof ModelTierWeightsBpsSchema>

export const ModelTierOverridesSchema = z
  .custom<Record<string, unknown>>(hasOnlySafePlainObjectKeys, {
    message: 'Invalid model tier overrides: forbidden or non-object key',
  })
  .pipe(
    z.record(
      z
        .string()
        .min(1)
        .max(128)
        .refine((val) => val.trim().length > 0, {
          message: 'Model override key must not be blank',
        }),
      ModelBillingTierSchema,
    ),
  )
export type ModelTierOverrides = z.infer<typeof ModelTierOverridesSchema>

export const MODEL_TIER_METER_KEYS = Object.freeze({
  flash: 'ag_tokens_flash',
  standard: 'ag_tokens_standard',
  pro: 'ag_tokens_pro',
  ultra: 'ag_tokens_ultra',
} as const satisfies Record<ModelBillingTier, string>)
export type ModelTierMeterKey = (typeof MODEL_TIER_METER_KEYS)[ModelBillingTier]

export const ModelTierUsageBreakdownSchema = z.object({
  tier: ModelBillingTierSchema,
  inputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative(),
  billableTokens: z.number().int().nonnegative(),
  weightBps: ModelTierWeightBpsSchema.default(DEFAULT_MODEL_TIER_WEIGHT_BPS),
  stepCount: z.number().int().nonnegative().default(0),
  models: z.array(z.string().min(1).max(128)).default([]),
})
export type ModelTierUsageBreakdown = z.infer<typeof ModelTierUsageBreakdownSchema>

const MODEL_BILLING_TIER_SET = new Set<string>(MODEL_BILLING_TIERS)

// Precedence order is security-critical:
// 1. `ultra` BEFORE `pro` (so `o3-pro` / `o1-pro` -> `ultra`, never `pro`)
// 2. `flash` BEFORE `standard`/`pro` (so `deepseek-v4.1-flash`, `gemini-helium-high`, `gpt-6-luna` -> `flash`)
// 3. `standard` BEFORE `pro`
// 4. `pro` + fail-safe default `'pro'` (unknown/empty models NEVER under-bill!)
// Boundary-aware patterns prevent false substring collisions like `"geMINI"` matching `"mini"`
// or `"prompt"` matching `"pro"`, while still matching `"opus4.5"`, `"gpt-5.4-mini"`, `"o3-pro"`.
const ULTRA_PATTERNS: readonly RegExp[] = [
  /(?:^|[^a-z])opus(?:$|[^a-z])/,
  /(?:^|[^a-z0-9])o1-pro(?:$|[^a-z0-9])/,
  /(?:^|[^a-z0-9])o3-pro(?:$|[^a-z0-9])/,
  /(?:^|[^a-z])ultra(?:$|[^a-z])/,
]
const FLASH_PATTERNS: readonly RegExp[] = [
  /(?:^|[^a-z])helium(?:$|[^a-z])/,
  /(?:^|[^a-z])flash(?:$|[^a-z])/,
  /(?:^|[^a-z])haiku(?:$|[^a-z])/,
  /(?:^|[^a-z])mini(?:$|[^a-z])/,
  /(?:^|[^a-z])lite(?:$|[^a-z])/,
  /(?:^|[^a-z])nano(?:$|[^a-z])/,
  /(?:^|[^a-z])luna(?:$|[^a-z])/,
]
const STANDARD_PATTERNS: readonly RegExp[] = [
  /(?:^|[^a-z])hydrogen(?:$|[^a-z])/,
  /(?:^|[^a-z])carbon(?:$|[^a-z])/,
  /(?:^|[^a-z])sonnet(?:$|[^a-z])/,
  /(?:^|[^a-z0-9])gpt-6\.2(?:$|[^a-z0-9])/,
  /(?:^|[^a-z0-9])gpt-5\.2(?:$|[^a-z0-9])/,
  /(?:^|[^a-z])standard(?:$|[^a-z])/,
]
const PRO_PATTERNS: readonly RegExp[] = [
  /(?:^|[^a-z])neon(?:$|[^a-z])/,
  /(?:^|[^a-z0-9])gpt-6\.3(?:$|[^a-z0-9])/,
  /(?:^|[^a-z0-9])gpt-5\.4(?:$|[^a-z0-9])/,
  /(?:^|[^a-z])pro(?:$|[^a-z])/,
]

function matchesAnyPattern(normalized: string, patterns: readonly RegExp[]): boolean {
  for (const re of patterns) {
    if (re.test(normalized)) return true
  }
  return false
}

/**
 * Pure deterministic classifier mapping any model display/API name to one of the 4 canonical
 * billing tiers (`flash` / `standard` / `pro` / `ultra`).
 * - Applies `customRules` first (exact normalized match > longest substring match).
 * - Built-in precedence: `ultra` -> `flash` -> `standard` -> `pro`.
 * - Fail-safe default `'pro'` for empty or unknown models so unknown models NEVER under-bill.
 */
export function classifyModelBillingTier(
  modelName?: string | null,
  customRules?: Record<string, ModelBillingTier> | null,
): ModelBillingTier {
  const normalized = typeof modelName === 'string' ? modelName.trim().toLowerCase() : ''
  if (!normalized) return 'pro'

  if (customRules) {
    let bestSubstringTier: ModelBillingTier | null = null
    let bestSubstringKey = ''
    for (const [rawKey, rawTier] of Object.entries(customRules)) {
      if (FORBIDDEN_OBJECT_KEYS.has(rawKey) || FORBIDDEN_OBJECT_KEYS.has(rawKey.trim())) continue
      if (!MODEL_BILLING_TIER_SET.has(rawTier)) continue
      const key = rawKey.trim().toLowerCase()
      if (!key) continue
      if (key === normalized) return rawTier
      if (normalized.includes(key)) {
        if (
          bestSubstringTier === null ||
          key.length > bestSubstringKey.length ||
          (key.length === bestSubstringKey.length && key.localeCompare(bestSubstringKey) < 0)
        ) {
          bestSubstringKey = key
          bestSubstringTier = rawTier
        }
      }
    }
    if (bestSubstringTier !== null) return bestSubstringTier
  }

  if (matchesAnyPattern(normalized, ULTRA_PATTERNS)) return 'ultra'
  if (matchesAnyPattern(normalized, FLASH_PATTERNS)) return 'flash'
  if (matchesAnyPattern(normalized, STANDARD_PATTERNS)) return 'standard'
  if (matchesAnyPattern(normalized, PRO_PATTERNS)) return 'pro'
  return 'pro'
}

/**
 * Resolves the integer basis-points weight for `tier` (`10_000` bps = `1.0x` neutral default).
 * Unconfigured tiers ALWAYS stay neutral `10_000` bps (zero hardcoded commercial discounts).
 */
export function resolveModelTierWeightBps(
  tier: ModelBillingTier,
  modelTierWeightsBps?: Partial<Record<ModelBillingTier, number>> | null,
): number {
  const raw = modelTierWeightsBps?.[tier]
  if (raw === undefined || raw === null || !Number.isFinite(raw)) {
    return DEFAULT_MODEL_TIER_WEIGHT_BPS
  }
  return Math.min(MAX_MODEL_TIER_WEIGHT_BPS, Math.max(MIN_MODEL_TIER_WEIGHT_BPS, Math.floor(raw)))
}

export function meterKeyForModelTier(tier: ModelBillingTier): ModelTierMeterKey {
  return MODEL_TIER_METER_KEYS[tier]
}
