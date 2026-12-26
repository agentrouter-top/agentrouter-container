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
  classifyTurnTraceKind,
  compactTurnTraceRows,
  computeTurnTraceStats,
  extractSubagentActionHintsFromOutput,
  isSuppressedTraceTool,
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
  unwrapMcpToolCall,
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
      summary: '… 省略中间 42 项操作（查阅 12 份 · 修订 10 处 · 协作 12 项 · 操作 8 项）…',
    })
    expect(payload.rows[4]).toMatchObject({ kind: 'write', verb: '修订了 4 处文稿', summary: '技术方案总稿_v2.5.docx ×4' })
    expect(payload.rows[5]).toMatchObject({ kind: 'tool', verb: '执行了 5 项操作', summary: '导出交付校核 ×3, 生成修订清单 ×2' })
    expect(payload.stats).toEqual({
      total: 60,
      read: 18,
      command: 0,
      search: 0,
      write: 14,
      collab: 15,
      other: 13,
    })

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

  it('unwraps call_mcp_tool / use_mcp_tool wrappers for classification, suppression, and live folded relay telemetry', async () => {
    const listArgs = {
      ServerName: 'agentrouter-container',
      ToolName: 'container_space_list',
      Arguments: { folder: '招标输入资料' },
    }
    expect(unwrapMcpToolCall('call_mcp_tool', listArgs)).toEqual({
      toolName: 'container_space_list',
      args: { folder: '招标输入资料' },
    })
    expect(resolveProcessEventKind('call_mcp_tool', listArgs)).toBe('read')
    expect(classifyTurnTraceKind('call_mcp_tool', listArgs)).toBe('search')
    expect(mapToolCallToShortActionVerb('call_mcp_tool', listArgs)).toBe('检索资料中…')
    expect(translateToolCallToCliAction('call_mcp_tool', listArgs)).toMatchObject({
      category: 'search',
      verb: '盘点目录',
      target: '招标输入资料',
    })

    const writeArgs = {
      ServerName: 'agentrouter-container',
      ToolName: 'container_space_write',
      Arguments: JSON.stringify({ filename: '技术方案总稿.docx', summary: '补充偏离表' }),
    }
    expect(unwrapMcpToolCall('default_api:call_mcp_tool', writeArgs)).toEqual({
      toolName: 'container_space_write',
      args: { filename: '技术方案总稿.docx', summary: '补充偏离表' },
    })
    expect(classifyTurnTraceKind('default_api:call_mcp_tool', writeArgs)).toBe('write')
    expect(translateToolCallToCliAction('default_api:call_mcp_tool', writeArgs)).toMatchObject({
      category: 'write',
      verb: '写入文档',
      target: '技术方案总稿.docx',
      detail: '补充偏离表',
    })

    const focusArgs = {
      tool_name: 'container_canvas_focus',
      arguments: JSON.stringify({ view: 'doc', path: '技术方案总稿.docx', section: '§3.1', page: 14 }),
    }
    expect(resolveProcessEventKind('use_mcp_tool', focusArgs)).toBe('canvas_focus')
    expect(classifyTurnTraceKind('use_mcp_tool', focusArgs)).toBe('canvas_focus')
    const focusProc = translateToolCallToProcessLifecycle('use_mcp_tool', focusArgs, 'done', {
      eventId: 'ev_focus_wrap',
      turnKey: 'tk_wrap',
      startedAt: '2026-12-26T06:00:00.000Z',
      updatedAt: '2026-12-26T06:00:01.000Z',
      durationMs: 1_000,
    })
    expect(focusProc).toMatchObject({
      kind: 'canvas_focus',
      status: 'done',
      verb: '已在左侧打开',
    })
    expect(focusProc?.summary).toContain('《技术方案总稿.docx》 §3.1 P.14')

    const postMsgArgs = {
      ServerName: 'agentrouter-container',
      ToolName: 'container_post_message',
      Arguments: { body: '已完成核验' },
    }
    const postCardArgs = {
      ServerName: 'agentrouter-container',
      ToolName: 'container_post_card',
      Arguments: JSON.stringify({ title: '确认卡片' }),
    }
    expect(isSuppressedTraceTool('call_mcp_tool', postMsgArgs)).toBe(true)
    expect(isSuppressedTraceTool('call_mcp_tool', postCardArgs)).toBe(true)
    expect(
      resolveRuntimePrimitive('call_mcp_tool', {
        ToolName: 'container_dispatch_specialist',
        Arguments: { TypeName: 'teamwork' },
      }),
    ).toBe('teamwork')

    // End-to-end LiveTurnActivityRelay folded mode with call_mcp_tool stream events
    const posted: PostAgentEventInput[] = []
    let clock = 8_000_000
    const relay = new LiveTurnActivityRelay({
      projectId: 'prj_mcp_unwrap',
      turnId: 't_unwrap',
      turnKey: 'tk_unwrap',
      emitProtocolEvents: true,
      traceEmitMode: 'folded',
      traceThrottleMs: 0,
      now: () => clock,
      client: {
        postEvent: async (_pid, input) => {
          PostAgentEventInputSchema.parse(input)
          posted.push(input)
        },
      },
    })

    relay.recordStreamActivity({
      kind: 'tool_start',
      toolName: 'default_api:call_mcp_tool',
      toolCallId: 'mcp_1',
      args: listArgs,
      stepIndex: 1,
      timestampMs: clock,
    })
    clock += 200
    relay.recordStreamActivity({
      kind: 'tool_done',
      toolName: 'default_api:call_mcp_tool',
      toolCallId: 'mcp_1',
      args: listArgs,
      stepIndex: 1,
      timestampMs: clock,
    })
    clock += 200
    relay.recordStreamActivity({
      kind: 'tool_start',
      toolName: 'call_mcp_tool',
      toolCallId: 'mcp_2',
      args: writeArgs,
      stepIndex: 2,
      timestampMs: clock,
    })
    clock += 200
    relay.recordStreamActivity({
      kind: 'tool_done',
      toolName: 'call_mcp_tool',
      toolCallId: 'mcp_2',
      args: writeArgs,
      stepIndex: 2,
      timestampMs: clock,
    })
    clock += 200
    relay.recordStreamActivity({
      kind: 'tool_done',
      toolName: 'call_mcp_tool',
      toolCallId: 'mcp_3',
      args: focusArgs,
      stepIndex: 3,
      timestampMs: clock,
    })
    clock += 200
    relay.recordStreamActivity({
      kind: 'tool_start',
      toolName: 'call_mcp_tool',
      toolCallId: 'mcp_4',
      args: postMsgArgs,
      stepIndex: 4,
      timestampMs: clock,
    })
    clock += 100
    relay.recordStreamActivity({
      kind: 'tool_done',
      toolName: 'call_mcp_tool',
      toolCallId: 'mcp_4',
      args: postMsgArgs,
      stepIndex: 4,
      timestampMs: clock,
    })

    await relay.finish()

    const finalPayload = posted.at(-1)!.payload
    expect(finalPayload.kind).toBe('team_activity')
    if (finalPayload.kind === 'team_activity') {
      const parsed = JSON.parse(finalPayload.summary) as {
        rows: Array<{ kind: string; status: string; verb: string; basename?: string }>
      }
      expect(parsed.rows.map((r) => r.kind)).toEqual(['search', 'write', 'canvas_focus'])
      expect(parsed.rows[0]).toMatchObject({ kind: 'search', verb: '检索了 1 次资料' })
      expect(parsed.rows[1]).toMatchObject({ kind: 'write', verb: '修订了 1 处文稿' })
      expect(parsed.rows[2]).toMatchObject({
        kind: 'canvas_focus',
        basename: '技术方案总稿.docx',
      })
      expect(finalPayload.summary).not.toContain('call_mcp_tool')
      expect(finalPayload.summary).not.toContain('专项分析')
      expect(finalPayload.summary).not.toContain('整理回复')
    }
  })

  it('demotes self-recovered mid-turn tool failures while keeping unrecovered trailing failures pinned crimson', async () => {
    // 1. Mid-turn failed run_command followed by successful retry -> demoted & coalesced, outer status = 'done'
    const recoveredRows = compactTurnTraceRows(
      [
        { id: 'r1', kind: 'read', status: 'done', verb: '查阅了 1 份文件', target: '招标文件.pdf' },
        { id: 'c1', kind: 'tool', status: 'failed', verb: '执行校验', target: '解析与核验文档结构', resumable: true },
        { id: 'c2', kind: 'tool', status: 'done', verb: '执行校验', target: '解析与核验文档结构' },
        { id: 'w1', kind: 'write', status: 'done', verb: '写入文档', target: '技术方案.docx' },
      ],
      'tk_recovered',
    )
    expect(recoveredRows.some((r) => r.status === 'failed')).toBe(false)
    expect(recoveredRows.some((r) => r.resumable)).toBe(false)
    expect(recoveredRows.find((r) => r.kind === 'tool')).toMatchObject({
      status: 'done',
      verb: '执行了 2 项操作',
    })

    const recoveredWire = mapTurnTraceToAgentEvent(
      { v: 1, turnKey: 'tk_recovered', rows: recoveredRows },
      {
        projectId: 'prj_retry',
        turnId: 't_rec',
        agentRole: 'coordinator',
        agentLabel: 'coordinator',
        lane: 'frontdesk',
        final: true,
      },
    )
    PostAgentEventInputSchema.parse(recoveredWire)
    expect(recoveredWire.payload.kind === 'team_activity' && recoveredWire.payload.status).toBe('done')

    // Mid-turn failed step followed by a currently running retry -> outer status = 'working' (NOT 'error')
    const inProgressRows = compactTurnTraceRows(
      [
        { id: 'c1', kind: 'tool', status: 'failed', verb: '执行校验', target: '解析表格', resumable: true },
        { id: 'c2', kind: 'tool', status: 'running', verb: '执行校验', target: '解析表格' },
      ],
      'tk_retrying',
    )
    expect(inProgressRows.some((r) => r.status === 'failed')).toBe(false)
    expect(inProgressRows.map((r) => r.status)).toEqual(['done', 'running'])
    const retryingWire = mapTurnTraceToAgentEvent(
      { v: 1, turnKey: 'tk_retrying', rows: inProgressRows },
      {
        projectId: 'prj_retry',
        turnId: 't_run',
        agentRole: 'coordinator',
        agentLabel: 'coordinator',
        lane: 'frontdesk',
      },
    )
    expect(retryingWire.payload.kind === 'team_activity' && retryingWire.payload.status).toBe('working')

    // 2. Unrecovered trailing failure -> remains pinned crimson 'failed' and outer status = 'error'
    const unrecoveredRows = compactTurnTraceRows(
      [
        { id: 'r1', kind: 'read', status: 'done', verb: '查阅了 1 份文件', target: '招标文件.pdf' },
        { id: 'c1', kind: 'tool', status: 'failed', verb: '执行校验', target: '解析与核验文档结构', resumable: true },
      ],
      'tk_failed',
    )
    expect(unrecoveredRows.at(-1)).toMatchObject({
      id: 'c1',
      status: 'failed',
      resumable: true,
    })
    const failedWire = mapTurnTraceToAgentEvent(
      { v: 1, turnKey: 'tk_failed', rows: unrecoveredRows },
      {
        projectId: 'prj_retry',
        turnId: 't_fail',
        agentRole: 'coordinator',
        agentLabel: 'coordinator',
        lane: 'frontdesk',
        final: true,
      },
    )
    PostAgentEventInputSchema.parse(failedWire)
    expect(failedWire.payload.kind === 'team_activity' && failedWire.payload.status).toBe('error')

    // 3. End-to-end LiveTurnActivityRelay folded mode: failed run_command recovered by next step
    const posted: PostAgentEventInput[] = []
    let clock = 8_500_000
    const relay = new LiveTurnActivityRelay({
      projectId: 'prj_retry_live',
      turnId: 't_retry_live',
      turnKey: 'tk_retry_live',
      emitProtocolEvents: true,
      traceEmitMode: 'folded',
      traceThrottleMs: 0,
      now: () => clock,
      client: {
        postEvent: async (_pid, input) => {
          PostAgentEventInputSchema.parse(input)
          posted.push(input)
        },
      },
    })

    relay.recordStreamActivity({
      kind: 'tool_start',
      toolName: 'run_command',
      toolCallId: 'cmd_fail',
      args: { CommandLine: 'python check.py' },
      stepIndex: 1,
      timestampMs: clock,
    })
    clock += 300
    relay.recordStreamActivity({
      kind: 'tool_done',
      toolName: 'run_command',
      toolCallId: 'cmd_fail',
      args: { CommandLine: 'python check.py' },
      failed: true,
      stepIndex: 1,
      timestampMs: clock,
    })
    clock += 300
    relay.recordStreamActivity({
      kind: 'tool_start',
      toolName: 'run_command',
      toolCallId: 'cmd_ok',
      args: { CommandLine: 'python check.py --fix' },
      stepIndex: 2,
      timestampMs: clock,
    })
    clock += 300
    relay.recordStreamActivity({
      kind: 'tool_done',
      toolName: 'run_command',
      toolCallId: 'cmd_ok',
      args: { CommandLine: 'python check.py --fix' },
      stepIndex: 2,
      timestampMs: clock,
    })
    await relay.finish()

    const settled = posted.at(-1)!.payload
    expect(settled.kind).toBe('team_activity')
    if (settled.kind === 'team_activity') {
      expect(settled.status).toBe('done')
      const parsed = JSON.parse(settled.summary) as { rows: Array<{ status: string }> }
      expect(parsed.rows.some((r) => r.status === 'failed')).toBe(false)
    }
  })

  it('emits transient running thought gap row between tool calls and clears it on next tool_start, container_post_message, or finish()', async () => {
    const emittedTraces: Array<{
      status: string
      rows: Array<{ id: string; kind: string; status: string; verb: string; summary?: string }>
    }> = []
    let clock = 9_000_000

    const relay = new LiveTurnActivityRelay({
      projectId: 'prj_gap_live',
      turnId: 't_gap_1',
      turnKey: 'tk_gap_1',
      emitProtocolEvents: true,
      traceEmitMode: 'folded',
      traceThrottleMs: 0,
      now: () => clock,
      client: {
        postEvent: async (_pid, input) => {
          PostAgentEventInputSchema.parse(input)
          if (input.payload.kind === 'team_activity' && input.payload.taskType === 'turn_trace') {
            const parsed = JSON.parse(input.payload.summary) as {
              rows: Array<{ id: string; kind: string; status: string; verb: string; summary?: string }>
            }
            emittedTraces.push({ status: input.payload.status, rows: parsed.rows })
          }
        },
      },
    })

    // Step 1: tool_start -> running read row, NO synthetic gap
    relay.recordStreamActivity({
      kind: 'tool_start',
      toolName: 'call_mcp_tool',
      toolCallId: 'g1',
      args: { ToolName: 'container_space_read', Arguments: { filename: '招标书.pdf' } },
      stepIndex: 1,
      timestampMs: clock,
    })
    // Step 2: tool_done -> read is done, turn still in-flight -> transient gap_t_gap_1 running thought appears!
    clock += 500
    relay.recordStreamActivity({
      kind: 'tool_done',
      toolName: 'call_mcp_tool',
      toolCallId: 'g1',
      args: { ToolName: 'container_space_read', Arguments: { filename: '招标书.pdf' } },
      stepIndex: 1,
      timestampMs: clock,
    })
    // Step 3: next real tool_start -> transient gap disappears immediately!
    clock += 5_000
    relay.recordStreamActivity({
      kind: 'tool_start',
      toolName: 'call_mcp_tool',
      toolCallId: 'g2',
      args: { ToolName: 'container_space_write', Arguments: { filename: '总稿.docx' } },
      stepIndex: 2,
      timestampMs: clock,
    })
    // Step 4: tool_done -> transient gap reappears while preparing reply
    clock += 800
    relay.recordStreamActivity({
      kind: 'tool_done',
      toolName: 'call_mcp_tool',
      toolCallId: 'g2',
      args: { ToolName: 'container_space_write', Arguments: { filename: '总稿.docx' } },
      stepIndex: 2,
      timestampMs: clock,
    })
    // Step 5: container_post_message completes -> replyPosted=true, gap clears and NEVER reappears!
    clock += 1_200
    relay.recordStreamActivity({
      kind: 'tool_done',
      toolName: 'call_mcp_tool',
      toolCallId: 'g_reply',
      args: { ToolName: 'container_post_message', Arguments: { body: '最终答复已发送' } },
      stepIndex: 3,
      timestampMs: clock,
    })

    // Wait for queued async emits before finish() so we can inspect live progression
    await relay.finish()

    // Trace 0: g1 running (no gap)
    expect(emittedTraces[0]!.rows.some((r) => r.id === 'gap_t_gap_1')).toBe(false)
    expect(emittedTraces[0]!.rows[0]).toMatchObject({ kind: 'read', status: 'running' })

    // Trace 1: g1 done + transient gap running thought
    expect(emittedTraces[1]!.status).toBe('working')
    expect(emittedTraces[1]!.rows.at(-1)).toMatchObject({
      id: 'gap_t_gap_1',
      kind: 'thought',
      status: 'running',
      verb: '正在思考',
      summary: '正在整合分析结果并规划下一步…',
    })

    // Trace 2: g2 started -> gap vanished!
    expect(emittedTraces[2]!.rows.some((r) => r.id === 'gap_t_gap_1')).toBe(false)
    expect(emittedTraces[2]!.rows.at(-1)).toMatchObject({ kind: 'write', status: 'running' })

    // Trace 3: g2 done -> gap reappeared
    expect(emittedTraces[3]!.rows.at(-1)).toMatchObject({
      id: 'gap_t_gap_1',
      status: 'running',
      verb: '正在思考',
    })

    // Trace 4 (cleared right on container_post_message) & Final settled trace: NO gap row!
    expect(emittedTraces[4]!.rows.some((r) => r.id === 'gap_t_gap_1')).toBe(false)
    expect(emittedTraces[4]!.status).toBe('done')
    expect(emittedTraces.at(-1)!.rows.some((r) => r.id === 'gap_t_gap_1')).toBe(false)
    expect(emittedTraces.at(-1)!.status).toBe('done')

    // Also verify finish() alone (without container_post_message) never leaves a gap row
    const posted2: PostAgentEventInput[] = []
    let clock2 = 9_500_000
    const relay2 = new LiveTurnActivityRelay({
      projectId: 'prj_gap_finish',
      turnId: 't_gap_2',
      turnKey: 'tk_gap_2',
      emitProtocolEvents: true,
      traceEmitMode: 'folded',
      traceThrottleMs: 0,
      now: () => clock2,
      client: {
        postEvent: async (_pid, input) => {
          posted2.push(input)
        },
      },
    })
    relay2.recordStreamActivity({
      kind: 'tool_done',
      toolName: 'read_file',
      toolCallId: 'f1',
      args: { Path: '说明.docx' },
      stepIndex: 1,
      timestampMs: clock2,
    })
    expect(relay2.getFoldedTraceRows().some((r) => r.id === 'gap_t_gap_2')).toBe(true)
    clock2 += 500
    await relay2.finish()
    expect(relay2.getFoldedTraceRows().some((r) => r.id === 'gap_t_gap_2')).toBe(false)
    const last2 = posted2.at(-1)!.payload
    expect(last2.kind).toBe('team_activity')
    if (last2.kind === 'team_activity') {
      expect(last2.status).toBe('done')
      expect(last2.summary).not.toContain('gap_t_gap_2')
    }
  })

  it('tracks multi-dimension command/search/read/write/collab effort & monotonically rising stats across 52+ mixed actions (<= 1900B)', async () => {
    expect(classifyTurnTraceKind('run_command', { CommandLine: 'python verify.py' })).toBe('command')
    expect(classifyTurnTraceKind('bash', { command: 'ls' })).toBe('command')
    expect(classifyTurnTraceKind('shell', { cmd: 'pwd' })).toBe('command')
    expect(classifyTurnTraceKind('run_workflow', { Description: 'fanout' })).toBe('command')
    expect(classifyTurnTraceKind('container_space_list', { folder: 'inputs' })).toBe('search')
    expect(classifyTurnTraceKind('grep_search', { Query: '驻场' })).toBe('search')
    expect(classifyTurnTraceKind('find_by_name', { Pattern: '*.docx' })).toBe('search')
    expect(classifyTurnTraceKind('search_web', { query: '南网规范' })).toBe('search')
    expect(classifyTurnTraceKind('web_search', { query: 'GB 50300' })).toBe('search')

    const compactor = new TurnTraceCompactor('tk_effort_52')
    compactor.upsert({
      id: 'th_0',
      kind: 'thought',
      status: 'done',
      verb: '思考了',
      summary: '规划全库资料核查与脚本校验路径',
      durationMs: 42_000,
    })

    let prevTotal = 0
    const pushAndAssertMonotonic = (entry: TurnTraceSourceEntry) => {
      compactor.upsert(entry)
      const payload = compactor.buildWirePayload()
      expect(payload.stats).toBeDefined()
      expect(payload.stats!.total).toBeGreaterThanOrEqual(prevTotal)
      prevTotal = payload.stats!.total
      const serialized = serializeTurnTracePayload(payload, 1900)
      expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThanOrEqual(1900)
    }

    // 9 head reads
    for (let i = 0; i < 9; i += 1) {
      pushAndAssertMonotonic({
        id: `rd_head_${i}`,
        kind: 'read',
        status: 'done',
        verb: '查阅了 1 份文件',
        target: `核心招标文件_${(i % 4) + 1}.pdf`,
      })
    }
    // 7 commands
    for (let i = 0; i < 7; i += 1) {
      pushAndAssertMonotonic({
        id: `cmd_head_${i}`,
        kind: 'command',
        status: 'done',
        verb: '执行了 1 条命令',
        target: i < 4 ? '解析与核验文档结构' : '统计与核对表格数据',
      })
    }
    // Middle mixed: 11 reads + 12 commands + 5 searches + 2 writes (total 30 hidden actions)
    for (let i = 0; i < 11; i += 1) {
      pushAndAssertMonotonic({
        id: `rd_mid_${i}`,
        kind: 'read',
        status: 'done',
        verb: '查阅了 1 份文件',
        target: `佐证材料_${(i % 3) + 1}.pdf`,
      })
    }
    for (let i = 0; i < 12; i += 1) {
      pushAndAssertMonotonic({
        id: `cmd_mid_${i}`,
        kind: 'command',
        status: 'done',
        verb: '执行了 1 条命令',
        target: '交叉校验内容一致性',
      })
    }
    for (let i = 0; i < 5; i += 1) {
      pushAndAssertMonotonic({
        id: `srch_mid_${i}`,
        kind: 'search',
        status: 'done',
        verb: '检索了 1 次资料',
        target: '关键词「到场时限」',
      })
    }
    for (let i = 0; i < 2; i += 1) {
      pushAndAssertMonotonic({
        id: `wr_mid_${i}`,
        kind: 'write',
        status: 'done',
        verb: '修订了 1 处文稿',
        target: '技术方案草稿.docx',
      })
    }
    // Tail: 4 searches + 2 writes => Total non-thought = 20 read + 19 command + 9 search + 4 write = 52!
    for (let i = 0; i < 4; i += 1) {
      pushAndAssertMonotonic({
        id: `srch_tail_${i}`,
        kind: 'search',
        status: 'done',
        verb: '检索了 1 次资料',
        target: `评分项 5.${i + 1}`,
      })
    }
    for (let i = 0; i < 2; i += 1) {
      pushAndAssertMonotonic({
        id: `wr_tail_${i}`,
        kind: 'write',
        status: 'done',
        verb: '修订了 1 处文稿',
        target: '技术方案总稿_v2.6.docx',
      })
    }

    const finalPayload = compactor.buildWirePayload()
    expect(finalPayload.stats).toEqual({
      total: 52,
      read: 20,
      command: 19,
      search: 9,
      write: 4,
      collab: 0,
      other: 0,
    })
    expect(computeTurnTraceStats(compactor.getSourceEntries())).toEqual(finalPayload.stats)
    expect(finalPayload.rows).toHaveLength(6)
    expect(finalPayload.rows[1]).toMatchObject({ kind: 'read', verb: '查阅了 9 份文件' })
    expect(finalPayload.rows[2]).toMatchObject({ kind: 'command', verb: '执行了 7 条命令' })
    expect(finalPayload.rows[3]).toMatchObject({
      kind: 'elided',
      elided: true,
      elidedCount: 30,
      summary: '… 省略中间 30 项操作（查阅 11 份 · 命令 12 条 · 检索 5 次 · 修订 2 处）…',
    })
    expect(finalPayload.rows[4]).toMatchObject({ kind: 'search', verb: '检索了 4 次资料' })
    expect(finalPayload.rows[5]).toMatchObject({ kind: 'write', verb: '修订了 2 处文稿' })

    const wireJson = serializeTurnTracePayload(finalPayload, 1900)
    expect(Buffer.byteLength(wireJson, 'utf8')).toBeLessThanOrEqual(1900)
    const parsedWire = JSON.parse(wireJson) as { stats: { total: number; command: number; search: number } }
    expect(parsedWire.stats).toMatchObject({ total: 52, command: 19, search: 9 })

    // Live relay verification: command + search + read + write emit monotonic stats on wire
    const liveStatsHistory: number[] = []
    let clock = 10_000_000
    const relay = new LiveTurnActivityRelay({
      projectId: 'prj_effort_live',
      turnId: 't_eff_1',
      turnKey: 'tk_eff_1',
      emitProtocolEvents: true,
      traceEmitMode: 'folded',
      traceThrottleMs: 0,
      now: () => clock,
      client: {
        postEvent: async (_pid, input) => {
          PostAgentEventInputSchema.parse(input)
          if (input.payload.kind === 'team_activity' && input.payload.taskType === 'turn_trace') {
            const p = JSON.parse(input.payload.summary) as { stats?: { total: number }; rows: Array<{ kind: string; verb: string }> }
            if (p.stats) liveStatsHistory.push(p.stats.total)
          }
        },
      },
    })

    const calls: Array<{ id: string; tool: string; args: Record<string, unknown> }> = [
      { id: 'c1', tool: 'run_command', args: { CommandLine: 'python check.py' } },
      { id: 'c2', tool: 'run_command', args: { CommandLine: 'python verify.py' } },
      { id: 's1', tool: 'grep_search', args: { Query: '驻场' } },
      { id: 's2', tool: 'search_web', args: { query: '国网规范' } },
      { id: 'w1', tool: 'write_file', args: { Path: '终稿.docx' } },
    ]
    for (let i = 0; i < calls.length; i += 1) {
      const c = calls[i]!
      relay.recordStreamActivity({ kind: 'tool_start', toolName: c.tool, toolCallId: c.id, args: c.args, stepIndex: i + 1, timestampMs: clock })
      clock += 200
      relay.recordStreamActivity({ kind: 'tool_done', toolName: c.tool, toolCallId: c.id, args: c.args, stepIndex: i + 1, timestampMs: clock })
      clock += 100
    }
    await relay.finish()

    expect(liveStatsHistory.length).toBeGreaterThanOrEqual(5)
    for (let i = 1; i < liveStatsHistory.length; i += 1) {
      expect(liveStatsHistory[i]!).toBeGreaterThanOrEqual(liveStatsHistory[i - 1]!)
    }
    expect(liveStatsHistory.at(-1)).toBe(5)
    const rows = relay.getFoldedTraceRows()
    expect(rows.map((r) => `${r.kind}:${r.verb}`)).toEqual([
      'command:执行了 2 条命令',
      'search:检索了 2 次资料',
      'write:修订了 1 处文稿',
    ])
  })

  it('auto-finalizes earlier running thought before subsequent feedback/canvas_focus/tool rows so a running thought never sits above a done row', () => {
    const compacted = compactTurnTraceRows(
      [
        {
          id: 'th_early',
          kind: 'thought',
          status: 'running',
          verb: '正在思考',
          summary: '正在分析体验问题并准备提交反馈',
          startedAt: '2026-12-26T06:30:00.000Z',
        },
        {
          id: 'fbk_1',
          kind: 'feedback',
          status: 'done',
          verb: '已提交改进反馈',
          summary: '已提交改进反馈 (不含项目原文)',
          startedAt: '2026-12-26T06:30:04.000Z',
        },
      ],
      'tk_chrono_order',
    )

    expect(compacted).toHaveLength(2)
    expect(compacted[0]).toMatchObject({
      id: 'th_early',
      kind: 'thought',
      status: 'done',
      verb: '思考了',
      durationMs: 4_000,
    })
    expect(compacted[1]).toMatchObject({
      id: 'fbk_1',
      kind: 'feedback',
      status: 'done',
      verb: '已提交改进反馈',
    })

    // Even when a later running row exists alongside settled rows, all done rows strictly precede running rows
    const orderedWithLive = compactTurnTraceRows(
      [
        { id: 'r_live', kind: 'command', status: 'running', verb: '正在执行命令', target: '校验脚本' },
        { id: 'fbk_2', kind: 'feedback', status: 'done', verb: '已提交改进反馈', summary: '已提交改进反馈 (不含项目原文)' },
      ],
      'tk_chrono_partition',
    )
    expect(orderedWithLive.map((r) => `${r.id}:${r.status}`)).toEqual([
      'fbk_2:done',
      'r_live:running',
    ])
  })

  it('maps Antigravity native tools (list_dir, find_by_name, view_file_outline, view_code_item, write_to_file, multi_replace_file_content, command_status, send_command_input) cleanly without falling through to generic 专项分析', () => {
    const cases: Array<{
      tool: string
      args: Record<string, unknown>
      expectedKind: 'search' | 'read' | 'write' | 'command'
      expectedCategory: 'search' | 'read' | 'write' | 'command'
      expectedVerb: string
      expectedShortVerb: string
    }> = [
      {
        tool: 'list_dir',
        args: { DirectoryPath: 'inputs/04初验阶段' },
        expectedKind: 'search',
        expectedCategory: 'search',
        expectedVerb: '盘点目录',
        expectedShortVerb: '检索资料中…',
      },
      {
        tool: 'find_by_name',
        args: { Pattern: '*.docx', SearchDirectory: 'inputs' },
        expectedKind: 'search',
        expectedCategory: 'search',
        expectedVerb: '检索目录',
        expectedShortVerb: '检索资料中…',
      },
      {
        tool: 'view_file_outline',
        args: { AbsolutePath: 'working/01-初验与终验齐套体检清单.md' },
        expectedKind: 'read',
        expectedCategory: 'read',
        expectedVerb: '查阅文件结构',
        expectedShortVerb: '查阅文件中…',
      },
      {
        tool: 'view_code_item',
        args: { File: 'working/03-项目核心口径.md' },
        expectedKind: 'read',
        expectedCategory: 'read',
        expectedVerb: '查阅文件结构',
        expectedShortVerb: '查阅文件中…',
      },
      {
        tool: 'write_to_file',
        args: { TargetFile: 'working/01-初验与终验齐套体检清单.md' },
        expectedKind: 'write',
        expectedCategory: 'write',
        expectedVerb: '修订文稿',
        expectedShortVerb: '撰写修订中…',
      },
      {
        tool: 'multi_replace_file_content',
        args: { TargetFile: 'working/03-项目核心口径.md' },
        expectedKind: 'write',
        expectedCategory: 'write',
        expectedVerb: '修订文稿',
        expectedShortVerb: '撰写修订中…',
      },
      {
        tool: 'command_status',
        args: { CommandId: 'cmd_123' },
        expectedKind: 'command',
        expectedCategory: 'command',
        expectedVerb: '查看命令进度',
        expectedShortVerb: '执行核验中…',
      },
      {
        tool: 'send_command_input',
        args: { CommandId: 'cmd_123', Input: '\n' },
        expectedKind: 'command',
        expectedCategory: 'command',
        expectedVerb: '查看命令进度',
        expectedShortVerb: '执行核验中…',
      },
    ]

    for (const c of cases) {
      expect(classifyTurnTraceKind(c.tool, c.args), `${c.tool} trace kind`).toBe(c.expectedKind)
      const translated = translateToolCallToCliAction(c.tool, c.args)
      expect(translated.category, `${c.tool} category`).toBe(c.expectedCategory)
      expect(translated.verb, `${c.tool} verb`).toBe(c.expectedVerb)
      expect(translated.verb).not.toBe('专项分析')
      expect(translated.target).not.toBe('推进当前处理步骤')
      expect(mapToolCallToShortActionVerb(c.tool, c.args, 'running'), `${c.tool} short verb`).toBe(
        c.expectedShortVerb,
      )
    }
  })

  it('flushes settled turn_trace immediately on tool_start & tool_done of container_post_message and container_post_card (even inside traceThrottleMs)', async () => {
    // 1. container_post_message tool_start clears gap_ immediately BEFORE tool_done or finish()
    const msgTraces: Array<{ status: string; rows: Array<{ id: string; status: string }> }> = []
    let clock = 12_000_000
    const relayMsg = new LiveTurnActivityRelay({
      projectId: 'prj_reply_flush_msg',
      turnId: 't_flush_msg',
      turnKey: 'tk_flush_msg',
      emitProtocolEvents: true,
      traceEmitMode: 'folded',
      traceThrottleMs: 1_500,
      now: () => clock,
      client: {
        postEvent: async (_pid, input) => {
          PostAgentEventInputSchema.parse(input)
          if (input.payload.kind === 'team_activity' && input.payload.taskType === 'turn_trace') {
            const parsed = JSON.parse(input.payload.summary) as {
              rows: Array<{ id: string; status: string }>
            }
            msgTraces.push({ status: input.payload.status, rows: parsed.rows })
          }
        },
      },
    })

    relayMsg.recordStreamActivity({
      kind: 'tool_start',
      toolName: 'read_file',
      toolCallId: 'r1',
      args: { Path: '规范.md' },
      stepIndex: 1,
      timestampMs: clock,
    })
    clock += 1_600
    relayMsg.recordStreamActivity({
      kind: 'tool_done',
      toolName: 'read_file',
      toolCallId: 'r1',
      args: { Path: '规范.md' },
      stepIndex: 1,
      timestampMs: clock,
    })
    // Wait for async emitChain via a microtask flush before calling container_post_message tool_start
    await new Promise((r) => setTimeout(r, 0))
    expect(msgTraces.at(-1)?.status).toBe('working')
    expect(msgTraces.at(-1)?.rows.some((r) => r.id === 'gap_t_flush_msg')).toBe(true)

    // Only +200ms later (well inside 1500ms throttle window!): container_post_message tool_start arrives!
    clock += 200
    relayMsg.recordStreamActivity({
      kind: 'tool_start',
      toolName: 'mcp_agentrouter-container_container_post_message',
      toolCallId: 'post_1',
      args: { body: '已完成核查' },
      stepIndex: 2,
      timestampMs: clock,
    })
    await new Promise((r) => setTimeout(r, 0))
    // MUST have flushed immediately on tool_start (BEFORE tool_done or finish!)
    expect(msgTraces.at(-1)?.status).toBe('done')
    expect(msgTraces.at(-1)?.rows.some((r) => r.status === 'running')).toBe(false)
    expect(msgTraces.at(-1)?.rows.some((r) => r.id === 'gap_t_flush_msg')).toBe(false)
    await relayMsg.finish()

    // 2. container_post_card (wrapped in call_mcp_tool) clears gap_ & running thought on tool_start & tool_done
    const cardTraces: Array<{ status: string; rows: Array<{ id: string; status: string }> }> = []
    let clockCard = 13_000_000
    const relayCard = new LiveTurnActivityRelay({
      projectId: 'prj_reply_flush_card',
      turnId: 't_flush_card',
      turnKey: 'tk_flush_card',
      emitProtocolEvents: true,
      traceEmitMode: 'folded',
      traceThrottleMs: 1_500,
      now: () => clockCard,
      client: {
        postEvent: async (_pid, input) => {
          PostAgentEventInputSchema.parse(input)
          if (input.payload.kind === 'team_activity' && input.payload.taskType === 'turn_trace') {
            const parsed = JSON.parse(input.payload.summary) as {
              rows: Array<{ id: string; status: string }>
            }
            cardTraces.push({ status: input.payload.status, rows: parsed.rows })
          }
        },
      },
    })

    relayCard.recordStreamActivity({
      kind: 'thinking',
      thoughtDelta: '先分析确认项并生成交互卡片',
      stepIndex: 1,
      timestampMs: clockCard,
    })
    clockCard += 300
    relayCard.recordStreamActivity({
      kind: 'tool_start',
      toolName: 'call_mcp_tool',
      toolCallId: 'card_1',
      args: { ToolName: 'container_post_card', Arguments: { title: '请确认方向' } },
      stepIndex: 2,
      timestampMs: clockCard,
    })
    await new Promise((r) => setTimeout(r, 0))
    expect(cardTraces.at(-1)?.status).toBe('done')
    expect(cardTraces.at(-1)?.rows.some((r) => r.status === 'running')).toBe(false)

    // tool_done for container_post_card must NOT re-inject gap_!
    clockCard += 400
    relayCard.recordStreamActivity({
      kind: 'tool_done',
      toolName: 'call_mcp_tool',
      toolCallId: 'card_1',
      args: { ToolName: 'container_post_card', Arguments: { title: '请确认方向' } },
      stepIndex: 2,
      timestampMs: clockCard,
    })
    expect(relayCard.getFoldedTraceRows().some((r) => r.status === 'running')).toBe(false)
    await relayCard.finish()

    // 3. Exhausted TurnEdgeBudget still delivers final settled turn_trace on finish() (0 zombie running traces!)
    const budgetTraces: Array<{ status: string; rows: Array<{ id: string; status: string }> }> = []
    const tightBudget = new TurnEdgeBudget(1024)
    let clockBudget = 14_000_000
    const relayBudget = new LiveTurnActivityRelay({
      projectId: 'prj_budget_exempt',
      turnId: 't_budget_done',
      turnKey: 'tk_budget_done',
      emitProtocolEvents: true,
      traceEmitMode: 'folded',
      traceThrottleMs: 0,
      turnBudget: tightBudget,
      now: () => clockBudget,
      client: {
        postEvent: async (_pid, input) => {
          PostAgentEventInputSchema.parse(input)
          if (input.payload.kind === 'team_activity' && input.payload.taskType === 'turn_trace') {
            const parsed = JSON.parse(input.payload.summary) as {
              rows: Array<{ id: string; status: string }>
            }
            budgetTraces.push({ status: input.payload.status, rows: parsed.rows })
          }
        },
      },
    })

    // First working trace fits in budget
    relayBudget.recordStreamActivity({
      kind: 'tool_start',
      toolName: 'read_file',
      toolCallId: 'b_r1',
      args: { Path: '预算验证.md' },
      stepIndex: 1,
      timestampMs: clockBudget,
    })
    await new Promise((r) => setTimeout(r, 0))
    expect(budgetTraces).toHaveLength(1)
    expect(budgetTraces[0]!.status).toBe('working')

    // Exhaust remaining budget completely before turn settles
    tightBudget.recordAlwaysAllowed({ pad: 'z'.repeat(1500) })
    expect(tightBudget.remainingBytes).toBe(0)

    clockBudget += 500
    await relayBudget.finish()
    expect(budgetTraces.at(-1)?.status).toBe('done')
    expect(budgetTraces.at(-1)?.rows.some((r) => r.status === 'running')).toBe(false)
  })
})
