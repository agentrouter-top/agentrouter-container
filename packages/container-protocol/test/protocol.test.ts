import { describe, expect, it } from 'vitest'
import {
  ABP_PROTOCOL_VERSION,
  BID_DELIVERY_RECIPE_V1,
  CARD_TYPES,
  CREDITS_PER_YUAN,
  ContainerDefinitionSchema,
  InteractiveCardSchema,
  PLATFORM_CAPABILITY_CATALOG,
  PRIMITIVE_IDS,
  ProjectEventSchema,
  SafeRelativePathSchema,
  creditsToYuan,
  estimateContainerPricing,
  validateContainerManifest,
  yuanToCredits,
} from '../src/index.ts'

describe('container-protocol capability catalog & composable manifests', () => {
  it('exposes the 5 modular platform primitives with CNY 100 credits/yuan pricing', () => {
    expect(PLATFORM_CAPABILITY_CATALOG.creditsPerYuan).toBe(100)
    expect(PLATFORM_CAPABILITY_CATALOG.primitives.map(p => p.id)).toEqual([...PRIMITIVE_IDS])
    const modelCompute = PLATFORM_CAPABILITY_CATALOG.primitives.find(p => p.id === 'model_compute')
    expect(modelCompute?.optional).toBe(true)
  })

  it('validates Reference Recipe #1 (bid-delivery-v1) cleanly and prices only enabled primitives', () => {
    const validation = validateContainerManifest(BID_DELIVERY_RECIPE_V1)
    expect(validation.valid).toBe(true)
    expect(validation.errors).toEqual([])
    expect(validation.enabledPrimitives).toEqual([
      'frontdoor',
      'sandbox_storage',
      'collab_channel',
      'billing_credits',
    ])

    const estimate = estimateContainerPricing(BID_DELIVERY_RECIPE_V1)
    expect(estimate.monthlyBaseCredits).toBe(0)
    expect(estimate.disabledPrimitives).toEqual(['model_compute'])
  })

  it('supports completely unrelated domain containers with minimal primitive subsets', () => {
    const legalReviewContainer = ContainerDefinitionSchema.parse({
      id: 'contract-redline-v1',
      version: '1.0.0',
      name: 'Contract Redline Studio',
      description: 'Headless legal contract review container using only collab_channel + sandbox_storage.',
      branding: {
        title: 'Contract Redline Studio',
        locale: 'en-US',
      },
      primitives: [
        { id: 'collab_channel', enabled: true, tier: 'standard', config: {} },
        { id: 'sandbox_storage', enabled: true, tier: 'standard', config: {} },
      ],
      intake: {
        fields: [
          { id: 'jurisdiction', label: 'Jurisdiction', type: 'text', required: true },
          { id: 'contract_doc', label: 'Contract Draft', type: 'file_upload', required: true },
        ],
      },
      stages: [
        { id: 'review', label: 'Clause Analysis' },
        { id: 'redline', label: 'Redline Delivery' },
      ],
    })

    const validation = validateContainerManifest(legalReviewContainer)
    expect(validation.valid).toBe(true)
    expect(validation.enabledPrimitives).toEqual(['collab_channel', 'sandbox_storage'])

    const pricing = estimateContainerPricing(legalReviewContainer)
    expect(pricing.disabledPrimitives).toEqual(['frontdoor', 'billing_credits', 'model_compute'])
  })

  it('rejects missing primitive dependencies and disabled required primitives', () => {
    const badManifest = ContainerDefinitionSchema.parse({
      id: 'broken-manifest-v1',
      version: '1.0.0',
      name: 'Broken',
      description: 'Enables model_compute without billing_credits or collab_channel.',
      branding: { title: 'Broken' },
      primitives: [{ id: 'model_compute', enabled: true, tier: 'payg', config: {} }],
      intake: {
        fields: [],
        vaultMount: { enabled: true, profileType: 'default', label: 'Vault', required: false },
      },
    })

    const validation = validateContainerManifest(badManifest)
    expect(validation.valid).toBe(false)
    expect(validation.errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining('Required primitive "collab_channel"'),
        expect.stringContaining('requires "billing_credits"'),
        expect.stringContaining('intake.vaultMount requires primitive "sandbox_storage"'),
      ]),
    )
  })
})

