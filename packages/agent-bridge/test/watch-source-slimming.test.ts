import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { PostAgentEventInput } from '@agentrouter-top/container-protocol'
import { parseCliArgs } from '../src/cli.ts'
import { AgentBridgeClient } from '../src/client.ts'
import { InMemoryContainerServer } from '../src/mock-server.ts'
import { AgentWatchDaemon } from '../src/watch.ts'
import { LiveTurnActivityRelay } from '../src/watch/swarm-board-relay.ts'

describe('Watch source slimming: zero raw turn_trace JSON, zero English CoT, zero robotic "已接收" receipts by default', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn().catch(() => {})
    }
  })

  it('defaults emitCoordinatorReceipts=false and suppresses raw turn_trace / coordinator_receipt uploads during a Frontdesk turn', async () => {
    const parsed = parseCliArgs(['watch'], {
      AR_BRIDGE_URL: 'https://example.test',
      AR_BRIDGE_TOKEN: 'ar_brg_slim_1',
    })
    expect(parsed.mode).toBe('watch')
    if (parsed.mode === 'watch') {
      expect(parsed.config.emitCoordinatorReceipts).toBe(false)
    }

    const server = new InMemoryContainerServer({ bridgeToken: 'brg_slim_secret' })
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-watch-slim-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))

    const projRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': 'cust_slim', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Source Slimming Check', workflowMode: 'direct' }),
    })
    const { project } = (await projRes.json()) as { project: { id: string } }
    await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/messages`, {
      method: 'POST',
      headers: { 'X-Subject': 'cust_slim', 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: '请帮我核对目录结构' }),
    })

    const postedEvents: PostAgentEventInput[] = []
    const client = new AgentBridgeClient({
      baseUrl,
      token: 'brg_slim_secret',
      agentId: 'slim-watch-agent',
    })
    const origPostEvent = client.postEvent.bind(client)
    client.postEvent = async (projectId, input) => {
      postedEvents.push(input)
      return origPostEvent(projectId, input)
    }

    const daemon = new AgentWatchDaemon({
      config: {
        url: baseUrl,
        token: 'brg_slim_secret',
        agentId: 'slim-watch-agent',
        workDir,
        runner: 'agy',
        mode: 'dual',
        pollIntervalMs: 60_000,
        leaseTtlSeconds: 180,
        once: false,
        maxConcurrentRuns: 2,
        runTimeoutMs: 60_000,
        agySkipPermissions: true,
        agyNoServer: false,
        smartStartupSeed: false,
        useSse: false,
        useServer: false,
        emitCoordinatorReceipts: false,
        strictIsolation: false,
      },
      client,
      logToStdout: false,
      runnerExecutor: async (req) => {
        await client.postEvent(req.project.id, {
          payload: { kind: 'text', body: '已核对目录结构。' },
        })
        return {
          exitCode: 0,
          conversationId: 'conv_slim_1',
          durationMs: 25,
          usage: { inputTokens: 100, outputTokens: 20 },
        }
      },
    })
    cleanups.push(() => daemon.stop())

    await daemon.pollOnce({ waitForRuns: true })

    // Also verify LiveTurnActivityRelay with emitProtocolEvents:false (the watch default) uploads ZERO turn_trace JSON
    const relay = new LiveTurnActivityRelay({
      projectId: project.id,
      turnId: 'slim_relay_1',
      turnKey: '1:1',
      client: {
        postEvent: async (_pid, input) => {
          postedEvents.push(input)
        },
      },
      traceEmitMode: 'folded',
      emitProtocolEvents: false,
      skipWakeupEmit: true,
    })
    relay.start()
    relay.recordStreamActivity({
      kind: 'thinking',
      thoughtText: 'Internal English CoT reasoning step that must never leak to project_events',
      timestampMs: Date.now(),
    })
    relay.recordStreamActivity({
      kind: 'tool_start',
      toolName: 'container_space_list',
      args: { summaryOnly: true },
      timestampMs: Date.now(),
    })
    await relay.finish()

    // Only the clean substantive text reply was uploaded; ZERO coordinator_receipt, ZERO turn_trace JSON, ZERO "已接收"!
    expect(postedEvents.map((e) => e.payload.kind)).toEqual(['text'])
    const serialized = JSON.stringify(postedEvents)
    expect(serialized).not.toContain('turn_trace')
    expect(serialized).not.toContain('coordinator_receipt')
    expect(serialized).not.toContain('Internal English CoT')
    expect(serialized).not.toContain('已接收')
    expect(serialized).not.toContain('正在唤醒工作引擎')
  })
})
