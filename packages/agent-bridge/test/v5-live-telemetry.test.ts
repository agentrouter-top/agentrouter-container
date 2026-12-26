import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  PostAgentEventInputSchema,
  resolveCliStreamProfile,
  type PostAgentEventInput,
} from '@agentrouter-top/container-protocol'
import { TurnEdgeBudget, filterOutboundTurnEvent } from '../src/edge-filter.ts'
import { getAgyTranscriptPath } from '../src/subagent-tree.ts'
import {
  LiveTurnActivityRelay,
  ProcessLifecycleReducer,
  StreamJsonTurnAccumulator,
  TurnTraceCompactor,
  compactTurnTraceRows,
  extractSubagentActionHintsFromOutput,
  mapCliThoughtToAgentEvent,
  mapProcessEventToAgentEvent,
  mapToolCallToShortActionVerb,
  mapTurnTraceToAgentEvent,
  normalizeCliToolName,
  resolveProcessEventKind,
  resolveRuntimePrimitive,
  sanitizeCliThoughtText,
  serializeTurnTracePayload,
  translateToolCallToCliAction,
  translateToolCallToProcessLifecycle,
  type CliActionEvent,
  type CliThoughtEvent,
  type ProcessEventKind,
  type ProcessEventStatus,
  type SwarmBoardRelayEvent,
  type TurnTraceSourceEntry,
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

  it('fast-forwards transcriptByteOffset to EOF when resumeTranscriptFromEnd is true so prior turns never replay', async () => {
    const appDataDir = await mkdtemp(path.join(os.tmpdir(), 'ar-resume-tr-'))
    try {
      const convId = 'conv-resumed-fastfwd-01'
      const trPath = getAgyTranscriptPath(convId, { AGY_APP_DATA_DIR: appDataDir })
      await mkdir(path.dirname(trPath), { recursive: true })

      // Historical Turn 1 already written to transcript.jsonl before Turn 2 begins
      await writeFile(
        trPath,
        [
          JSON.stringify({
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            thinking: '历史第一轮的旧思考，绝不能在第二轮重放',
            tool_calls: [
              {
                id: 'old_tc_1',
                name: 'read_file',
                args: { Path: '"old-turn-1.docx"' },
              },
            ],
          }),
          JSON.stringify({
            step_index: 2,
            type: 'GENERIC',
            status: 'DONE',
            tool_call_id: 'old_tc_1',
            content: '{"filename":"old-turn-1.docx"}',
          }),
        ].join('\n') + '\n',
        'utf8',
      )

      const emitted: SwarmBoardRelayEvent[] = []
      let clock = 5_000_000
      const relay = new LiveTurnActivityRelay({
        projectId: 'prj_resume_test',
        turnId: 'turn_2',
        turnKey: 'tk_turn_2',
        conversationId: convId,
        resumeTranscriptFromEnd: true,
        appDataDir,
        now: () => clock,
        client: {
          postTeamEvent: (_pid, evt) => {
            emitted.push(evt)
          },
        },
      })

      // First poll before Turn 2 writes anything -> ZERO historical Turn 1 replay!
      expect(await relay.pollTranscriptToolCalls()).toBe(0)
      expect(emitted).toHaveLength(0)

      // Now Turn 2 appends a new thinking + prefixed MCP read tool call
      clock += 1_500
      await appendFile(
        trPath,
        [
          JSON.stringify({
            step_index: 10,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            thinking: '第二轮全新核验任务：阅读最新补遗文档',
            tool_calls: [
              {
                id: 'new_tc_2',
                name: 'mcp_agentrouter-container_container_space_read',
                args: { path: '"新补遗_v2.docx"' },
              },
            ],
          }),
          JSON.stringify({
            step_index: 11,
            type: 'GENERIC',
            status: 'DONE',
            tool_call_id: 'new_tc_2',
            content: '{"filename":"新补遗_v2.docx"}',
          }),
        ].join('\n') + '\n',
        'utf8',
      )

      const detected = await relay.pollTranscriptToolCalls()
      expect(detected).toBeGreaterThanOrEqual(2)
      await relay.finish()

      const serialized = JSON.stringify(emitted)
      expect(serialized).not.toContain('历史第一轮的旧思考')
      expect(serialized).not.toContain('old-turn-1.docx')

      const thoughts = emitted.filter((e): e is CliThoughtEvent => e.kind === 'cli_thought')
      expect(thoughts.some((t) => t.summary.includes('第二轮全新核验任务'))).toBe(true)

      const actions = emitted.filter((e): e is CliActionEvent => e.kind === 'cli_action')
      expect(
        actions.some((a) => a.category === 'read' && a.verb === '查阅文件' && a.target === '新补遗_v2.docx'),
      ).toBe(true)
    } finally {
      await rm(appDataDir, { recursive: true, force: true })
    }
  })

  it('normalizes MCP & API tool name prefixes and suppresses pure reply/bookkeeping wrappers from emitting noisy trace rows', async () => {
    expect(normalizeCliToolName('mcp_agentrouter-container_container_space_read')).toBe('container_space_read')
    expect(normalizeCliToolName('mcp_agentrouter-container_container_post_message')).toBe('container_post_message')
    expect(normalizeCliToolName('default_api:read_file')).toBe('read_file')
    expect(normalizeCliToolName('functions.send_message')).toBe('send_message')
    expect(normalizeCliToolName('mcp_stitch_get_screen')).toBe('get_screen')

    // Prefixed MCP tools resolve to rich kinds & verbs (NOT generic `analyze|专项分析`)
    const readAction = translateToolCallToCliAction(
      'mcp_agentrouter-container_container_space_read',
      { path: '需求清单.docx' },
    )
    expect(readAction).toMatchObject({ category: 'read', verb: '查阅文件', target: '需求清单.docx' })
    expect(resolveProcessEventKind('mcp_agentrouter-container_container_space_read')).toBe('read')
    expect(mapToolCallToShortActionVerb('mcp_agentrouter-container_container_space_read')).toBe('查阅文件中…')
    expect(resolveProcessEventKind('default_api:container_canvas_focus')).toBe('canvas_focus')
    expect(resolveRuntimePrimitive('default_api:swarm')).toBe('swarm')

    // Reply/checklist wrappers (`container_post_message`, `container_post_card`, `update_steps`) emit ZERO trace rows!
    const emitted: SwarmBoardRelayEvent[] = []
    let clock = 6_000_000
    const relay = new LiveTurnActivityRelay({
      projectId: 'prj_suppress_wrappers',
      turnId: 't_wrap',
      turnKey: 'tk_wrap',
      now: () => clock,
      client: {
        postTeamEvent: (_pid, evt) => {
          emitted.push(evt)
        },
      },
    })

    for (const [idx, toolName] of [
      'mcp_agentrouter-container_container_post_message',
      'container_post_message',
      'mcp_agentrouter-container_container_post_card',
      'default_api:update_steps',
    ].entries()) {
      relay.recordStreamActivity({
        kind: 'tool_start',
        toolName,
        toolCallId: `wrap_${idx}`,
        args: { body: '测试回复' },
        stepIndex: idx + 1,
        timestampMs: clock,
      })
      clock += 100
      relay.recordStreamActivity({
        kind: 'tool_done',
        toolName,
        toolCallId: `wrap_${idx}`,
        args: { body: '测试回复' },
        stepIndex: idx + 1,
        timestampMs: clock,
      })
    }

    // Real work actions (canvas_focus + space_read) MUST still be emitted cleanly!
    clock += 100
    relay.recordStreamActivity({
      kind: 'tool_done',
      toolName: 'mcp_agentrouter-container_container_space_read',
      toolCallId: 'real_read',
      args: { path: '招标补遗.pdf' },
      stepIndex: 10,
      timestampMs: clock,
    })
    clock += 100
    relay.recordStreamActivity({
      kind: 'tool_done',
      toolName: 'mcp_agentrouter-container_container_canvas_focus',
      toolCallId: 'real_focus',
      args: { view: 'doc', path: '招标补遗.pdf', page: 3 },
      stepIndex: 11,
      timestampMs: clock,
    })

    await relay.finish()

    const actions = emitted.filter((e): e is CliActionEvent => e.kind === 'cli_action')
    expect(actions).toHaveLength(2)
    expect(actions.map((a) => a.verb)).toEqual(['查阅文件', '已在左侧打开'])
    expect(JSON.stringify(emitted)).not.toContain('专项分析')
    expect(JSON.stringify(emitted)).not.toContain('整理回复')
    expect(JSON.stringify(emitted)).not.toContain('生成卡片')
  })
})

