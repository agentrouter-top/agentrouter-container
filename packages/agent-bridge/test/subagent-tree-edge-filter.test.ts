import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  BID_DELIVERY_RECIPE_V1,
  SUPPLY_OPS_RECIPE_V1,
  resolveCliStreamProfile,
  type PostAgentEventInput,
} from '@agentrouter-top/container-protocol'
import { AgentBridgeClient } from '../src/client.ts'
import {
  TurnEdgeBudget,
  buildFilteredSubagentTreeEvent,
  filterOutboundTurnEvent,
  filterStudioStatusUpdate,
  sanitizeEdgeText,
  utf8JsonBytes,
  type SubagentTreeSnapshot,
} from '../src/edge-filter.ts'
import { HeartbeatManager } from '../src/heartbeat.ts'
import { InMemoryContainerServer } from '../src/mock-server.ts'
import {
  buildAgyTreeUsageIdempotencyKey,
  collectAgySubagentTreeUsage,
  collectBaselineTreeCursors,
  extractAgyTranscriptSteps,
  extractCreatedSubagentPayload,
  getAgyTranscriptPath,
  unwrapTranscriptArg,
} from '../src/subagent-tree.ts'
import { createBridgeTools } from '../src/tools.ts'
import { StreamJsonTurnAccumulator } from '../src/watch.ts'

