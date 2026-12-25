import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  PostAgentEventInputSchema,
  UpdateStudioStatusRequestSchema,
  resolveCliStreamProfile,
  type PostAgentEventInput,
  type Project,
  type ProjectEvent,
  type UpdateStudioStatusRequest,
} from '@agentrouter-top/container-protocol'
import { TurnEdgeBudget } from '../src/edge-filter.ts'
import {
  AgentWatchDaemon,
  LiveTurnActivityRelay,
  StreamJsonTurnAccumulator,
  buildFrontdeskPrompt,
  buildWatchPrompt,
  buildWorkerPrompt,
  classifySwarmPostTag,
  emitTeamworkSubagentMilestones,
  extractCollaborationModeFromEvents,
  extractSwarmMentions,
  getAgySwarmDir,
  mapSwarmPostToAgentEvent,
  mapSwarmSnapshotToStudioStatus,
  sanitizeSwarmPostText,
  SwarmBoardRelay,
  translateToolCallToCustomerLabel,
  type SwarmBoardRelayEvent,
} from '../src/watch.ts'

const tempDirs: string[] = []

async function makeTempDir(prefix = 'ar-swarm-relay-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

function makeSampleProject(overrides: Partial<Project> = {}): Project {
  const now = new Date().toISOString()
  return {
    id: 'prj_test_swarm_01',
    containerId: 'bid-delivery-v1',
    subject: 'usr_founder',
    title: '南网寻源方案协同项目',
    status: 'open',
    workflowMode: 'standard',
    uploadUnlocked: true,
    paymentStatus: 'not_required',
    intakeData: {},
    currentStageId: 'drafting',
    claimedBy: null,
    leaseExpiresAt: null,
    lastEventSeq: 1,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as Project
}

async function setupSwarmDir(
  appDataDir: string,
  conversationId: string,
  files: {
    swarm?: unknown
    plan?: unknown
    members?: unknown
    boardLines?: string[]
  },
): Promise<string> {
  const swarmDir = getAgySwarmDir(conversationId, { appDataDir })
  await mkdir(swarmDir, { recursive: true })
  if (files.swarm !== undefined) {
    await writeFile(path.join(swarmDir, 'swarm.json'), JSON.stringify(files.swarm), 'utf8')
  }
  if (files.plan !== undefined) {
    await writeFile(path.join(swarmDir, 'plan.json'), JSON.stringify(files.plan), 'utf8')
  }
  if (files.members !== undefined) {
    await writeFile(path.join(swarmDir, 'members.json'), JSON.stringify(files.members), 'utf8')
  }
  if (files.boardLines !== undefined) {
    await writeFile(path.join(swarmDir, 'board.jsonl'), files.boardLines.join('\n') + '\n', 'utf8')
  }
  return swarmDir
}

describe('SwarmBoardRelay — sanitization, incremental tailing & budgets', () => {
  it('blocks path-traversal conversationIds cleanly', () => {
    expect(() => getAgySwarmDir('../etc/passwd')).toThrow(/Invalid conversationId/)
    expect(() => getAgySwarmDir('foo/bar')).toThrow(/Invalid conversationId/)
    expect(() => getAgySwarmDir('foo\\bar')).toThrow(/Invalid conversationId/)
  })

  it('strips local file paths, credentials/tokens, raw shell commands, and internal jargon', () => {
    const dirty = [
      '@tech_writer 请修复以下问题：',
      '<think>internal chain of thought secret</think>',
      '读取 C:\\Users\\maybe\\Desktop\\secret.env 和 D:\\AgentTeam\\agentrouter-container\\server\\db.ts 与 /Users/alice/private/key.pem',
      '凭据 ar_brg_live_abc12345 art_tok_998877 sk-proj-secret1234567890 Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig12345 ghp_1234567890abcdefghijklmnop',
      '```bash',
      'git push origin main --force && kubectl -n prod delete pod foo',
      '```',
      'npm run typecheck --workspace packages/agent-bridge',
      'docker exec -i node-kbt k3s ctr images import',
      '在 worktree 里用 Vitest 和 check-module-ownership.mjs 检查了 MODULE_OWNERSHIP.json 与 board.jsonl，同时排查沙箱里的 prj_8b829145-6c2。',
      '实际业务结论：第3章付款节点与总价表存在 2 处口径冲突，已标注待统一。',
    ].join('\n')

    const clean = sanitizeSwarmPostText(dirty, {
      secrets: ['CUSTOM_SUPER_SECRET_TOKEN_999'],
      maxChars: 240,
    })

    expect(clean).not.toMatch(/C:\\Users|D:\\AgentTeam|\/Users\/alice/i)
    expect(clean).not.toMatch(/ar_brg_|art_tok_|sk-proj-|Bearer|ghp_|eyJhbGci/)
    expect(clean).not.toMatch(/git push|kubectl|docker exec|npm run/)
    expect(clean).not.toMatch(/worktree|Vitest|MODULE_OWNERSHIP|board\.jsonl|prj_8b829145|沙箱|<think>/i)
    expect(clean).toContain('第3章付款节点与总价表存在 2 处口径冲突')
  })

  it('extracts mentions and classifies all 6 semantic tags accurately', () => {
    expect(extractSwarmMentions('@tech_writer @compliance_qa 请交叉复核', 'coordinator')).toEqual([
      'tech_writer',
      'compliance_qa',
    ])

    expect(classifySwarmPostTag('@coordinator [done] 已交付最终方案', undefined, ['coordinator'])).toBe('done')
    expect(classifySwarmPostTag('@writer **PASS** 复核通过，质量与口径完全一致', undefined, ['writer'])).toBe('verified')
    expect(classifySwarmPostTag('@writer 发现 2 处口径冲突，需打回修订', undefined, ['writer'])).toBe('challenge')
    expect(classifySwarmPostTag('@reviewer 已修复上述 2 处口径冲突并更新表格', undefined, ['reviewer'])).toBe('fix')
    expect(classifySwarmPostTag('@reviewer 请接手核验第三章技术方案', undefined, ['reviewer'])).toBe('handoff')
    expect(classifySwarmPostTag('已完成前 120 份招标附件的条款梳理', undefined, [])).toBe('update')
  })

  it('tails board.jsonl incrementally via byteOffset + lastSeq with zero duplicates and handles partial lines & truncation', async () => {
    const appDataDir = await makeTempDir()
    const convId = 'conv-swarm-inc-01'
    const swarmDir = await setupSwarmDir(appDataDir, convId, {
      swarm: { version: 1, swarm_id: convId, created_at: '2026-12-25T10:00:00Z' },
      plan: {
        goal: { title: '南网寻源方案联合攻坚', line: '完成技术方案编写与合规复核' },
        tasks: {
          bid_analyst: '拆解招标评分细则',
          tech_writer: '撰写技术方案正文',
          compliance_qa: '交叉复核口径与合规性',
        },
        threads: [
          { id: 't-analysis', title: '招标条款拆解', tasks: ['bid_analyst'] },
          { id: 't-draft-qa', title: '正文撰写与合规复核', tasks: ['tech_writer', 'compliance_qa'] },
        ],
      },
      members: {
        members: {
          coordinator: { role: 'coordinator', phase: 'RUNNING', wake_mode: 'mentions', killed: false },
          monitor: { role: 'worker', phase: 'RUNNING', wake_mode: 'mentions', killed: false },
          old_killed: { role: 'worker', phase: 'KILLED', wake_mode: 'working', killed: true },
          bid_analyst: { role: 'worker', phase: 'RUNNING', wake_mode: 'working', killed: false },
          tech_writer: { role: 'worker', phase: 'RUNNING', wake_mode: 'working', killed: false },
          compliance_qa: { role: 'worker', phase: 'RUNNING', wake_mode: 'mentions', killed: false },
        },
      },
      boardLines: [
        JSON.stringify({
          seq: 1,
          agent: 'monitor',
          text: '@all stall check',
          time: '2026-12-25 10:00:05',
        }),
        JSON.stringify({
          seq: 2,
          agent: 'bid_analyst',
          text: '@tech_writer 已完成招标核心评分点拆解，请接手撰写技术响应章节。',
          time: '2026-12-25 10:01:00',
        }),
      ],
    })

    const received: SwarmBoardRelayEvent[] = []
    let clock = 1_000_000
    const relay = new SwarmBoardRelay({
      projectId: 'prj_test_swarm_01',
      conversationId: convId,
      appDataDir,
      minEmitIntervalMs: 0,
      now: () => clock,
      specialists: [
        { id: 'bid_analyst', label: '需求分析专员' },
        { id: 'tech_writer', label: '主笔专员' },
        { id: 'compliance_qa', label: '合规复核官' },
      ],
      client: {
        postTeamEvent: async (_pid, evt) => {
          received.push(evt)
        },
      },
    })

    const r1 = await relay.pollOnce()
    expect(r1.foundSwarmDir).toBe(true)
    expect(r1.newPostsParsed).toBe(1) // monitor seq=1 skipped
    expect(r1.postsEmitted).toBe(1)
    expect(r1.snapshotEmitted).toBe(true)
    expect(r1.lastSeq).toBe(2)

    const post1 = received.find((e) => e.kind === 'swarm_board_post')
    expect(post1?.kind).toBe('swarm_board_post')
    if (post1?.kind === 'swarm_board_post') {
      expect(post1.post.seq).toBe(2)
      expect(post1.post.fromLabel).toBe('需求分析专员')
      expect(post1.post.toLabels).toEqual(['主笔专员'])
      expect(post1.post.tag).toBe('handoff')
      // Roster excludes monitor and non-plan killed worker
      expect(post1.post.rosterSnapshot.map((m) => m.name)).not.toContain('monitor')
      expect(post1.post.rosterSnapshot.map((m) => m.name)).not.toContain('old_killed')
      expect(post1.post.threadsSnapshot).toHaveLength(2)
    }

    // Poll again with no new data -> zero duplicate emissions!
    const countBefore = received.length
    const r2 = await relay.pollOnce()
    expect(r2.newPostsParsed).toBe(0)
    expect(r2.postsEmitted).toBe(0)
    expect(r2.snapshotEmitted).toBe(false)
    expect(received.length).toBe(countBefore)

    // Append a torn/partial JSONL line first -> should buffer safely without parsing error
    const fullLine3 = JSON.stringify({
      seq: 3,
      agent: 'compliance_qa',
      text: '@tech_writer 发现 2 处付款口径冲突，请按附件标准修订。',
      time: '2026-12-25 10:02:00',
    })
    const splitAt = Math.floor(fullLine3.length / 2)
    await appendFile(path.join(swarmDir, 'board.jsonl'), fullLine3.slice(0, splitAt), 'utf8')
    const rPartial = await relay.pollOnce()
    expect(rPartial.newPostsParsed).toBe(0)
    expect(rPartial.postsEmitted).toBe(0)

    // Complete line 3 + append line 4 ([done])
    const fullLine4 = JSON.stringify({
      seq: 4,
      agent: 'bid_analyst',
      text: '@coordinator [done] 评分细则清单已全部落位并交付。',
      time: '2026-12-25 10:03:00',
    })
    await appendFile(
      path.join(swarmDir, 'board.jsonl'),
      `${fullLine3.slice(splitAt)}\n${fullLine4}\n`,
      'utf8',
    )
    clock += 2_000
    const r3 = await relay.pollOnce()
    expect(r3.newPostsParsed).toBe(2)
    expect(r3.postsEmitted).toBe(2)
    expect(r3.lastSeq).toBe(4)

    const emittedPosts = received.filter(
      (e): e is Extract<SwarmBoardRelayEvent, { kind: 'swarm_board_post' }> =>
        e.kind === 'swarm_board_post',
    )
    expect(emittedPosts.map((e) => e.post.seq)).toEqual([2, 3, 4])
    expect(emittedPosts[1]!.post.tag).toBe('challenge')
    expect(emittedPosts[2]!.post.tag).toBe('done')
    // Thread 't-analysis' (single task bid_analyst) should now reach 100% progress!
    const tAnalysis = emittedPosts[2]!.post.threadsSnapshot.find((t) => t.id === 't-analysis')
    expect(tAnalysis?.progress).toBe(100)

    // Simulate file truncation/rewrite containing old seq 2..4 + new seq 5 -> ZERO duplicate replays!
    const line5 = JSON.stringify({
      seq: 5,
      agent: 'compliance_qa',
      text: '@tech_writer **PASS** 验收通过，全部口径一致。',
      time: '2026-12-25 10:04:00',
    })
    await writeFile(path.join(swarmDir, 'board.jsonl'), `${line5}\n`, 'utf8')
    clock += 2_000
    const r4 = await relay.pollOnce()
    expect(r4.newPostsParsed).toBe(1)
    expect(r4.lastSeq).toBe(5)
    const seqsAfter = received
      .filter((e) => e.kind === 'swarm_board_post')
      .map((e) => (e.kind === 'swarm_board_post' ? e.post.seq : -1))
    expect(seqsAfter).toEqual([2, 3, 4, 5])
  })

  it('respects throttling, cliStreamProfile L0 suppression, and TurnEdgeBudget byte limits', async () => {
    const appDataDir = await makeTempDir()
    const convId = 'conv-swarm-budget-01'
    const swarmDir = await setupSwarmDir(appDataDir, convId, {
      swarm: { version: 1, swarm_id: convId },
      plan: { goal: { title: '预算控制测试' }, threads: [{ id: 't1', title: '子流程一', tasks: ['writer'] }] },
      members: { members: { writer: { role: 'worker', phase: 'RUNNING', wake_mode: 'working' } } },
      boardLines: [
        JSON.stringify({ seq: 1, agent: 'writer', text: '第一条进展同步', time: '2026-12-25 10:00:00' }),
      ],
    })

    // 1. L0 profile suppresses everything and accounts for saved bytes
    const l0Events: SwarmBoardRelayEvent[] = []
    const l0Budget = new TurnEdgeBudget(16_384)
    const l0Relay = new SwarmBoardRelay({
      projectId: 'prj_l0',
      conversationId: convId,
      appDataDir,
      cliStreamProfile: resolveCliStreamProfile({ tier: 'L0' }),
      turnBudget: l0Budget,
      minEmitIntervalMs: 0,
      client: { postTeamEvent: (pid, e) => { void pid; l0Events.push(e) } },
    })
    await l0Relay.pollOnce()
    expect(l0Events).toHaveLength(0)
    expect(l0Budget.bytesSaved).toBeGreaterThan(0)

    // 2. Throttle defers rapid second poll until minEmitIntervalMs passes or flush() runs
    let clock = 50_000
    const throttledEvents: SwarmBoardRelayEvent[] = []
    const tRelay = new SwarmBoardRelay({
      projectId: 'prj_throttle',
      conversationId: convId,
      appDataDir,
      cliStreamProfile: resolveCliStreamProfile({ tier: 'L1', maxPayloadBytesPerTurn: 65_536 }),
      minEmitIntervalMs: 5_000,
      now: () => clock,
      client: { postTeamEvent: (_pid, e) => { throttledEvents.push(e) } },
    })
    await tRelay.pollOnce()
    expect(throttledEvents.filter((e) => e.kind === 'swarm_board_post')).toHaveLength(1)

    await appendFile(
      path.join(swarmDir, 'board.jsonl'),
      JSON.stringify({ seq: 2, agent: 'writer', text: '第二条进展同步', time: '2026-12-25 10:00:01' }) + '\n',
      'utf8',
    )
    clock += 1_000 // still inside 5s throttle window
    const deferred = await tRelay.pollOnce()
    expect(deferred.newPostsParsed).toBe(1)
    expect(deferred.postsEmitted).toBe(0)

    // flush() bypasses throttle cleanly on turn completion
    const flushed = await tRelay.flush()
    expect(flushed.postsEmitted).toBe(1)

    // 3. Tight TurnEdgeBudget enforces upper bound cleanly without throwing
    const tinyBudget = new TurnEdgeBudget(1024)
    const tinyEvents: SwarmBoardRelayEvent[] = []
    const tinyRelay = new SwarmBoardRelay({
      projectId: 'prj_tiny',
      conversationId: convId,
      appDataDir,
      cliStreamProfile: resolveCliStreamProfile({ tier: 'L1', maxPayloadBytesPerTurn: 1024 }),
      turnBudget: tinyBudget,
      minEmitIntervalMs: 0,
      client: { postTeamEvent: (_pid, e) => { tinyEvents.push(e) } },
    })
    await tinyRelay.pollOnce()
    expect(tinyBudget.usedBytes).toBeLessThanOrEqual(1024)
  })

  it('emits 100% protocol-schema-valid PostAgentEventInput and UpdateStudioStatusRequest when using standard client.postEvent', async () => {
    const appDataDir = await makeTempDir()
    const convId = 'conv-swarm-proto-01'
    await setupSwarmDir(appDataDir, convId, {
      swarm: { version: 1, swarm_id: convId },
      plan: {
        goal: { title: '跨专才协议映射验证' },
        threads: [{ id: 't1', title: '交付编制', tasks: ['writer', 'reviewer'] }],
      },
      members: {
        members: {
          writer: { role: 'worker', phase: 'RUNNING', wake_mode: 'working' },
          reviewer: { role: 'worker', phase: 'RUNNING', wake_mode: 'mentions' },
        },
      },
      boardLines: [
        JSON.stringify({ seq: 1, agent: 'writer', text: '@reviewer 请复核初稿', time: '2026-12-25 10:00:00' }),
        JSON.stringify({ seq: 2, agent: 'reviewer', text: '@writer 发现 1 处数据冲突，需修改', time: '2026-12-25 10:01:00' }),
        JSON.stringify({ seq: 3, agent: 'writer', text: '@reviewer 已修复数据冲突', time: '2026-12-25 10:02:00' }),
        JSON.stringify({ seq: 4, agent: 'reviewer', text: '@writer **PASS** 验收通过', time: '2026-12-25 10:03:00' }),
        JSON.stringify({ seq: 5, agent: 'writer', text: '@coordinator [done] 全文已完工', time: '2026-12-25 10:04:00' }),
      ],
    })

    const postedEvents: PostAgentEventInput[] = []
    const studioStatuses: UpdateStudioStatusRequest[] = []

    const relay = new SwarmBoardRelay({
      projectId: 'prj_proto',
      conversationId: convId,
      appDataDir,
      minEmitIntervalMs: 0,
      client: {
        postEvent: async (_pid, input) => {
          PostAgentEventInputSchema.parse(input)
          postedEvents.push(input)
        },
        updateStudioStatus: async (_pid, status) => {
          UpdateStudioStatusRequestSchema.parse(status)
          studioStatuses.push(status)
        },
      },
    })

    await relay.pollOnce()
    expect(postedEvents.map((e) => e.payload.kind)).toEqual([
      'agent_handoff',
      'agent_challenge',
      'agent_challenge',
      'agent_challenge',
      'team_activity',
    ])
    expect(studioStatuses).toHaveLength(1)
    expect(studioStatuses[0]!.taskType).toBe('swarm')
    expect(studioStatuses[0]!.specialists?.length).toBeGreaterThanOrEqual(2)

    // Direct helper schema sanity check
    const directMapped = mapSwarmPostToAgentEvent(
      {
        seq: 9,
        fromAgent: 'writer',
        fromLabel: '主笔专员',
        toAgents: ['reviewer'],
        toLabels: ['合规复核官'],
        tag: 'handoff',
        summary: '初稿已提交复核',
        timestamp: new Date().toISOString(),
        rosterSnapshot: [],
        threadsSnapshot: [],
      },
      { swarmId: 'sw_9', collaborationMode: 'swarm', goalTitle: '方案编制' },
    )
    expect(() => PostAgentEventInputSchema.parse(directMapped)).not.toThrow()
    const directStatus = mapSwarmSnapshotToStudioStatus({
      swarmId: 'sw_9',
      goalTitle: '方案编制',
      mode: 'swarm',
      activeCount: 1,
      totalCount: 2,
      rosterSnapshot: [
        { name: 'writer', label: '主笔专员', state: 'working', role: '主笔专员' },
        { name: 'reviewer', label: '合规复核官', state: 'waiting', role: '合规复核官' },
      ],
      threadsSnapshot: [],
      latestPostSeq: 9,
      updatedAt: new Date().toISOString(),
    })
    expect(() => UpdateStudioStatusRequestSchema.parse(directStatus)).not.toThrow()
  })

  it('injects /swarm instructions cleanly in prompts for swarm mode and omits them in default teamwork mode', () => {
    const project = makeSampleProject()
    const now = new Date().toISOString()
    const swarmEvent: ProjectEvent = {
      seq: 2,
      id: 'evt_2',
      projectId: project.id,
      actor: { role: 'customer', id: 'usr_1', name: '客户' },
      createdAt: now,
      payload: {
        kind: 'text',
        body: '请组织多专家交叉审查并完善方案',
        format: 'markdown',
        attachments: [],
        meta: { collaborationMode: 'swarm' },
      },
    }
    const teamworkEvent: ProjectEvent = {
      ...swarmEvent,
      seq: 3,
      id: 'evt_3',
      payload: {
        kind: 'text',
        body: '帮我改一下封面标题',
        format: 'markdown',
        attachments: [],
        meta: { collaborationMode: 'teamwork' },
      },
    }

    expect(extractCollaborationModeFromEvents([swarmEvent])).toBe('swarm')
    expect(extractCollaborationModeFromEvents([swarmEvent, teamworkEvent])).toBe('teamwork')

    const syncResult = {
      projectId: project.id,
      sandboxDir: '/tmp/sb',
      downloaded: [],
      skipped: [],
      vaultItemsCount: 0,
      lastEventSeq: 3,
      projectMetadataPath: '/tmp/sb/project.json',
      vaultProfilePath: null,
      vaultItemsPath: null,
      cloudMode: true,
    }
    const studioStatus = {
      state: 'idle' as const,
      currentTaskType: null,
      currentTaskSummary: null,
      startedAt: null,
      lastCompletedSummary: null,
      lastCompletedAt: null,
      lastStatus: null,
      lastError: null,
      workerTurnCount: 0,
      queuedDispatch: false,
      updatedAt: now,
    }

    const frontdeskSwarm = buildFrontdeskPrompt({
      container: null,
      project,
      sandboxDir: '/tmp/sb',
      syncResult,
      reason: 'customer_events',
      newCustomerEvents: [swarmEvent],
      conversationId: null,
      priorHandledSeq: 0,
      studioStatus,
      workerRunningNow: false,
      customInstructions: null,
    })
    expect(frontdeskSwarm).toContain('Swarm Expert Panel')
    expect(frontdeskSwarm).toContain('/swarm')

    const frontdeskTeamwork = buildFrontdeskPrompt({
      container: null,
      project,
      sandboxDir: '/tmp/sb',
      syncResult,
      reason: 'customer_events',
      newCustomerEvents: [teamworkEvent],
      conversationId: null,
      priorHandledSeq: 0,
      studioStatus,
      workerRunningNow: false,
      customInstructions: null,
    })
    expect(frontdeskTeamwork).not.toContain('Swarm Expert Panel')

    const singleSwarm = buildWatchPrompt({
      container: null,
      project,
      sandboxDir: '/tmp/sb',
      syncResult,
      reason: 'customer_events',
      newCustomerEvents: [swarmEvent],
      conversationId: null,
      priorHandledSeq: 0,
      customInstructions: null,
    })
    expect(singleSwarm).toContain('/swarm')

    const workerSwarm = buildWorkerPrompt({
      container: null,
      project,
      sandboxDir: '/tmp/sb',
      syncResult,
      dispatch: {
        taskType: 'draft',
        summary: '深度协同编制技术方案',
        requestedAt: now,
        collaborationMode: 'swarm',
      },
      studioNotes: '',
      conversationId: null,
      customInstructions: null,
    })
    expect(workerSwarm).toContain('/swarm')
  })

  it('emits lightweight deduplicated teamwork subagent milestones onto the unified team-event stream', async () => {
    const events: PostAgentEventInput[] = []
    const emittedKeys = new Set<string>()
    const snapshot = {
      rootConversationId: 'conv_root_tw',
      totalNodes: 3,
      truncated: false,
      nodes: [
        {
          conversationId: 'conv_root_tw',
          parentConversationId: null,
          role: 'coordinator',
          depth: 0,
          status: 'running' as const,
          stepCount: 2,
          inputTokens: 100,
          cacheReadTokens: 0,
          outputTokens: 50,
        },
        {
          conversationId: 'conv_sub_1',
          parentConversationId: 'conv_root_tw',
          role: 'bid_analyst',
          depth: 1,
          status: 'running' as const,
          stepCount: 3,
          inputTokens: 200,
          cacheReadTokens: 0,
          outputTokens: 100,
          thinkingSummary: '正在梳理 C:\\Users\\maybe\\secret.docx 中的核心评分细则与关键约束',
        },
        {
          conversationId: 'conv_sub_2',
          parentConversationId: 'conv_root_tw',
          role: 'compliance_qa',
          depth: 1,
          status: 'done' as const,
          stepCount: 4,
          inputTokens: 150,
          cacheReadTokens: 0,
          outputTokens: 80,
          thinkingSummary: '已完成合规性核验，未发现硬性违约项',
        },
      ],
    }

    const r1 = await emitTeamworkSubagentMilestones({
      projectId: 'prj_tw_1',
      snapshot,
      emittedKeys,
      specialists: [
        { id: 'bid_analyst', label: '需求分析专员' },
        { id: 'compliance_qa', label: '合规复核官' },
      ],
      client: {
        postEvent: async (_pid, input) => {
          PostAgentEventInputSchema.parse(input)
          events.push(input)
        },
      },
    })
    expect(r1.emitted).toBe(2)
    expect(events[0]!.payload.kind).toBe('team_activity')
    if (events[0]!.payload.kind === 'team_activity') {
      expect(events[0]!.payload.summary).not.toContain('C:\\Users')
      expect(events[0]!.payload.summary).toContain('核心评分细则')
    }

    // Re-emitting identical snapshot states produces 0 duplicate milestones
    const r2 = await emitTeamworkSubagentMilestones({
      projectId: 'prj_tw_1',
      snapshot,
      emittedKeys,
      client: {
        postEvent: async (_pid, input) => {
          events.push(input)
        },
      },
    })
    expect(r2.emitted).toBe(0)
    expect(events).toHaveLength(2)
  })

  it('AgentWatchDaemon attaches SwarmBoardRelay automatically on meta.collaborationMode === "swarm"', async () => {
    const workDir = await makeTempDir('ar-watch-work-')
    const appDataDir = await makeTempDir('ar-watch-appdata-')
    const prevAppData = process.env.AGY_APP_DATA_DIR
    process.env.AGY_APP_DATA_DIR = appDataDir

    try {
      const convId = 'conv-daemon-swarm-01'
      const project = makeSampleProject({ id: 'prj_daemon_swarm', lastEventSeq: 1 })
      const now = new Date().toISOString()
      const customerEvt: ProjectEvent = {
        seq: 1,
        id: 'evt_sw_1',
        projectId: project.id,
        actor: { role: 'customer', id: 'usr_1', name: '客户' },
        createdAt: now,
        payload: {
          kind: 'text',
          body: '请启用专家团模式完成全套标书方案复核',
          format: 'markdown',
          attachments: [],
          meta: { collaborationMode: 'swarm' },
        },
      }

      const postedEvents: PostAgentEventInput[] = []
      const postedStatuses: UpdateStudioStatusRequest[] = []
      let capturedReqMode: string | undefined
      let capturedPrompt = ''

      const mockClient = {
        agentId: 'agent-test',
        setExecutorLoadProvider: vi.fn(),
        getTrafficStats: () => ({ bytesIn: 0, bytesOut: 0, byProject: {} }),
        getAgentProfile: async () => null,
        getCatalog: async () => ({
          protocolVersion: 'abp/1.0',
          catalog: { capabilities: [] },
          container: null,
        }),
        listProjects: async () => ({ projects: [project] }),
        getEvents: async (_pid: string, opts?: { afterSeq?: number }) => {
          const after = opts?.afterSeq ?? 0
          return {
            projectId: project.id,
            events: after < 1 ? [customerEvt] : [],
            lastSeq: 1,
            hasMore: false,
          }
        },
        claimProject: async () => ({
          project,
          leaseTtlSeconds: 300,
          leaseExpiresAt: new Date(Date.now() + 300_000).toISOString(),
        }),
        heartbeat: async () => ({
          projectId: project.id,
          agentId: 'agent-test',
          leaseExpiresAt: new Date(Date.now() + 300_000).toISOString(),
        }),
        releaseProject: async () => ({ project, releasedBy: 'agent-test' }),
        getSandbox: async () => ({ project, files: [], vault: null }),
        getProjectSpaces: async () => ({
          projectId: project.id,
          ownerSubject: project.subject,
          sharedStudio: [],
          sharedCustomer: [],
          projectFiles: [],
        }),
        postEvent: async (_pid: string, input: PostAgentEventInput) => {
          PostAgentEventInputSchema.parse(input)
          postedEvents.push(input)
          return {
            event: {
              seq: postedEvents.length + 10,
              id: `evt_p_${postedEvents.length}`,
              projectId: project.id,
              actor: { role: 'agent', id: 'agent-test' },
              createdAt: new Date().toISOString(),
              payload: input.payload,
            },
            deduplicated: false,
          }
        },
        updateStudioStatus: async (_pid: string, status: UpdateStudioStatusRequest) => {
          postedStatuses.push(status)
          return { project, studioStatus: status }
        },
        reportUsage: async () => ({
          project,
          deltaBillableTokens: 0,
          chargedCredits: 0,
          usageSummary: null,
        }),
      }

      const daemon = new AgentWatchDaemon({
        config: {
          url: 'http://127.0.0.1:1',
          token: 'ar_brg_test_secret_1234',
          agentId: 'agent-test',
          workDir,
          runner: 'agy',
          mode: 'single',
          workspaceMode: 'cloud_mcp',
          pollIntervalMs: 5_000,
          leaseTtlSeconds: 300,
          once: true,
          logFile: '',
          maxConcurrentRuns: 2,
          runTimeoutMs: 30_000,
          agySkipPermissions: true,
          agyNoServer: true,
          smartStartupSeed: false,
        },
        client: mockClient as never,
        logToStdout: false,
        runnerExecutor: async (req) => {
          capturedReqMode = req.collaborationMode
          capturedPrompt = req.promptText
          // Simulate Antigravity /swarm creating .system_generated/swarm during the turn!
          await setupSwarmDir(appDataDir, convId, {
            swarm: { version: 1, swarm_id: convId },
            plan: {
              goal: { title: '全套标书方案深度交叉复核' },
              threads: [{ id: 't-qa', title: '合规与技术复核', tasks: ['compliance_qa'] }],
            },
            members: {
              members: {
                compliance_qa: { role: 'worker', phase: 'RUNNING', wake_mode: 'working' },
              },
            },
            boardLines: [
              JSON.stringify({
                seq: 1,
                agent: 'compliance_qa',
                text: '@tech_writer 发现报价清单与商务条款存在 2 处偏差（D:\\AgentTeam\\secret.txt ar_brg_test_secret_1234），请修订。',
                time: '2026-12-25 10:15:00',
              }),
            ],
          })
          return {
            exitCode: 0,
            conversationId: convId,
            durationMs: 42,
            responseText: '专家团已完成复核。',
          }
        },
      })

      await daemon.pollOnce({ waitForRuns: true })
      await daemon.waitForIdle()

      expect(capturedReqMode).toBe('swarm')
      expect(capturedPrompt).toContain('/swarm')
      const challengeEvt = postedEvents.find((e) => e.payload.kind === 'agent_challenge')
      expect(challengeEvt).toBeDefined()
      if (challengeEvt?.payload.kind === 'agent_challenge') {
        expect(challengeEvt.payload.issueSummary).toContain('发现报价清单与商务条款存在 2 处偏差')
        expect(challengeEvt.payload.issueSummary).not.toContain('D:\\AgentTeam')
        expect(challengeEvt.payload.issueSummary).not.toContain('ar_brg_test_secret_1234')
      }
      expect(postedStatuses.some((s) => s.taskType === 'swarm')).toBe(true)
    } finally {
      if (prevAppData === undefined) {
        delete process.env.AGY_APP_DATA_DIR
      } else {
        process.env.AGY_APP_DATA_DIR = prevAppData
      }
    }
  })

  it('streams sanitized plain-Chinese live CLI tool_activity pulses, durations, and >20s stall warnings', async () => {
    expect(translateToolCallToCustomerLabel('container_space_list', { summaryOnly: true })).toBe(
      '正在盘点项目目录…',
    )
    expect(
      translateToolCallToCustomerLabel('read_file', {
        Path: 'C:\\Users\\maybe\\.agents\\skills\\intake-triage\\SKILL.md',
      }),
    ).toBe('正在调取行业方法论…')
    expect(translateToolCallToCustomerLabel('container_space_fetch_local')).toBe('正在提取目标文档…')
    expect(translateToolCallToCustomerLabel('container_space_write')).toBe('正在更新工程模块…')
    expect(translateToolCallToCustomerLabel('invoke_subagent')).toBe('已派出后台专才并行处理…')
    expect(translateToolCallToCustomerLabel('container_post_card')).toBe('正在生成交互卡片…')
    expect(translateToolCallToCustomerLabel('some_internal_secret_tool_xyz')).toBe(
      '正在推进专项处理步骤…',
    )

    const emitted: SwarmBoardRelayEvent[] = []
    let clock = 100_000
    const relay = new LiveTurnActivityRelay({
      projectId: 'prj_live_act',
      turnId: 't_1',
      collaborationMode: 'teamwork',
      now: () => clock,
      staleWarnThresholdMs: 20_000,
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
    clock += 600
    acc.feed(
      JSON.stringify({
        event: 'step_update',
        step_update: {
          conversation_id: 'conv_act_1',
          step_index: 1,
          state: 'ACTIVE',
          tool_calls: [{ id: 'tc1', name: 'container_space_list', args: { summaryOnly: true } }],
        },
      }) + '\n',
    )
    clock += 600
    acc.feed(
      JSON.stringify({
        event: 'step_update',
        step_update: {
          conversation_id: 'conv_act_1',
          step_index: 1,
          state: 'DONE',
          tool_calls: [{ id: 'tc1', name: 'container_space_list', args: { summaryOnly: true } }],
        },
      }) + '\n',
    )

    // Advance 25s without new activity -> must emit amber stall warning
    clock += 25_000
    const warned = await relay.checkLiveness()
    expect(warned).toBe(true)

    await relay.finish()

    const toolEvents = emitted.filter(
      (e): e is Extract<SwarmBoardRelayEvent, { kind: 'tool_activity' }> =>
        e.kind === 'tool_activity',
    )
    expect(toolEvents.some((e) => e.step.label.includes('正在唤醒专属顾问'))).toBe(true)
    const doneStep = toolEvents.find(
      (e) => e.step.label === '正在盘点项目目录…' && e.step.status === 'done',
    )
    expect(doneStep).toBeDefined()
    expect(doneStep!.step.durationMs).toBe(600)
    expect(toolEvents.some((e) => e.staleWarning && e.step.label.includes('响应偏慢'))).toBe(true)
    // Zero raw tool names or paths leaked anywhere
    const serialized = JSON.stringify(toolEvents)
    expect(serialized).not.toContain('container_space_list')
    expect(serialized).not.toContain('SKILL.md')
  })
})
