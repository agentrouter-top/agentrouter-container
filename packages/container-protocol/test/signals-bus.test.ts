import { describe, expect, it } from 'vitest'
import {
  AckPlatformSignalRequestSchema,
  AckPlatformSignalResponseSchema,
  CANONICAL_PLATFORM_SIGNAL_TOPICS,
  CanonicalPlatformSignalTopicSchema,
  CreatePlatformThreadRequestSchema,
  EmitPlatformSignalRequestSchema,
  EmitPlatformSignalResponseSchema,
  ITERATION_DISPATCH_STAGES,
  ListPlatformSignalsResponseSchema,
  MAX_A2A_AUTO_HOPS,
  PLATFORM_MESSAGE_AUDIENCES,
  PLATFORM_NOTIFY_CUSTOMER_POLICIES,
  PLATFORM_SIGNAL_ACTOR_ROLES,
  PLATFORM_SIGNAL_SEVERITIES,
  PLATFORM_SIGNAL_SOURCES,
  PLATFORM_SIGNAL_STATUSES,
  PLATFORM_THREAD_AUTHOR_ROLES,
  PLATFORM_THREAD_KINDS,
  PLATFORM_THREAD_STATUSES,
  PlatformDeliveryPolicySchema,
  PlatformMessageAudienceSchema,
  PlatformNotifyCustomerPolicySchema,
  PlatformSignalSchema,
  PlatformSignalSeveritySchema,
  PlatformSignalTopicSchema,
  PlatformThreadMessageSchema,
  PlatformThreadSchema,
  PostPlatformThreadMessageRequestSchema,
  ProjectPlatformThreadDetailResponseSchema,
  ProjectPlatformThreadsListResponseSchema,
  ReplyPlatformSignalRequestSchema,
  ReplyPlatformSignalResponseSchema,
  ReplyProjectPlatformThreadRequestSchema,
  ReplyProjectPlatformThreadResponseSchema,
  STATUS_TIMELINE_STATES,
  SafeRichImageUrlSchema,
  SafeRichJumpHrefSchema,
  SignalEnvelopeSchema,
  SignalSeveritySchema,
  THREAD_RICH_BLOCK_TYPES,
  ThreadRichBlockSchema,
} from '../src/index.ts'

