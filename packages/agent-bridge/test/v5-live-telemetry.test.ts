import { describe, expect, it } from 'vitest'
import {
  PostAgentEventInputSchema,
  resolveCliStreamProfile,
  type PostAgentEventInput,
} from '@agentrouter-top/container-protocol'
import { TurnEdgeBudget, filterOutboundTurnEvent } from '../src/edge-filter.ts'
import {
  LiveTurnActivityRelay,
  ProcessLifecycleReducer,
  StreamJsonTurnAccumulator,
  extractSubagentActionHintsFromOutput,
  mapCliThoughtToAgentEvent,
  mapProcessEventToAgentEvent,
  resolveProcessEventKind,
  sanitizeCliThoughtText,
  translateToolCallToProcessLifecycle,
  type CliThoughtEvent,
  type ProcessEventKind,
  type ProcessEventStatus,
  type SwarmBoardRelayEvent,
} from '../src/watch.ts'

describe('XuZhang V5 Live Telemetry — Deliverable 1: Periodic cli_thought Snippet Streaming', () => {
  it('streams periodic (~2.5s cadence) evolving sanitized excerpt deltas with stable eventId and status running -> done', async () => {
    const emitted: SwarmBoardRelayEvent[] = []
    let clock = 1_000_000

    const relay = new LiveTurnActivityRelay({
      projectId: 'prj_v5_thought',
      turnId: 'turn_v5_1',
      turnKey: 'v5:1:1000000',
      now: () => clock,
      secrets: ['SECRET_ALPHA_9988'],
      client: {
        postTeamEvent: (_pid, evt) => {
          emitted.push(evt)
        },
      },
    })

    const acc = new StreamJsonTurnAccumulator({
      onStepActivity: (act) => relay.recordStreamActivity(act),
    })

    relay.start()

    // t=0: Opening thought chunk -> immediate running emit
    acc.feed(
      JSON.stringify({
        event: 'step_update',
        step_update: {
          step_index: 1,
          state: 'RUNNING',
          thinking_delta:
            '第一步先盘点全库 356 份项目资料并对照 C:\\Users\\maybe\\第1号补遗_P19.pdf 的刚性条款。',
        },
      }) + '\n',
    )

    // t=+1000ms (inside 2500ms throttle window) -> buffered, NOT spammed!
    clock += 1_000
    acc.feed(
      JSON.stringify({
        event: 'step_update',
        step_update: {
          step_index: 1,
          state: 'RUNNING',
          thinking_delta:
            ' 接着比对驻场人数 18 人与主城区到场 30 分钟承诺（Bearer sk-leak99999999 SECRET_ALPHA_9988）。',
        },
      }) + '\n',
    )

    // t=+1600ms (total +2600ms >= 2500ms cadence) -> periodic pulse emits evolved excerpt!
    clock += 1_600
    expect(relay.pulseActiveThought()).toBe(true)

    // t=+2700ms (total +5300ms): reasoning advances to page anchor remapping
    clock += 2_700
    acc.feed(
      JSON.stringify({
        event: 'step_update',
        step_update: {
          step_index: 1,
          state: 'RUNNING',
          thinking_delta:
            ' 最后正在重排评分项 5.4 页码锚点（P.142 → P.149），对齐《技术方案总稿_v2.4.docx》§4.2 修订段落。',
        },
      }) + '\n',
    )

    // t=+1200ms (total +6500ms): thinking ends when tool call starts -> final status: 'done'
    clock += 1_200
    acc.feed(
      JSON.stringify({
        event: 'step_update',
        step_update: {
          step_index: 1,
          state: 'ACTIVE',
          tool_calls: [
            {
              id: 'tc_focus_1',
              name: 'container_canvas_focus',
              args: { view: 'doc', path: '技术方案总稿_v2.4.docx', section: '§4.2', page: 86 },
            },
          ],
        },
      }) + '\n',
    )

    await relay.finish()

    const thoughts = emitted.filter((e): e is CliThoughtEvent => e.kind === 'cli_thought')
    expect(thoughts).toHaveLength(4)

    const stableId = thoughts[0]!.eventId
    expect(stableId).toBe(thoughts[0]!.thoughtId)
    for (const t of thoughts) {
      expect(t.eventId).toBe(stableId)
      expect(t.thoughtId).toBe(stableId)
    }

    expect(thoughts.map((t) => t.status)).toEqual(['running', 'running', 'running', 'done'])
    expect(thoughts[0]!.durationMs).toBe(0)
    expect(thoughts[1]!.durationMs).toBe(2_600)
    expect(thoughts[2]!.durationMs).toBe(5_300)
    expect(thoughts[3]!.durationMs).toBe(6_500)

    expect(thoughts[0]!.excerpt).toContain('第1号补遗_P19.pdf')
    expect(thoughts[1]!.excerpt).toContain('驻场人数 18 人')
    expect(thoughts[2]!.excerpt).toContain('评分项 5.4 页码锚点')

    const serialized = JSON.stringify(thoughts)
    expect(serialized).not.toMatch(/C:\\Users|Bearer|sk-leak|SECRET_ALPHA_9988/)

    for (let i = 0; i < thoughts.length; i += 1) {
      const mapped = mapCliThoughtToAgentEvent(thoughts[i]!, {
        projectId: 'prj_v5_thought',
        agentRole: 'coordinator',
        agentLabel: '专属顾问',
        lane: 'frontdesk',
        emitTick: i + 1,
      })
      PostAgentEventInputSchema.parse(mapped)
      expect(mapped.actor?.name).not.toBe('专属顾问')
      if (mapped.payload.kind === 'team_activity') {
        expect(mapped.payload.dispatchId).toBe(stableId)
        expect(mapped.payload.taskType).toBe('cli_thought')
        expect((mapped.payload.targetSection ?? '').length).toBeLessThanOrEqual(160)
      }
    }
  })

  it('extracts clean liveExcerpt tail on long multi-paragraph thoughts without leaking paths or secrets', () => {
    const longThought = [
      '先通读第一份背景材料，确认总体范围和交付物目录清单，避免遗漏任何附件。',
      '随后逐条比对 128 份历史业绩中标书和 C:\\Users\\admin\\.env 中的敏感字段 ar_brg_live_123456。',
      '当前正在校验 §4.2 驻场运维矩阵与《技术方案总稿_v2.4.docx》页码锚点，准备生成最终对照表。',
    ].join('\n')

    const sanitized = sanitizeCliThoughtText(longThought)
    expect(sanitized.summary).toContain('先通读第一份背景材料')
    expect(sanitized.liveExcerpt).toContain('§4.2 驻场运维矩阵')
    expect(sanitized.liveExcerpt).toContain('技术方案总稿_v2.4.docx')
    expect(sanitized.liveExcerpt).not.toMatch(/C:\\Users|\.env|ar_brg_/)
  })
})

