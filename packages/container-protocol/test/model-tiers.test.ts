import { describe, expect, it } from 'vitest'
import {
  DEFAULT_MODEL_TIER_WEIGHT_BPS,
  MODEL_BILLING_TIERS,
  MODEL_TIER_METER_KEYS,
  ModelBillingTierSchema,
  ModelTierOverridesSchema,
  ModelTierUsageBreakdownSchema,
  ModelTierWeightsBpsSchema,
  OBJECTIVE_METER_KEYS,
  ObjectiveMeterKeySchema,
  UsageQuotaPolicySchema,
  classifyModelBillingTier,
  computeBillableTokens,
  meterKeyForModelTier,
  resolveModelTierWeightBps,
} from '../src/index.ts'

describe('4-Tier Model-Weighted Metering Protocol Contracts', () => {
  it('exports canonical tier constants, meter keys, and includes all 4 ag_tokens_* keys in ObjectiveMeterKeySchema', () => {
    expect(MODEL_BILLING_TIERS).toEqual(['flash', 'standard', 'pro', 'ultra'])
    expect(DEFAULT_MODEL_TIER_WEIGHT_BPS).toBe(10_000)
    expect(MODEL_TIER_METER_KEYS).toEqual({
      flash: 'ag_tokens_flash',
      standard: 'ag_tokens_standard',
      pro: 'ag_tokens_pro',
      ultra: 'ag_tokens_ultra',
    })
    for (const tier of MODEL_BILLING_TIERS) {
      expect(ModelBillingTierSchema.parse(tier)).toBe(tier)
      const meterKey = meterKeyForModelTier(tier)
      expect(OBJECTIVE_METER_KEYS).toContain(meterKey)
      expect(ObjectiveMeterKeySchema.parse(meterKey)).toBe(meterKey)
    }
    // Legacy & non-token meter keys remain valid
    expect(ObjectiveMeterKeySchema.parse('ag_frontdesk_tokens')).toBe('ag_frontdesk_tokens')
    expect(ObjectiveMeterKeySchema.parse('ag_worker_tokens')).toBe('ag_worker_tokens')
    expect(ObjectiveMeterKeySchema.parse('ag_swarm_tokens')).toBe('ag_swarm_tokens')
    expect(ObjectiveMeterKeySchema.parse('moss_asr_seconds')).toBe('moss_asr_seconds')
    expect(ObjectiveMeterKeySchema.parse('tts_seconds')).toBe('tts_seconds')
  })

  it('classifies models deterministically with ultra > flash > standard > pro precedence and fail-safe pro default', () => {
    // 1. Ultra MUST win over pro (e.g. o3-pro, o1-pro, claude-opus-4-pro)
    expect(classifyModelBillingTier('o3-pro')).toBe('ultra')
    expect(classifyModelBillingTier('O1-PRO-2026')).toBe('ultra')
    expect(classifyModelBillingTier('Claude Opus 5.5 (High)')).toBe('ultra')
    expect(classifyModelBillingTier('claude-opus-4-pro')).toBe('ultra')
    expect(classifyModelBillingTier('gemini-ultra-preview')).toBe('ultra')

    // 2. Flash MUST win over standard/pro (e.g. deepseek-v4.1-flash, gpt-5.4-mini, gemini-2.5-pro-lite)
    expect(classifyModelBillingTier('Gemini Helium (High)')).toBe('flash')
    expect(classifyModelBillingTier('gemini-helium-high')).toBe('flash')
    expect(classifyModelBillingTier('deepseek-v4.1-flash')).toBe('flash')
    expect(classifyModelBillingTier('claude-haiku-4.5')).toBe('flash')
    expect(classifyModelBillingTier('gpt-5.4-mini')).toBe('flash')
    expect(classifyModelBillingTier('gemini-2.5-pro-lite')).toBe('flash')
    expect(classifyModelBillingTier('gpt-5-nano')).toBe('flash')
    expect(classifyModelBillingTier('gpt-6-luna')).toBe('flash')

    // 3. Standard
    expect(classifyModelBillingTier('Gemini Hydrogen (High)')).toBe('standard')
    expect(classifyModelBillingTier('Gemini Carbon (Medium)')).toBe('standard')
    expect(classifyModelBillingTier('Claude Sonnet 5.5 (High)')).toBe('standard')
    expect(classifyModelBillingTier('gpt-6.2')).toBe('standard')
    expect(classifyModelBillingTier('gpt-5.2-codex')).toBe('standard')
    expect(classifyModelBillingTier('qwen3-standard')).toBe('standard')

    // 4. Pro
    expect(classifyModelBillingTier('Gemini Neon (High)')).toBe('pro')
    expect(classifyModelBillingTier('Gemini Neon (XHigh)')).toBe('pro')
    expect(classifyModelBillingTier('gpt-6.3')).toBe('pro')
    expect(classifyModelBillingTier('gpt-5.4')).toBe('pro')
    expect(classifyModelBillingTier('gemini-2.5-pro')).toBe('pro')

    // 5. Fail-safe default `'pro'` for empty / null / undefined / unknown models & false-substring guard
    expect(classifyModelBillingTier(undefined)).toBe('pro')
    expect(classifyModelBillingTier(null)).toBe('pro')
    expect(classifyModelBillingTier('')).toBe('pro')
    expect(classifyModelBillingTier('   ')).toBe('pro')
    expect(classifyModelBillingTier('mystery-unseen-model-v9')).toBe('pro')
    expect(classifyModelBillingTier('gemini-unknown-v9')).toBe('pro') // "geMINI" must NOT collide with "mini"
    expect(classifyModelBillingTier('satellite-custom-v1')).toBe('pro') // "satelLITE" must NOT collide with "lite"
    expect(classifyModelBillingTier('gpt-5.20')).toBe('pro') // "gpt-5.20" must NOT collide with "gpt-5.2"
  })

  it('applies custom override rules with exact-match > longest-substring precedence', () => {
    const overrides = {
      'custom-model': 'flash' as const,
      'custom-model-heavy': 'ultra' as const,
      'Gemini Neon (High)': 'standard' as const,
    }
    expect(classifyModelBillingTier('custom-model', overrides)).toBe('flash')
    expect(classifyModelBillingTier('custom-model-heavy-v2', overrides)).toBe('ultra')
    expect(classifyModelBillingTier('CUSTOM-MODEL-v1', overrides)).toBe('flash')
    expect(classifyModelBillingTier('gemini neon (high)', overrides)).toBe('standard')
    // Non-matching model falls through cleanly to built-in rules
    expect(classifyModelBillingTier('Gemini Helium (High)', overrides)).toBe('flash')
  })

  it('validates ModelTierWeightsBpsSchema, ModelTierOverridesSchema, ModelTierUsageBreakdownSchema & UsageQuotaPolicySchema strictly', () => {
    expect(
      ModelTierWeightsBpsSchema.parse({
        flash: 3000,
        standard: 6000,
        pro: 10000,
        ultra: 25000,
      }),
    ).toEqual({ flash: 3000, standard: 6000, pro: 10000, ultra: 25000 })
    expect(ModelTierWeightsBpsSchema.parse({})).toEqual({})

    // Reject out-of-range, non-integer, and unknown keys (fail-closed)
    expect(ModelTierWeightsBpsSchema.safeParse({ flash: 99 }).success).toBe(false)
    expect(ModelTierWeightsBpsSchema.safeParse({ ultra: 100_001 }).success).toBe(false)
    expect(ModelTierWeightsBpsSchema.safeParse({ standard: 6000.5 }).success).toBe(false)
    expect(ModelTierWeightsBpsSchema.safeParse({ flsh: 3000 }).success).toBe(false)

    // Overrides validation + P2-1 prototype-pollution / Object.prototype key hardening
    expect(ModelTierOverridesSchema.parse({ 'my-fast-model': 'flash' })).toEqual({
      'my-fast-model': 'flash',
    })
    expect(ModelTierOverridesSchema.safeParse({ '   ': 'flash' }).success).toBe(false)
    expect(ModelTierOverridesSchema.safeParse({ 'my-model': 'mega' }).success).toBe(false)
    for (const rawJson of [
      '{"__proto__":"NOT_A_TIER"}',
      '{"__proto__":{"polluted":1}}',
      '{" __proto__ ":"flash"}',
      '{"constructor":"flash"}',
      '{"prototype":"ultra"}',
      '{"toString":"pro"}',
      '{"valueOf":"standard"}',
      '{"hasOwnProperty":"flash"}',
    ]) {
      expect(ModelTierOverridesSchema.safeParse(JSON.parse(rawJson)).success).toBe(false)
    }
    expect(ModelTierWeightsBpsSchema.safeParse(JSON.parse('{"__proto__":3000}')).success).toBe(false)
    expect(ModelTierWeightsBpsSchema.safeParse(JSON.parse('{"constructor":3000}')).success).toBe(false)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()

    // Usage breakdown schema
    expect(
      ModelTierUsageBreakdownSchema.parse({
        tier: 'flash',
        inputTokens: 20_000,
        outputTokens: 1_000,
        billableTokens: 6_300,
        weightBps: 3000,
        stepCount: 2,
        models: ['Gemini Helium (High)'],
      }),
    ).toMatchObject({
      tier: 'flash',
      cacheReadTokens: 0,
      billableTokens: 6_300,
      weightBps: 3000,
    })

    // Unconfigured UsageQuotaPolicy keeps neutral undefined weights (ZERO hardcoded commercial prices!)
    const neutralPolicy = UsageQuotaPolicySchema.parse({
      enabled: true,
      includedTokensPerProject: 100_000,
    })
    expect(neutralPolicy.modelTierWeightsBps).toBeUndefined()
    expect(neutralPolicy.modelTierOverrides).toBeUndefined()
  })

  it('computes exact integer BigInt billable tokens with neutral 1.0x default and tier bps weights', () => {
    // 1. Neutral 1.0x default across ALL tiers when unset
    for (const tier of MODEL_BILLING_TIERS) {
      expect(resolveModelTierWeightBps(tier, undefined)).toBe(10_000)
    }
    expect(
      computeBillableTokens({
        inputTokens: 10_000,
        cacheReadTokens: 50_000,
        outputTokens: 2_500,
        model: 'Gemini Helium (High)',
      }),
    ).toBe(17_500)
    expect(
      computeBillableTokens({
        inputTokens: 10_000,
        cacheReadTokens: 50_000,
        outputTokens: 2_500,
        model: 'Claude Opus 5.5 (High)',
      }),
    ).toBe(17_500)

    // 2. Configured tier weights (0.3x / 0.6x / 1.0x / 2.5x)
    const weights = {
      cacheReadWeightBps: 1_000,
      outputWeightBps: 10_000,
      modelTierWeightsBps: {
        flash: 3_000,
        standard: 6_000,
        pro: 10_000,
        ultra: 25_000,
      },
    }
    expect(
      computeBillableTokens(
        { inputTokens: 20_000, cacheReadTokens: 0, outputTokens: 0, model: 'Gemini Helium (High)' },
        weights,
      ),
    ).toBe(6_000)
    expect(
      computeBillableTokens(
        {
          inputTokens: 20_000,
          cacheReadTokens: 0,
          outputTokens: 0,
          model: 'Gemini Hydrogen (High)',
        },
        weights,
      ),
    ).toBe(12_000)
    expect(
      computeBillableTokens(
        { inputTokens: 10_000, cacheReadTokens: 0, outputTokens: 0, model: 'Gemini Neon (High)' },
        weights,
      ),
    ).toBe(10_000)
    expect(
      computeBillableTokens(
        {
          inputTokens: 10_000,
          cacheReadTokens: 0,
          outputTokens: 0,
          model: 'Claude Opus 5.5 (High)',
        },
        weights,
      ),
    ).toBe(25_000)

    // Unknown model uses fail-safe 'pro' (1.0x)
    expect(
      computeBillableTokens(
        { inputTokens: 10_000, cacheReadTokens: 0, outputTokens: 0, model: 'unknown-new-model' },
        weights,
      ),
    ).toBe(10_000)

    // Custom override redirects unknown model to flash (0.3x)
    expect(
      computeBillableTokens(
        { inputTokens: 10_000, cacheReadTokens: 0, outputTokens: 0, model: 'internal-fast-v1' },
        { ...weights, modelTierOverrides: { 'internal-fast-v1': 'flash' } },
      ),
    ).toBe(3_000)

    // Exact BigInt half-up rounding on fractional bps without float drift
    // base = 10 + round(5*1000/10000=0.5 -> 1) + 0 = 11; 11 * 3333 / 10000 = 3.6663 -> 4
    expect(
      computeBillableTokens(
        { inputTokens: 10, cacheReadTokens: 5, outputTokens: 0, modelTier: 'flash' },
        { cacheReadWeightBps: 1000, outputWeightBps: 10_000, modelTierWeightsBps: { flash: 3333 } },
      ),
    ).toBe(4)

    // Large token count (BigInt safe, zero float overflow) + P2-2 non-finite / huge number safety
    expect(
      computeBillableTokens(
        { inputTokens: 100_000_000, cacheReadTokens: 0, outputTokens: 0, modelTier: 'ultra' },
        { modelTierWeightsBps: { ultra: 25_000 } },
      ),
    ).toBe(250_000_000)
    expect(() =>
      computeBillableTokens(
        { inputTokens: 1e308, outputTokens: 1e308, modelTier: 'ultra' },
        { modelTierWeightBps: 25_000 },
      ),
    ).not.toThrow()
    expect(
      computeBillableTokens(
        { inputTokens: 100, cacheReadTokens: 100, outputTokens: 100 },
        { cacheReadWeightBps: Number.NaN, outputWeightBps: Number.POSITIVE_INFINITY },
      ),
    ).toBe(210)
    expect(
      computeBillableTokens(
        { inputTokens: 100, cacheReadTokens: 0, outputTokens: 0 },
        { modelTierWeightBps: Number.NaN },
      ),
    ).toBe(100)
  })
})