describe('container-protocol signals-bus schemas', () => {
  it('coexists with legacy Store Outbox SignalSeveritySchema & SignalEnvelopeSchema without collisions', () => {
    expect(SignalSeveritySchema.parse('warn')).toBe('warn')
    expect(PlatformSignalSeveritySchema.parse('high')).toBe('high')
    expect(PlatformSignalSeveritySchema.safeParse('warn').success).toBe(false)
    expect(SignalSeveritySchema.safeParse('high').success).toBe(false)

    const legacyEnv = SignalEnvelopeSchema.parse({
      event_id: 'evt_1',
      event_type: 'supply.channel.degraded.v1',
      schema_version: 'v1',
      occurred_at: '2026-12-26T00:00:00Z',
      source: 'store-detector',
      severity: 'critical',
      subject: 'channel:1',
      dedupe_key: 'supply:1',
      trace_id: 'trc_1',
      payload: {},
    })
    expect(legacyEnv.event_type).toBe('supply.channel.degraded.v1')
  })

  it('validates canonical and extensible dot-delimited PlatformSignal topics and rejects malformed topics', () => {
    expect(CANONICAL_PLATFORM_SIGNAL_TOPICS).toEqual([
      'user.feedback',
      'platform.thread_message',
      'platform.agent_reply',
      'owner.iteration_request',
      'ops.supply_alert',
      'project.lifecycle',
      'agent.custom',
      'coordinator.solo_drift',
      'frontdesk.solo_drift',
      'persona.insight_proposed',
      'persona.version_promoted',
      'asset_lock.updated',
    ])

    for (const topic of CANONICAL_PLATFORM_SIGNAL_TOPICS) {
      expect(CanonicalPlatformSignalTopicSchema.parse(topic)).toBe(topic)
      expect(PlatformSignalTopicSchema.parse(topic)).toBe(topic)
    }

    expect(PlatformSignalTopicSchema.parse('billing.quota.exceeded')).toBe('billing.quota.exceeded')
    expect(PlatformSignalTopicSchema.parse('a.b.c.d')).toBe('a.b.c.d')

    expect(PlatformSignalTopicSchema.safeParse('singleword').success).toBe(false)
    expect(PlatformSignalTopicSchema.safeParse('Upper.Case').success).toBe(false)
    expect(PlatformSignalTopicSchema.safeParse('a.b.c.d.e').success).toBe(false)
    expect(PlatformSignalTopicSchema.safeParse('1bad.topic').success).toBe(false)
    expect(PlatformSignalTopicSchema.safeParse('bad-dash.topic').success).toBe(false)
  })

  it('enforces untrustedTelemetry: true literal on PlatformSignal, PlatformThread, and PlatformThreadMessage', () => {
    const now = '2026-12-26T10:00:00.000Z'

    expect(PLATFORM_SIGNAL_SEVERITIES).toEqual(['critical', 'high', 'medium', 'low', 'info'])
    expect(PLATFORM_SIGNAL_STATUSES).toEqual(['pending', 'acked', 'resolved'])
    expect(PLATFORM_SIGNAL_SOURCES).toContain('rating_inline')
    expect(PLATFORM_SIGNAL_SOURCES).toContain('bridge_cli')
    expect(PLATFORM_SIGNAL_ACTOR_ROLES).toContain('platform_agent')

    const validSignal = PlatformSignalSchema.parse({
      seq: 1,
      id: 'sig_abcdef012345',
      topic: 'user.feedback',
      severity: 'high',
      status: 'pending',
      source: 'customer_ui',
      actorRole: 'customer',
      title: 'PDF export alignment issue',
      summary: 'Table header misaligned on page 3',
      untrustedTelemetry: true,
      createdAt: now,
      updatedAt: now,
    })
    expect(validSignal.untrustedTelemetry).toBe(true)
    expect(validSignal.projectId).toBeNull()
    expect(validSignal.payload).toEqual({})

    expect(
      PlatformSignalSchema.safeParse({
        ...validSignal,
        untrustedTelemetry: false,
      }).success,
    ).toBe(false)

    const validThread = PlatformThreadSchema.parse({
      id: 'thr_abcdef012345',
      subject: 'cust_1',
      kind: 'design_cocreate',
      status: 'open',
      title: 'Co-create export layout',
      untrustedTelemetry: true,
      createdAt: now,
      updatedAt: now,
    })
    expect(validThread.untrustedTelemetry).toBe(true)
    expect(
      PlatformThreadSchema.safeParse({ ...validThread, untrustedTelemetry: false }).success,
    ).toBe(false)

    const validMsg = PlatformThreadMessageSchema.parse({
      seq: 1,
      id: 'tmg_abcdef012345',
      threadId: validThread.id,
      authorRole: 'user',
      authorId: 'cust_1',
      body: 'Option B looks cleaner',
      untrustedTelemetry: true,
      createdAt: now,
    })
    expect(validMsg.untrustedTelemetry).toBe(true)
    expect(
      PlatformThreadMessageSchema.safeParse({ ...validMsg, untrustedTelemetry: false }).success,
    ).toBe(false)
  })

  it('validates SafeRichImageUrlSchema, SafeRichJumpHrefSchema, and all 10 ThreadRichBlockSchema variants (v2 + v2.1 additive)', () => {
    expect(SafeRichImageUrlSchema.parse('https://cdn.agentrouter.top/img/a.png')).toBe(
      'https://cdn.agentrouter.top/img/a.png',
    )
    expect(SafeRichImageUrlSchema.parse('/api/container/v1/files/fil_1')).toBe(
      '/api/container/v1/files/fil_1',
    )
    expect(SafeRichImageUrlSchema.safeParse('javascript:alert(1)').success).toBe(false)
    expect(SafeRichImageUrlSchema.safeParse('http://insecure.example.com/a.png').success).toBe(false)
    expect(SafeRichImageUrlSchema.safeParse('data:image/svg+xml,<svg/>').success).toBe(false)
    expect(SafeRichImageUrlSchema.safeParse('//evil.example.com/x.png').success).toBe(false)

    expect(SafeRichJumpHrefSchema.parse('#doc:slide-07')).toBe('#doc:slide-07')
    expect(SafeRichJumpHrefSchema.parse('/api/container/v1/files/fil_1')).toBe(
      '/api/container/v1/files/fil_1',
    )
    expect(SafeRichJumpHrefSchema.parse('https://dev.agentrouter.art/doc')).toBe(
      'https://dev.agentrouter.art/doc',
    )
    expect(SafeRichJumpHrefSchema.safeParse('javascript:alert(1)').success).toBe(false)
    expect(SafeRichJumpHrefSchema.safeParse('data:text/html,<script/>').success).toBe(false)

    const blocks = [
      ThreadRichBlockSchema.parse({ type: 'markdown', text: '## Proposal' }),
      ThreadRichBlockSchema.parse({
        type: 'rating_scale',
        value: 4,
        prompt: 'How smooth was the flow?',
        labels: { '1': 'Poor', '5': 'Great' },
      }),
      ThreadRichBlockSchema.parse({
        type: 'choice_group',
        id: 'cg_1',
        mode: 'multi',
        prompt: 'Select priorities',
        options: [
          { id: 'o1', label: 'Speed', description: 'Sub-second render' },
          { id: 'o2', label: 'Accuracy' },
        ],
        selectedIds: ['o1'],
      }),
      ThreadRichBlockSchema.parse({
        type: 'design_comparison',
        id: 'dc_1',
        title: 'Header Layout',
        options: [
          {
            id: 'opt_a',
            label: 'Compact',
            imageUrl: 'https://cdn.agentrouter.top/compact.png',
            summary: 'Single-row compact bar',
            pros: ['More canvas space'],
            cons: ['Smaller controls'],
          },
          {
            id: 'opt_b',
            label: 'Expanded',
            imageUrl: '/api/container/v1/files/fil_b',
            summary: 'Two-row bar with status pills',
          },
        ],
        selectedOptionId: 'opt_a',
      }),
      ThreadRichBlockSchema.parse({
        type: 'acceptance_check',
        id: 'ac_1',
        title: 'Release v2.1 Verification',
        releaseRef: 'v2.1.0',
        items: [
          { id: 'i1', label: 'PDF pagination clean', checked: true },
          { id: 'i2', label: 'No flicker on reload' },
        ],
        verdict: 'pending',
      }),
      ThreadRichBlockSchema.parse({
        type: 'metadata_pills',
        items: [
          { label: 'Env', value: 'prod', tone: 'info' },
          { label: 'Status', value: 'ready', tone: 'success' },
        ],
      }),
      ThreadRichBlockSchema.parse({
        type: 'status_timeline',
        id: 'tl_pr84',
        title: 'Fix Pipeline Progress',
        steps: [
          { id: 's1', label: 'Signal received', detail: '16:42', state: 'done' },
          { id: 's2', label: 'Swarm fixing', detail: 'PR #84', state: 'active' },
          { id: 's3', label: 'User verify' },
        ],
      }),
      ThreadRichBlockSchema.parse({
        type: 'media_evidence',
        id: 'med_slide07',
        mode: 'before_after',
        title: 'Slide 07 Render Comparison',
        items: [
          {
            id: 'before',
            label: 'Clipped row',
            badge: 'v5.4.1',
            tone: 'before',
            imageUrl: '/api/container/v1/files/fil_before',
          },
          {
            id: 'after',
            label: 'Fixed adaptive height',
            badge: 'PR #84',
            tone: 'after',
            imageUrl: 'https://cdn.agentrouter.top/after.png',
          },
        ],
      }),
      ThreadRichBlockSchema.parse({
        type: 'quote_citation',
        id: 'cit_slide07',
        sourceKind: 'error_log',
        sourceLabel: 'PPTX Diagnostic Log',
        sourceRef: 'proposal_v3.pptx · Slide 07',
        excerpt: 'overflow_clip detected on row[3]',
        jumpHref: '#doc:slide-07',
        jumpLabel: 'Locate Slide 07',
      }),
      ThreadRichBlockSchema.parse({
        type: 'iteration_dispatch',
        id: 'disp_9042a',
        signalId: 'sig_iter_9042a1f8',
        topic: 'owner.iteration_request',
        worker: 'comms-kit-architect',
        prNumber: 'PR #89',
        branch: 'feat/ui-comms-modal-kit',
        releaseChannel: 'dev',
        stage: 'swarm_working',
        summary: 'Fixed-geometry 920x640 comms modal + 8-block kit',
      }),
    ]
    expect(blocks).toHaveLength(10)
    expect(THREAD_RICH_BLOCK_TYPES).toHaveLength(10)
    expect(blocks.map((b) => b.type)).toEqual([...THREAD_RICH_BLOCK_TYPES])
    expect(STATUS_TIMELINE_STATES).toEqual(['done', 'active', 'pending'])
    expect(ITERATION_DISPATCH_STAGES).toEqual([
      'queued',
      'swarm_working',
      'pr_open',
      'deployed_dev',
      'verified',
    ])

    // Verify default fields on additive v2.1 variants
    const tlParsed = blocks[6]!
    if (tlParsed.type === 'status_timeline') {
      expect(tlParsed.steps[2]?.state).toBe('pending')
    }
    const minDisp = ThreadRichBlockSchema.parse({
      type: 'iteration_dispatch',
      id: 'disp_min',
      signalId: 'sig_1234567890ab',
    })
    if (minDisp.type === 'iteration_dispatch') {
      expect(minDisp.topic).toBe('owner.iteration_request')
      expect(minDisp.releaseChannel).toBe('dev')
      expect(minDisp.stage).toBe('queued')
    }

    // Security rejections on additive v2.1 variants
    expect(
      ThreadRichBlockSchema.safeParse({
        type: 'media_evidence',
        id: 'med_bad',
        items: [{ label: 'XSS', imageUrl: 'javascript:alert(1)' }],
      }).success,
    ).toBe(false)
    expect(
      ThreadRichBlockSchema.safeParse({
        type: 'media_evidence',
        id: 'med_svg',
        items: [{ label: 'SVG', imageUrl: 'data:image/svg+xml,<svg/>' }],
      }).success,
    ).toBe(false)
    expect(
      ThreadRichBlockSchema.safeParse({
        type: 'quote_citation',
        id: 'cit_bad',
        sourceRef: 'doc',
        excerpt: 'text',
        jumpHref: 'javascript:alert(1)',
      }).success,
    ).toBe(false)
    expect(
      ThreadRichBlockSchema.safeParse({
        type: 'iteration_dispatch',
        id: 'disp_bad',
        signalId: 'sig_1',
        stage: 'invalid_stage',
      }).success,
    ).toBe(false)

    expect(PLATFORM_THREAD_KINDS).toHaveLength(6)
    expect(PLATFORM_THREAD_STATUSES).toHaveLength(5)
    expect(PLATFORM_THREAD_AUTHOR_ROLES).toEqual([
      'user',
      'project_agent',
      'platform_agent',
      'operator',
      'system',
    ])
  })

  it('validates Signal & Thread API request/response DTO defaults and refinements', () => {
    const emitReq = EmitPlatformSignalRequestSchema.parse({
      topic: 'agent.custom',
      title: 'Nightly audit complete',
      summary: 'All checks passed',
    })
    expect(emitReq.severity).toBe('medium')
    expect(emitReq.source).toBe('agent_mcp')
    expect(emitReq.actorRole).toBe('agent')
    expect(emitReq.payload).toEqual({})

    const ackReq = AckPlatformSignalRequestSchema.parse({})
    expect(ackReq.status).toBe('acked')

    const threadReq = CreatePlatformThreadRequestSchema.parse({
      title: 'Need export polish',
    })
    expect(threadReq.kind).toBe('feedback')
    expect(threadReq.priority).toBe('medium')
    expect(threadReq.richBlocks).toEqual([])

    expect(PostPlatformThreadMessageRequestSchema.safeParse({ body: '   ', richBlocks: [] }).success).toBe(
      false,
    )
    expect(
      PostPlatformThreadMessageRequestSchema.parse({
        richBlocks: [{ type: 'markdown', text: 'Only rich block' }],
      }).richBlocks,
    ).toHaveLength(1)

    const now = '2026-12-26T10:00:00.000Z'
    const sig = PlatformSignalSchema.parse({
      seq: 7,
      id: 'sig_000000000007',
      topic: 'agent.custom',
      severity: 'info',
      status: 'acked',
      source: 'agent_mcp',
      actorRole: 'agent',
      title: 'Done',
      summary: 'Summary',
      untrustedTelemetry: true,
      createdAt: now,
      updatedAt: now,
    })
    expect(EmitPlatformSignalResponseSchema.parse({ ok: true, signal: sig }).deduplicated).toBe(false)
    expect(AckPlatformSignalResponseSchema.parse({ ok: true, signal: sig, changed: true }).changed).toBe(
      true,
    )
    expect(
      ListPlatformSignalsResponseSchema.parse({ signals: [sig], lastSeq: 7 }).hasMore,
    ).toBe(false)
  })

  it('validates A2A bidirectional reply schemas, audience defaults, and MAX_A2A_AUTO_HOPS ceiling', () => {
    expect(MAX_A2A_AUTO_HOPS).toBe(3)
    expect(PLATFORM_MESSAGE_AUDIENCES).toEqual(['all', 'user_visible', 'agent_only'])
    expect(PLATFORM_NOTIFY_CUSTOMER_POLICIES).toEqual([
      'when_idle',
      'next_turn',
      'internal_only',
    ])
    expect(PlatformMessageAudienceSchema.parse('agent_only')).toBe('agent_only')
    expect(PlatformNotifyCustomerPolicySchema.parse('when_idle')).toBe('when_idle')

    const defaultPolicy = PlatformDeliveryPolicySchema.parse({})
    expect(defaultPolicy).toEqual({
      notifyCustomer: 'next_turn',
      expectAgentReply: false,
      hopCount: 0,
      maxAutoHops: 3,
    })
    expect(PlatformDeliveryPolicySchema.safeParse({ maxAutoHops: 4 }).success).toBe(false)
    expect(PlatformDeliveryPolicySchema.safeParse({ maxAutoHops: 0 }).success).toBe(false)

    const replyReq = ReplyPlatformSignalRequestSchema.parse({
      message: 'Fix deployed to dev',
    })
    expect(replyReq.audience).toBe('agent_only')
    expect(replyReq.notifyCustomer).toBe('next_turn')
    expect(replyReq.expectAgentReply).toBe(false)
    expect(replyReq.maxAutoHops).toBe(3)
    expect(replyReq.richBlocks).toEqual([])
    expect(
      ReplyPlatformSignalRequestSchema.safeParse({ message: '   ' }).success,
    ).toBe(false)
    expect(
      ReplyPlatformSignalRequestSchema.safeParse({ message: 'ok', maxAutoHops: 4 }).success,
    ).toBe(false)

    const postMsgWithA2a = PostPlatformThreadMessageRequestSchema.parse({
      body: 'Internal follow-up',
      audience: 'agent_only',
      notifyProjectAgent: true,
      deliveryPolicy: { notifyCustomer: 'when_idle', expectAgentReply: false },
    })
    expect(postMsgWithA2a.audience).toBe('agent_only')
    expect(postMsgWithA2a.notifyProjectAgent).toBe(true)
    expect(postMsgWithA2a.deliveryPolicy?.notifyCustomer).toBe('when_idle')

    const projReplyReq = ReplyProjectPlatformThreadRequestSchema.parse({
      message: 'Diagnostic confirmed on slide 3',
      evidence: { slideIndex: 3 },
    })
    expect(projReplyReq.evidence).toEqual({ slideIndex: 3 })
    expect(ReplyProjectPlatformThreadRequestSchema.safeParse({ message: '' }).success).toBe(false)

    const now = '2026-12-26T10:00:00.000Z'
    const thread = PlatformThreadSchema.parse({
      id: 'thr_aabbccddeeff',
      subject: 'cust_1',
      projectId: 'prj_1',
      kind: 'feedback',
      status: 'open',
      title: 'Export layout check',
      untrustedTelemetry: true,
      createdAt: now,
      updatedAt: now,
    })
    const msg = PlatformThreadMessageSchema.parse({
      seq: 2,
      id: 'tmg_aabbccddeeff',
      threadId: thread.id,
      authorRole: 'project_agent',
      authorId: 'bridge-1',
      audience: 'agent_only',
      body: 'Checked export log',
      metadata: { deliveryPolicy: defaultPolicy },
      untrustedTelemetry: true,
      createdAt: now,
    })
    expect(msg.audience).toBe('agent_only')
    expect(msg.metadata).toEqual({ deliveryPolicy: defaultPolicy })

    const srcSig = PlatformSignalSchema.parse({
      seq: 1,
      id: 'sig_111111111111',
      topic: 'user.feedback',
      severity: 'high',
      status: 'resolved',
      source: 'agent_mcp',
      projectId: 'prj_1',
      threadId: thread.id,
      actorRole: 'agent',
      title: 'Issue',
      summary: 'Summary',
      untrustedTelemetry: true,
      createdAt: now,
      updatedAt: now,
    })
    const replySig = PlatformSignalSchema.parse({
      seq: 2,
      id: 'sig_222222222222',
      topic: 'platform.agent_reply',
      severity: 'high',
      status: 'pending',
      source: 'bridge_cli',
      projectId: 'prj_1',
      threadId: thread.id,
      actorRole: 'platform_agent',
      title: '[平台回复] Issue',
      summary: 'Fixed',
      idempotencyKey: `reply_sig:${msg.id}`,
      untrustedTelemetry: true,
      createdAt: now,
      updatedAt: now,
    })

    expect(
      ReplyPlatformSignalResponseSchema.parse({
        ok: true,
        sourceSignal: srcSig,
        sourceSignalChanged: true,
        thread,
        message: msg,
        replySignal: replySig,
      }).deduplicated,
    ).toBe(false)

    expect(
      ReplyProjectPlatformThreadResponseSchema.parse({
        ok: true,
        thread,
        message: msg,
        signal: srcSig,
        hopCount: 1,
        maxAutoHops: 3,
        remainingAutoHops: 2,
      }).remainingAutoHops,
    ).toBe(2)

    expect(
      ProjectPlatformThreadDetailResponseSchema.parse({
        ok: true,
        thread,
        messages: [msg],
        lastSeq: 2,
        hopCount: 1,
        maxAutoHops: 3,
        remainingAutoHops: 2,
        untrustedTelemetry: true,
      }).untrustedTelemetry,
    ).toBe(true)

    expect(
      ProjectPlatformThreadsListResponseSchema.parse({
        ok: true,
        projectId: 'prj_1',
        threads: [thread],
        pagination: { limit: 25, offset: 0, hasMore: false },
        untrustedTelemetry: true,
      }).threads,
    ).toHaveLength(1)
  })
})