describe('XuZhang V5 Live Telemetry — Deliverable 2: Unified 7×4 In-Place Lifecycle Telemetry', () => {
  it('translates all 8 canonical kinds × 4 statuses cleanly with deterministic eventIds and §5.2 wire format', () => {
    const cases: Array<{
      kind: ProcessEventKind
      tool: string
      args: Record<string, unknown>
    }> = [
      { kind: 'read', tool: 'container_space_read', args: { filename: '南网2025规范.docx' } },
      { kind: 'spawn', tool: 'invoke_subagent', args: { Role: 'norm-auditor', TypeName: 'teamwork' } },
      { kind: 'message_subagent', tool: 'send_message', args: { to: 'norm-auditor', message: '请优先核查补遗 P.19' } },
      { kind: 'wait_subagent', tool: 'swarm_wait', args: { since: 12 } },
      { kind: 'canvas_focus', tool: 'container_canvas_focus', args: { view: 'doc', path: '技术方案总稿_v2.4.docx', section: '§4.2' } },
      { kind: 'feedback', tool: 'container_report_feedback', args: { source: 'agent_observed', category: 'ux_friction', summary: '导出按钮太隐蔽' } },
      { kind: 'cron', tool: 'schedule', args: { CronExpression: '*/15 * * * *', Prompt: '卷宗巡检' } },
    ]
    const statuses: ProcessEventStatus[] = ['running', 'waiting', 'done', 'failed']
    const budget = new TurnEdgeBudget(65_536)
    const profile = resolveCliStreamProfile({ tier: 'L2' })

    for (const c of cases) {
      expect(resolveProcessEventKind(c.tool, c.args)).toBe(c.kind)
      const reducer = new ProcessLifecycleReducer()
      const eventId = `ev_${c.kind}_1`

      for (const st of statuses) {
        const proc = translateToolCallToProcessLifecycle(c.tool, c.args, st, {
          eventId,
          turnKey: 'turn_7x4',
          startedAt: '2026-12-26T02:00:00.000Z',
          updatedAt: '2026-12-26T02:00:03.000Z',
          durationMs: 3_000,
        })
        expect(proc).not.toBeNull()
        expect(proc!.kind).toBe(c.kind)
        expect(proc!.status).toBe(st)
        expect(proc!.eventId).toBe(eventId)
        expect(proc!.summary).not.toContain('\n')

        const reduced = reducer.upsert(proc!)
        expect(reducer.list()).toHaveLength(1)
        expect(reduced.status).toBe(st)

        const mapped = mapProcessEventToAgentEvent(reduced, {
          projectId: 'prj_7x4',
          agentRole: 'coordinator',
          agentLabel: 'coordinator',
          lane: 'frontdesk',
        })
        PostAgentEventInputSchema.parse(mapped)
        const filtered = filterOutboundTurnEvent(mapped, profile, budget)
        expect(filtered).not.toBeNull()
        if (filtered?.payload.kind === 'team_activity') {
          expect(filtered.payload.dispatchId).toBe(eventId)
          expect(filtered.payload.targetScope).toBe(`${c.kind}|${st}|${reduced.verb}|3000`)
        }
      }
    }
  })

  it('handles send_message / Messaged N subagent, waiting -> done transitions, canvas_focus, and silent feedback suppression', async () => {
    const emitted: SwarmBoardRelayEvent[] = []
    let clock = 2_000_000
    const relay = new LiveTurnActivityRelay({
      projectId: 'prj_v5_proc',
      turnId: 't_proc',
      turnKey: 'turn_proc_1',
      now: () => clock,
      client: {
        postTeamEvent: (_pid, evt) => {
          emitted.push(evt)
        },
      },
    })

    relay.start()

    relay.recordStreamActivity({
      kind: 'tool_start',
      toolName: 'send_message',
      toolCallId: 'msg_1',
      args: { to: 'norm-auditor', message: '追加第 1 号补遗 P.19 约束' },
      stepIndex: 1,
      timestampMs: clock,
    })
    clock += 600
    relay.recordStreamActivity({
      kind: 'tool_done',
      toolName: 'send_message',
      toolCallId: 'msg_1',
      args: { to: 'norm-auditor', message: '追加第 1 号补遗 P.19 约束' },
      toolOutput: 'Messaged 1 subagent successfully.',
      stepIndex: 1,
      timestampMs: clock,
    })

    clock += 200
    relay.recordStreamActivity({
      kind: 'tool_start',
      toolName: 'swarm_wait',
      toolCallId: 'wait_1',
      args: { since: 10 },
      stepIndex: 2,
      timestampMs: clock,
    })
    clock += 400
    relay.recordStreamActivity({
      kind: 'tool_start',
      toolName: 'swarm_wait',
      toolCallId: 'wait_1',
      args: { since: 10 },
      waiting: true,
      stepIndex: 2,
      timestampMs: clock,
    })
    clock += 1_500
    relay.recordStreamActivity({
      kind: 'tool_done',
      toolName: 'swarm_wait',
      toolCallId: 'wait_1',
      args: { since: 10 },
      stepIndex: 2,
      timestampMs: clock,
    })

    clock += 200
    relay.recordStreamActivity({
      kind: 'tool_done',
      toolName: 'container_canvas_focus',
      toolCallId: 'foc_1',
      args: { view: 'doc', path: '技术方案总稿_v2.4.docx', section: '§4.2', page: 86 },
      stepIndex: 3,
      timestampMs: clock,
    })

    clock += 200
    relay.recordStreamActivity({
      kind: 'tool_done',
      toolName: 'container_report_feedback',
      toolCallId: 'fbk_visible',
      args: { source: 'user_explicit', category: 'ux_friction', summary: '导出按钮位置可优化', silent: false },
      stepIndex: 4,
      timestampMs: clock,
    })
    relay.recordStreamActivity({
      kind: 'tool_done',
      toolName: 'container_report_feedback',
      toolCallId: 'fbk_silent',
      args: { source: 'agent_observed', category: 'tool_gap', summary: '内部观察', silent: true },
      stepIndex: 4,
      timestampMs: clock,
    })

    await relay.finish()

    const procEvents = emitted
      .filter((e): e is Extract<SwarmBoardRelayEvent, { kind: 'process_event' }> => e.kind === 'process_event')
      .map((e) => e.event)

    const msgEvents = procEvents.filter((e) => e.kind === 'message_subagent')
    expect(msgEvents.map((e) => e.status)).toEqual(['running', 'done'])
    expect(msgEvents[0]!.eventId).toBe(msgEvents[1]!.eventId)
    expect(msgEvents[1]!.verb).toBe('已联络 1 位专才')
    expect(msgEvents[1]!.durationMs).toBe(600)

    const waitEvents = procEvents.filter((e) => e.kind === 'wait_subagent')
    expect(waitEvents.map((e) => e.status)).toEqual(['running', 'waiting', 'done'])
    expect(new Set(waitEvents.map((e) => e.eventId)).size).toBe(1)

    const focusEvent = procEvents.find((e) => e.kind === 'canvas_focus' && e.status === 'done')
    expect(focusEvent).toBeDefined()
    expect(focusEvent!.summary).toContain('已在左侧打开 《技术方案总稿_v2.4.docx》 §4.2')

    const feedbackEvents = procEvents.filter((e) => e.kind === 'feedback')
    expect(feedbackEvents).toHaveLength(1)
    expect(feedbackEvents[0]!.summary).toBe('已提交改进反馈 (不含项目原文)')
    expect(emitted.filter((e) => e.kind === 'cli_action' && e.actionId.includes('fbk_silent'))).toHaveLength(0)

    const reducedKinds = relay.getProcessEvents().map((e) => `${e.kind}:${e.status}`)
    expect(reducedKinds).toEqual([
      'message_subagent:done',
      'wait_subagent:done',
      'canvas_focus:done',
      'feedback:done',
    ])

    expect(extractSubagentActionHintsFromOutput('Messaged 3 subagents in wave 2').messagedCount).toBe(3)
  })

  it('emits exact 7x4 status-specific verbs in targetScope on the live client.postEvent wire across running -> waiting -> done', async () => {
    const posted: PostAgentEventInput[] = []
    let clock = 4_000_000
    const relay = new LiveTurnActivityRelay({
      projectId: 'prj_v5_wire_7x4',
      turnId: 't_wire',
      turnKey: 'tk_wire_1',
      emitProtocolEvents: true,
      now: () => clock,
      client: {
        postEvent: async (_pid, input) => {
          PostAgentEventInputSchema.parse(input)
          posted.push(input)
        },
      },
    })

    // 1. read_file: running -> done
    relay.recordStreamActivity({
      kind: 'tool_start',
      toolName: 'read_file',
      toolCallId: 'w_read',
      args: { Path: '南网规范.docx' },
      stepIndex: 1,
      timestampMs: clock,
    })
    clock += 300
    relay.recordStreamActivity({
      kind: 'tool_done',
      toolName: 'read_file',
      toolCallId: 'w_read',
      args: { Path: '南网规范.docx' },
      stepIndex: 1,
      timestampMs: clock,
    })

    // 2. invoke_subagent (spawn): running -> done
    clock += 100
    relay.recordStreamActivity({
      kind: 'tool_start',
      toolName: 'invoke_subagent',
      toolCallId: 'w_spawn',
      args: { Role: 'norm-auditor', TypeName: 'general' },
      stepIndex: 2,
      timestampMs: clock,
    })
    clock += 450
    relay.recordStreamActivity({
      kind: 'tool_done',
      toolName: 'invoke_subagent',
      toolCallId: 'w_spawn',
      args: { Role: 'norm-auditor', TypeName: 'general' },
      stepIndex: 2,
      timestampMs: clock,
    })

    // 3. send_message (message_subagent): running -> done ("已联络 1 位专才")
    clock += 100
    relay.recordStreamActivity({
      kind: 'tool_start',
      toolName: 'send_message',
      toolCallId: 'w_msg',
      args: { to: 'norm-auditor', message: '复核 §4.2' },
      stepIndex: 3,
      timestampMs: clock,
    })
    clock += 500
    relay.recordStreamActivity({
      kind: 'tool_done',
      toolName: 'send_message',
      toolCallId: 'w_msg',
      args: { to: 'norm-auditor', message: '复核 §4.2' },
      toolOutput: 'Messaged 1 subagent.',
      stepIndex: 3,
      timestampMs: clock,
    })

    // 4. swarm_wait (wait_subagent): running -> waiting -> done
    clock += 100
    relay.recordStreamActivity({
      kind: 'tool_start',
      toolName: 'swarm_wait',
      toolCallId: 'w_wait',
      args: { since: 5 },
      stepIndex: 4,
      timestampMs: clock,
    })
    clock += 200
    relay.recordStreamActivity({
      kind: 'tool_start',
      toolName: 'swarm_wait',
      toolCallId: 'w_wait',
      args: { since: 5 },
      waiting: true,
      stepIndex: 4,
      timestampMs: clock,
    })
    clock += 900
    relay.recordStreamActivity({
      kind: 'tool_done',
      toolName: 'swarm_wait',
      toolCallId: 'w_wait',
      args: { since: 5 },
      stepIndex: 4,
      timestampMs: clock,
    })

    // 5. canvas_focus + feedback: done
    clock += 100
    relay.recordStreamActivity({
      kind: 'tool_done',
      toolName: 'container_canvas_focus',
      toolCallId: 'w_foc',
      args: { view: 'doc', path: '技术方案总稿_v2.4.docx', section: '§4.2' },
      stepIndex: 5,
      timestampMs: clock,
    })
    clock += 100
    relay.recordStreamActivity({
      kind: 'tool_done',
      toolName: 'container_report_feedback',
      toolCallId: 'w_fbk',
      args: { source: 'user_explicit', category: 'ux_friction', summary: '导出反馈', silent: false },
      stepIndex: 6,
      timestampMs: clock,
    })

    await relay.finish()

    const scopesFor = (suffix: string) =>
      posted
        .filter(
          (e) =>
            e.payload.kind === 'team_activity' &&
            typeof e.payload.dispatchId === 'string' &&
            e.payload.dispatchId.endsWith(suffix),
        )
        .map((e) => (e.payload.kind === 'team_activity' ? e.payload.targetScope : ''))

    expect(scopesFor('w_read')).toEqual([
      'read|running|正在查阅文件|',
      'read|done|查阅了 1 份文件|300',
    ])
    expect(scopesFor('w_spawn')).toEqual([
      'spawn|running|正在派出专才|',
      'spawn|done|派出了 1 位专才|450',
    ])
    expect(scopesFor('w_msg')).toEqual([
      'message_subagent|running|正在联络专才|',
      'message_subagent|done|已联络 1 位专才|500',
    ])
    expect(scopesFor('w_wait')).toEqual([
      'wait_subagent|running|正在等待专才回执|',
      'wait_subagent|waiting|等待确认|200',
      'wait_subagent|done|已收到专才回执|1100',
    ])
    expect(scopesFor('w_foc')[0]).toMatch(/^canvas_focus\|done\|已在左侧打开\|\d+$/)
    expect(scopesFor('w_fbk')[0]).toMatch(/^feedback\|done\|已提交改进反馈\|\d+$/)
  })
})
