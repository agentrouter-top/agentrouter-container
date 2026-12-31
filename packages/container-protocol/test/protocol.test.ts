import { describe, expect, it } from 'vitest'
import {
  ABP_PROTOCOL_VERSION,
  AgentChallengeEventBodySchema,
  AgentChallengeOutcomeSchema,
  AgentHandoffEventBodySchema,
  AgentTeamProfileSchema,
  AnalysisReportCardSchema,
  APPROVAL_STATUSES,
  ApprovalGateCardSchema,
  ApprovalStatusSchema,
  BID_DELIVERY_RECIPE_V1,
  BILLING_ACCOUNT_TYPES,
  BILLING_MEMBER_ROLES,
  BILLING_MODES,
  BillingAccountMemberSchema,
  BillingAccountSummarySchema,
  BillingModeSchema,
  BillingSubscriptionSchema,
  BridgeAgentProfileResponseSchema,
  BridgePromoteSpaceFileRequestSchema,
  BridgeProjectSpacesResponseSchema,
  BridgeSpacePatchTextRequestSchema,
  BridgeSpaceWriteTextRequestSchema,
  CALLBACK_PROTOCOLS,
  CARD_TYPES,
  CLI_STREAM_TIERS,
  CLI_STREAM_TIER_DEFAULTS,
  CREDITS_PER_YUAN,
  CREDIT_LEDGER_TYPES,
  CallbackProtocolSchema,
  CanvasActivityEventBodySchema,
  CanvasPolicySchema,
  CardContributorSchema,
  CardResponseInputSchema,
  CliStreamProfileInputSchema,
  CliStreamProfileSchema,
  CliStreamTierSchema,
  ContainerDefinitionSchema,
  ConversationUsageStepsSchema,
  CoordinatorReceiptEventBodySchema,
  CoordinatorReceiptStageSchema,
  CreateProjectInputSchema,
  DELEGATION_LEVELS,
  DelegationLevelSchema,
  DeliverableBundleCardSchema,
  DeliverableVersionModeSchema,
  EventActorSchema,
  EventCatalogPolicySchema,
  EventPayloadSchema,
  FileUpdatedEventBodySchema,
  GatePolicySchema,
  GrantProjectQuotaRequestSchema,
  GrantProjectQuotaResponseSchema,
  InteractiveCardSchema,
  ModelTokenRequestSchema,
  ModelTokenResponseSchema,
  ModelUsageBreakdownSchema,
  MonthlyPlanDefinitionSchema,
  OrganizationUsageBreakdownSchema,
  OutcomeFeeScheduleSchema,
  PLATFORM_CAPABILITY_CATALOG,
  PRIMITIVE_IDS,
  PROJECT_QUOTA_STATUSES,
  PostAgentEventActorInputSchema,
  PostAgentEventInputSchema,
  ProjectEventSchema,
  ProjectSchema,
  ProjectTrafficDailyItemSchema,
  ProjectUsageSummarySchema,
  PromoteProjectFileRequestSchema,
  PromoteProjectFileResponseSchema,
  PublishDeliverablesRequestSchema,
  ReleaseProjectRequestSchema,
  ReleaseProjectResponseSchema,
  ReportProjectUsageRequestSchema,
  ReportProjectUsageResponseSchema,
  SHARED_SPACE_SCOPES,
  SIGNAL_EVENT_TYPE_REGEX,
  SIGNAL_SEVERITIES,
  SPACE_SCOPES,
  SUPPLY_OPS_RECIPE_V1,
  SafeRelativePathSchema,
  SourceCitationSchema,
  TextEventBodySchema,
  SharedSpaceScopeSchema,
  SharedSpacesSnapshotSchema,
  SignalEnvelopeSchema,
  SignalPatternSchema,
  SignalReceivedEventBodySchema,
  SignalSeveritySchema,
  SingleRuleWhitelistEntrySchema,
  SpaceFileSchema,
  SpacePolicySchema,
  SpaceScopeSchema,
  SpecialistActivityStatusSchema,
  SpecialistRoleProfileSchema,
  SpecialistToneSchema,
  StudioActiveWaveSchema,
  StudioSpecialistRuntimeStatusSchema,
  StudioStatusSummarySchema,
  SubagentTreeEventBodySchema,
  SubagentTreeNodeSchema,
  TeamActivityEventBodySchema,
  TrafficSummaryResponseSchema,
  USAGE_OVERAGE_MODES,
  UnlockUploadRequestSchema,
  UnlockUploadResponseSchema,
  UpdateStudioStatusRequestSchema,
  UpdateStudioStatusResponseSchema,
  UploadSandboxFileMetadataSchema,
  UsageQuotaPolicySchema,
  UsageReportStepSchema,
  WORKSPACE_ACCESS_MODES,
  WorkspaceAccessSchema,
  computeBillableTokens,
  creditsToYuan,
  estimateContainerPricing,
  evaluateUsageQuotaState,
  isProjectQuotaBlocked,
  matchesEventPattern,
  resolveCliStreamProfile,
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

describe('container-protocol M1 multi-agent collaboration, studio-status & agentProfile contracts', () => {
  it('extends EventActorSchema backward-compatibly with optional specialist and wave attribution', () => {
    const legacyActor = EventActorSchema.parse({
      role: 'agent',
      id: 'local-team-1',
    })
    expect(legacyActor).toEqual({ role: 'agent', id: 'local-team-1' })

    const namedActor = EventActorSchema.parse({
      role: 'customer',
      id: 'sub_1',
      name: 'Alice',
    })
    expect(namedActor).toEqual({ role: 'customer', id: 'sub_1', name: 'Alice' })

    const specialistActor = EventActorSchema.parse({
      role: 'agent',
      id: 'local-team-1',
      name: 'Studio Team',
      agentRole: 'compliance_qa',
      agentLabel: '合规质检',
      waveId: 'wave_001',
      dispatchId: 'dsp_002',
    })
    expect(specialistActor.agentRole).toBe('compliance_qa')
    expect(specialistActor.agentLabel).toBe('合规质检')
    expect(specialistActor.waveId).toBe('wave_001')
    expect(specialistActor.dispatchId).toBe('dsp_002')
  })

  it('validates all 6 new event payloads, PostAgentEventInput actor metadata, and rejects non-agent event kinds', () => {
    expect(CoordinatorReceiptStageSchema.options).toEqual([
      'received',
      'triaging',
      'dispatching',
      'replying',
    ])
    expect(SpecialistActivityStatusSchema.options).toEqual([
      'queued',
      'working',
      'reviewing',
      'rejected',
      'revising',
      'done',
      'error',
    ])
    expect(AgentChallengeOutcomeSchema.options).toEqual([
      'rejected',
      'rewrite_requested',
      'verified',
      'resolved',
    ])

    const receipt = CoordinatorReceiptEventBodySchema.parse({
      kind: 'coordinator_receipt',
      stage: 'dispatching',
      replyToSeq: 12,
      summary: '已派发 3 位专才并行处理',
      specialistCount: 3,
      waveId: 'wave_10',
      lane: 'frontdesk',
    })
    expect(receipt.stage).toBe('dispatching')

    const teamActivity = TeamActivityEventBodySchema.parse({
      kind: 'team_activity',
      agentRole: 'tech_writer',
      agentLabel: '技术主笔',
      status: 'revising',
      waveId: 'wave_10',
      dispatchId: 'dsp_10_writer',
      taskType: 'revise',
      targetScope: 'working/specialists/tech_writer/',
      targetFileId: 'fil_doc_1',
      targetSection: '3.2 Service Levels',
      annotationIds: ['ann_1', 'ann_2'],
      summary: '正在重写第 3.2 节运维响应矩阵',
      progress: 65,
      lane: 'worker',
    })
    expect(teamActivity.status).toBe('revising')

    const handoff = AgentHandoffEventBodySchema.parse({
      kind: 'agent_handoff',
      fromRole: 'compliance_qa',
      fromLabel: '合规质检',
      toRole: 'tech_writer',
      toLabel: '技术主笔',
      waveId: 'wave_10',
      reason: '第 3.2 节参数低于要求，打回重写',
      targetSection: '3.2 Service Levels',
      artifactIds: ['fil_doc_1'],
      annotationIds: ['ann_1'],
      lane: 'worker',
    })
    expect(handoff.toRole).toBe('tech_writer')

    const challenge = AgentChallengeEventBodySchema.parse({
      kind: 'agent_challenge',
      challengerRole: 'compliance_qa',
      challengerLabel: '合规质检',
      targetRole: 'tech_writer',
      targetLabel: '技术主笔',
      outcome: 'rejected',
      waveId: 'wave_10',
      targetFileId: 'fil_doc_1',
      targetSection: '3.2 Service Levels',
      annotationIds: ['ann_1'],
      issueSummary: 'SLA 响应时间写为 4 小时，与要求 15 分钟冲突',
      rewriteInstruction: '请改为 15 分钟内响应并补充值守排班表',
    })
    expect(challenge.severity).toBe('major')
    expect(challenge.round).toBe(1)

    const canvasActivity = CanvasActivityEventBodySchema.parse({
      kind: 'canvas_activity',
      agentRole: 'tech_writer',
      agentLabel: '技术主笔',
      action: 'editing',
      targetId: 'fil_doc_1',
      filename: 'solution.md',
      sectionTitle: '3.2 Service Levels',
      annotationIds: ['ann_1'],
      waveId: 'wave_10',
    })
    expect(canvasActivity.targetKind).toBe('file')

    const fileUpdated = FileUpdatedEventBodySchema.parse({
      kind: 'file_updated',
      fileId: 'fil_doc_2',
      filename: 'solution.md',
      area: 'deliverables',
      version: 'v1.1',
      previousFileId: 'fil_doc_1',
      previousVersion: 'v1.0',
      agentRole: 'delivery_lead',
      agentLabel: '交付统筹',
      summary: '已完成合稿并发布 v1.1',
      waveId: 'wave_10',
    })
    expect(fileUpdated.previousFileId).toBe('fil_doc_1')

    const now = new Date().toISOString()
    for (const payload of [receipt, teamActivity, handoff, challenge, canvasActivity, fileUpdated]) {
      const parsedEnvelope = EventPayloadSchema.parse(payload)
      expect(parsedEnvelope.kind).toBe(payload.kind)

      const agentInput = PostAgentEventInputSchema.parse({
        idempotencyKey: `idem_${payload.kind}`,
        actor: PostAgentEventActorInputSchema.parse({
          agentRole: 'delivery_lead',
          agentLabel: '交付统筹',
          waveId: 'wave_10',
        }),
        payload,
      })
      expect(agentInput.payload.kind).toBe(payload.kind)
      expect(agentInput.actor?.agentRole).toBe('delivery_lead')

      const projectEvent = ProjectEventSchema.parse({
        seq: 42,
        id: `evt_${payload.kind}`,
        projectId: 'prj_multiagent',
        actor: {
          role: 'agent',
          id: 'agent-1',
          agentRole: 'delivery_lead',
          waveId: 'wave_10',
        },
        createdAt: now,
        payload,
      })
      expect(projectEvent.payload.kind).toBe(payload.kind)
    }

    // Legacy PostAgentEventInput without actor still parses cleanly
    const legacyPost = PostAgentEventInputSchema.parse({
      payload: { kind: 'text', body: 'Hello' },
    })
    expect(legacyPost.actor).toBeUndefined()

    // Rejects customer/annotation-only payloads on PostAgentEventInputSchema
    for (const forbiddenPayload of [
      {
        kind: 'card_response',
        cardId: 'crd_1',
        cardType: 'approval_gate',
        action: 'approve',
      },
      {
        kind: 'annotation',
        annotationId: 'ann_1',
        presetId: 'revise',
        presetLabel: '需修订',
        intent: 'revise',
        anchor: { targetId: 'fil_1', locator: { kind: 'text_quote', exact: 'SLA' } },
      },
      {
        kind: 'annotation_batch',
        batchId: 'bat_1',
        annotationIds: ['ann_1'],
      },
      {
        kind: 'annotation_resolution',
        annotationIds: ['ann_1'],
        status: 'resolved',
      },
    ]) {
      expect(PostAgentEventInputSchema.safeParse({ payload: forbiddenPayload }).success).toBe(false)
    }
  })

  it('preserves StudioStatusSummarySchema scalar structural parity while supporting structured activeWave and specialists', () => {
    const now = new Date().toISOString()
    // Exact scalar parse must not inject undefined/extra keys for existing callers
    const legacySummary = StudioStatusSummarySchema.parse({
      state: 'running',
      taskType: 'draft',
      summary: 'Drafting section 2',
      startedAt: now,
      updatedAt: now,
    })
    expect(Object.keys(legacySummary).sort()).toEqual([
      'startedAt',
      'state',
      'summary',
      'taskType',
      'updatedAt',
    ])

    const specialist = StudioSpecialistRuntimeStatusSchema.parse({
      role: 'tech_writer',
      label: '技术主笔',
      state: 'revising',
      dispatchId: 'dsp_1',
      waveId: 'wave_1',
      targetFileId: 'fil_1',
      targetSection: '第 3.2 节',
      annotationIds: ['ann_1'],
      round: 2,
      updatedAt: now,
    })
    expect(specialist.state).toBe('revising')

    const activeWave = StudioActiveWaveSchema.parse({
      waveId: 'wave_1',
      phase: 'rewriting',
      summary: '质检打回后重写中',
      startedAt: now,
      updatedAt: now,
      totalJobs: 3,
      completedJobs: 1,
      rejectedCount: 1,
    })
    expect(activeWave.rejectedCount).toBe(1)

    const structuredReq = UpdateStudioStatusRequestSchema.parse({
      state: 'running',
      taskType: 'multiagent_wave',
      summary: '多专才协同修订中',
      startedAt: now,
      coordinatorStage: 'dispatching',
      activeWave: { waveId: 'wave_1', totalJobs: 2 },
      specialists: [{ role: 'tech_writer', label: '技术主笔', state: 'working' }],
    })
    expect(structuredReq.coordinatorStage).toBe('dispatching')
    expect(structuredReq.activeWave?.phase).toBe('executing')
    expect(structuredReq.activeWave?.totalJobs).toBe(2)

    const structuredSummary = StudioStatusSummarySchema.parse({
      state: 'running',
      taskType: 'multiagent_wave',
      summary: '多专才协同修订中',
      startedAt: now,
      updatedAt: now,
      coordinatorStage: 'dispatching',
      activeWave,
      specialists: [specialist],
    })
    expect(structuredSummary.specialists).toHaveLength(1)
    expect(structuredSummary.activeWave?.waveId).toBe('wave_1')
  })

  it('supports optional CardContributorSchema on analysis_report, deliverable_bundle, and PublishDeliverablesRequest', () => {
    const contributor = CardContributorSchema.parse({
      role: 'compliance_qa',
      label: '合规质检',
      summary: '完成偏离核验与复检放行',
    })
    expect(contributor.role).toBe('compliance_qa')

    const report = AnalysisReportCardSchema.parse({
      type: 'analysis_report',
      title: 'Audit',
      summary: 'Summary',
      sections: [{ id: 's1', heading: 'Findings', bullets: ['A'] }],
      contributors: [contributor],
    })
    expect(report.contributors).toHaveLength(1)

    const bundle = DeliverableBundleCardSchema.parse({
      type: 'deliverable_bundle',
      version: 'v1.0',
      title: 'Final Pack',
      summary: 'Ready',
      files: [
        {
          fileId: 'fil_1',
          filename: 'final.md',
          path: 'v1.0/final.md',
          mimeType: 'text/markdown',
          bytes: 120,
          sha256: 'a'.repeat(64),
        },
      ],
      contributors: [{ role: 'tech_writer', label: '技术主笔' }],
    })
    expect(bundle.contributors?.[0]?.role).toBe('tech_writer')

    const pubReq = PublishDeliverablesRequestSchema.parse({
      version: 'v1.0',
      title: 'Final Pack',
      summary: 'Ready',
      files: [{ fileId: 'fil_1' }],
      contributors: [contributor],
    })
    expect(pubReq.contributors?.[0]?.label).toBe('合规质检')
  })

  it('validates SpecialistRoleProfile, AgentTeamProfile, BridgeAgentProfileResponse extensions, and bid-delivery-v1 4-specialist roster', () => {
    expect(SpecialistToneSchema.options).toEqual([
      'indigo',
      'reject',
      'writing',
      'verified',
      'neutral',
      'accent',
    ])

    const customRole = SpecialistRoleProfileSchema.parse({
      id: 'legal_reviewer',
      label: 'Legal Reviewer',
      tone: 'reject',
      canChallenge: true,
    })
    expect(customRole.responsibilities).toEqual([])

    const teamProfile = AgentTeamProfileSchema.parse({
      coordinatorLabel: 'Lead Coordinator',
      specialists: [customRole],
      qaLoopEnabled: true,
    })
    expect(teamProfile.qaLoopEnabled).toBe(true)

    // Validates bid-delivery-v1 recipe agentProfile matches 3D Hero Studio 4 specialists
    expect(validateContainerManifest(BID_DELIVERY_RECIPE_V1).valid).toBe(true)
    expect(BID_DELIVERY_RECIPE_V1.agentProfile?.coordinatorLabel).toBe('交付统筹')
    expect(BID_DELIVERY_RECIPE_V1.agentProfile?.qaLoopEnabled).toBe(true)
    expect(BID_DELIVERY_RECIPE_V1.agentProfile?.specialists.map(s => ({
      id: s.id,
      label: s.label,
      shortRole: s.shortRole,
      tone: s.tone,
      canChallenge: s.canChallenge,
    }))).toEqual([
      { id: 'bid_analyst', label: '审标拆解员', shortRole: '审标', tone: 'indigo', canChallenge: false },
      { id: 'compliance_qa', label: '合规质检', shortRole: '质检', tone: 'reject', canChallenge: true },
      { id: 'tech_writer', label: '技术主笔', shortRole: '主笔', tone: 'writing', canChallenge: false },
      { id: 'delivery_lead', label: '交付统筹', shortRole: '统筹', tone: 'verified', canChallenge: false },
    ])

    // Rejects duplicate specialist IDs inside ContainerDefinition.agentProfile
    const dupSpecialistManifest = ContainerDefinitionSchema.parse({
      id: 'dup-specialists-v1',
      version: '1.0.0',
      name: 'Dup Specialists',
      description: 'Container with duplicate specialist ids.',
      branding: { title: 'Dup Specialists' },
      agentProfile: {
        coordinatorLabel: 'Coordinator',
        specialists: [
          { id: 'writer', label: 'Writer 1' },
          { id: 'writer', label: 'Writer 2' },
        ],
      },
      primitives: [{ id: 'collab_channel', enabled: true, tier: 'standard', config: {} }],
      intake: { fields: [] },
    })
    const dupResult = validateContainerManifest(dupSpecialistManifest)
    expect(dupResult.valid).toBe(false)
    expect(dupResult.errors).toEqual(
      expect.arrayContaining([expect.stringContaining('Duplicate agentProfile specialist id: writer')]),
    )

    // BridgeAgentProfileResponse remains backward-compatible and accepts optional team roster
    const emptyBridgeProfile = BridgeAgentProfileResponseSchema.parse({})
    expect(emptyBridgeProfile.coordinatorLabel).toBeUndefined()
    expect(emptyBridgeProfile.specialists).toBeUndefined()

    const fullBridgeProfile = BridgeAgentProfileResponseSchema.parse({
      recipe: 'bid-delivery-v1',
      coordinatorLabel: '交付统筹',
      qaLoopEnabled: true,
      specialists: BID_DELIVERY_RECIPE_V1.agentProfile?.specialists,
    })
    expect(fullBridgeProfile.specialists).toHaveLength(4)
    expect(fullBridgeProfile.qaLoopEnabled).toBe(true)
  })
})

describe('container-protocol five-tuple schemas, signal intake contracts & supply-ops-v1', () => {
  it('validates five-tuple policy schemas and matchesEventPattern helper', () => {
    expect(WORKSPACE_ACCESS_MODES).toEqual(['subject_only', 'operator_shared'])
    expect(WorkspaceAccessSchema.parse('operator_shared')).toBe('operator_shared')
    expect(DELEGATION_LEVELS).toEqual(['shadow', 'approval_always', 'single_rule_whitelist'])
    expect(DelegationLevelSchema.parse('approval_always')).toBe('approval_always')
    expect(CALLBACK_PROTOCOLS).toEqual(['none', 'webhook', 'store_operator'])
    expect(CallbackProtocolSchema.parse('store_operator')).toBe('store_operator')

    const eventCatalog = EventCatalogPolicySchema.parse({})
    expect(eventCatalog.intakeEnabled).toBe(false)
    expect(eventCatalog.coalesceByDedupeKey).toBe(true)
    expect(eventCatalog.cooldownSeconds).toBe(300)
    expect(eventCatalog.defaultWorkflowMode).toBe('direct')

    const spacePolicy = SpacePolicySchema.parse({})
    expect(spacePolicy.workspaceAccess).toBe('subject_only')
    expect(spacePolicy.enabledAreas).toEqual(['inputs', 'working', 'deliverables'])
    expect(spacePolicy.probeEvidenceArea).toBe('inputs')
    expect(spacePolicy.decisionArtifactArea).toBe('deliverables')

    const canvasPolicy = CanvasPolicySchema.parse({})
    expect(canvasPolicy.storefrontEnabled).toBe(true)
    expect(canvasPolicy.autoOpenOnDesktop).toBe(true)
    expect(canvasPolicy.defaultViewMode).toBe('split')

    const gatePolicy = GatePolicySchema.parse({})
    expect(gatePolicy.delegationLevel).toBe('approval_always')
    expect(gatePolicy.requireHumanApproval).toBe(true)
    expect(gatePolicy.zeroSecretIsolation).toBe(true)
    expect(gatePolicy.callbackProtocol).toBe('none')
    expect(gatePolicy.whitelistedRules).toEqual([])
    expect('callbackUrl' in gatePolicy).toBe(false)
    expect('callbackSecret' in gatePolicy).toBe(false)

    // Pattern validation and matchesEventPattern
    expect(SignalPatternSchema.safeParse('*').success).toBe(true)
    expect(SignalPatternSchema.safeParse('supply.channel.*').success).toBe(true)
    expect(SignalPatternSchema.safeParse('billing.zero_cache_spike.v1').success).toBe(true)
    expect(SignalPatternSchema.safeParse('INVALID').success).toBe(false)
    expect(SignalPatternSchema.safeParse('supply..*').success).toBe(false)

    const patterns = ['supply.channel.*', 'billing.zero_cache_spike.v1']
    expect(matchesEventPattern('supply.channel.degraded.v1', patterns)).toBe(true)
    expect(matchesEventPattern('supply.channel.recovered.v1', patterns)).toBe(true)
    expect(matchesEventPattern('billing.zero_cache_spike.v1', patterns)).toBe(true)
    expect(matchesEventPattern('supply.channels.degraded.v1', patterns)).toBe(false)
    expect(matchesEventPattern('order.paid.v1', patterns)).toBe(false)
    expect(matchesEventPattern('anything.at.all.v1', ['*'])).toBe(true)
    expect(matchesEventPattern('supply.channel.degraded.v1', [])).toBe(false)
  })

  it('enforces SingleRuleWhitelistEntrySchema concrete .v1 eventType and rejects wildcards', () => {
    const validRule = SingleRuleWhitelistEntrySchema.parse({
      ruleId: 'disable_fake_stream_ch12',
      eventType: 'supply.channel.degraded.v1',
      subjectPattern: 'channel:12',
      actionKind: 'ops.channels.status',
      maxBlastRadius: 1,
      cooldownSeconds: 600,
    })
    expect(validRule.eventType).toBe('supply.channel.degraded.v1')

    // Reject wildcards, non-v1 versions, and invalid bounds
    for (const badEventType of [
      '*',
      'supply.*',
      'supply.channel.*',
      'supply.channel.degraded',
      'supply.channel.degraded.v2',
      'degraded.v1',
      'a.b.c.d.e.v1',
    ]) {
      expect(
        SingleRuleWhitelistEntrySchema.safeParse({
          ruleId: 'bad_rule',
          eventType: badEventType,
          subjectPattern: 'channel:12',
          actionKind: 'ops.channels.status',
        }).success,
      ).toBe(false)
    }

    expect(
      SingleRuleWhitelistEntrySchema.safeParse({
        ruleId: 'too_wide',
        eventType: 'supply.channel.degraded.v1',
        subjectPattern: 'channel:12',
        actionKind: 'ops.channels.status',
        maxBlastRadius: 20,
      }).success,
    ).toBe(false)

    // Manifest validator rejects mismatched delegationLevel or duplicate ruleId
    const badGateManifest = ContainerDefinitionSchema.parse({
      id: 'bad-gate-policy-v1',
      version: '1.0.0',
      name: 'Bad Gate',
      description: 'Gate policy validation test',
      branding: { title: 'Bad Gate' },
      gatePolicy: {
        delegationLevel: 'single_rule_whitelist',
        allowedDelegationLevels: ['shadow', 'approval_always'],
        whitelistedRules: [
          {
            ruleId: 'dup_1',
            eventType: 'supply.channel.degraded.v1',
            subjectPattern: 'channel:12',
            actionKind: 'ops.channels.status',
          },
          {
            ruleId: 'dup_1',
            eventType: 'supply.channel.degraded.v1',
            subjectPattern: 'channel:13',
            actionKind: 'ops.channels.status',
          },
        ],
      },
      primitives: [{ id: 'collab_channel', enabled: true, tier: 'standard', config: {} }],
      intake: { fields: [] },
    })
    const gateRes = validateContainerManifest(badGateManifest)
    expect(gateRes.valid).toBe(false)
    expect(gateRes.errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining('must be included in gatePolicy.allowedDelegationLevels'),
        expect.stringContaining('Duplicate gatePolicy whitelist ruleId: dup_1'),
      ]),
    )
  })

  it('validates SignalEnvelopeSchema and SignalReceivedEventBodySchema inside EventPayloadSchema', () => {
    expect(SIGNAL_SEVERITIES).toEqual(['info', 'warn', 'critical'])
    expect(SignalSeveritySchema.parse('critical')).toBe('critical')
    expect(SIGNAL_EVENT_TYPE_REGEX.test('supply.channel.degraded.v1')).toBe(true)
    expect(SIGNAL_EVENT_TYPE_REGEX.test('supply.channel.*')).toBe(false)

    const validEnvelope = SignalEnvelopeSchema.parse({
      event_id: 'evt_sig_001',
      event_type: 'supply.channel.degraded.v1',
      schema_version: 'v1',
      occurred_at: '2026-12-24T18:30:00+08:00',
      source: 'store-detector',
      severity: 'critical',
      subject: 'channel:42',
      dedupe_key: 'supply.channel.degraded:42:missing_message_stop',
      trace_id: 'trc_abc_123',
      payload: {
        probeType: 'missing_message_stop',
        channelId: 42,
      },
    })
    expect(validEnvelope.schema_version).toBe('v1')

    expect(
      SignalEnvelopeSchema.safeParse({
        ...validEnvelope,
        schema_version: 'v2',
      }).success,
    ).toBe(false)
    expect(
      SignalEnvelopeSchema.safeParse({
        ...validEnvelope,
        event_type: 'supply.channel.*',
      }).success,
    ).toBe(false)

    const signalBody = SignalReceivedEventBodySchema.parse({
      kind: 'signal_received',
      eventId: validEnvelope.event_id,
      eventType: validEnvelope.event_type,
      source: validEnvelope.source,
      severity: validEnvelope.severity,
      subject: validEnvelope.subject,
      dedupeKey: validEnvelope.dedupe_key,
      traceId: validEnvelope.trace_id,
      occurredAt: validEnvelope.occurred_at,
      caseId: 'case_001',
      coalesced: true,
      occurrenceCount: 2,
      payload: validEnvelope.payload,
      lane: 'system',
    })
    expect(EventPayloadSchema.parse(signalBody).kind).toBe('signal_received')

    const evt = ProjectEventSchema.parse({
      seq: 1,
      id: 'evt_proj_sig_1',
      projectId: 'prj_ops_1',
      actor: { role: 'system', id: 'signal_intake', name: '外部信号接入' },
      createdAt: new Date().toISOString(),
      payload: signalBody,
    })
    expect(evt.actor.role).toBe('system')
    expect(evt.payload.kind === 'signal_received' && evt.payload.occurrenceCount).toBe(2)

    // signal_received is system-emitted and not accepted on PostAgentEventInputSchema
    expect(PostAgentEventInputSchema.safeParse({ payload: signalBody }).success).toBe(false)
  })

  it('extends ApprovalGateCardSchema backward-compatibly with ops gate metadata', () => {
    expect(APPROVAL_STATUSES).toEqual([
      'pending',
      'approved',
      'rejected',
      'callback_sent',
      'callback_failed',
      'recovered_upstream',
    ])
    expect(ApprovalStatusSchema.parse('callback_sent')).toBe('callback_sent')

    const legacyCard = ApprovalGateCardSchema.parse({
      type: 'approval_gate',
      title: 'Legacy Approval',
      summary: 'Confirm scope',
      scopeItems: [{ label: 'Draft' }],
    })
    expect(legacyCard.delegationLevel).toBeUndefined()
    expect(legacyCard.zeroSecretIsolated).toBeUndefined()
    expect(legacyCard.approvalStatus).toBeUndefined()

    const opsCard = ApprovalGateCardSchema.parse({
      type: 'approval_gate',
      title: '切换故障渠道并启用候选渠道 #88',
      summary: '2 轮实测真缓存 94%，毛利提升 6.2%',
      scopeItems: [
        { label: '停用渠道 #42 (missing_message_stop)' },
        { label: '切换至候选渠道 #88' },
      ],
      delegationLevel: 'approval_always',
      zeroSecretIsolated: true,
      approvalStatus: 'pending',
      proposedAction: { kind: 'ops.channels.status', channelId: 42, expectedStatus: 1, status: 2 },
      opsDecision: { recommendedVendorId: 'vendor_88', rollbackChannelId: 42 },
    })
    expect(opsCard.delegationLevel).toBe('approval_always')
    expect(opsCard.zeroSecretIsolated).toBe(true)
    expect(opsCard.approvalStatus).toBe('pending')
    expect(opsCard.proposedAction?.channelId).toBe(42)
  })

  it('validates BID_DELIVERY_RECIPE_V1 declarative five-tuple metadata without regression', () => {
    expect(BID_DELIVERY_RECIPE_V1.canvasPluginId).toBe('doc-canvas')
    expect(BID_DELIVERY_RECIPE_V1.canvasPolicy?.storefrontEnabled).toBe(true)
    expect(BID_DELIVERY_RECIPE_V1.spacePolicy?.workspaceAccess).toBe('subject_only')
    expect(BID_DELIVERY_RECIPE_V1.eventCatalog?.intakeEnabled).toBe(false)
    expect(BID_DELIVERY_RECIPE_V1.gatePolicy?.delegationLevel).toBe('approval_always')
    expect(BID_DELIVERY_RECIPE_V1.gatePolicy?.callbackProtocol).toBe('none')
    expect(validateContainerManifest(BID_DELIVERY_RECIPE_V1).valid).toBe(true)
  })

  it('validates Sample #2 (supply-ops-v1) five-tuple recipe, disabled billing/model primitives, and 4 specialists', () => {
    const validation = validateContainerManifest(SUPPLY_OPS_RECIPE_V1)
    expect(validation.valid).toBe(true)
    expect(validation.errors).toEqual([])
    expect(validation.enabledPrimitives).toEqual([
      'frontdoor',
      'sandbox_storage',
      'collab_channel',
    ])

    const pricing = estimateContainerPricing(SUPPLY_OPS_RECIPE_V1)
    expect(pricing.disabledPrimitives).toEqual(['billing_credits', 'model_compute'])

    expect(SUPPLY_OPS_RECIPE_V1.id).toBe('supply-ops-v1')
    expect(SUPPLY_OPS_RECIPE_V1.eventCatalog?.intakeEnabled).toBe(true)
    expect(SUPPLY_OPS_RECIPE_V1.eventCatalog?.acceptedPatterns).toEqual([
      'supply.channel.*',
      'billing.zero_cache_spike.v1',
      'project.telemetry.*',
      'operator.webhook_test.v1',
    ])
    expect(SUPPLY_OPS_RECIPE_V1.spacePolicy?.workspaceAccess).toBe('operator_shared')
    expect(SUPPLY_OPS_RECIPE_V1.canvasPluginId).toBe('ops-canvas')
    expect(SUPPLY_OPS_RECIPE_V1.canvasPolicy?.storefrontEnabled).toBe(false)
    expect(SUPPLY_OPS_RECIPE_V1.canvasPolicy?.primaryArtifactFilenames).toContain('ops-decision.json')
    expect(SUPPLY_OPS_RECIPE_V1.gatePolicy?.delegationLevel).toBe('approval_always')
    expect(SUPPLY_OPS_RECIPE_V1.gatePolicy?.requireHumanApproval).toBe(true)
    expect(SUPPLY_OPS_RECIPE_V1.gatePolicy?.zeroSecretIsolation).toBe(true)
    expect(SUPPLY_OPS_RECIPE_V1.gatePolicy?.callbackProtocol).toBe('store_operator')
    expect(SUPPLY_OPS_RECIPE_V1.gatePolicy?.whitelistedRules).toEqual([])

    expect(SUPPLY_OPS_RECIPE_V1.stages.map(s => s.id)).toEqual([
      'signal_intake',
      'forensics_verify',
      'human_approval',
      'callback_receipt',
    ])
    expect(SUPPLY_OPS_RECIPE_V1.annotationPresets.length).toBeGreaterThanOrEqual(4)
    expect(SUPPLY_OPS_RECIPE_V1.agentProfile?.coordinatorLabel).toBe('运维交付总控')
    expect(SUPPLY_OPS_RECIPE_V1.agentProfile?.specialists.map(s => ({
      id: s.id,
      label: s.label,
      canChallenge: s.canChallenge,
    }))).toEqual([
      { id: 'log_forensics', label: '日志取证员', canChallenge: false },
      { id: 'probe_verifier', label: '商家探针验真员', canChallenge: false },
      { id: 'cost_risk_auditor', label: '成本与风险核算员', canChallenge: true },
      { id: 'ops_delivery_lead', label: '运维交付总控', canChallenge: false },
    ])
  })
})