describe('XuZhang V5 Live Telemetry — Deliverable 3: Daemon TurnTraceCompactor & Folded turn_trace Wire Mode', () => {
  it('folds a 64-action Antigravity turn in the daemon to <= 6 rows with exact middle-elision and <= 1900B Zod-valid wire JSON', () => {
    const entries: TurnTraceSourceEntry[] = [
      { id: 'th_1', kind: 'thought', status: 'done', verb: '思考了', summary: '第一步：盘点全库文件', durationMs: 120_000 },
      { id: 'rd_1', kind: 'read', status: 'done', verb: '查阅了文件', target: '招标文件总册.pdf', summary: '招标文件总册.pdf' },
      { id: 'rd_2', kind: 'read', status: 'done', verb: '查阅了文件', target: '第1号补遗.pdf', summary: '第1号补遗.pdf' },
      { id: 'rd_3', kind: 'read', status: 'done', verb: '查阅了文件', target: '评分细则表.xlsx', summary: '评分细则表.xlsx' },
      { id: 'rd_4', kind: 'read', status: 'done', verb: '查阅了文件', target: '评分细则表.xlsx', summary: '评分细则表.xlsx' },
      { id: 'rd_5', kind: 'read', status: 'done', verb: '查阅了文件', target: '社保台账.xlsx', summary: '社保台账.xlsx' },
      { id: 'rd_6', kind: 'read', status: 'done', verb: '查阅了文件', target: '历史业绩汇总.docx', summary: '历史业绩汇总.docx' },
      { id: 'sp_1', kind: 'spawn', status: 'done', verb: '派出了专才', target: 'norm-auditor', summary: 'norm-auditor' },
      { id: 'sp_2', kind: 'spawn', status: 'done', verb: '派出了专才', target: 'tech-writer', summary: 'tech-writer' },
      { id: 'sp_3', kind: 'spawn', status: 'done', verb: '派出了专才', target: 'price-checker', summary: 'price-checker' },
      { id: 'th_2', kind: 'thought', status: 'done', verb: '思考了', summary: '核验驻场与到场时限', durationMs: 96_000 },
    ]
    for (let i = 0; i < 12; i += 1) {
      entries.push({ id: `m_r_${i}`, kind: 'read', status: 'done', verb: '查阅文件', target: `参考文稿_${(i % 4) + 1}.docx` })
    }
    for (let i = 0; i < 10; i += 1) {
      entries.push({ id: `m_w_${i}`, kind: 'write', status: 'done', verb: '修订文档', target: `第${(i % 3) + 1}章.docx` })
    }
    entries.push({ id: 'th_3', kind: 'thought', status: 'done', verb: '思考了', summary: '核对页码锚点', durationMs: 84_000 })
    for (let i = 0; i < 8; i += 1) {
      entries.push({ id: `m_t_${i}`, kind: 'tool', status: 'done', verb: '执行校验', target: '交叉校验内容一致性' })
    }
    for (let i = 0; i < 6; i += 1) {
      entries.push({ id: `m_m_${i}`, kind: 'message_subagent', status: 'done', verb: '已联络专才', target: `writer-${(i % 2) + 1}` })
    }
    for (let i = 0; i < 6; i += 1) {
      entries.push({ id: `m_wt_${i}`, kind: 'wait_subagent', status: 'done', verb: '已收到回执', target: `writer-${(i % 2) + 1}` })
    }
    entries.push({ id: 'th_4', kind: 'thought', status: 'done', verb: '思考了', summary: '全部偏离项已闭环，准备汇总回复', durationMs: 84_000 })
    for (let i = 0; i < 4; i += 1) {
      entries.push({ id: `t_w_${i}`, kind: 'write', status: 'done', verb: '修订文档', target: '技术方案总稿_v2.5.docx' })
    }
    for (let i = 0; i < 5; i += 1) {
      entries.push({ id: `t_t_${i}`, kind: 'tool', status: 'done', verb: '执行校验', target: i < 3 ? '导出交付校核' : '生成修订清单' })
    }
    expect(entries).toHaveLength(64)

    const compactor = new TurnTraceCompactor('wave_daemon_64')
    for (const e of entries) compactor.upsert(e)
    const payload = compactor.buildWirePayload()
    expect(payload.rows).toHaveLength(6)
    expect(payload.rows[0]).toMatchObject({
      kind: 'thought',
      verb: '思考了',
      durationMs: 384_000,
      summary: '全部偏离项已闭环，准备汇总回复',
    })
    expect(payload.rows[1]).toMatchObject({ kind: 'read', verb: '查阅了 6 份文件' })
    expect(payload.rows[1]!.summary).toContain('评分细则表.xlsx ×2')
    expect(payload.rows[2]).toMatchObject({ kind: 'spawn', verb: '派出了 3 位专才' })
    expect(payload.rows[3]).toMatchObject({
      kind: 'elided',
      elided: true,
      elidedCount: 42,
      summary: '… 省略中间 42 项操作（12 次查阅、10 次修订、12 次协作、8 项操作）…',
    })
    expect(payload.rows[4]).toMatchObject({ kind: 'write', verb: '修订了 4 份文件', summary: '技术方案总稿_v2.5.docx ×4' })
    expect(payload.rows[5]).toMatchObject({ kind: 'tool', verb: '执行了 5 项操作', summary: '导出交付校核 ×3, 生成修订清单 ×2' })

    const serialized = serializeTurnTracePayload(payload, 1900)
    expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThanOrEqual(1900)

    // Verify full wire mapping + Zod schema + L2 edge-filter JSON round-trip integrity!
    const wireEvt = mapTurnTraceToAgentEvent(payload, {
      projectId: 'prj_64_wire',
      turnId: 't_64',
      agentRole: 'coordinator',
      agentLabel: 'coordinator',
      lane: 'frontdesk',
      emitSeq: 1,
      final: true,
    })
    PostAgentEventInputSchema.parse(wireEvt)
    const budget = new TurnEdgeBudget(65_536)
    const filtered = filterOutboundTurnEvent(wireEvt, resolveCliStreamProfile({ tier: 'L2' }), budget)
    expect(filtered).not.toBeNull()
    expect(filtered!.payload.kind).toBe('team_activity')
    if (filtered!.payload.kind === 'team_activity') {
      expect(filtered!.payload.taskType).toBe('turn_trace')
      expect(filtered!.payload.dispatchId).toBe('trace_t_64')
      const reparsed = JSON.parse(filtered!.payload.summary) as { v: number; turnKey: string; rows: unknown[] }
      expect(reparsed.v).toBe(1)
      expect(reparsed.turnKey).toBe('wave_daemon_64')
      expect(reparsed.rows).toHaveLength(6)
    }

    // Verify compactTurnTraceRows preserves pinned running/failed/canvas_focus rows
    const mixedRows = compactTurnTraceRows([
      ...entries.slice(0, 18),
      { id: 'foc_pin', kind: 'canvas_focus', status: 'done', verb: '已在左侧打开', basename: '总稿.docx', summary: '已在左侧打开 《总稿.docx》' },
      ...entries.slice(18, 30),
      { id: 'run_pin', kind: 'thought', status: 'running', verb: '正在思考', summary: '最终核验中' },
    ])
    expect(mixedRows.some((r) => r.id === 'foc_pin' && r.kind === 'canvas_focus')).toBe(true)
    expect(mixedRows.some((r) => r.id === 'run_pin' && r.status === 'running')).toBe(true)
  })

  it('in traceEmitMode: folded compresses 60 raw actions from 120+ wire POSTs down to compact turn_trace snapshots only', async () => {
    const posted: PostAgentEventInput[] = []
    let clock = 7_000_000
    const relay = new LiveTurnActivityRelay({
      projectId: 'prj_folded_wire',
      turnId: 't_folded_60',
      turnKey: 'tk_folded_60',
      emitProtocolEvents: true,
      traceEmitMode: 'folded',
      traceThrottleMs: 1_500,
      now: () => clock,
      client: {
        postEvent: async (_pid, input) => {
          PostAgentEventInputSchema.parse(input)
          posted.push(input)
        },
      },
    })

    // Opening thought (5s)
    relay.recordStreamActivity({
      kind: 'thinking',
      thoughtDelta: '盘点全库 60 项材料并交叉校核条款',
      stepIndex: 1,
      timestampMs: clock,
    })
    clock += 5_000

    // Rapid burst of 60 mixed actions (reads, writes, tools, suppressed wrappers) within 4 seconds
    for (let i = 0; i < 60; i += 1) {
      clock += 60
      const toolName =
        i % 15 === 0
          ? 'mcp_agentrouter-container_container_post_message'
          : i % 10 === 0
            ? 'default_api:update_steps'
            : i < 20
              ? 'mcp_agentrouter-container_container_space_read'
              : i < 40
                ? 'mcp_agentrouter-container_container_space_patch'
                : 'run_command'
      const args =
        toolName.includes('space_read')
          ? { path: `资料_${(i % 5) + 1}.pdf` }
          : toolName.includes('space_patch')
            ? { path: `方案_第${(i % 3) + 1}章.docx` }
            : toolName === 'run_command'
              ? { CommandLine: 'python verify.py' }
              : { body: 'wrapper' }
      relay.recordStreamActivity({
        kind: 'tool_start',
        toolName,
        toolCallId: `act_${i}`,
        args,
        stepIndex: i + 2,
        timestampMs: clock,
      })
      clock += 40
      relay.recordStreamActivity({
        kind: 'tool_done',
        toolName,
        toolCallId: `act_${i}`,
        args,
        stepIndex: i + 2,
        timestampMs: clock,
      })
    }

    // Final canvas_focus before reply
    clock += 100
    relay.recordStreamActivity({
      kind: 'tool_done',
      toolName: 'mcp_agentrouter-container_container_canvas_focus',
      toolCallId: 'foc_final',
      args: { view: 'doc', path: '方案_第1章.docx', section: '§4.2', page: 12 },
      stepIndex: 70,
      timestampMs: clock,
    })

    await relay.finish()

    // ZERO raw `cli_thought` / `cli_action` / `process_event` POSTs — ONLY compact `turn_trace`!
    expect(posted.length).toBeGreaterThanOrEqual(2)
    expect(posted.length).toBeLessThanOrEqual(10)
    for (const evt of posted) {
      expect(evt.payload.kind).toBe('team_activity')
      if (evt.payload.kind === 'team_activity') {
        expect(evt.payload.taskType).toBe('turn_trace')
        expect(evt.payload.dispatchId).toBe('trace_t_folded_60')
        expect(Buffer.byteLength(evt.payload.summary, 'utf8')).toBeLessThanOrEqual(1900)
      }
    }

    const finalPayload = posted.at(-1)!.payload
    expect(finalPayload.kind).toBe('team_activity')
    if (finalPayload.kind === 'team_activity') {
      const parsed = JSON.parse(finalPayload.summary) as {
        v: number
        rows: Array<{ kind: string; verb: string; summary?: string; basename?: string }>
      }
      expect(parsed.v).toBe(1)
      expect(parsed.rows.length).toBeLessThanOrEqual(6)
      expect(parsed.rows.some((r) => r.kind === 'canvas_focus' && r.basename === '方案_第1章.docx')).toBe(true)
      expect(finalPayload.summary).not.toContain('整理回复')
      expect(finalPayload.summary).not.toContain('专项分析')
    }
  })
})
