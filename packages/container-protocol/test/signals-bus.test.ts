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
  PLATFORM_SIGNAL_ACTOR_ROLES,
  PLATFORM_SIGNAL_SEVERITIES,
  PLATFORM_SIGNAL_SOURCES,
  PLATFORM_SIGNAL_STATUSES,
  PLATFORM_THREAD_AUTHOR_ROLES,
  PLATFORM_THREAD_KINDS,
  PLATFORM_THREAD_STATUSES,
  PlatformSignalSchema,
  PlatformSignalSeveritySchema,
  PlatformSignalTopicSchema,
  PlatformThreadMessageSchema,
  PlatformThreadSchema,
  PostPlatformThreadMessageRequestSchema,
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
      'owner.iteration_request',
      'ops.supply_alert',
      'project.lifecycle',
      'agent.custom',
      'coordinator.solo_drift',
      'frontdesk.solo_drift',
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
    expect(PLATFORM_THREAD_AUTHOR_ROLES).toHaveLength(4)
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
})
