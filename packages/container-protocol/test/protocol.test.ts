import { describe, expect, it } from 'vitest'
import {
  ABP_PROTOCOL_VERSION,
  BID_DELIVERY_RECIPE_V1,
  BILLING_ACCOUNT_TYPES,
  BILLING_MEMBER_ROLES,
  BILLING_MODES,
  BillingAccountMemberSchema,
  BillingAccountSummarySchema,
  BillingModeSchema,
  BillingSubscriptionSchema,
  BridgePromoteSpaceFileRequestSchema,
  BridgeProjectSpacesResponseSchema,
  CARD_TYPES,
  CREDITS_PER_YUAN,
  CREDIT_LEDGER_TYPES,
  CardResponseInputSchema,
  ContainerDefinitionSchema,
  CreateProjectInputSchema,
  DeliverableBundleCardSchema,
  GrantProjectQuotaRequestSchema,
  GrantProjectQuotaResponseSchema,
  InteractiveCardSchema,
  ModelTokenRequestSchema,
  ModelTokenResponseSchema,
  MonthlyPlanDefinitionSchema,
  OrganizationUsageBreakdownSchema,
  OutcomeFeeScheduleSchema,
  PLATFORM_CAPABILITY_CATALOG,
  PRIMITIVE_IDS,
  PROJECT_QUOTA_STATUSES,
  ProjectEventSchema,
  ProjectSchema,
  ProjectUsageSummarySchema,
  PromoteProjectFileRequestSchema,
  PromoteProjectFileResponseSchema,
  PublishDeliverablesRequestSchema,
  ReleaseProjectRequestSchema,
  ReleaseProjectResponseSchema,
  ReportProjectUsageRequestSchema,
  ReportProjectUsageResponseSchema,
  SHARED_SPACE_SCOPES,
  SPACE_SCOPES,
  SafeRelativePathSchema,
  SharedSpaceScopeSchema,
  SharedSpacesSnapshotSchema,
  SpaceFileSchema,
  SpaceScopeSchema,
  StudioStatusSummarySchema,
  USAGE_OVERAGE_MODES,
  UnlockUploadRequestSchema,
  UnlockUploadResponseSchema,
  UpdateStudioStatusRequestSchema,
  UpdateStudioStatusResponseSchema,
  UsageQuotaPolicySchema,
  UsageReportStepSchema,
  computeBillableTokens,
  creditsToYuan,
  estimateContainerPricing,
  evaluateUsageQuotaState,
  isProjectQuotaBlocked,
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
    expect(legacyProject.usageSummary).toBeNull()
  })

  it('validates UsageQuotaPolicySchema, manifest billing_credits dependency, and bid-delivery-v1 default usageQuota', () => {
    expect(USAGE_OVERAGE_MODES).toEqual(['warn_only', 'hard_stop', 'metered_overage'])
    expect(PROJECT_QUOTA_STATUSES).toEqual([
      'normal',
      'warning',
      'metered_overage',
      'blocked_insufficient_credits',
      'blocked_member_limit',
      'blocked_hard_cap',
    ])
    expect(CREDIT_LEDGER_TYPES).toContain('charge')
    expect(CREDIT_LEDGER_TYPES).toContain('subscription')

    // bid-delivery-v1 default usageQuota
    expect(BID_DELIVERY_RECIPE_V1.pricingPolicy?.usageQuota).toEqual({
      enabled: true,
      includedTokensPerProject: 800_000,
      warnAtPercent: 80,
      overageMode: 'metered_overage',
      hardCapTokensPerProject: 3_000_000,
      overageUnitTokens: 10_000,
      overageCreditsPerUnit: 100,
      minCreditsToContinue: 100,
      cacheReadWeightBps: 1000,
      outputWeightBps: 10_000,
      waiveFlatRevisionFeeInOverage: true,
    })

    // hardCapTokensPerProject < includedTokensPerProject rejected
    expect(
      UsageQuotaPolicySchema.safeParse({
        includedTokensPerProject: 500_000,
        hardCapTokensPerProject: 400_000,
      }).success,
    ).toBe(false)

    // metered_overage with overageCreditsPerUnit === 0 rejected
    expect(
      UsageQuotaPolicySchema.safeParse({
        includedTokensPerProject: 500_000,
        overageMode: 'metered_overage',
        overageCreditsPerUnit: 0,
      }).success,
    ).toBe(false)

    // metered_overage without billing_credits primitive rejected by validateContainerManifest
    const missingBilling = ContainerDefinitionSchema.parse({
      id: 'metered-no-billing-v1',
      version: '1.0.0',
      name: 'No Billing',
      description: 'Metered overage without billing_credits.',
      branding: { title: 'No Billing' },
      primitives: [{ id: 'collab_channel', enabled: true, tier: 'standard', config: {} }],
      intake: { fields: [] },
      pricingPolicy: {
        holdOnApprovalGate: false,
        usageQuota: {
          enabled: true,
          includedTokensPerProject: 100_000,
          overageMode: 'metered_overage',
          overageCreditsPerUnit: 50,
        },
      },
    })
    const res = validateContainerManifest(missingBilling)
    expect(res.valid).toBe(false)
    expect(res.errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining('overageMode="metered_overage" requires primitive "billing_credits"'),
      ]),
    )

    // hard_stop without billing_credits IS valid
    const hardStopNoBilling = ContainerDefinitionSchema.parse({
      id: 'hard-stop-no-billing-v1',
      version: '1.0.0',
      name: 'Hard Stop Free',
      description: 'Hard stop quota without billing_credits.',
      branding: { title: 'Hard Stop Free' },
      primitives: [{ id: 'collab_channel', enabled: true, tier: 'standard', config: {} }],
      intake: { fields: [] },
      pricingPolicy: {
        holdOnApprovalGate: false,
        usageQuota: {
          enabled: true,
          includedTokensPerProject: 350_000,
          overageMode: 'hard_stop',
        },
      },
    })
    expect(validateContainerManifest(hardStopNoBilling).valid).toBe(true)
  })

  it('computes deterministic integer billable tokens and evaluates all usage quota transitions cleanly', () => {
    // 10% cache weight + 100% output weight default
    expect(
      computeBillableTokens({ inputTokens: 10_000, cacheReadTokens: 50_000, outputTokens: 2_500 }),
    ).toBe(17_500)
    // Custom 0% cache, 2.5x output
    expect(
      computeBillableTokens(
        { inputTokens: 1_000, cacheReadTokens: 99_999, outputTokens: 2_000 },
        { cacheReadWeightBps: 0, outputWeightBps: 25_000 },
      ),
    ).toBe(6_000)
    // Half-up integer rounding on small cache counts (5 * 1000 / 10000 = 0.5 -> 1; 4 * 1000 / 10000 = 0.4 -> 0)
    expect(
      computeBillableTokens({ inputTokens: 0, cacheReadTokens: 5, outputTokens: 0 }),
    ).toBe(1)
    expect(
      computeBillableTokens({ inputTokens: 0, cacheReadTokens: 4, outputTokens: 0 }),
    ).toBe(0)

    const meteredPolicy = UsageQuotaPolicySchema.parse({
      enabled: true,
      includedTokensPerProject: 100_000,
      warnAtPercent: 80,
      overageMode: 'metered_overage',
      hardCapTokensPerProject: 200_000,
      overageUnitTokens: 10_000,
      overageCreditsPerUnit: 100,
      minCreditsToContinue: 100,
      waiveFlatRevisionFeeInOverage: true,
    })

    // 79,999 -> normal (79%)
    const sNormal = evaluateUsageQuotaState({
      policy: meteredPolicy,
      billableTokens: 79_999,
      availableBalanceCredits: 0,
    })
    expect(sNormal.quotaStatus).toBe('normal')
    expect(sNormal.usagePercent).toBe(79)
    expect(sNormal.blocked).toBe(false)
    expect(sNormal.flatRevisionFeeWaived).toBe(false)
    expect(isProjectQuotaBlocked(sNormal)).toBe(false)

    // 80,000 -> warning (80%)
    const sWarn = evaluateUsageQuotaState({
      policy: meteredPolicy,
      billableTokens: 80_000,
      availableBalanceCredits: 0,
    })
    expect(sWarn.quotaStatus).toBe('warning')
    expect(sWarn.usagePercent).toBe(80)
    expect(sWarn.blocked).toBe(false)
    expect(sWarn.flatRevisionFeeWaived).toBe(false)

    // 115,000 with 200 charged and 300 balance -> metered_overage + flatRevisionFeeWaived
    const sOverage = evaluateUsageQuotaState({
      policy: meteredPolicy,
      billableTokens: 115_000,
      overageUnitsBilled: 2,
      overageCreditsCharged: 200,
      availableBalanceCredits: 300,
    })
    expect(sOverage.quotaStatus).toBe('metered_overage')
    expect(sOverage.overageTokens).toBe(15_000)
    expect(sOverage.unpaidOverageCredits).toBe(0)
    expect(sOverage.flatRevisionFeeWaived).toBe(true)
    expect(isProjectQuotaBlocked(sOverage)).toBe(false)

    // 115,000 with 100 charged (100 unpaid arrears) -> blocked_insufficient_credits
    const sArrears = evaluateUsageQuotaState({
      policy: meteredPolicy,
      billableTokens: 115_000,
      overageUnitsBilled: 1,
      overageCreditsCharged: 100,
      availableBalanceCredits: 0,
    })
    expect(sArrears.quotaStatus).toBe('blocked_insufficient_credits')
    expect(sArrears.unpaidOverageCredits).toBe(100)
    expect(sArrears.blocked).toBe(true)
    expect(isProjectQuotaBlocked(sArrears)).toBe(true)

    // 200,000 -> blocked_hard_cap even with high balance
    const sHardCap = evaluateUsageQuotaState({
      policy: meteredPolicy,
      billableTokens: 200_000,
      overageUnitsBilled: 10,
      overageCreditsCharged: 1000,
      availableBalanceCredits: 50_000,
    })
    expect(sHardCap.quotaStatus).toBe('blocked_hard_cap')
    expect(sHardCap.blocked).toBe(true)
    expect(isProjectQuotaBlocked(sHardCap)).toBe(true)

    // Bonus 50,000 lifts hardCap to 250,000 & effectiveIncluded to 150,000 -> unblocks to metered_overage!
    const sUnblocked = evaluateUsageQuotaState({
      policy: meteredPolicy,
      billableTokens: 200_000,
      bonusTokens: 50_000,
      overageUnitsBilled: 10,
      overageCreditsCharged: 1000,
      availableBalanceCredits: 50_000,
    })
    expect(sUnblocked.effectiveIncludedTokens).toBe(150_000)
    expect(sUnblocked.hardCapTokens).toBe(250_000)
    expect(sUnblocked.quotaStatus).toBe('metered_overage')
    expect(sUnblocked.blocked).toBe(false)

    // hard_stop mode stops at includedTokensPerProject
    const hardStopPolicy = UsageQuotaPolicySchema.parse({
      enabled: true,
      includedTokensPerProject: 350_000,
      overageMode: 'hard_stop',
      hardCapMessage: 'Custom hard stop message',
    })
    const sStop = evaluateUsageQuotaState({
      policy: hardStopPolicy,
      billableTokens: 350_000,
    })
    expect(sStop.quotaStatus).toBe('blocked_hard_cap')
    expect(sStop.blockReason).toBe('Custom hard stop message')

    // warn_only never blocks when no hardCapTokensPerProject
    const warnOnlyPolicy = UsageQuotaPolicySchema.parse({
      enabled: true,
      includedTokensPerProject: 100_000,
      overageMode: 'warn_only',
    })
    const sWarnOnly = evaluateUsageQuotaState({
      policy: warnOnlyPolicy,
      billableTokens: 500_000,
    })
    expect(sWarnOnly.quotaStatus).toBe('warning')
    expect(sWarnOnly.blocked).toBe(false)
  })

  it('validates usage reporting and quota grant bridge schemas', () => {
    const step = UsageReportStepSchema.parse({
      stepIndex: 4,
      model: 'gemini-4-neon-high',
      inputTokens: 2580,
      cacheReadTokens: 15723,
      outputTokens: 360,
    })
    expect(step.stepIndex).toBe(4)

    const reportReq = ReportProjectUsageRequestSchema.parse({
      idempotencyKey: 'agy:prj_1:conv_1:1-4',
      lane: 'frontdesk',
      runner: 'agy',
      conversationId: 'conv_1',
      steps: [step],
    })
    expect(reportReq.steps?.length).toBe(1)

    // Rejects report with neither steps nor token counts
    expect(
      ReportProjectUsageRequestSchema.safeParse({
        idempotencyKey: 'empty_1',
      }).success,
    ).toBe(false)

    const summary = ProjectUsageSummarySchema.parse({})
    const project = ProjectSchema.parse({
      id: 'prj_u1',
      containerId: 'bid-delivery-v1',
      subject: 'sub_1',
      title: 'Quota Project',
      status: 'in_progress',
      usageSummary: summary,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })

    const reportRes = ReportProjectUsageResponseSchema.parse({
      project,
      usageSummary: summary,
      appliedSteps: 1,
      deltaBillableTokens: 4512,
      chargedCredits: 0,
    })
    expect(reportRes.deltaBillableTokens).toBe(4512)

    const grantReq = GrantProjectQuotaRequestSchema.parse({
      bonusTokens: 200_000,
      reason: 'Pilot expansion',
    })
    expect(grantReq.bonusTokens).toBe(200_000)

    const grantRes = GrantProjectQuotaResponseSchema.parse({
      project,
      usageSummary: summary,
      grantedBonusTokens: 200_000,
      unblocked: true,
    })
    expect(grantRes.unblocked).toBe(true)
  })

  it('validates domain-agnostic Dual-Layer Spaces schemas and rejects invalid scope/owner combinations or traversal paths', () => {
    expect(SPACE_SCOPES).toEqual(['shared_studio', 'shared_customer', 'project'])
    expect(SHARED_SPACE_SCOPES).toEqual(['shared_studio', 'shared_customer'])
    expect(SpaceScopeSchema.parse('project')).toBe('project')
    expect(SharedSpaceScopeSchema.parse('shared_customer')).toBe('shared_customer')

    const now = new Date().toISOString()
    const studioFile = SpaceFileSchema.parse({
      id: 'spf_studio_01',
      scope: 'shared_studio',
      ownerSubject: null,
      path: 'templates/技术标通用大纲.md',
      filename: '技术标通用大纲.md',
      mimeType: 'text/markdown; charset=utf-8',
      sizeBytes: 2048,
      sha256: 'a'.repeat(64),
      uploadedBy: 'admin',
      description: '工作室公共参考规范',
      tags: ['template', 'standard'],
      createdAt: now,
      updatedAt: now,
    })
    expect(studioFile.scope).toBe('shared_studio')
    expect(studioFile.ownerSubject).toBeNull()

    const customerFile = SpaceFileSchema.parse({
      id: 'spf_cust_01',
      scope: 'shared_customer',
      ownerSubject: 'sub_acme',
      path: 'company/营业执照.pdf',
      filename: '营业执照.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 102400,
      sha256: 'b'.repeat(64),
      uploadedBy: 'customer',
      createdAt: now,
      updatedAt: now,
    })
    expect(customerFile.tags).toEqual([])

    // Rejects mismatched scope / ownerSubject and unsafe paths
    expect(
      SpaceFileSchema.safeParse({
        ...studioFile,
        ownerSubject: 'sub_should_be_null',
      }).success,
    ).toBe(false)
    expect(
      SpaceFileSchema.safeParse({
        ...customerFile,
        ownerSubject: null,
      }).success,
    ).toBe(false)
    expect(
      SpaceFileSchema.safeParse({
        ...customerFile,
        path: '../escape/secret.pdf',
      }).success,
    ).toBe(false)

    const snapshot = SharedSpacesSnapshotSchema.parse({
      studioFiles: [studioFile],
      customerFiles: [customerFile],
    })
    expect(snapshot.studioFiles).toHaveLength(1)
    expect(snapshot.customerFiles).toHaveLength(1)

    const bridgeSpaces = BridgeProjectSpacesResponseSchema.parse({
      projectId: 'prj_01',
      ownerSubject: 'sub_acme',
      sharedStudio: [studioFile],
      sharedCustomer: [customerFile],
      projectFiles: [
        {
          id: 'fil_01',
          projectId: 'prj_01',
          subject: 'sub_acme',
          area: 'inputs',
          path: 'rfp.pdf',
          filename: 'rfp.pdf',
          mimeType: 'application/pdf',
          bytes: 4096,
          sha256: 'c'.repeat(64),
          uploadedBy: 'customer',
          createdAt: now,
        },
      ],
    })
    expect(bridgeSpaces.sharedStudio).toHaveLength(1)
    expect(bridgeSpaces.sharedCustomer).toHaveLength(1)
    expect(bridgeSpaces.projectFiles).toHaveLength(1)

    const promoteReq = PromoteProjectFileRequestSchema.parse({
      targetPath: 'company/资质副本.pdf',
      description: '跨项目复用资质',
      tags: ['qualification'],
    })
    expect(promoteReq.targetPath).toBe('company/资质副本.pdf')
    expect(PromoteProjectFileRequestSchema.safeParse({ targetPath: '../bad.pdf' }).success).toBe(
      false,
    )

    const promoteRes = PromoteProjectFileResponseSchema.parse({
      spaceFile: customerFile,
      deduplicated: true,
    })
    expect(promoteRes.deduplicated).toBe(true)

    const bridgePromote = BridgePromoteSpaceFileRequestSchema.parse({
      fileId: 'fil_01',
    })
    expect(bridgePromote.scope).toBe('shared_customer')
  })

  it('validates unified billing modes (payg / outcome_hybrid), includedTokensPerProject=0, monthlyPlans, org billing & blocked_member_limit', () => {
    expect(BILLING_MODES).toEqual(['payg', 'outcome_hybrid'])
    expect(BILLING_ACCOUNT_TYPES).toEqual(['personal', 'organization'])
    expect(BILLING_MEMBER_ROLES).toEqual(['owner', 'admin', 'member'])
    expect(BillingModeSchema.parse('payg')).toBe('payg')

    const plan = MonthlyPlanDefinitionSchema.parse({
      id: 'personal_monthly',
      label: '个人月卡',
      priceCredits: 9900,
      monthlyTokens: 1_500_000,
      summary: '每月含 150 万计费算力，免单次基础费',
    })
    expect(plan.waiveOutcomeFee).toBe(true)
    expect(plan.allowImmediateUpload).toBe(true)

    const paygManifest = ContainerDefinitionSchema.parse({
      id: 'payg-studio-v1',
      version: '1.0.0',
      name: 'PAYG Studio',
      description: 'Pure PAYG from token 1 with optional monthly passes.',
      branding: { title: 'PAYG Studio' },
      primitives: [
        { id: 'collab_channel', enabled: true, tier: 'standard', config: {} },
        { id: 'billing_credits', enabled: true, tier: 'standard', config: {} },
      ],
      intake: { fields: [] },
      pricingPolicy: {
        billingMode: 'payg',
        starterGrantCredits: 2000,
        monthlyPlans: [plan],
        usageQuota: {
          enabled: true,
          includedTokensPerProject: 0,
          overageMode: 'metered_overage',
          overageUnitTokens: 10_000,
          overageCreditsPerUnit: 100,
          minCreditsToContinue: 100,
        },
      },
    })
    expect(validateContainerManifest(paygManifest).valid).toBe(true)
    expect(paygManifest.pricingPolicy?.billingMode).toBe('payg')
    expect(paygManifest.pricingPolicy?.allowOrganizationBilling).toBe(true)
    expect(paygManifest.pricingPolicy?.usageQuota?.includedTokensPerProject).toBe(0)

    // Evaluate pure PAYG (includedTokensPerProject = 0) with zero division guard
    const paygPolicy = paygManifest.pricingPolicy!.usageQuota!
    const paygZero = evaluateUsageQuotaState({
      policy: paygPolicy,
      billingMode: 'payg',
      billableTokens: 0,
      availableBalanceCredits: 2000,
    })
    expect(paygZero.usagePercent).toBe(0)
    expect(paygZero.quotaStatus).toBe('normal')
    expect(paygZero.activeBillingSource).toBe('wallet_payg')
    expect(paygZero.blocked).toBe(false)

    const paygToken1 = evaluateUsageQuotaState({
      policy: paygPolicy,
      billingMode: 'payg',
      billableTokens: 1,
      overageUnitsBilled: 1,
      overageCreditsCharged: 100,
      availableBalanceCredits: 1900,
    })
    expect(paygToken1.usagePercent).toBe(100)
    expect(paygToken1.overageTokens).toBe(1)
    expect(paygToken1.quotaStatus).toBe('metered_overage')
    expect(paygToken1.activeBillingSource).toBe('wallet_payg')

    // Layer 1 Monthly Pass covers usage even when wallet balance is 0
    const passActive = evaluateUsageQuotaState({
      policy: paygPolicy,
      billingMode: 'payg',
      billableTokens: 250_000,
      monthlyTokensCharged: 250_000,
      monthlyPassTokensTotal: 1_500_000,
      monthlyPassTokensUsed: 250_000,
      monthlyPassPlanLabel: '个人月卡',
      availableBalanceCredits: 0,
    })
    expect(passActive.quotaStatus).toBe('normal')
    expect(passActive.activeBillingSource).toBe('monthly_pass')
    expect(passActive.overageTokens).toBe(0)
    expect(passActive.blocked).toBe(false)

    // blocked_member_limit takes precedence over wallet/pass and is blocked by isProjectQuotaBlocked
    const memberBlocked = evaluateUsageQuotaState({
      policy: paygPolicy,
      billingMode: 'payg',
      payerType: 'organization',
      payerAccountId: 'bac_org1',
      payerName: '星辰科技',
      billableTokens: 50_000,
      monthlyTokensCharged: 50_000,
      monthlyPassTokensTotal: 7_000_000,
      monthlyPassTokensUsed: 50_000,
      memberMonthlyTokenLimit: 50_000,
      memberMonthlyTokensUsed: 50_000,
      availableBalanceCredits: 50_000,
    })
    expect(memberBlocked.quotaStatus).toBe('blocked_member_limit')
    expect(memberBlocked.blocked).toBe(true)
    expect(memberBlocked.blockReason).toContain('上限')
    expect(isProjectQuotaBlocked(memberBlocked)).toBe(true)
    expect(isProjectQuotaBlocked('blocked_member_limit')).toBe(true)

    const now = new Date().toISOString()
    const sub = BillingSubscriptionSchema.parse({
      id: 'sub_01',
      billingAccountId: 'bac_org1',
      planId: 'team_monthly',
      planLabel: '企业团队月卡',
      status: 'active',
      monthlyTokensTotal: 7_000_000,
      monthlyTokensUsed: 50_000,
      monthlyTokensRemaining: 6_950_000,
      priceCredits: 39900,
      periodStart: now,
      periodEnd: now,
      createdAt: now,
      updatedAt: now,
    })
    const member = BillingAccountMemberSchema.parse({
      billingAccountId: 'bac_org1',
      subject: 'emp_a',
      displayName: '张工',
      role: 'member',
      monthlyTokenLimit: 50_000,
      monthlyTokensUsed: 50_000,
      createdAt: now,
      updatedAt: now,
    })
    const acctSummary = BillingAccountSummarySchema.parse({
      id: 'bac_org1',
      type: 'organization',
      name: '星辰科技',
      ownerSubject: 'boss_1',
      walletSubject: 'org:bac_org1',
      role: 'owner',
      balanceCredits: 50_000,
      activeSubscription: sub,
      memberCount: 2,
      createdAt: now,
      updatedAt: now,
    })
    expect(acctSummary.activeSubscription?.monthlyTokensRemaining).toBe(6_950_000)

    const orgUsage = OrganizationUsageBreakdownSchema.parse({
      organizationId: 'bac_org1',
      organizationName: '星辰科技',
      periodKey: '2026-12',
      totalBillableTokens: 50_000,
      totalOverageCreditsCharged: 0,
      balanceCredits: 50_000,
      activeSubscription: sub,
      members: [member],
    })
    expect(orgUsage.members).toHaveLength(1)
  })
})