describe('container-protocol 5 interactive cards, events, paths & credits', () => {
  it('validates all 5 interactive card types via discriminated union', () => {
    expect(CARD_TYPES).toEqual([
      'analysis_report',
      'clarification_form',
      'approval_gate',
      'deliverable_bundle',
      'vault_proposal',
    ])

    const cards = [
      {
        type: 'analysis_report',
        title: 'Initial Audit',
        summary: 'Found 3 key findings.',
        sections: [{ id: 's1', heading: 'Requirements', bullets: ['Item A'] }],
      },
      {
        type: 'clarification_form',
        title: 'Missing Parameters',
        fields: [{ id: 'deadline', label: 'Target Date', type: 'date', required: true }],
      },
      {
        type: 'approval_gate',
        title: 'Approve Execution Plan',
        summary: 'Confirm scope and lock 29,900 credits.',
        scopeItems: [{ label: 'Full deliverable pack' }],
        quote: { credits: 29900 },
        requireCreditHold: true,
      },
      {
        type: 'deliverable_bundle',
        version: 'v1.0',
        title: 'Final Package',
        summary: 'All files verified.',
        files: [
          {
            fileId: 'fil_1',
            filename: 'report.docx',
            path: 'v1.0/report.docx',
            mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            bytes: 1024,
            sha256: 'a'.repeat(64),
          },
        ],
        matrix: {
          title: 'Verification Matrix',
          columns: [
            { key: 'item', label: 'Item' },
            { key: 'status', label: 'Status' },
          ],
          rows: [{ item: 'Clause 1', status: 'Covered' }],
        },
      },
      {
        type: 'vault_proposal',
        title: 'Save Reusable Assets',
        summary: '2 reusable records extracted.',
        items: [
          {
            proposalItemId: 'vp_1',
            category: 'qualification',
            title: 'ISO 27001 Certificate',
            content: { certNo: 'ISO-2026-01' },
          },
        ],
      },
    ]

    for (const raw of cards) {
      const parsed = InteractiveCardSchema.parse(raw)
      expect(parsed.type).toBe(raw.type)
    }
  })

  it('validates monotonic ProjectEvent envelopes and rejects unsafe sandbox paths', () => {
    const evt = ProjectEventSchema.parse({
      seq: 1,
      id: 'evt_001',
      projectId: 'prj_001',
      actor: { role: 'agent', id: 'agent-local-1' },
      createdAt: new Date().toISOString(),
      payload: {
        kind: 'milestone',
        stageId: 'analysis',
        label: 'Analysis started',
        status: 'started',
        progress: 15,
      },
    })
    expect(evt.seq).toBe(1)
    expect(ABP_PROTOCOL_VERSION).toBe('abp/1.0')

    expect(SafeRelativePathSchema.safeParse('inputs/rfp.pdf').success).toBe(true)
    expect(SafeRelativePathSchema.safeParse('../secret.env').success).toBe(false)
    expect(SafeRelativePathSchema.safeParse('/etc/passwd').success).toBe(false)
    expect(SafeRelativePathSchema.safeParse('a\\b.txt').success).toBe(false)
  })

  it('converts ¥1 = 100 credits accurately without float drift', () => {
    expect(CREDITS_PER_YUAN).toBe(100)
    expect(yuanToCredits(299)).toBe(29900)
    expect(yuanToCredits(19.99)).toBe(1999)
    expect(creditsToYuan(29900)).toBe(299)
    expect(creditsToYuan(1999)).toBe(19.99)
    expect(() => yuanToCredits(-1)).toThrow(RangeError)
  })
})
