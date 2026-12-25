import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  PostAgentEventInputSchema,
  UpdateStudioStatusRequestSchema,
  resolveCliStreamProfile,
  type PostAgentEventInput,
  type UpdateStudioStatusRequest,
} from '@agentrouter-top/container-protocol'
import { TurnEdgeBudget, filterOutboundTurnEvent } from '../src/edge-filter.ts'
import {
  BackgroundTasksTracker,
  LiveTurnActivityRelay,
  SwarmBoardRelay,
  buildSwarmBoardLivePayload,
  formatHonestModelDisplayName,
  getAgySwarmDir,
  getAgyTranscriptPath,
  mapBackgroundTasksToAgentEvent,
  mapBackgroundTasksToStudioStatus,
  mapSwarmLivePostToAgentEvent,
  mapSwarmLiveSnapshotToAgentEvent,
  mapSwarmSnapshotToStudioStatus,
  mapToolCallToShortActionVerb,
  resolveRuntimePrimitive,
  sanitizeHonestTaskName,
  type SwarmBoardRelayEvent,
  type WorkerActivityEvent,
} from '../src/watch.ts'

const tempDirs: string[] = []

async function makeTempDir(prefix = 'ar-v5-bg-'): Promise<string> {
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

describe('XuZhang V5 Live Telemetry — Deliverable 3: Multi-Primitive Live Short-Action Telemetry', () => {
  it('normalizes honest model display names, blocks fake personas, and maps reassuring 4-7 char short action verbs', () => {
    expect(formatHonestModelDisplayName('gemini-4-neon-xhigh')).toBe('Gemini Neon (XHigh)')
    expect(formatHonestModelDisplayName('claude-opus-5.5-high')).toBe('Claude Opus 5.5 (High)')
    expect(formatHonestModelDisplayName('Astra 6.3')).toBe('Astra 6.3')
    expect(formatHonestModelDisplayName('default')).toBeNull()
    expect(formatHonestModelDisplayName('')).toBeNull()

    expect(sanitizeHonestTaskName('专属顾问', 'norm-auditor')).toBe('norm-auditor')
    expect(sanitizeHonestTaskName('AI助手', 'coordinator')).toBe('coordinator')
    expect(sanitizeHonestTaskName('norm-auditor', 'agent')).toBe('norm-auditor')
    expect(sanitizeHonestTaskName('main-drafter', 'agent')).toBe('main-drafter')

    expect(mapToolCallToShortActionVerb('read_file')).toBe('查阅文件中…')
    expect(mapToolCallToShortActionVerb('send_message')).toBe('发送消息中…')
    expect(mapToolCallToShortActionVerb('swarm_wait')).toBe('等待回执中…')
    expect(mapToolCallToShortActionVerb('edit_file')).toBe('撰写修订中…')
    expect(mapToolCallToShortActionVerb('schedule')).toBe('运行中')
    expect(mapToolCallToShortActionVerb(null, undefined, 'thinking')).toBe('思考推演中…')
    expect(mapToolCallToShortActionVerb('read_file', undefined, 'done')).toBe('已完成')

    expect(resolveRuntimePrimitive('swarm')).toBe('swarm')
    expect(resolveRuntimePrimitive('invoke_subagent', { TypeName: 'teamwork' })).toBe('teamwork')
    expect(resolveRuntimePrimitive('invoke_subagent', { TypeName: 'general' })).toBe('agent')
    expect(resolveRuntimePrimitive('schedule', { CronExpression: '*/15 * * * *' })).toBe('cron')
  })

  it('tracks TeamWork, direct Agent, Cron, and live child transcript transitions with real-time actionVerb updates', async () => {
    const appDataDir = await makeTempDir('ar-v5-bg-')
    const rootConvId = 'conv-v5-root-01'
    const childConvId = 'conv-v5-child-evid-01'

    const rootTrPath = getAgyTranscriptPath(rootConvId, { AGY_APP_DATA_DIR: appDataDir })
    const childTrPath = getAgyTranscriptPath(childConvId, { AGY_APP_DATA_DIR: appDataDir })
    await mkdir(path.dirname(rootTrPath), { recursive: true })
    await mkdir(path.dirname(childTrPath), { recursive: true })

    await writeFile(
      rootTrPath,
      [
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          model: 'gemini-4-neon-high',
          tool_calls: [
            {
              id: 'call_tw_1',
              name: 'invoke_subagent',
              args: { Role: '"标书合规审查"', TypeName: '"teamwork"', Model: '"gemini-4-neon-high"' },
            },
            {
              id: 'call_ag_1',
              name: 'invoke_subagent',
              args: { Role: '"原件与社保核验"', TypeName: '"general"', Model: '"claude-opus-5.5-high"' },
            },
            {
              id: 'call_cr_1',
              name: 'schedule',
              args: { CronExpression: '"*/15 * * * *"', Prompt: '"定时巡检"' },
            },
          ],
        }),
        JSON.stringify({
          step_index: 2,
          type: 'GENERIC',
          tool_call_id: 'call_ag_1',
          status: 'DONE',
          content: `Created the following subagent:\n${JSON.stringify({
            conversationId: childConvId,
            role: '原件与社保核验',
            typeName: 'general',
            model: 'claude-opus-5.5-high',
          })}`,
        }),
      ].join('\n') + '\n',
      'utf8',
    )

    await writeFile(
      childTrPath,
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'RUNNING',
        model: 'claude-opus-5.5-high',
        tool_calls: [{ name: 'read_file', args: { Path: '"第1号补遗.pdf"' } }],
      }) + '\n',
      'utf8',
    )

    const emitted: SwarmBoardRelayEvent[] = []
    let clock = 3_000_000
    const relay = new LiveTurnActivityRelay({
      projectId: 'prj_v5_multi',
      turnId: 't_multi',
      turnKey: 'tk_multi_1',
      conversationId: rootConvId,
      appDataDir,
      model: 'gemini-4-neon-high',
      now: () => clock,
      client: {
        postTeamEvent: (_pid, evt) => {
          emitted.push(evt)
        },
      },
    })

    await relay.pollTranscriptToolCalls()
    await new Promise((r) => setTimeout(r, 20))

    let tasks = relay.getBackgroundTasks()
    expect(tasks).toHaveLength(3)

    expect(tasks.find((t) => t.primitive === 'teamwork')).toMatchObject({
      primitive: 'teamwork',
      name: '标书合规审查',
      model: 'Gemini Neon (High)',
      state: 'running',
      clickable: false,
    })
    expect(tasks.find((t) => t.primitive === 'agent')).toMatchObject({
      primitive: 'agent',
      name: '原件与社保核验',
      model: 'Claude Opus 5.5 (High)',
      actionVerb: '查阅文件中…',
      state: 'running',
      clickable: false,
    })
    expect(tasks.find((t) => t.primitive === 'cron')).toMatchObject({
      primitive: 'cron',
      name: '定时巡检 · 15m',
      actionVerb: '运行中',
      state: 'running',
      clickable: false,
    })

    clock += 3_000
    await appendFile(
      childTrPath,
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'RUNNING',
        tool_calls: [{ name: 'edit_file', args: { Path: '"技术方案总稿_v2.4.docx"' } }],
      }) + '\n',
      'utf8',
    )
    await relay.pollTranscriptToolCalls()
    await new Promise((r) => setTimeout(r, 20))
    expect(relay.getBackgroundTasks().find((t) => t.primitive === 'agent')?.actionVerb).toBe('撰写修订中…')

    clock += 2_000
    await appendFile(
      childTrPath,
      JSON.stringify({
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        text: '核验完毕。',
      }) + '\n',
      'utf8',
    )
    await relay.pollTranscriptToolCalls()
    await relay.finish()

    tasks = relay.getBackgroundTasks()
    expect(tasks.find((t) => t.primitive === 'agent')?.state).toBe('done')
    expect(tasks.find((t) => t.primitive === 'agent')?.actionVerb).toBe('已完成')
    expect(tasks.find((t) => t.primitive === 'teamwork')?.state).toBe('done')
    expect(tasks.find((t) => t.primitive === 'cron')?.state).toBe('running')

    expect(JSON.stringify(emitted)).not.toContain('专属顾问')

    const bgEvents = emitted.filter((e): e is WorkerActivityEvent => e.kind === 'background_tasks')
    expect(bgEvents.length).toBeGreaterThanOrEqual(2)
    const latestBg = bgEvents[bgEvents.length - 1]!
    const budget = new TurnEdgeBudget(65_536)
    const profile = resolveCliStreamProfile({ tier: 'L2' })

    const mappedEvent = mapBackgroundTasksToAgentEvent(latestBg)
    PostAgentEventInputSchema.parse(mappedEvent)
    const filtered = filterOutboundTurnEvent(mappedEvent, profile, budget)
    expect(filtered).not.toBeNull()
    if (filtered?.payload.kind === 'team_activity') {
      const parsed = JSON.parse(filtered.payload.summary) as { tasks: unknown[] }
      expect(parsed.tasks.length).toBe(3)
    }

    const mappedStatus = mapBackgroundTasksToStudioStatus(latestBg)
    UpdateStudioStatusRequestSchema.parse(mappedStatus)
    expect(mappedStatus.specialists?.some((s) => s.taskType === 'agent|Claude Opus 5.5 (High)')).toBe(true)
    expect(mappedStatus.specialists?.some((s) => s.taskType?.startsWith('cron|'))).toBe(true)
  })

  it('emits live Hybrid Magazine×CLI Swarm Board payload (overview, roster with honest models, completedFolded, posts + docJump) via SwarmBoardRelay', async () => {
    const appDataDir = await makeTempDir('ar-v5-swarm-')
    const convId = 'conv-v5-swarm-hybrid'
    const swarmDir = getAgySwarmDir(convId, { appDataDir })
    await mkdir(swarmDir, { recursive: true })

    await writeFile(
      path.join(swarmDir, 'swarm.json'),
      JSON.stringify({ swarm_id: convId, created_at: '2026-12-26T02:00:00Z' }),
      'utf8',
    )
    await writeFile(
      path.join(swarmDir, 'plan.json'),
      JSON.stringify({
        goal: { title: '南网广东配网标书 · 全口径核校' },
        tasks: {
          'norm-auditor': '补遗红线核查',
          'main-drafter': '主稿 §4.2 修订',
          'ocr-extractor': '原件 OCR 提取',
        },
        threads: [
          { id: 't1', title: '补遗红线核查', tasks: ['norm-auditor'] },
          { id: 't2', title: '主稿 §4.2 修订', tasks: ['main-drafter'] },
          { id: 't3', title: '原件 OCR 提取', tasks: ['ocr-extractor'] },
        ],
      }),
      'utf8',
    )
    await writeFile(
      path.join(swarmDir, 'members.json'),
      JSON.stringify({
        title: '南网标书口径与主文档',
        members: {
          coordinator: {
            role: 'coordinator',
            phase: 'RUNNING',
            wake_mode: 'working',
            model_display_name: 'Gemini Neon (High)',
          },
          'norm-auditor': {
            role: 'worker',
            phase: 'RUNNING',
            wake_mode: 'working',
            model: 'claude-opus-5.5-high',
          },
          'main-drafter': {
            role: 'worker',
            phase: 'RUNNING',
            wake_mode: 'mentions',
            model: 'Astra 6.3',
          },
          'ocr-extractor': {
            role: 'worker',
            phase: 'KILLED',
            killed: true,
            model: 'gemini-4-helium-high',
          },
        },
      }),
      'utf8',
    )
    await writeFile(
      path.join(swarmDir, 'board.jsonl'),
      [
        JSON.stringify({
          seq: 1,
          agent: 'ocr-extractor',
          text: '@coordinator [done] 完成 18 份扫描件 OCR 提取。',
          time: '2026-12-26 02:01:00',
        }),
        JSON.stringify({
          seq: 2,
          agent: 'norm-auditor',
          text: '@main-drafter **PASS** §4.2 驻场 18 人达标，可覆写 技术方案总稿_v2.4.docx §4.2 P.86。',
          time: '2026-12-26 02:02:15',
        }),
      ].join('\n') + '\n',
      'utf8',
    )

    const emitted: SwarmBoardRelayEvent[] = []
    const posted: PostAgentEventInput[] = []
    const statuses: UpdateStudioStatusRequest[] = []
    const knownFiles = new Map([['fil_doc_24', '技术方案总稿_v2.4.docx']])

    const relay = new SwarmBoardRelay({
      projectId: 'prj_v5_swarm',
      conversationId: convId,
      appDataDir,
      knownFileNames: knownFiles,
      minEmitIntervalMs: 0,
      emitProtocolEvents: true,
      now: () => Date.parse('2026-12-26T02:02:45Z'),
      client: {
        postTeamEvent: (_pid, evt) => {
          emitted.push(evt)
        },
        postEvent: async (_pid, input) => {
          PostAgentEventInputSchema.parse(input)
          posted.push(input)
        },
        updateStudioStatus: async (_pid, status) => {
          UpdateStudioStatusRequestSchema.parse(status)
          statuses.push(status)
        },
      },
    })

    const res = await relay.pollOnce()
    expect(res.foundSwarmDir).toBe(true)
    expect(res.postsEmitted).toBe(2)
    expect(res.snapshotEmitted).toBe(true)

    const bgEvent = emitted.find((e): e is WorkerActivityEvent => e.kind === 'background_tasks')
    expect(bgEvent).toBeDefined()
    const swarmTask = bgEvent!.tasks.find((t) => t.primitive === 'swarm')
    expect(swarmTask).toBeDefined()
    expect(swarmTask!.clickable).toBe(true)
    expect(swarmTask!.name).toBe('南网标书口径与主文档')
    expect(swarmTask!.model).toBe('Gemini Neon (High)')

    const live = swarmTask!.swarm!
    expect(live.postCount).toBe(2)
    expect(live.overview.streams).toHaveLength(3)
    expect(live.overview.doneMilestones).toBe(1)
    expect(live.overview.totalMilestones).toBe(3)
    expect(live.completedFolded).toContain('ocr-extractor')
    expect(live.roster.find((r) => r.name === 'norm-auditor')?.model).toBe('Claude Opus 5.5 (High)')
    expect(live.roster.find((r) => r.name === 'main-drafter')?.model).toBe('Astra 6.3')

    const passPost = live.posts.find((p) => p.seq === 2)
    expect(passPost).toBeDefined()
    expect(passPost!.tag).toBe('pass')
    expect(passPost!.time).toBe('02:02')
    expect(passPost!.docJump).toEqual({
      fileId: 'fil_doc_24',
      path: '技术方案总稿_v2.4.docx',
      section: '§4.2',
      page: 86,
    })

    const snapEvt = posted.find(
      (e) => e.payload.kind === 'team_activity' && e.payload.taskType === 'swarm_snapshot',
    )
    expect(snapEvt).toBeDefined()
    if (snapEvt?.payload.kind === 'team_activity') {
      const parsedSnap = JSON.parse(snapEvt.payload.summary) as {
        postCount: number
        overview: { totalMilestones: number }
      }
      expect(parsedSnap.postCount).toBe(2)
      expect(parsedSnap.overview.totalMilestones).toBe(3)
    }

    // Live SwarmBoardRelay.pollOnce() must emit V5 `taskType: 'swarm_post'` JSON frames onto `postEvent`
    const liveSwarmPosts = posted.filter(
      (e) => e.payload.kind === 'team_activity' && e.payload.taskType === 'swarm_post',
    )
    expect(liveSwarmPosts).toHaveLength(2)
    const seq2Wire = liveSwarmPosts.find(
      (e) => e.payload.kind === 'team_activity' && e.payload.dispatchId === 'swarm_post_2',
    )
    expect(seq2Wire).toBeDefined()
    if (seq2Wire?.payload.kind === 'team_activity') {
      const parsedPost = JSON.parse(seq2Wire.payload.summary) as {
        seq: number
        time: string
        who: string
        tag: string
        docJump?: { fileId?: string; path?: string; section?: string; page?: number }
      }
      expect(parsedPost.seq).toBe(2)
      expect(parsedPost.time).toBe('02:02')
      expect(parsedPost.who).toBe('norm-auditor')
      expect(parsedPost.tag).toBe('pass')
      expect(parsedPost.docJump).toEqual({
        fileId: 'fil_doc_24',
        path: '技术方案总稿_v2.4.docx',
        section: '§4.2',
        page: 86,
      })
    }

    // StudioStatus contract: `waiting` -> `'queued'`, `swarm` coordinator/task -> `swarm|<postCount>`
    expect(statuses).toHaveLength(1)
    expect(statuses[0]!.specialists?.find((s) => s.role === 'main-drafter')?.state).toBe('queued')
    expect(statuses[0]!.specialists?.find((s) => s.role === 'norm-auditor')?.state).toBe('working')
    expect(statuses[0]!.specialists?.find((s) => s.role === 'coordinator')?.taskType).toBe('swarm|2')

    const bgStatus = mapBackgroundTasksToStudioStatus(bgEvent!)
    UpdateStudioStatusRequestSchema.parse(bgStatus)
    expect(bgStatus.specialists?.find((s) => s.taskType === 'swarm|2')).toBeDefined()

    const waitingTracker = new BackgroundTasksTracker()
    waitingTracker.upsert({
      taskId: 'ag_wait_1',
      primitive: 'agent',
      name: 'norm-auditor',
      model: 'Claude Opus 5.5 (High)',
      actionVerb: '等待回执中…',
      state: 'waiting',
      startedAt: '2026-12-26T02:01:00Z',
      updatedAt: '2026-12-26T02:02:00Z',
    })
    const waitStatus = mapBackgroundTasksToStudioStatus(
      waitingTracker.buildEventIfChanged('prj_v5_swarm', 'tk_w', '2026-12-26T02:02:00Z', true)!,
    )
    UpdateStudioStatusRequestSchema.parse(waitStatus)
    expect(waitStatus.specialists?.[0]?.state).toBe('queued')
    expect(waitStatus.specialists?.[0]?.taskType).toBe('agent|Claude Opus 5.5 (High)')

    const directSnapStatus = mapSwarmSnapshotToStudioStatus({
      swarmId: convId,
      goalTitle: '南网标书口径与主文档',
      mode: 'swarm',
      activeCount: 0,
      totalCount: 1,
      rosterSnapshot: [
        { name: 'norm-auditor', label: 'norm-auditor', role: '核查', model: 'Claude Opus 5.5 (High)', state: 'waiting' },
      ],
      threadsSnapshot: [],
      latestPostSeq: 2,
      postCount: 2,
      updatedAt: '2026-12-26T02:02:45Z',
    })
    UpdateStudioStatusRequestSchema.parse(directSnapStatus)
    expect(directSnapStatus.specialists?.[0]?.state).toBe('queued')

    const livePostEvent = mapSwarmLivePostToAgentEvent(convId, passPost!, { projectId: 'prj_v5_swarm' })
    PostAgentEventInputSchema.parse(livePostEvent)
    if (livePostEvent.payload.kind === 'team_activity') {
      expect(JSON.parse(livePostEvent.payload.summary).seq).toBe(2)
    }
  })

  it('prunes oversized background_tasks snapshots cleanly so team_activity.summary is ALWAYS valid JSON <= 2000 chars', () => {
    const tracker = new BackgroundTasksTracker()
    const nowIso = '2026-12-26T02:10:00.000Z'
    for (let i = 1; i <= 25; i += 1) {
      tracker.upsert({
        taskId: `task_${i}`,
        primitive: i % 3 === 0 ? 'teamwork' : 'agent',
        name: `专项核查任务模块编号_${i}_超长描述字段测试`,
        model: 'Claude Opus 5.5 (High)',
        actionVerb: '协同核验中…',
        state: 'running',
        startedAt: nowIso,
        updatedAt: nowIso,
      })
    }
    const event = tracker.buildEventIfChanged('prj_big', 'turn_big', nowIso, true)!
    const mapped = mapBackgroundTasksToAgentEvent(event)
    PostAgentEventInputSchema.parse(mapped)
    const budget = new TurnEdgeBudget(65_536)
    const filtered = filterOutboundTurnEvent(mapped, resolveCliStreamProfile({ tier: 'L2' }), budget)
    expect(filtered).not.toBeNull()
    if (filtered?.payload.kind === 'team_activity') {
      expect(filtered.payload.summary.length).toBeLessThanOrEqual(2000)
      const parsed = JSON.parse(filtered.payload.summary) as { tasks: unknown[] }
      expect(Array.isArray(parsed.tasks)).toBe(true)
      expect(parsed.tasks.length).toBeGreaterThan(0)
    }

    const payload = buildSwarmBoardLivePayload({
      swarmId: 'sw_unit',
      title: '测试协同白板',
      postCount: 5,
      threads: [{ id: 't1', title: '核查', progress: 100, completedTasks: 2, totalTasks: 2 }],
      roster: [{ name: 'coordinator', model: 'gemini-4-neon-xhigh', state: 'working', lastPostAt: nowIso }],
      posts: [],
      nowMs: Date.parse(nowIso),
    })
    const snapMapped = mapSwarmLiveSnapshotToAgentEvent(payload, { projectId: 'prj_big' })
    PostAgentEventInputSchema.parse(snapMapped)
  })
})
