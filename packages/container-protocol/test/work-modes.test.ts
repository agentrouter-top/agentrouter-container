import { describe, expect, it } from 'vitest'
import {
  BID_DELIVERY_RECIPE_V1,
  MINIPROGRAM_DEVOPS_RECIPE_V1,
  WorkModeManifestSchema,
  findWorkModeById,
  resolveDefaultWorkMode,
  validateContainerManifest,
} from '../src/index.ts'

describe('Recipe Work Modes Manifest Schema & Validation (#1674)', () => {
  it('declares 4 thin valid workModes on bid-delivery-v1 (小书桌) with progressive-alignment default', () => {
    const res = validateContainerManifest(BID_DELIVERY_RECIPE_V1)
    expect(res.valid).toBe(true)
    expect(res.errors).toEqual([])
    const modes = BID_DELIVERY_RECIPE_V1.workModes ?? []
    expect(modes.map((m) => m.id)).toEqual([
      'progressive-alignment',
      'multi-draft-batch',
      'red-blue-review',
      'swarm-delivery',
    ])
    expect(modes.map((m) => m.skillName)).toEqual([
      'progressive-alignment',
      'multi-draft-batch',
      'red-blue-review',
      'swarm-delivery',
    ])
    expect(resolveDefaultWorkMode(BID_DELIVERY_RECIPE_V1)?.id).toBe('progressive-alignment')
    expect(findWorkModeById(BID_DELIVERY_RECIPE_V1, 'swarm-delivery')?.title).toBe('蜂群模式')
    expect(findWorkModeById(BID_DELIVERY_RECIPE_V1, 'swarm-delivery')?.costTier).toBe('intensive')
    expect(findWorkModeById(BID_DELIVERY_RECIPE_V1, 'swarm-delivery')?.defaultCollabMode).toBe('swarm')
    expect(findWorkModeById(BID_DELIVERY_RECIPE_V1, 'swarm-delivery')?.policyHint).toBe('default')
    expect(findWorkModeById(BID_DELIVERY_RECIPE_V1, 'align-iterate')).toBeNull()
  })

  it('declares 4 thin valid workModes on miniprogram-devops-v1 (小工坊) with readonly_first ops mode', () => {
    const res = validateContainerManifest(MINIPROGRAM_DEVOPS_RECIPE_V1)
    expect(res.valid).toBe(true)
    expect(res.errors).toEqual([])
    const modes = MINIPROGRAM_DEVOPS_RECIPE_V1.workModes ?? []
    expect(modes.map((m) => m.id)).toEqual([
      'align-iterate',
      'multi-prototype-race',
      'red-blue-release-audit',
      'readonly-ops-diagnose',
    ])
    expect(resolveDefaultWorkMode(MINIPROGRAM_DEVOPS_RECIPE_V1)?.id).toBe('align-iterate')
    const opsMode = findWorkModeById(MINIPROGRAM_DEVOPS_RECIPE_V1, 'readonly-ops-diagnose')
    expect(opsMode?.policyHint).toBe('readonly_first')
    expect(opsMode?.costTier).toBe('light')
    expect(findWorkModeById(MINIPROGRAM_DEVOPS_RECIPE_V1, 'progressive-alignment')).toBeNull()
  })

  it('rejects duplicate mode ids, multiple isDefault flags, and malformed identifiers', () => {
    expect(
      WorkModeManifestSchema.safeParse({
        id: 'Bad ID!',
        title: 'Bad',
        subtitle: 'Bad',
        skillName: 'bad',
        costTier: 'standard',
      }).success,
    ).toBe(false)

    const dup = validateContainerManifest({
      ...BID_DELIVERY_RECIPE_V1,
      workModes: [
        ...(BID_DELIVERY_RECIPE_V1.workModes ?? []),
        {
          id: 'swarm-delivery',
          title: '重复',
          subtitle: '重复',
          skillName: 'swarm-delivery',
          costTier: 'intensive',
        },
      ],
    })
    expect(dup.valid).toBe(false)
    expect(dup.errors.some((e) => e.includes('Duplicate workMode id: swarm-delivery'))).toBe(true)

    const multiDefault = validateContainerManifest({
      ...BID_DELIVERY_RECIPE_V1,
      workModes: (BID_DELIVERY_RECIPE_V1.workModes ?? []).map((m) => ({ ...m, isDefault: true })),
    })
    expect(multiDefault.valid).toBe(false)
    expect(multiDefault.errors.some((e) => e.includes('at most one isDefault=true'))).toBe(true)
  })
})
