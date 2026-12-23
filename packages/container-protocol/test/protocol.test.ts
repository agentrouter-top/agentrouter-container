import { describe, expect, it } from 'vitest'
import {
  ABP_PROTOCOL_VERSION,
  BID_DELIVERY_RECIPE_V1,
  CARD_TYPES,
  CREDITS_PER_YUAN,
  CardResponseInputSchema,
  ContainerDefinitionSchema,
  CreateProjectInputSchema,
  DeliverableBundleCardSchema,
  InteractiveCardSchema,
  ModelTokenRequestSchema,
  ModelTokenResponseSchema,
  OutcomeFeeScheduleSchema,
  PLATFORM_CAPABILITY_CATALOG,
  PRIMITIVE_IDS,
  ProjectEventSchema,
  ProjectSchema,
  PublishDeliverablesRequestSchema,
  ReleaseProjectRequestSchema,
  ReleaseProjectResponseSchema,
  SafeRelativePathSchema,
  StudioStatusSummarySchema,
  UnlockUploadRequestSchema,
  UnlockUploadResponseSchema,
  UpdateStudioStatusRequestSchema,
  UpdateStudioStatusResponseSchema,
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
    expect(modelCompute?.endpoints).toContain('POST /api/container/v1/model-tokens')
    const collab = PLATFORM_CAPABILITY_CATALOG.primitives.find(p => p.id === 'collab_channel')
    expect(collab?.endpoints).toContain('POST /api/bridge/v1/projects/:projectId/release')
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
    expect(BID_DELIVERY_RECIPE_V1.pricingPolicy?.outcomeFees).toEqual({
      analysisCredits: 0,
      initialDraftCredits: 29900,
      includedFreeRevisions: 2,
      revisionRequestCredits: 5000,
      finalAcceptanceCredits: 0,
      currency: 'CNY',
      creditsPerYuan: 100,
    })

    const estimate = estimateContainerPricing(BID_DELIVERY_RECIPE_V1)
    expect(estimate.monthlyBaseCredits).toBe(0)
    expect(estimate.disabledPrimitives).toEqual(['model_compute'])
  })

  it('validates OutcomeFeeScheduleSchema and requires billing_credits when any outcome fee is non-zero', () => {
    const defaultSchedule = OutcomeFeeScheduleSchema.parse({})
    expect(defaultSchedule).toEqual({
      analysisCredits: 0,
      initialDraftCredits: 0,
      includedFreeRevisions: 0,
      revisionRequestCredits: 0,
      finalAcceptanceCredits: 0,
      currency: 'CNY',
      creditsPerYuan: 100,
    })

    const paidWithoutBilling = ContainerDefinitionSchema.parse({
      id: 'paid-outcome-no-billing',
      version: '1.0.0',
      name: 'Missing Billing',
      description: 'Has non-zero outcome fees without billing_credits.',
      branding: { title: 'Missing Billing' },
      primitives: [{ id: 'collab_channel', enabled: true, tier: 'standard', config: {} }],
      intake: { fields: [] },
      pricingPolicy: {
        holdOnApprovalGate: false,
        outcomeFees: { revisionRequestCredits: 5000 },
      },
    })
    const resInvalid = validateContainerManifest(paidWithoutBilling)
    expect(resInvalid.valid).toBe(false)
    expect(resInvalid.errors).toEqual(
      expect.arrayContaining([expect.stringContaining('pricingPolicy.outcomeFees with non-zero fees')]),
    )

    const freeWithoutBilling = ContainerDefinitionSchema.parse({
      id: 'free-outcome-no-billing',
      version: '1.0.0',
      name: 'Free Outcome',
      description: 'Zero fees do not require billing_credits.',
      branding: { title: 'Free Outcome' },
      primitives: [{ id: 'collab_channel', enabled: true, tier: 'standard', config: {} }],
      intake: { fields: [] },
      pricingPolicy: {
        holdOnApprovalGate: false,
        outcomeFees: { includedFreeRevisions: 2 },
      },
    })
    expect(validateContainerManifest(freeWithoutBilling).valid).toBe(true)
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

  it('validates outcome revision metadata, attachmentFileIds, expectedCredits, release & model-token bridge schemas', () => {
    const bundle = DeliverableBundleCardSchema.parse({
      type: 'deliverable_bundle',
      version: 'v1.1',
      title: 'Revised Draft',
      summary: 'Updated section 2.',
      files: [
        {
          fileId: 'fil_2',
          filename: 'draft.md',
          path: 'v1.1/draft.md',
          mimeType: 'text/markdown',
          bytes: 512,
          sha256: 'b'.repeat(64),
        },
      ],
      includedRevisionsRemaining: 1,
      nextRevisionFeeCredits: 0,
    })
    expect(bundle.revisionNumber).toBe(0)
    expect(bundle.includedRevisionsRemaining).toBe(1)
    expect(bundle.nextRevisionFeeCredits).toBe(0)

    const respInput = CardResponseInputSchema.parse({
      action: 'request_changes',
      comment: 'Please expand the SLA table',
      attachmentFileIds: ['fil_ref_1'],
      expectedCredits: 5000,
    })
    expect(respInput.attachmentFileIds).toEqual(['fil_ref_1'])
    expect(respInput.expectedCredits).toBe(5000)

    const respEvent = ProjectEventSchema.parse({
      seq: 5,
      id: 'evt_5',
      projectId: 'prj_1',
      actor: { role: 'customer', id: 'sub_1' },
      createdAt: new Date().toISOString(),
      payload: {
        kind: 'card_response',
        cardId: 'crd_1',
        cardType: 'deliverable_bundle',
        action: 'request_changes',
        attachmentFileIds: ['fil_ref_1'],
        chargedCredits: 5000,
        creditHoldId: 'hld_1',
      },
    })
    expect(respEvent.payload.kind === 'card_response' && respEvent.payload.chargedCredits).toBe(5000)

    const releaseReq = ReleaseProjectRequestSchema.parse({
      agentId: 'platform-triage-1',
      reason: 'Handing off to user local agent',
    })
    expect(releaseReq.agentId).toBe('platform-triage-1')

    const releaseRes = ReleaseProjectResponseSchema.parse({
      project: {
        id: 'prj_1',
        containerId: 'bid-delivery-v1',
        subject: 'sub_1',
        title: 'Bid Project',
        status: 'open',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      releasedBy: 'platform-triage-1',
    })
    expect(releaseRes.releasedBy).toBe('platform-triage-1')

    const pubReq = PublishDeliverablesRequestSchema.parse({
      version: 'v2.0',
      title: 'Revision 2',
      summary: 'Paid revision delivered.',
      files: [{ fileId: 'fil_3' }],
      revisionNumber: 1,
      includedRevisionsRemaining: 0,
      nextRevisionFeeCredits: 5000,
    })
    expect(pubReq.revisionNumber).toBe(1)

    expect(ModelTokenRequestSchema.parse({ projectId: 'prj_1', model: 'gpt-4o' }).model).toBe('gpt-4o')
    expect(
      ModelTokenResponseSchema.parse({
        baseUrl: 'https://api-dev.agentrouter.page/v1',
        apiKey: 'sk-scoped-test',
        allowedModels: ['gpt-4o'],
      }).allowedModels,
    ).toEqual(['gpt-4o'])
  })

  it('provides backward-compatible defaults for workflowMode, uploadUnlocked, paymentStatus, studioStatus, voice attachments & lane', () => {
    const legacyProject = ProjectSchema.parse({
      id: 'prj_legacy',
      containerId: 'bid-delivery-v1',
      subject: 'sub_1',
      title: 'Legacy Project',
      status: 'open',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })
    expect(legacyProject.workflowMode).toBe('direct')
    expect(legacyProject.paymentStatus).toBe('unpaid')
    expect(legacyProject.uploadUnlocked).toBe(true)
    expect(legacyProject.studioStatus).toBeNull()

    const defaultCreate = CreateProjectInputSchema.parse({ title: 'Quick Upload' })
    expect(defaultCreate.workflowMode).toBe('direct')
    const consultCreate = CreateProjectInputSchema.parse({
      title: 'Consult First',
      workflowMode: 'consult',
    })
    expect(consultCreate.workflowMode).toBe('consult')

    const voiceEvt = ProjectEventSchema.parse({
      seq: 2,
      id: 'evt_voice',
      projectId: 'prj_legacy',
      actor: { role: 'customer', id: 'gst_123' },
      createdAt: new Date().toISOString(),
      payload: {
        kind: 'text',
        body: '[语音消息 4"]',
        format: 'plain',
        lane: 'frontdesk',
        attachments: [
          {
            fileId: 'fil_voice_1',
            filename: 'voice-msg.webm',
            mimeType: 'audio/webm',
            bytes: 12345,
            kind: 'voice',
            durationMs: 4200,
          },
        ],
      },
    })
    expect(voiceEvt.payload.kind).toBe('text')
    if (voiceEvt.payload.kind === 'text') {
      expect(voiceEvt.payload.lane).toBe('frontdesk')
      expect(voiceEvt.payload.attachments[0]?.kind).toBe('voice')
      expect(voiceEvt.payload.attachments[0]?.durationMs).toBe(4200)
    }

    const studioReq = UpdateStudioStatusRequestSchema.parse({
      state: 'running',
      taskType: 'draft',
      summary: 'Drafting section 2',
      startedAt: new Date().toISOString(),
    })
    expect(studioReq.state).toBe('running')

    const studioStatus = StudioStatusSummarySchema.parse({
      state: 'running',
      taskType: 'draft',
      summary: 'Drafting section 2',
      startedAt: studioReq.startedAt ?? null,
      updatedAt: new Date().toISOString(),
    })
    const studioRes = UpdateStudioStatusResponseSchema.parse({
      project: { ...legacyProject, workflowMode: 'consult', studioStatus },
      studioStatus,
    })
    expect(studioRes.studioStatus.state).toBe('running')

    const unlockReq = UnlockUploadRequestSchema.parse({ reason: 'Approved exception' })
    expect(unlockReq.reason).toBe('Approved exception')
    const unlockRes = UnlockUploadResponseSchema.parse({
      project: { ...legacyProject, uploadUnlocked: true },
    })
    expect(unlockRes.project.uploadUnlocked).toBe(true)
  })
})