describe('edge-filter: cliStreamProfile L0-L3 sanitization, byte budget & payload comparison', () => {
  it('sanitizeEdgeText strips forbidden jargon, OS/internal paths, <think> blocks, secrets, and raw tool outputs', () => {
    const raw = [
      '<think>internal reasoning about C:\\Users\\admin\\secret and AR_BRIDGE_TOKEN=ar_brg_leak_999</think>',
      '<thought>another hidden thought</thought>',
      '已更新沙箱与本单文件（应用项目/中控台/应用存储资源/可选执行沙箱/执行沙箱）',
      '路径: C:\\Users\\maybe\\AppData\\Local\\test.md /Users/alice/work/a.md /home/ubuntu/b.md /tmp/c.txt',
      '链接: [查看草稿](file:///D:/AgentTeam/working/specialists/drafter/draft.md)',
      '<<<TOOL_RESULT>>>{"raw_dump":"huge_unfiltered_tool_payload"}<<<END_TOOL_RESULT>>>',
      'Bearer sk-secret1234567890',
      '已完成第2章内容核对。',
    ].join('\n')

    const clean = sanitizeEdgeText(raw, { secrets: ['my_custom_secret_token'] })
    expect(clean).not.toMatch(/<think|<thought|沙箱|本单文件|应用项目|中控台|应用存储资源/)
    expect(clean).not.toMatch(/C:\\Users|\/Users\/|\/home\/|\/tmp\/|file:\/\/\//)
    expect(clean).not.toContain('working/specialists/')
    expect(clean).not.toContain('TOOL_RESULT')
    expect(clean).not.toContain('ar_brg_leak_999')
    expect(clean).not.toContain('sk-secret1234567890')
    expect(clean).toContain('查看草稿')
    expect(clean).toContain('已完成第2章内容核对。')
  })

  it('measures real L0 < L1 < L2 < L3 outbound byte sizes and enforces tier filtering & progressive subagent_tree pruning', () => {
    const rawTreeSnapshot: SubagentTreeSnapshot = {
      rootConversationId: 'conv_root_1',
      totalNodes: 4,
      truncated: false,
      summary: '已完成协作：C:\\Users\\maybe\\沙箱 内 4 个节点执行完毕',
      nodes: [
        {
          conversationId: 'conv_root_1',
          parentConversationId: null,
          role: 'Project Orchestrator',
          typeName: 'orchestrator',
          model: 'Gemini Neon (High)',
          depth: 0,
          status: 'done',
          stepCount: 4,
          inputTokens: 1200,
          cacheReadTokens: 4000,
          outputTokens: 350,
          toolNames: ['invoke_subagent', 'container_space_read'],
          toolSummaries: ['invoke_subagent: Analyst (working/specialists/analyst/out.md)'],
          thinkingSummary: '<think>hidden</think> Orchestrated /Users/dev/project plan in 中控台',
        },
        {
          conversationId: 'conv_child_1',
          parentConversationId: 'conv_root_1',
          role: 'Analysis Specialist',
          typeName: 'self',
          model: 'Gemini Neon (High)',
          depth: 1,
          status: 'done',
          stepCount: 3,
          inputTokens: 2000,
          cacheReadTokens: 6000,
          outputTokens: 500,
          toolNames: ['container_space_read', 'run_command'],
          toolSummaries: ['read C:\\Users\\dev\\file.md', 'analyze requirements'],
          thinkingSummary: 'Checked compliance matrix & cost items carefully',
        },
        {
          conversationId: 'conv_child_2',
          parentConversationId: 'conv_root_1',
          role: 'Drafting Specialist',
          typeName: 'self',
          model: 'Gemini Neon (High)',
          depth: 1,
          status: 'done',
          stepCount: 5,
          inputTokens: 3000,
          cacheReadTokens: 8000,
          outputTokens: 900,
          toolNames: ['container_space_write'],
          toolSummaries: ['wrote section 3 draft'],
          thinkingSummary: 'Drafted executive overview and technical architecture',
        },
        {
          conversationId: 'conv_leaf_1',
          parentConversationId: 'conv_child_2',
          role: 'QA Verifier',
          typeName: 'self',
          model: 'Gemini Helium (Low)',
          depth: 2,
          status: 'done',
          stepCount: 2,
          inputTokens: 800,
          cacheReadTokens: 1000,
          outputTokens: 200,
          toolNames: ['read_file'],
          toolSummaries: ['verified zero leaks in /tmp/check'],
          thinkingSummary: 'All QA checks passed with zero defects',
        },
      ],
    }

    const intermediateEvents: PostAgentEventInput[] = [
      {
        payload: {
          kind: 'coordinator_receipt',
          stage: 'dispatching',
          summary: '正在沙箱中分派任务',
          specialistCount: 3,
          meta: { internalPath: '/Users/dev/secret' },
        },
      },
      {
        payload: {
          kind: 'team_activity',
          agentRole: 'analyst',
          agentLabel: 'Analysis Specialist',
          status: 'working',
          summary: '正在分析本单文件 C:\\Users\\dev\\rfp.md',
        },
      },
      {
        payload: {
          kind: 'canvas_activity',
          agentRole: 'drafter',
          agentLabel: 'Drafting Specialist',
          action: 'editing',
          filename: '方案.md',
          summary: '编辑 working/specialists/drafter/draft.md',
        },
      },
    ]

    const studioStatus = {
      state: 'running' as const,
      taskType: 'draft',
      summary: '正在执行多专才协作（沙箱路径 /tmp/work）',
      startedAt: '2026-12-24T12:00:00.000Z',
      specialists: [
        {
          role: 'analyst',
          label: 'Analysis Specialist',
          state: 'working' as const,
          summary: '分析中',
        },
        {
          role: 'drafter',
          label: 'Drafting Specialist',
          state: 'done' as const,
          summary: '完成草稿',
        },
      ],
    }

    const finalReply: PostAgentEventInput = {
      payload: {
        kind: 'text',
        body: '已完成技术方案初稿，请查阅右侧画布中的最新内容。',
        format: 'markdown',
        attachments: [],
      },
    }

    const measuredByTier: Record<'L0' | 'L1' | 'L2' | 'L3', number> = {
      L0: 0,
      L1: 0,
      L2: 0,
      L3: 0,
    }

    for (const tier of ['L0', 'L1', 'L2', 'L3'] as const) {
      const profile = resolveCliStreamProfile({ tier })
      const budget = new TurnEdgeBudget(profile.maxPayloadBytesPerTurn)
      const outboundPayloads: unknown[] = []

      for (const evt of intermediateEvents) {
        const filtered = filterOutboundTurnEvent(evt, profile, budget)
        if (filtered) outboundPayloads.push(filtered)
      }

      const filteredStatus = filterStudioStatusUpdate(studioStatus, profile, budget)
      if (filteredStatus) outboundPayloads.push(filteredStatus)

      const filteredTree = buildFilteredSubagentTreeEvent(rawTreeSnapshot, profile, budget)
      if (filteredTree) outboundPayloads.push(filteredTree)

      // Substantive final reply is NEVER dropped even if intermediate budget is tight
      const filteredReply = filterOutboundTurnEvent(finalReply, profile, budget)
      expect(filteredReply).not.toBeNull()
      outboundPayloads.push(filteredReply)

      const totalBytes = outboundPayloads.reduce<number>((sum, p) => sum + utf8JsonBytes(p), 0)
      measuredByTier[tier] = totalBytes

      const serialized = JSON.stringify(outboundPayloads)
      expect(serialized).not.toMatch(/沙箱|本单文件|应用项目|中控台|C:\\Users|\/Users\/|\/tmp\/|<think>/)

      if (tier === 'L0') {
        // L0: 0 intermediate events, minimal studioStatus (no specialists, null summary), no subagent_tree
        expect(outboundPayloads).toHaveLength(2) // minimal studioStatus + final text
        expect(filteredStatus).toEqual({
          state: 'running',
          taskType: 'draft',
          summary: null,
          startedAt: '2026-12-24T12:00:00.000Z',
        })
        expect(filteredTree).toBeNull()
      } else if (tier === 'L1') {
        expect(filteredTree).toBeNull()
        expect(serialized).not.toContain('invoke_subagent')
        expect(serialized).not.toContain('Orchestrated')
      } else if (tier === 'L2') {
        expect(filteredTree).not.toBeNull()
        expect(filteredTree!.nodes[0]!.toolNames).toEqual(['invoke_subagent', 'container_space_read'])
        expect(filteredTree!.nodes[0]!.toolSummaries).toBeDefined()
        expect(filteredTree!.nodes[0]!.thinkingSummary).toBeUndefined()
      } else if (tier === 'L3') {
        expect(filteredTree).not.toBeNull()
        expect(filteredTree!.nodes[0]!.thinkingSummary).toBeDefined()
        expect(filteredTree!.nodes[0]!.thinkingSummary).not.toContain('<think>')
      }
    }

    expect(measuredByTier.L0).toBeLessThan(measuredByTier.L1)
    expect(measuredByTier.L1).toBeLessThan(measuredByTier.L2)
    expect(measuredByTier.L2).toBeLessThan(measuredByTier.L3)

    // Progressive pruning under tight TurnEdgeBudget on L3
    const l3TightProfile = resolveCliStreamProfile({ tier: 'L3', maxPayloadBytesPerTurn: 1024 })
    const tightBudget = new TurnEdgeBudget(l3TightProfile.maxPayloadBytesPerTurn)
    // Consume 320 bytes first so remaining ~700 bytes forces progressive pruning into step 4 (node truncation)
    expect(tightBudget.tryConsume({ pad: 'p'.repeat(300) })).toBe(true)
    const prunedTree = buildFilteredSubagentTreeEvent(rawTreeSnapshot, l3TightProfile, tightBudget)
    expect(prunedTree).not.toBeNull()
    expect(utf8JsonBytes(prunedTree)).toBeLessThanOrEqual(tightBudget.maxBytes)
    expect(prunedTree!.truncated).toBe(true)
    expect(prunedTree!.nodes.length).toBeLessThan(rawTreeSnapshot.nodes.length)
    expect(prunedTree!.nodes[0]!.conversationId).toBe('conv_root_1')

    // Substantive text STILL passes even when remainingBytes === 0!
    const exhaustedBudget = new TurnEdgeBudget(1024)
    exhaustedBudget.tryConsume({ filler: 'x'.repeat(980) })
    const droppedIntermediate = filterOutboundTurnEvent(
      intermediateEvents[1]!,
      resolveCliStreamProfile({ tier: 'L1' }),
      exhaustedBudget,
    )
    expect(droppedIntermediate).toBeNull()
    expect(exhaustedBudget.bytesSaved).toBeGreaterThan(0)

    const allowedFinal = filterOutboundTurnEvent(
      finalReply,
      resolveCliStreamProfile({ tier: 'L1' }),
      exhaustedBudget,
    )
    expect(allowedFinal).not.toBeNull()

    // Settled turn_trace closure (`status: 'done' | 'error'`) MUST bypass TurnEdgeBudget so
    // heavy turns can NEVER drop final closure and persist a zombie `running` trace in Postgres!
    const workingTraceEvt: PostAgentEventInput = {
      payload: {
        kind: 'team_activity',
        taskType: 'turn_trace',
        agentRole: 'coordinator',
        agentLabel: 'coordinator',
        status: 'working',
        dispatchId: 'trace_heavy_1',
        summary: JSON.stringify({
          v: 1,
          turnKey: 'tk_heavy_1',
          rows: [{ id: 'gap_1', kind: 'thought', status: 'running', verb: '正在思考' }],
        }),
      },
    }
    const doneTraceEvt: PostAgentEventInput = {
      payload: {
        kind: 'team_activity',
        taskType: 'turn_trace',
        agentRole: 'coordinator',
        agentLabel: 'coordinator',
        status: 'done',
        dispatchId: 'trace_heavy_1',
        summary: JSON.stringify({
          v: 1,
          turnKey: 'tk_heavy_1',
          rows: [{ id: 'r1', kind: 'read', status: 'done', verb: '查阅了 1 份文件' }],
        }),
      },
    }
    const errorTraceEvt: PostAgentEventInput = {
      payload: {
        kind: 'team_activity',
        taskType: 'turn_trace',
        agentRole: 'coordinator',
        agentLabel: 'coordinator',
        status: 'error',
        dispatchId: 'trace_heavy_1',
        summary: JSON.stringify({
          v: 1,
          turnKey: 'tk_heavy_1',
          rows: [{ id: 'c1', kind: 'command', status: 'failed', verb: '命令执行异常' }],
        }),
      },
    }
    expect(
      filterOutboundTurnEvent(workingTraceEvt, resolveCliStreamProfile({ tier: 'L2' }), exhaustedBudget),
    ).toBeNull()
    expect(
      filterOutboundTurnEvent(doneTraceEvt, resolveCliStreamProfile({ tier: 'L2' }), exhaustedBudget),
    ).not.toBeNull()
    expect(
      filterOutboundTurnEvent(errorTraceEvt, resolveCliStreamProfile({ tier: 'L2' }), exhaustedBudget),
    ).not.toBeNull()
    // On L0, turn_trace remains suppressed (since L0 never emits working traces in the first place)
    expect(
      filterOutboundTurnEvent(doneTraceEvt, resolveCliStreamProfile({ tier: 'L0' }), exhaustedBudget),
    ).toBeNull()
  })
})

describe('subagent-tree: recursive transcript discovery, cycle/bounds, EBUSY retry, RUNNING clamp & billing', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn()
    }
  })

  it('validates conversationId path traversal, unwraps JSON-encoded args, and extracts GENERIC JSON+prose payloads', () => {
    expect(() => getAgyTranscriptPath('../etc/passwd')).toThrow()
    expect(() => getAgyTranscriptPath('a/b')).toThrow()
    expect(() => getAgyTranscriptPath('a\\b')).toThrow()
    expect(() => getAgyTranscriptPath('..')).toThrow()
    expect(() => getAgyTranscriptPath('')).toThrow()

    expect(unwrapTranscriptArg('"Project Orchestrator"')).toBe('Project Orchestrator')
    expect(unwrapTranscriptArg('plain-role')).toBe('plain-role')
    expect(unwrapTranscriptArg('   ')).toBeUndefined()
    expect(unwrapTranscriptArg(123)).toBeUndefined()

    const genericOutput =
      'Created the following subagent:\n{"conversationId":"sub-conv-1","role":"Reviewer","nested":{"ok":"brace } inside string"}}\nYou can now send messages to this subagent via send_message.'
    expect(extractCreatedSubagentPayload(genericOutput)).toEqual({
      conversationId: 'sub-conv-1',
      role: 'Reviewer',
    })

    // Regex fallback when trailing JSON is slightly malformed
    const fallbackOutput =
      'Created the following subagent:\n{"conversationId":"sub-conv-regex","role":"Worker", broken_trailing'
    expect(extractCreatedSubagentPayload(fallbackOutput)).toEqual({
      conversationId: 'sub-conv-regex',
      role: 'Worker',
    })

    // Unrelated text without marker returns null
    expect(extractCreatedSubagentPayload('{"conversationId":"not-a-subagent"}')).toBeNull()
  })

  it('discovers 3-level nested subagent trees, protects against FIFO drift, handles multi-turn rediscovery, cycles, and diamonds', async () => {
    const tmpAppDir = await mkdtemp(path.join(os.tmpdir(), 'ar-subtree-3lvl-'))
    cleanups.push(() => rm(tmpAppDir, { recursive: true, force: true }))
    const env = { AGY_APP_DATA_DIR: tmpAppDir }

    const writeTranscript = async (convId: string, rows: unknown[]) => {
      const p = getAgyTranscriptPath(convId, env)
      await mkdir(path.dirname(p), { recursive: true })
      await writeFile(p, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8')
    }

    // Root -> Orchestrator (with unrelated GENERIC steps between invoke_subagent calls -> FIFO drift guard!)
    // Orchestrator -> Worker A + Worker B (and Worker A links back to Root -> cycle A->B->A, and Worker A & B both spawn Shared Leaf -> diamond!)
    await writeTranscript('conv-root', [
      {
        step_index: 0,
        type: 'USER_INPUT',
        status: 'DONE',
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'Gemini Neon (High)',
        input_tokens: 1000,
        cache_read_tokens: 2000,
        output_tokens: 200,
        tool_calls: [
          { name: 'write_file', args: { Path: '/tmp/scratch.txt' } },
          {
            name: 'invoke_subagent',
            args: {
              Role: '"Project Orchestrator"',
              TypeName: '"self"',
              Model: '"Gemini Neon (High)"',
            },
          },
        ],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        status: 'DONE',
        text: 'File written successfully',
      },
      {
        step_index: 3,
        type: 'GENERIC',
        status: 'ERROR',
        text: 'run_command failed with exit code 1',
      },
      {
        step_index: 4,
        type: 'GENERIC',
        status: 'DONE',
        text: 'Created the following subagent:\n{"conversationId":"conv-orch"}\nProse after JSON.',
      },
    ])

    await writeTranscript('conv-orch', [
      {
        step_index: 0,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'Gemini Neon (High)',
        input_tokens: 1500,
        cache_read_tokens: 3000,
        output_tokens: 300,
        tool_calls: [
          {
            id: 'tc_w1',
            name: 'invoke_subagent',
            args: { Role: '"Worker A"', TypeName: '"self"', Model: '"Gemini Helium (Low)"' },
          },
          {
            id: 'tc_w2',
            name: 'invoke_subagent',
            args: { Role: '"Worker B"', TypeName: '"self"', Model: '"Gemini Helium (Low)"' },
          },
        ],
      },
      {
        step_index: 1,
        type: 'GENERIC',
        tool_call_id: 'tc_w2',
        status: 'DONE',
        text: 'Created the following subagent:\n{"conversationId":"conv-worker-b"}\nReady.',
      },
      {
        step_index: 2,
        type: 'GENERIC',
        tool_call_id: 'tc_w1',
        status: 'DONE',
        text: 'Created the following subagent:\n{"conversationId":"conv-worker-a"}\nReady.',
      },
    ])

    await writeTranscript('conv-worker-a', [
      {
        step_index: 0,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'Gemini Helium (Low)',
        input_tokens: 500,
        cache_read_tokens: 1000,
        output_tokens: 100,
        tool_calls: [
          { name: 'invoke_subagent', args: { Role: '"Cycle Back"', TypeName: '"self"' } },
          { name: 'invoke_subagent', args: { Role: '"Leaf Shared"', TypeName: '"self"' } },
        ],
      },
      {
        step_index: 1,
        type: 'GENERIC',
        status: 'DONE',
        text: 'Created the following subagent:\n{"conversationId":"conv-root"}\nCycle back to root.',
      },
      {
        step_index: 2,
        type: 'GENERIC',
        status: 'DONE',
        text: 'Created the following subagent:\n{"conversationId":"conv-leaf"}\nShared leaf.',
      },
    ])

    await writeTranscript('conv-worker-b', [
      {
        step_index: 0,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'Gemini Helium (Low)',
        input_tokens: 600,
        cache_read_tokens: 0,
        output_tokens: 150,
        tool_calls: [
          { name: 'invoke_subagent', args: { Role: '"Leaf Shared"', TypeName: '"self"' } },
        ],
      },
      {
        step_index: 1,
        type: 'GENERIC',
        status: 'DONE',
        text: 'Created the following subagent:\n{"conversationId":"conv-leaf"}\nDiamond duplicate.',
      },
    ])

    await writeTranscript('conv-leaf', [
      {
        step_index: 0,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'Gemini Helium (Low)',
        input_tokens: 400,
        cache_read_tokens: 500,
        output_tokens: 80,
      },
    ])

    // Turn 1 collection
    const res1 = await collectAgySubagentTreeUsage({
      projectId: 'prj_tree_1',
      rootConversationId: 'conv-root',
      cursors: {},
      env,
      retryDelaysMs: [0],
    })

    expect(res1.foundRootFile).toBe(true)
    expect(res1.treeSnapshot.truncated).toBe(false)
    // 5 unique nodes (root, orch, worker-a, worker-b, leaf) — cycle & diamond did NOT duplicate!
    expect(res1.treeSnapshot.totalNodes).toBe(5)
    expect(res1.subagentRunsCount).toBe(4)
    expect(res1.totals).toEqual({
      inputTokens: 1000 + 1500 + 500 + 600 + 400,
      cacheReadTokens: 2000 + 3000 + 1000 + 0 + 500,
      outputTokens: 200 + 300 + 100 + 150 + 80,
      totalSteps: 5,
    })

    // Verify unwrapped roles & tool_call_id out-of-order pairing!
    const orchNode = res1.treeSnapshot.nodes.find((n) => n.conversationId === 'conv-orch')
    expect(orchNode?.role).toBe('Project Orchestrator')
    expect(orchNode?.depth).toBe(1)
    const workerANode = res1.treeSnapshot.nodes.find((n) => n.conversationId === 'conv-worker-a')
    expect(workerANode?.role).toBe('Worker A')
    const workerBNode = res1.treeSnapshot.nodes.find((n) => n.conversationId === 'conv-worker-b')
    expect(workerBNode?.role).toBe('Worker B')
    const leafNode = res1.treeSnapshot.nodes.find((n) => n.conversationId === 'conv-leaf')
    expect(leafNode?.depth).toBe(3)

    // Verify byModel breakdown
    expect(res1.byModel['Gemini Neon (High)']?.inputTokens).toBe(2500)
    expect(res1.byModel['Gemini Helium (Low)']?.inputTokens).toBe(1500)

    // Turn 2: root cursor is already 4, no new root steps, but conv-leaf emits step 1 ->
    // full-graph 0..N discovery MUST still rediscover conv-leaf and bill ONLY conv-leaf step 1!
    await writeTranscript('conv-leaf', [
      {
        step_index: 0,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'Gemini Helium (Low)',
        input_tokens: 400,
        cache_read_tokens: 500,
        output_tokens: 80,
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'Gemini Helium (Low)',
        input_tokens: 250,
        cache_read_tokens: 0,
        output_tokens: 50,
      },
    ])

    const res2 = await collectAgySubagentTreeUsage({
      projectId: 'prj_tree_1',
      rootConversationId: 'conv-root',
      cursors: res1.nextCursors,
      env,
      retryDelaysMs: [0],
    })
    expect(res2.conversationSteps).toHaveLength(1)
    expect(res2.conversationSteps[0]!.conversationId).toBe('conv-leaf')
    expect(res2.totals).toEqual({
      inputTokens: 250,
      cacheReadTokens: 0,
      outputTokens: 50,
      totalSteps: 1,
    })

    // Bounds check: maxDepth = 1 truncates depth 2 & 3 nodes cleanly
    const bounded = await collectAgySubagentTreeUsage({
      projectId: 'prj_tree_1',
      rootConversationId: 'conv-root',
      cursors: {},
      env,
      maxDepth: 1,
      retryDelaysMs: [0],
    })
    expect(bounded.treeSnapshot.truncated).toBe(true)
    expect(bounded.treeSnapshot.totalNodes).toBe(2)

    // Baseline tree cursors prevents retroactive billing on pre-existing tree
    const baseline = await collectBaselineTreeCursors({
      rootConversationId: 'conv-root',
      existingCursors: {},
      env,
      retryDelaysMs: [0],
    })
    expect(baseline['conv-root']).toBe(4)
    expect(baseline['conv-orch']).toBe(2)
    expect(baseline['conv-leaf']).toBe(1)
  })

  it('clamps RUNNING steps (even with non-zero partial tokens) and all subsequent steps until DONE, and retries delayed transcript writes', async () => {
    const tmpAppDir = await mkdtemp(path.join(os.tmpdir(), 'ar-subtree-running-'))
    cleanups.push(() => rm(tmpAppDir, { recursive: true, force: true }))
    const env = { AGY_APP_DATA_DIR: tmpAppDir }
    const convId = 'conv-running-guard'
    const tPath = getAgyTranscriptPath(convId, env)
    await mkdir(path.dirname(tPath), { recursive: true })

    // Delayed write simulates Windows lock/flush delay across retryDelaysMs
    setTimeout(() => {
      const rows = [
        { step_index: 0, status: 'DONE', input_tokens: 100, output_tokens: 20 },
        { step_index: 1, status: 'RUNNING', input_tokens: 9999, output_tokens: 888 },
        { step_index: 2, status: 'DONE', input_tokens: 500, output_tokens: 50 },
        // Omitted status at step 3 would normally be treated as completed, but step 1 RUNNING clamps >= 1!
        { step_index: 3, input_tokens: 600, output_tokens: 60 },
      ]
      void writeFile(tPath, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8')
    }, 45)

    const pass1 = await extractAgyTranscriptSteps(convId, -1, {
      env,
      retryDelaysMs: [0, 60, 120],
    })
    expect(pass1.foundFile).toBe(true)
    expect(pass1.maxStepIndex).toBe(0)
    expect(pass1.steps.map((s) => s.stepIndex)).toEqual([0])

    // Once step 1 completes with DONE, steps 1, 2, 3 (omitted status = completed) are ALL billed cleanly!
    const rowsDone = [
      { step_index: 0, status: 'DONE', input_tokens: 100, output_tokens: 20 },
      { step_index: 1, status: 'DONE', input_tokens: 1200, output_tokens: 120 },
      { step_index: 2, status: 'DONE', input_tokens: 500, output_tokens: 50 },
      { step_index: 3, input_tokens: 600, output_tokens: 60 },
    ]
    await writeFile(tPath, `${rowsDone.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8')

    const pass2 = await extractAgyTranscriptSteps(convId, pass1.maxStepIndex, {
      env,
      retryDelaysMs: [0],
    })
    expect(pass2.maxStepIndex).toBe(3)
    expect(pass2.steps.map((s) => s.stepIndex)).toEqual([1, 2, 3])
    expect(pass2.steps[0]!.inputTokens).toBe(1200)
  })

  it('builds deterministic agy-tree idempotencyKey and deduplicates full-tree usage in InMemoryContainerServer', async () => {
    const server = new InMemoryContainerServer({
      bridgeToken: 'ar_brg_tree_bill_tok',
      container: {
        ...BID_DELIVERY_RECIPE_V1,
        pricingPolicy: {
          ...BID_DELIVERY_RECIPE_V1.pricingPolicy!,
          usageQuota: {
            enabled: true,
            includedTokensPerProject: 100_000,
            warnAtPercent: 80,
            overageMode: 'warn_only',
            cacheReadWeightBps: 1000,
            outputWeightBps: 10_000,
            overageUnitTokens: 10_000,
            overageCreditsPerUnit: 0,
            waiveFlatRevisionFeeInOverage: true,
          },
        },
      },
    })
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_tree_bill', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Tree Billing Project' }),
    })
    const { project } = (await createRes.json()) as { project: { id: string } }

    const client = new AgentBridgeClient({
      baseUrl,
      token: 'ar_brg_tree_bill_tok',
      agentId: 'tree-agent',
    })

    const convSteps = [
      {
        conversationId: 'conv-root',
        role: 'coordinator',
        isSubagent: false,
        steps: [{ stepIndex: 0, inputTokens: 1000, cacheReadTokens: 2000, outputTokens: 200 }],
      },
      {
        conversationId: 'conv-sub-1',
        parentConversationId: 'conv-root',
        role: 'worker',
        isSubagent: true,
        steps: [{ stepIndex: 0, inputTokens: 3000, cacheReadTokens: 5000, outputTokens: 500 }],
      },
    ]
    const treeKey = buildAgyTreeUsageIdempotencyKey(project.id, 'conv-root', convSteps)!
    expect(treeKey).toMatch(/^agy-tree:/)

    const singleRootKey = buildAgyTreeUsageIdempotencyKey(project.id, 'conv-root', [convSteps[0]!])
    expect(singleRootKey).toBe(`agy:${project.id}:conv-root:0-0`)

    const r1 = await client.reportUsage(project.id, {
      idempotencyKey: treeKey,
      runner: 'agy',
      conversationId: 'conv-root',
      conversationSteps: convSteps,
      subagentRunsCount: 1,
      turnCount: 1,
    })
    expect(r1.deduplicated).toBe(false)
    expect(r1.appliedSteps).toBe(2)
    // billable = (1000+3000) + (2000+5000)*0.1 + (200+500) = 4000 + 700 + 700 = 5400
    expect(r1.deltaBillableTokens).toBe(5400)
    expect(r1.usageSummary.subagentRunsCount).toBe(1)

    // Replay with different idempotencyKey but overlapping watermarks -> 0 double-billed tokens!
    const r2 = await client.reportUsage(project.id, {
      idempotencyKey: `${treeKey}_retry`,
      runner: 'agy',
      conversationId: 'conv-root',
      conversationSteps: convSteps,
      subagentRunsCount: 1,
      turnCount: 1,
    })
    expect(r2.appliedSteps).toBe(0)
    expect(r2.deltaBillableTokens).toBe(0)
    expect(r2.usageSummary.billableTokens).toBe(5400)

    // Verify client traffic stats tracked both JSON request & response bytes
    const stats = client.getTrafficStats()
    expect(stats.bytesOut).toBeGreaterThan(0)
    expect(stats.bytesIn).toBeGreaterThan(0)
    expect(stats.byProject[project.id]!.bytesOut).toBeGreaterThan(0)
    expect(stats.byProject[project.id]!.bytesIn).toBeGreaterThan(0)
  })

  it('never freezes billing on permanent GENERIC:RUNNING steps, attributes model-less CHECKPOINT + CANCELED/ERROR steps, and discovers native /swarm members.json workers', async () => {
    const tmpAppDir = await mkdtemp(path.join(os.tmpdir(), 'ar-subtree-generic-run-'))
    cleanups.push(() => rm(tmpAppDir, { recursive: true, force: true }))
    const env = { AGY_APP_DATA_DIR: tmpAppDir }

    const rootId = 'conv-14fed76c-unit'
    const swarmWorkerId = 'conv-swarm-worker-1'
    const rootPath = getAgyTranscriptPath(rootId, env)
    const swarmWorkerPath = getAgyTranscriptPath(swarmWorkerId, env)
    const swarmMembersPath = path.join(
      tmpAppDir,
      'brain',
      rootId,
      '.system_generated',
      'swarm',
      'members.json',
    )
    await mkdir(path.dirname(rootPath), { recursive: true })
    await mkdir(path.dirname(swarmWorkerPath), { recursive: true })
    await mkdir(path.dirname(swarmMembersPath), { recursive: true })

    await writeFile(
      rootPath,
      [
        { step_index: 0, type: 'USER_INPUT', status: 'DONE' },
        { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-high', input_tokens: 1000, cache_read_tokens: 5000, output_tokens: 200 },
        // Permanent backgrounded command (0 tokens) — MUST NOT freeze billing!
        { step_index: 2, type: 'GENERIC', status: 'RUNNING', content: 'Command backgrounded' },
        { step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-high', input_tokens: 2000, cache_read_tokens: 6000, output_tokens: 300 },
        // Compaction checkpoint omits `model` — MUST inherit primaryModel!
        { step_index: 4, type: 'CHECKPOINT', status: 'DONE', input_tokens: 3000, cache_read_tokens: 50000, output_tokens: 800 },
        // Aborted/errored LLM calls with real tokens — MUST still be billed!
        { step_index: 5, type: 'PLANNER_RESPONSE', status: 'CANCELED', model: 'gemini-4-neon-high', input_tokens: 400, cache_read_tokens: 1000, output_tokens: 50 },
        { step_index: 6, type: 'PLANNER_RESPONSE', status: 'ERROR', model: 'gemini-4-neon-high', input_tokens: 500, cache_read_tokens: 2000, output_tokens: 60 },
      ]
        .map((r) => JSON.stringify(r))
        .join('\n') + '\n',
      'utf8',
    )

    await writeFile(
      swarmMembersPath,
      JSON.stringify({
        title: 'Test Swarm',
        members: {
          researcher: {
            conversation_id: swarmWorkerId,
            role: 'researcher',
            applied_model: 'gemini-4-neon-xhigh',
          },
        },
      }),
      'utf8',
    )

    await writeFile(
      swarmWorkerPath,
      `${JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-xhigh', input_tokens: 700, cache_read_tokens: 3000, output_tokens: 120 })}\n`,
      'utf8',
    )

    const res = await collectAgySubagentTreeUsage({
      projectId: 'prj_generic_run',
      rootConversationId: rootId,
      cursors: { [rootId]: 1 },
      env,
      retryDelaysMs: [0],
    })

    expect(res.hasRunningBillableStep).toBe(false)
    expect(res.nextCursors[rootId]).toBe(6)
    expect(res.nextCursors[swarmWorkerId]).toBe(0)
    expect(res.subagentRunsCount).toBe(1)

    const rootConv = res.conversationSteps.find((c) => c.conversationId === rootId)
    expect(rootConv?.steps.map((s) => s.stepIndex)).toEqual([3, 4, 5, 6])
    // CHECKPOINT at step 4 inherited `gemini-4-neon-high`
    expect(rootConv?.steps.find((s) => s.stepIndex === 4)?.model).toBe('gemini-4-neon-high')
    expect(res.byModel['unknown']).toBeUndefined()
    expect(res.byModel['gemini-4-neon-high']?.stepCount).toBe(4)
    expect(res.byModel['gemini-4-neon-xhigh']?.stepCount).toBe(1)

    expect(res.totals).toEqual({
      inputTokens: 2000 + 3000 + 400 + 500 + 700,
      cacheReadTokens: 6000 + 50000 + 1000 + 2000 + 3000,
      outputTokens: 300 + 800 + 50 + 60 + 120,
      totalSteps: 5,
    })

    // In-flight PLANNER_RESPONSE:RUNNING (even with 0 tokens so far) MUST still clamp!
    await writeFile(
      rootPath,
      [
        { step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-high', input_tokens: 100, output_tokens: 10 },
        { step_index: 1, type: 'GENERIC', status: 'RUNNING' },
        { step_index: 2, type: 'PLANNER_RESPONSE', status: 'RUNNING', model: 'gemini-4-neon-high', input_tokens: 0, output_tokens: 0 },
        { step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-high', input_tokens: 200, output_tokens: 20 },
      ]
        .map((r) => JSON.stringify(r))
        .join('\n') + '\n',
      'utf8',
    )
    const clamped = await collectAgySubagentTreeUsage({
      projectId: 'prj_generic_run',
      rootConversationId: rootId,
      cursors: {},
      env,
      retryDelaysMs: [0],
    })
    expect(clamped.hasRunningBillableStep).toBe(true)
    // Step 1 is GENERIC:RUNNING and Step 2 is PLANNER_RESPONSE:RUNNING, so watermark stops at Step 0 (last DONE step)
    expect(clamped.nextCursors[rootId]).toBe(0)
    expect(clamped.conversationSteps.find((c) => c.conversationId === rootId)?.steps.map((s) => s.stepIndex)).toEqual([0])
  })
})

describe('StreamJsonTurnAccumulator & tools.ts MCP edge filtering', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    delete process.env.AR_CLI_STREAM_PROFILE_JSON
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn()
    }
  })

  it('captures Frame 1 conversation_id immediately, survives >2MB of step_update deltas, and falls back to single-line JSON', () => {
    const capturedIds: string[] = []
    const acc = new StreamJsonTurnAccumulator({
      onConversationId: (id) => capturedIds.push(id),
    })

    // Frame 1 (init)
    acc.feed(`${JSON.stringify({ event: 'init', conversation_id: 'conv_frame1_uuid' })}\n`)
    expect(capturedIds).toEqual(['conv_frame1_uuid'])

    // > 2.5 MB of intermediate step_update deltas split across chunks
    const deltaChunk = 'A'.repeat(25_000)
    for (let i = 0; i < 105; i += 1) {
      const line = `${JSON.stringify({
        event: 'step_update',
        step_update: {
          conversation_id: 'conv_frame1_uuid',
          step_index: 1,
          state: 'ACTIVE',
          text_delta: deltaChunk,
        },
      })}\n`
      acc.feed(line.slice(0, 40))
      acc.feed(line.slice(40))
    }

    // Final result frame MUST survive intact!
    acc.feed(
      `${JSON.stringify({
        event: 'result',
        result: {
          conversation_id: 'conv_frame1_uuid',
          status: 'SUCCESS',
          response: 'Final authoritative answer',
          num_turns: 1,
          usage: { input_tokens: 1200, cache_read_tokens: 3000, output_tokens: 250 },
        },
      })}\n`,
    )

    const finalized = acc.finalize()
    expect(finalized.sawResultFrame).toBe(true)
    expect(finalized.conversationId).toBe('conv_frame1_uuid')
    expect(finalized.responseText).toBe('Final authoritative answer')
    expect(finalized.usage).toEqual({
      inputTokens: 1200,
      cacheReadTokens: 3000,
      outputTokens: 250,
    })

    // Non-stream single-line JSON fallback (e.g., claude --output-format json)
    const legacyAcc = new StreamJsonTurnAccumulator()
    legacyAcc.feed('{"session_id":"sess_claude_99","status":"ok","response":"Done"}\n')
    const legacyFinal = legacyAcc.finalize()
    expect(legacyFinal.sawResultFrame).toBe(false)
    expect(legacyFinal.conversationId).toBe('sess_claude_99')
    expect(legacyFinal.status).toBe('ok')
  })

  it('enforces cliStreamProfile edge sanitization and TurnEdgeBudget inside MCP tools (AR_CLI_STREAM_PROFILE_JSON & getAgentProfile fallback)', async () => {
    const server = new InMemoryContainerServer({
      bridgeToken: 'ar_brg_tools_edge_tok',
      container: SUPPLY_OPS_RECIPE_V1,
    })
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_tools_edge', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Tools Edge Filter' }),
    })
    const { project } = (await createRes.json()) as { project: { id: string } }

    const client = new AgentBridgeClient({
      baseUrl,
      token: 'ar_brg_tools_edge_tok',
      agentId: 'tools-edge-agent',
    })
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-tools-edge-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))

    // Case 1: AR_CLI_STREAM_PROFILE_JSON = L0 -> suppresses milestone & team_event, sanitizes text & deliverables
    process.env.AR_CLI_STREAM_PROFILE_JSON = JSON.stringify({ tier: 'L0' })
    const toolsL0 = createBridgeTools({
      client,
      heartbeats: new HeartbeatManager(client),
      workDir,
    })
    const postMsg = toolsL0.find((t) => t.name === 'container_post_message')!
    const postTeam = toolsL0.find((t) => t.name === 'container_post_team_event')!
    const postCard = toolsL0.find((t) => t.name === 'container_post_card')!
    const pubDeliv = toolsL0.find((t) => t.name === 'container_publish_deliverables')!

    const droppedMilestone = (await postMsg.execute({
      projectId: project.id,
      kind: 'milestone',
      stageId: 'draft',
      label: '起草中',
      status: 'in_progress',
    })) as { filtered?: boolean; tier?: string }
    expect(droppedMilestone.filtered).toBe(true)
    expect(droppedMilestone.tier).toBe('L0')

    const droppedTeam = (await postTeam.execute({
      projectId: project.id,
      payload: {
        kind: 'team_activity',
        agentRole: 'analyst',
        status: 'working',
        summary: 'Working in 沙箱 C:\\Users\\dev\\a.md',
      },
    })) as { filtered?: boolean }
    expect(droppedTeam.filtered).toBe(true)

    const postedText = (await postMsg.execute({
      projectId: project.id,
      kind: 'text',
      body: '<think>secret</think>已完成沙箱核查（C:\\Users\\admin\\x.md），结论如下。',
    })) as { event: { payload: { kind: string; body: string } } }
    expect(postedText.event.payload.body).not.toMatch(/<think>|沙箱|C:\\Users/)
    expect(postedText.event.payload.body).toContain('已完成核查')

    await postCard.execute({
      projectId: project.id,
      card: {
        type: 'analysis_report',
        title: '沙箱分析结论',
        summary: '路径 /Users/dev/out.md 核对完毕',
        severity: 'info',
        metrics: [],
        sections: [{ id: 'sec_1', heading: '沙箱检查', body: '已核对 C:\\Users\\dev\\a.md 细节' }],
        risks: [],
      },
    })

    const localDeliverable = path.join(workDir, 'report.md')
    await writeFile(localDeliverable, '# Report\nOK\n', 'utf8')
    const pubRes = (await pubDeliv.execute({
      projectId: project.id,
      version: 'v1.0',
      title: '沙箱交付物',
      summary: '已完成本单文件整理（/tmp/report.md）',
      files: [{ localPath: localDeliverable, description: 'C:\\Users\\dev\\report.md 说明' }],
    })) as { event: { payload: { card: { title: string; summary: string } } } }
    expect(pubRes.event.payload.card.title).not.toContain('沙箱')
    expect(pubRes.event.payload.card.summary).not.toContain('本单文件')
    expect(pubRes.event.payload.card.summary).not.toContain('/tmp/')

    // Case 2: No env JSON -> lazy getAgentProfile() resolves SUPPLY_OPS_RECIPE_V1 (L2) and enforces budget
    delete process.env.AR_CLI_STREAM_PROFILE_JSON
    const toolsL2 = createBridgeTools({
      client,
      heartbeats: new HeartbeatManager(client),
      workDir,
    })
    const postTeamL2 = toolsL2.find((t) => t.name === 'container_post_team_event')!
    const allowedTeam = (await postTeamL2.execute({
      projectId: project.id,
      payload: {
        kind: 'team_activity',
        agentRole: 'analyst',
        status: 'done',
        summary: '沙箱检查完成 /Users/dev/report.md',
      },
    })) as { event: { payload: { summary: string } } }
    expect(allowedTeam.event.payload.summary).not.toContain('沙箱')
    expect(allowedTeam.event.payload.summary).not.toContain('/Users/')
    expect(allowedTeam.event.payload.summary).toContain('检查完成')
  })

  it('Gate 2 regressions: nested <think>, space/extension paths, pure-forbidden fallback, UTF-16 surrogate truncation, team_activity metadata, space_write/patch summary, traversal child IDs & GENERIC error FIFO drift', async () => {
    // #4 Nested <think> / <thought> stripping
    expect(
      sanitizeEdgeText('Visible <think>outer <think>inner</think> LEAK </think> end'),
    ).toBe('Visible end')
    expect(
      sanitizeEdgeText('Start <thought>a <thought>b</thought> LEAK </thought> done'),
    ).toBe('Start done')

    // #6 Windows & POSIX paths with extensions and spaces
    expect(sanitizeEdgeText('C:\\Users\\foo\\bar.txt')).toBe('[路径已隐藏]')
    expect(
      sanitizeEdgeText('File at C:\\Users\\John Doe\\My Documents\\secret.docx should be redacted'),
    ).toBe('File at [路径已隐藏] should be redacted')
    expect(sanitizeEdgeText('/Users/alice/My Docs/plan.md is ready')).toBe('[路径已隐藏] is ready')

    // #7 UTF-16 codepoint-safe maxChars truncation (no lone high surrogate \uD83D)
    const truncatedEmoji = sanitizeEdgeText('中文🚀测试', { maxChars: 4 })
    expect(truncatedEmoji).toBe('中文🚀…')
    expect(/[\uD800-\uDFFF]/.test(truncatedEmoji.replace('🚀', ''))).toBe(false)

    // #5 Pure-forbidden / pure-<think> never falls back to || raw!
    const l1Profile = resolveCliStreamProfile({ tier: 'L1' })
    const budget = new TurnEdgeBudget(l1Profile.maxPayloadBytesPerTurn)
    const pureForbiddenText = filterOutboundTurnEvent(
      { payload: { kind: 'text', body: '<think>secret</think>沙箱本单文件', format: 'plain', attachments: [] } },
      l1Profile,
      budget,
    )
    expect(pureForbiddenText).not.toBeNull()
    if (pureForbiddenText && pureForbiddenText.payload.kind === 'text') {
      expect(pureForbiddenText.payload.body).toBe('已脱敏')
      expect(pureForbiddenText.payload.body).not.toMatch(/沙箱|本单文件|<think>/)
    }

    const pureForbiddenMilestone = filterOutboundTurnEvent(
      { payload: { kind: 'milestone', stageId: 's1', label: '沙箱中控台', status: 'in_progress' } },
      l1Profile,
      budget,
    )
    expect(pureForbiddenMilestone).not.toBeNull()
    if (pureForbiddenMilestone && pureForbiddenMilestone.payload.kind === 'milestone') {
      expect(pureForbiddenMilestone.payload.label).toBe('阶段进展更新')
    }

    // #3 team_activity metadata sanitization (targetScope, targetSection, canvas_activity sectionTitle)
    const teamMetaFiltered = filterOutboundTurnEvent(
      {
        payload: {
          kind: 'team_activity',
          agentRole: 'drafter',
          agentLabel: '沙箱中控台',
          status: 'working',
          targetScope: 'working/specialists/drafter/C:\\Users\\dev\\sec.md',
          targetSection: '沙箱第2章 /Users/alice/My Docs/plan.md',
          summary: '沙箱',
        },
      },
      l1Profile,
      budget,
    )
    expect(teamMetaFiltered).not.toBeNull()
    if (teamMetaFiltered && teamMetaFiltered.payload.kind === 'team_activity') {
      expect(teamMetaFiltered.payload.summary).toBe('协同进展更新')
      expect(teamMetaFiltered.payload.targetScope).not.toMatch(/working\/specialists|C:\\Users/)
      expect(teamMetaFiltered.payload.targetSection).not.toMatch(/沙箱|\/Users\//)
    }

    const canvasFiltered = filterOutboundTurnEvent(
      {
        payload: {
          kind: 'canvas_activity',
          agentRole: 'drafter',
          action: 'editing',
          sectionTitle: '中控台 <think>secret</think> 章节',
        },
      },
      l1Profile,
      budget,
    )
    if (canvasFiltered && canvasFiltered.payload.kind === 'canvas_activity') {
      expect(canvasFiltered.payload.sectionTitle).toBe('章节')
    }

    // #8 container_space_write & container_space_patch sanitize summary before calling client
    const capturedSummaries: string[] = []
    const mockSpaceClient = {
      getAgentProfile: async () => null,
      writeSpaceFileText: async (_pid: string, input: { summary?: string }) => {
        capturedSummaries.push(input.summary ?? '')
        return { ok: true }
      },
      patchSpaceFileText: async (_pid: string, _fid: string, input: { summary?: string }) => {
        capturedSummaries.push(input.summary ?? '')
        return { ok: true }
      },
    } as unknown as AgentBridgeClient
    const spaceTools = createBridgeTools({
      client: mockSpaceClient,
      heartbeats: new HeartbeatManager(mockSpaceClient),
      workDir: os.tmpdir(),
    })
    await spaceTools.find((t) => t.name === 'container_space_write')!.execute({
      projectId: 'prj_space_san',
      path: 'draft.md',
      content: 'hello',
      summary: '<think>leak</think>在沙箱 C:\\Users\\dev\\a.md 更新草稿',
    })
    await spaceTools.find((t) => t.name === 'container_space_patch')!.execute({
      projectId: 'prj_space_san',
      fileId: 'fil_1',
      edits: [{ target: 'a', replacement: 'b' }],
      summary: '沙箱中控台',
    })
    expect(capturedSummaries[0]).toContain('更新草稿')
    expect(capturedSummaries[0]).not.toMatch(/<think>|沙箱|C:\\Users/)
    expect(capturedSummaries[1]).toBe('')

    // #10 Path-traversal child conversationId rejection + GENERIC error FIFO drift fix
    const tmpAppDir = await mkdtemp(path.join(os.tmpdir(), 'ar-gate2-subtree-'))
    try {
      const env = { AGY_APP_DATA_DIR: tmpAppDir }
      const writeTr = async (cid: string, rows: unknown[]) => {
        const p = getAgyTranscriptPath(cid, env)
        await mkdir(path.dirname(p), { recursive: true })
        await writeFile(p, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8')
      }

      await writeTr('conv-gate2-root', [
        {
          step_index: 0,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          input_tokens: 500,
          output_tokens: 100,
          tool_calls: [
            { name: 'invoke_subagent', args: { Role: '"Failed Role"' } },
            { name: 'invoke_subagent', args: { Role: '"Good Role"' } },
            { name: 'invoke_subagent', args: { Role: '"Traversal Attempt"' } },
          ],
        },
        // Step 1: First invoke_subagent fails without tool_call_id -> MUST discard "Failed Role"!
        {
          step_index: 1,
          type: 'GENERIC',
          status: 'ERROR',
          text: 'Subagent spawn timed out',
        },
        // Step 2: Second invoke_subagent succeeds -> MUST pair with "Good Role", NOT "Failed Role"!
        {
          step_index: 2,
          type: 'GENERIC',
          status: 'DONE',
          text: 'Created the following subagent:\n{"conversationId":"conv-gate2-good"}\nOK.',
        },
        // Step 3: Traversal conversationId MUST be completely ignored (never added to nodes/subagentRunsCount)!
        {
          step_index: 3,
          type: 'GENERIC',
          status: 'DONE',
          text: 'Created the following subagent:\n{"conversationId":"../../escape"}\nIgnored.',
        },
      ])
      await writeTr('conv-gate2-good', [
        { step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 300, output_tokens: 50 },
      ])

      const treeRes = await collectAgySubagentTreeUsage({
        projectId: 'prj_gate2',
        rootConversationId: 'conv-gate2-root',
        cursors: {},
        env,
        retryDelaysMs: [0],
      })
      expect(treeRes.treeSnapshot.totalNodes).toBe(2)
      expect(treeRes.subagentRunsCount).toBe(1)
      expect(treeRes.treeSnapshot.nodes.some((n) => n.conversationId.includes('..'))).toBe(false)
      expect(treeRes.treeSnapshot.nodes.find((n) => n.conversationId === 'conv-gate2-good')?.role).toBe(
        'Good Role',
      )
    } finally {
      await rm(tmpAppDir, { recursive: true, force: true })
    }
  })
})