describe('container-protocol Campaign C M1: cliStreamProfile, subagent_tree, full-tree usage & traffic metering', () => {
  it('resolves CliStreamProfileSchema L0-L3 tier defaults without clobbering tier presets and preserves overrides', () => {
    expect(CLI_STREAM_TIERS).toEqual(['L0', 'L1', 'L2', 'L3'])
    expect(CliStreamTierSchema.parse('L2')).toBe('L2')
    expect(CliStreamProfileInputSchema.parse({})).toEqual({})

    expect(resolveCliStreamProfile()).toEqual(CLI_STREAM_TIER_DEFAULTS.L1)
    expect(resolveCliStreamProfile(null)).toEqual(CLI_STREAM_TIER_DEFAULTS.L1)
    expect(CliStreamProfileSchema.parse({})).toEqual(CLI_STREAM_TIER_DEFAULTS.L1)

    expect(CliStreamProfileSchema.parse({ tier: 'L0' })).toEqual({
      tier: 'L0',
      includeSubagentTree: false,
      includeToolNames: false,
      includeToolSummaries: false,
      includeThinkingSummary: false,
      maxPayloadBytesPerTurn: 16_384,
    })
    expect(CliStreamProfileSchema.parse({ tier: 'L1' })).toEqual({
      tier: 'L1',
      includeSubagentTree: false,
      includeToolNames: false,
      includeToolSummaries: false,
      includeThinkingSummary: false,
      maxPayloadBytesPerTurn: 65_536,
    })
    expect(CliStreamProfileSchema.parse({ tier: 'L2' })).toEqual({
      tier: 'L2',
      includeSubagentTree: true,
      includeToolNames: true,
      includeToolSummaries: true,
      includeThinkingSummary: false,
      maxPayloadBytesPerTurn: 524_288,
    })
    expect(CliStreamProfileSchema.parse({ tier: 'L3' })).toEqual({
      tier: 'L3',
      includeSubagentTree: true,
      includeToolNames: true,
      includeToolSummaries: true,
      includeThinkingSummary: true,
      maxPayloadBytesPerTurn: 4_194_304,
    })

    // Explicit overrides apply on top of tier defaults
    expect(
      CliStreamProfileSchema.parse({
        tier: 'L2',
        includeToolSummaries: false,
        maxPayloadBytesPerTurn: 131_072,
      }),
    ).toEqual({
      tier: 'L2',
      includeSubagentTree: true,
      includeToolNames: true,
      includeToolSummaries: false,
      includeThinkingSummary: false,
      maxPayloadBytesPerTurn: 131_072,
    })

    // Bounds check for maxPayloadBytesPerTurn [1024, 16_777_216]
    expect(CliStreamProfileSchema.safeParse({ maxPayloadBytesPerTurn: 512 }).success).toBe(false)
    expect(CliStreamProfileSchema.safeParse({ maxPayloadBytesPerTurn: 20_000_000 }).success).toBe(false)

    // Recipe defaults & BridgeAgentProfileResponseSchema
    expect(BID_DELIVERY_RECIPE_V1.agentProfile?.cliStreamProfile).toEqual(CLI_STREAM_TIER_DEFAULTS.L1)
    expect(SUPPLY_OPS_RECIPE_V1.agentProfile?.cliStreamProfile).toEqual(CLI_STREAM_TIER_DEFAULTS.L2)

    const bridgeDefault = BridgeAgentProfileResponseSchema.parse({})
    expect(bridgeDefault.cliStreamProfile).toBeUndefined()

    const bridgeNull = BridgeAgentProfileResponseSchema.parse({ cliStreamProfile: null })
    expect(bridgeNull.cliStreamProfile).toBeNull()

    const bridgeL2 = BridgeAgentProfileResponseSchema.parse({
      recipe: 'supply-ops-v1',
      cliStreamProfile: { tier: 'L2', includeThinkingSummary: true },
    })
    expect(bridgeL2.cliStreamProfile).toEqual({
      ...CLI_STREAM_TIER_DEFAULTS.L2,
      includeThinkingSummary: true,
    })
  })

  it('validates SubagentTreeNodeSchema and SubagentTreeEventBodySchema across EventPayload and PostAgentEventInput', () => {
    const rootNode = SubagentTreeNodeSchema.parse({
      conversationId: 'conv_root',
      role: 'Project Orchestrator',
      typeName: 'self',
      model: 'Gemini Neon (High)',
      depth: 0,
      status: 'done',
      stepCount: 4,
      inputTokens: 1200,
      cacheReadTokens: 8000,
      outputTokens: 320,
      toolNames: ['invoke_subagent', 'send_message'],
    })
    expect(rootNode.parentConversationId).toBeNull()

    const childNode = SubagentTreeNodeSchema.parse({
      conversationId: 'conv_child_1',
      parentConversationId: 'conv_root',
      role: 'Compliance QA',
      depth: 1,
      toolSummaries: ['Checked section 3.2 parameters'],
      thinkingSummary: 'Verified SLA compliance against spec.',
    })
    expect(childNode.status).toBe('running')
    expect(childNode.stepCount).toBe(0)

    const treePayload = SubagentTreeEventBodySchema.parse({
      kind: 'subagent_tree',
      rootConversationId: 'conv_root',
      tier: 'L2',
      totalNodes: 2,
      nodes: [rootNode, childNode],
      summary: '2 active nodes across 1 subagent level',
      waveId: 'wave_tree_1',
      lane: 'worker',
    })
    expect(treePayload.truncated).toBe(false)
    expect(EventPayloadSchema.parse(treePayload).kind).toBe('subagent_tree')

    const postInput = PostAgentEventInputSchema.parse({
      idempotencyKey: 'idem_tree_1',
      payload: treePayload,
    })
    expect(postInput.payload.kind).toBe('subagent_tree')

    const projectEvent = ProjectEventSchema.parse({
      seq: 99,
      id: 'evt_tree_99',
      projectId: 'prj_tree_1',
      actor: { role: 'agent', id: 'bridge-1' },
      createdAt: new Date().toISOString(),
      payload: treePayload,
    })
    expect(projectEvent.payload.kind).toBe('subagent_tree')
  })

  it('validates ReportProjectUsageRequestSchema with conversationSteps, subagentRunsCount, and byModel while remaining backward-compatible', () => {
    const modelBreakdown = ModelUsageBreakdownSchema.parse({
      inputTokens: 3000,
      cacheReadTokens: 12000,
      outputTokens: 600,
      billableTokens: 4800,
      stepCount: 3,
    })
    expect(modelBreakdown.billableTokens).toBe(4800)

    const convSteps = ConversationUsageStepsSchema.parse({
      conversationId: 'conv_sub_1',
      parentConversationId: 'conv_root',
      role: 'Worker A',
      typeName: 'self',
      model: 'Gemini Neon (High)',
      isSubagent: true,
      steps: [
        {
          stepIndex: 0,
          model: 'Gemini Neon (High)',
          inputTokens: 1500,
          cacheReadTokens: 5000,
          outputTokens: 300,
        },
      ],
    })
    expect(convSteps.isSubagent).toBe(true)

    const treeUsageReq = ReportProjectUsageRequestSchema.parse({
      idempotencyKey: 'agy-tree:prj_1:conv_root:abc123',
      runner: 'agy',
      conversationId: 'conv_root',
      conversationSteps: [convSteps],
      subagentRunsCount: 1,
      byModel: {
        'Gemini Neon (High)': modelBreakdown,
      },
    })
    expect(treeUsageReq.conversationSteps).toHaveLength(1)
    expect(treeUsageReq.subagentRunsCount).toBe(1)

    // Rejects when conversationSteps has only empty steps arrays and no steps/scalar tokens
    expect(
      ReportProjectUsageRequestSchema.safeParse({
        idempotencyKey: 'empty_tree_req',
        conversationSteps: [{ conversationId: 'conv_1', steps: [] }],
      }).success,
    ).toBe(false)

    // Legacy scalar-only request still parses cleanly
    const legacyReq = ReportProjectUsageRequestSchema.parse({
      idempotencyKey: 'legacy_1',
      inputTokens: 100,
      outputTokens: 50,
    })
    expect(legacyReq.conversationSteps).toBeUndefined()
  })

  it('validates ProjectTrafficDailyItemSchema, TrafficSummaryResponseSchema, and evaluateUsageQuotaState traffic/subagent pass-through', () => {
    const now = new Date().toISOString()
    const item = ProjectTrafficDailyItemSchema.parse({
      projectId: 'prj_1',
      dayUtc: '2026-12-24',
      subject: 'sub_1',
      billingAccountId: null,
      bridgeEventsBytesIn: 1024,
      bridgeEventsBytesOut: 2048,
      fileBytesIn: 4096,
      fileBytesOut: 8192,
      trafficBytesIn: 5120,
      trafficBytesOut: 10240,
      subagentRunsCount: 3,
      updatedAt: now,
    })
    expect(item.trafficBytesIn).toBe(5120)

    const summaryResp = TrafficSummaryResponseSchema.parse({
      days: 30,
      projectId: 'prj_1',
      totals: {
        trafficBytesIn: 5120,
        trafficBytesOut: 10240,
        bridgeEventsBytesIn: 1024,
        bridgeEventsBytesOut: 2048,
        fileBytesIn: 4096,
        fileBytesOut: 8192,
        subagentRunsCount: 3,
      },
      items: [item],
    })
    expect(summaryResp.items).toHaveLength(1)

    const defaultUsageSummary = ProjectUsageSummarySchema.parse({})
    expect(defaultUsageSummary.subagentRunsCount).toBe(0)
    expect(defaultUsageSummary.trafficBytesIn).toBe(0)
    expect(defaultUsageSummary.trafficBytesOut).toBe(0)

    // Policy-disabled path passes through clamped integer values
    const noPolicyState = evaluateUsageQuotaState({
      policy: null,
      billableTokens: 500,
      subagentRunsCount: 4.8,
      trafficBytesIn: 1200,
      trafficBytesOut: -50,
    })
    expect(noPolicyState.subagentRunsCount).toBe(4)
    expect(noPolicyState.trafficBytesIn).toBe(1200)
    expect(noPolicyState.trafficBytesOut).toBe(0)

    // Policy-enabled path passes through values
    const withPolicyState = evaluateUsageQuotaState({
      policy: {
        enabled: true,
        includedTokensPerProject: 100_000,
        warnAtPercent: 80,
        overageMode: 'hard_stop',
        overageUnitTokens: 10_000,
        overageCreditsPerUnit: 0,
        cacheReadWeightBps: 1000,
        outputWeightBps: 10_000,
        waiveFlatRevisionFeeInOverage: true,
      },
      billableTokens: 10_000,
      subagentRunsCount: 7,
      trafficBytesIn: 65_536,
      trafficBytesOut: 131_072,
    })
    expect(withPolicyState.subagentRunsCount).toBe(7)
    expect(withPolicyState.trafficBytesIn).toBe(65_536)
    expect(withPolicyState.trafficBytesOut).toBe(131_072)
  })

  it('validates DeliverableVersionModeSchema and optional versionMode across space write, patch, and sandbox upload metadata schemas', () => {
    expect(DeliverableVersionModeSchema.parse('draft')).toBe('draft')
    expect(DeliverableVersionModeSchema.parse('release')).toBe('release')
    expect(() => DeliverableVersionModeSchema.parse('preview')).toThrow()

    const writeDraft = BridgeSpaceWriteTextRequestSchema.parse({
      area: 'deliverables',
      path: 'proposal.md',
      content: '# Draft',
      versionMode: 'draft',
    })
    expect(writeDraft.versionMode).toBe('draft')
    expect(writeDraft.emitFileUpdatedEvent).toBeUndefined()

    const patchRelease = BridgeSpacePatchTextRequestSchema.parse({
      edits: [{ target: 'a', replacement: 'b' }],
      versionMode: 'release',
      emitFileUpdatedEvent: true,
    })
    expect(patchRelease.versionMode).toBe('release')
    expect(patchRelease.emitFileUpdatedEvent).toBe(true)

    const uploadMeta = UploadSandboxFileMetadataSchema.parse({
      path: 'proposal.docx',
      filename: 'proposal.docx',
      versionMode: 'draft',
    })
    expect(uploadMeta.versionMode).toBe('draft')
  })

  it('validates SourceCitationSchema line bounds and TextEventBodySchema optional citations array', () => {
    const validCite = SourceCitationSchema.parse({
      id: 'cit_1',
      fileId: 'fil_budget_csv',
      filename: '报价明细.csv',
      startLine: 12,
      endLine: 15,
      headerLine: 1,
      excerpt: '机柜液冷模块,540000',
      label: '报价明细 · 第 12–15 行',
    })
    expect(validCite).toMatchObject({
      id: 'cit_1',
      fileId: 'fil_budget_csv',
      startLine: 12,
      endLine: 15,
      headerLine: 1,
    })

    // Single-line citation (startLine === endLine) is valid
    expect(
      SourceCitationSchema.safeParse({ fileId: 'fil_md_1', startLine: 8, endLine: 8 }).success,
    ).toBe(true)

    // Invalid ranges: endLine < startLine, non-positive lines, empty fileId
    expect(
      SourceCitationSchema.safeParse({ fileId: 'fil_1', startLine: 10, endLine: 9 }).success,
    ).toBe(false)
    expect(
      SourceCitationSchema.safeParse({ fileId: 'fil_1', startLine: 0, endLine: 3 }).success,
    ).toBe(false)
    expect(
      SourceCitationSchema.safeParse({ fileId: '   ', startLine: 1, endLine: 2 }).success,
    ).toBe(false)

    // TextEventBodySchema accepts citations cleanly and rejects > 32 items
    const textWithCitations = TextEventBodySchema.parse({
      kind: 'text',
      body: '预算总额已按最新口径核对完毕。',
      citations: [validCite],
    })
    expect(textWithCitations.citations).toHaveLength(1)
    expect(textWithCitations.citations?.[0]?.fileId).toBe('fil_budget_csv')

    const tooMany = Array.from({ length: 33 }, (_, i) => ({
      fileId: `fil_${i}`,
      startLine: 1,
      endLine: 2,
    }))
    expect(
      TextEventBodySchema.safeParse({ kind: 'text', body: 'too many', citations: tooMany }).success,
    ).toBe(false)
  })
})
