import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ContainerDefinitionSchema } from '@agentrouter-top/container-protocol'
import { AgentBridgeClient } from '../src/client.ts'
import { HeartbeatManager } from '../src/heartbeat.ts'
import { InMemoryContainerServer } from '../src/mock-server.ts'
import { getProjectSandboxDir } from '../src/sandbox.ts'
import { createBridgeTools } from '../src/tools.ts'
import {
  AgentWatchDaemon,
  STUDIO_DISPATCHES_DIR,
  STUDIO_WAVES_DIR,
  type WatchConfig,
} from '../src/watch.ts'

function makeQaTeamContainer() {
  return ContainerDefinitionSchema.parse({
    id: 'gate2-qa-team-v1',
    version: '1.0.0',
    name: 'Gate 2 QA Team',
    description: 'Generic team container for QA barrier regression.',
    branding: { title: 'QA Team', locale: 'zh-CN' },
    agentProfile: {
      coordinatorLabel: 'Coordinator',
      qaLoopEnabled: true,
      specialists: [
        { id: 'drafter', label: 'Drafter', tone: 'writing', responsibilities: ['Draft'], canChallenge: false },
        { id: 'qa', label: 'QA', tone: 'reject', responsibilities: ['Verify'], canChallenge: true },
        { id: 'lead', label: 'Lead', tone: 'verified', responsibilities: ['Assemble'], canChallenge: false },
      ],
    },
    primitives: [
      { id: 'frontdoor', enabled: true, tier: 'starter', config: {} },
      { id: 'sandbox_storage', enabled: true, tier: 'standard', config: {} },
      { id: 'collab_channel', enabled: true, tier: 'standard', config: {} },
      { id: 'billing_credits', enabled: true, tier: 'standard', config: {} },
      { id: 'model_compute', enabled: false, tier: 'payg', config: {} },
    ],
    intake: { fields: [] },
    stages: [{ id: 'drafting', label: 'Drafting' }],
  })
}

function makeConfig(url: string, token: string, workDir: string): WatchConfig {
  return {
    url,
    token,
    agentId: 'gate2-qa-watch',
    workDir,
    runner: 'agy',
    mode: 'dual',
    pollIntervalMs: 500,
    leaseTtlSeconds: 180,
    once: false,
    maxConcurrentRuns: 3,
    maxConcurrentSpecialistsPerProject: 3,
    maxConcurrentWorkers: 4,
    runTimeoutMs: 60_000,
    agySkipPermissions: true,
    agyNoServer: false,
    useSse: false,
    smartStartupSeed: true,
    emitCoordinatorReceipts: true,
  }
}

describe('Gate 2 Regression: QA Challenge Wave Bounded Termination via MCP Tools', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('preserves wave manifest challenge metadata in container_dispatch_specialist and terminates QA rejection loop at maxChallengeRounds -> assemble', async () => {
    const server = new InMemoryContainerServer({
      container: makeQaTeamContainer(),
      bridgeToken: 'tok_gate2_qa',
    })
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-gate2-qa-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))

    const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_gate2', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Gate 2 QA Loop Cap' }),
    })
    const { project } = (await createRes.json()) as { project: { id: string } }

    const sandboxDir = getProjectSandboxDir(workDir, project.id)
    await mkdir(path.join(sandboxDir, STUDIO_DISPATCHES_DIR), { recursive: true })
    await writeFile(
      path.join(sandboxDir, '.ar-watch-state.json'),
      JSON.stringify({
        version: 1,
        projectId: project.id,
        runner: 'agy',
        conversationId: null,
        frontdeskConversationId: 'conv_fd',
        workerConversationId: null,
        specialistConversations: {},
        lastHandledSeq: 0,
        initialized: true,
        lastRunAt: null,
        lastRunStatus: null,
        lastError: null,
        turnCount: 1,
        workerTurnCount: 0,
        lastWorkerRunAt: null,
        lastWorkerStatus: null,
        lastWorkerError: null,
        transcriptCursors: {},
      }),
      'utf8',
    )

    const client = new AgentBridgeClient({
      baseUrl,
      token: 'tok_gate2_qa',
      agentId: 'gate2-qa-watch',
    })
    const tools = createBridgeTools({
      client,
      heartbeats: new HeartbeatManager(client),
      workDir,
    })
    const dispatchTool = tools.find((t) => t.name === 'container_dispatch_specialist')!
    const postTeamTool = tools.find((t) => t.name === 'container_post_team_event')!

    const waveId = 'wave_gate2_cap'
    await dispatchTool.execute({
      projectId: project.id,
      specialistRole: 'drafter',
      taskType: 'draft',
      targetScope: 'working/specialists/drafter',
      summary: 'Initial draft',
      waveId,
      dispatchId: 'dsp_init',
    })

    // Seed wave manifest metadata as Watch / coordinator does
    const wavePath = path.join(sandboxDir, STUDIO_WAVES_DIR, `${waveId}.json`)
    const existingWave = JSON.parse(await readFile(wavePath, 'utf8')) as Record<string, unknown>
    await writeFile(
      wavePath,
      JSON.stringify({
        ...existingWave,
        phase: 'writers',
        challengeRound: 0,
        maxChallengeRounds: 2,
        qaQueued: false,
        writerRoles: ['drafter'],
        qaRole: 'qa',
      }),
      'utf8',
    )

    let qaCount = 0
    const execOrder: string[] = []
    const daemon = new AgentWatchDaemon({
      config: makeConfig(baseUrl, 'tok_gate2_qa', workDir),
      client,
      logToStdout: false,
      runnerExecutor: async (req) => {
        const role = req.dispatch?.specialistRole ?? 'unknown'
        execOrder.push(`${role}:${req.dispatch?.taskType}`)
        if (role === 'qa') {
          qaCount += 1
          if (qaCount > 4) {
            throw new Error(`Unbounded QA challenge loop exceeded cap (qaCount=${qaCount})`)
          }
          await postTeamTool.execute({
            projectId: project.id,
            payload: {
              kind: 'agent_challenge',
              challengerRole: 'qa',
              targetRole: 'drafter',
              outcome: 'rejected',
              waveId,
              issueSummary: `QA rejection #${qaCount}`,
              rewriteInstruction: `Rewrite round #${qaCount}`,
              round: qaCount,
            },
          })
          await dispatchTool.execute({
            projectId: project.id,
            specialistRole: 'drafter',
            taskType: 'revise',
            targetScope: 'working/specialists/drafter',
            summary: `Rewrite #${qaCount}`,
            waveId,
            wavePhase: 'rewrite',
          })
        }
        return { exitCode: 0, conversationId: `conv_${role}`, durationMs: 5 }
      },
    })
    cleanups.push(() => daemon.stop())

    await daemon.pollOnce({ waitForRuns: true })

    expect(qaCount).toBeLessThanOrEqual(3)
    expect(execOrder[execOrder.length - 1]).toBe('lead:assemble')
  })
})
