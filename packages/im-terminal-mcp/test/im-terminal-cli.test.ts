// Unified CLI subprocess & MCP stdio contract tests for @agentrouter-top/im-terminal-mcp.
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  createImTerminalTools,
  ImTerminalRuntime,
  loadTerminalConfig,
  McpStdioServer,
  type SendQueuedSuccessResult,
  type SendStaleConversationResult,
} from '../src/index.ts'
import { MockMatrixServer } from './mock-matrix-server.ts'

const CLI_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/cli.ts')

function runCliSubprocess(
  args: string[],
  env: Record<string, string | undefined>,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    child.on('error', reject)
    child.on('close', (code) => {
      resolve({ code, stdout, stderr })
    })
  })
}

function spawnCliBackground(
  args: string[],
  env: Record<string, string | undefined>,
): {
  child: ChildProcess
  done: Promise<{ code: number | null; stdout: string; stderr: string }>
} {
  const child = spawn(process.execPath, [CLI_PATH, ...args], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout?.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8')
  })
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8')
  })
  const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, stdout, stderr }))
  })
  return { child, done }
}

describe('im-terminal-mcp unified CLI & MCP contract suite', () => {
  const mock = new MockMatrixServer()
  let baseUrl = ''
  let tmpDir = ''

  const TOKENS = {
    duty: 'syt_cli_ops_duty_secret_11111',
    founder: 'syt_cli_founder_secret_22222',
  }

  beforeAll(async () => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'im-terminal-cli-test-'))
    baseUrl = await mock.start()

    mock.registerToken({ accessToken: TOKENS.duty, userId: '@ops-duty:test.local', deviceId: 'DUTY_1' })
    mock.registerToken({ accessToken: TOKENS.founder, userId: '@founder:test.local', deviceId: 'FOUNDER_1' })
  })

  afterAll(async () => {
    await mock.stop()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  function makeRuntime(token: string, extraEnv?: Record<string, string>): ImTerminalRuntime {
    const cfg = loadTerminalConfig({
      IM_HOMESERVER: baseUrl,
      IM_ACCESS_TOKEN: token,
      ...extraEnv,
    })
    return new ImTerminalRuntime(cfg)
  }

  it('Unified CLI subprocesses (watch --takeover, check-unread --peek, reply single/multi/messages-file/freshness) work cleanly on Node 24 with process.exitCode', async () => {
    const founder = makeRuntime(TOKENS.founder)
    const duty = makeRuntime(TOKENS.duty)

    const dmRes = await founder.manageRoom({
      action: 'create',
      name: 'CLI E2E DM',
      isDirect: true,
      invite: ['@ops-duty:test.local'],
    })
    const dmRoomId = String(dmRes.roomId)
    const supplyRes = await founder.manageRoom({
      action: 'create',
      name: 'CLI Supply Room',
      roomAliasName: 'cli-supply',
      invite: ['@ops-duty:test.local'],
    })
    const supplyRoomId = String(supplyRes.roomId)
    await duty.manageRoom({ action: 'join', roomIdOrAlias: dmRoomId })
    await duty.manageRoom({ action: 'join', roomIdOrAlias: supplyRoomId })
    mock.setAccountData('@ops-duty:test.local', 'm.direct', { '@founder:test.local': [dmRoomId] })

    const envFile = path.join(tmpDir, 'cli-duty.env')
    const stateFile = path.join(tmpDir, 'cli-cursor.json')
    const lockFile = path.join(tmpDir, 'cli-watch.lock')
    const mediaDir = path.join(tmpDir, 'cli-media')
    const topoFile = path.join(tmpDir, 'cli-topology.json')
    const messagesJsonFile = path.join(tmpDir, 'cli-messages.json')

    writeFileSync(
      envFile,
      [
        `IM_HOMESERVER=${baseUrl}`,
        `IM_USER_ID=@ops-duty:test.local`,
        `IM_DEVICE_ID=DUTY_1`,
        `IM_ACCESS_TOKEN=${TOKENS.duty}`,
      ].join('\n'),
      'utf8',
    )
    writeFileSync(
      topoFile,
      JSON.stringify({
        dm_room_id: dmRoomId,
        supply_room_id: supplyRoomId,
        supply_room_alias: '#cli-supply:test.local',
      }),
      'utf8',
    )
    writeFileSync(messagesJsonFile, JSON.stringify({ messages: ['File seg 1', 'File seg 2'] }), 'utf8')

    const commonArgs = [
      '--env-file',
      envFile,
      '--state-file',
      stateFile,
      '--lock-file',
      lockFile,
      '--media-dir',
      mediaDir,
      '--topology-file',
      topoFile,
    ]

    // 1. Seed unread DM message, test `check-unread --peek` (does not consume) then `check-unread` (consumes)
    const msgUnread = await founder.sendEvent({ roomId: dmRoomId, body: 'unread ping via CLI' })

    const peekRun = await runCliSubprocess(['check-unread', '--peek', ...commonArgs], {})
    expect(peekRun.code).toBe(0)
    const peekJson = JSON.parse(peekRun.stdout.trim()) as {
      status: string
      count: number
      events: Array<{ eventId: string }>
    }
    expect(peekJson.status).toBe('signal')
    expect(peekJson.events.some((e) => e.eventId === msgUnread.eventId)).toBe(true)

    // Still unread because --peek did not advance cursor!
    const drainRun = await runCliSubprocess(['check-unread', ...commonArgs], {})
    expect(drainRun.code).toBe(0)
    const drainJson = JSON.parse(drainRun.stdout.trim()) as {
      status: string
      count: number
      events: Array<{ eventId: string }>
    }
    expect(drainJson.status).toBe('signal')
    expect(drainJson.events.some((e) => e.eventId === msgUnread.eventId)).toBe(true)

    // Now drained -> empty
    const emptyRun = await runCliSubprocess(['check-unread', ...commonArgs], {})
    expect(emptyRun.code).toBe(0)
    expect((JSON.parse(emptyRun.stdout.trim()) as { status: string }).status).toBe('empty')

    // 2. Spawn watcher #1 in background, verify non-takeover gets exit code 2 ("locked"),
    //    then spawn watcher #2 with --takeover -> watcher #1 exits 0 with {"status":"superseded"}!
    const w1 = spawnCliBackground(['watch', '--takeover', '--timeout-ms', '5000', ...commonArgs], {})
    const lockWaitDeadline = Date.now() + 5000
    while (!existsSync(lockFile) && Date.now() < lockWaitDeadline) {
      await new Promise((r) => setTimeout(r, 30))
    }
    expect(existsSync(lockFile)).toBe(true)

    const lockedRun = await runCliSubprocess(['watch', '--timeout-ms', '1000', ...commonArgs], {})
    expect(lockedRun.code).toBe(2)
    expect((JSON.parse(lockedRun.stdout.trim()) as { status: string }).status).toBe('locked')

    const w2 = spawnCliBackground(['watch', '--takeover', '--timeout-ms', '5000', ...commonArgs], {})
    const w1Out = await w1.done
    expect(w1Out.code).toBe(0)
    const w1Json = JSON.parse(w1Out.stdout.trim()) as { status: string; superseded: boolean }
    expect(w1Json.status).toBe('superseded')
    expect(w1Json.superseded).toBe(true)

    // Trigger real signal on watcher #2
    const wakeMsg = await founder.sendEvent({ roomId: dmRoomId, body: 'wake watcher 2' })
    const w2Out = await w2.done
    expect(w2Out.code).toBe(0)
    const w2Json = JSON.parse(w2Out.stdout.trim()) as {
      status: string
      count: number
      events: Array<{ eventId: string; domain?: string }>
    }
    expect(w2Json.status).toBe('signal')
    expect(w2Json.events.some((e) => e.eventId === wakeMsg.eventId && e.domain === 'dm')).toBe(true)

    // 3. CLI `reply` with --room shortcut, --ack, --expect-latest, --with-result, multi --body
    const replyOk = await runCliSubprocess(
      [
        'reply',
        '--room',
        'dm',
        '--ack',
        wakeMsg.eventId,
        '--expect-latest',
        wakeMsg.eventId,
        '--body',
        'Reply part A',
        '--body',
        'Reply part B',
        '--segment-delay-ms',
        '10',
        '--with-result',
        ...commonArgs,
      ],
      {},
    )
    expect(replyOk.code).toBe(0)
    const replyOkJson = JSON.parse(replyOk.stdout.trim()) as {
      ok: boolean
      status: string
      sentCount: number
      resultEventId: string | null
    }
    expect(replyOkJson.ok).toBe(true)
    expect(replyOkJson.status).toBe('replied')
    expect(replyOkJson.sentCount).toBe(2)
    expect(replyOkJson.resultEventId).toBeTruthy()

    // 4. CLI `reply` with stale --expect-latest aborts with exitCode 3 and stale_conversation JSON on stdout
    const newerPeer = await founder.sendEvent({ roomId: dmRoomId, body: 'interrupting before CLI reply' })
    const staleCli = await runCliSubprocess(
      [
        'reply',
        '--room',
        'dm',
        '--expect-latest',
        wakeMsg.eventId,
        '--body',
        'must not send from CLI',
        '--no-result',
        ...commonArgs,
      ],
      {},
    )
    expect(staleCli.code).toBe(3)
    const staleCliJson = JSON.parse(staleCli.stdout.trim()) as {
      ok: boolean
      status: string
      actualLatestEventId: string
    }
    expect(staleCliJson.ok).toBe(false)
    expect(staleCliJson.status).toBe('stale_conversation')
    expect(staleCliJson.actualLatestEventId).toBe(newerPeer.eventId)

    // 5. CLI `reply` with --messages-file + --room supply shortcut + --no-result
    const fileReply = await runCliSubprocess(
      [
        'reply',
        '--room',
        'supply',
        '--messages-file',
        messagesJsonFile,
        '--segment-delay-ms',
        '10',
        '--no-result',
        ...commonArgs,
      ],
      {},
    )
    expect(fileReply.code).toBe(0)
    const fileReplyJson = JSON.parse(fileReply.stdout.trim()) as {
      ok: boolean
      roomId: string
      sentCount: number
      resultEventId: string | null
    }
    expect(fileReplyJson.ok).toBe(true)
    expect(fileReplyJson.roomId).toBe(supplyRoomId)
    expect(fileReplyJson.sentCount).toBe(2)
    expect(fileReplyJson.resultEventId).toBeNull()
  })

  it('MCP server keeps exact 6 orthogonal tools and exposes freshness guard & queued messages on im_send', async () => {
    const founder = makeRuntime(TOKENS.founder)
    const duty = makeRuntime(TOKENS.duty)
    const created = await founder.manageRoom({ action: 'create', name: 'MCP Send Room', invite: ['@ops-duty:test.local'] })
    const roomId = String(created.roomId)
    await duty.manageRoom({ action: 'join', roomIdOrAlias: roomId })
    const p1 = await founder.sendEvent({ roomId, body: 'msg 1' })
    const p2 = await founder.sendEvent({ roomId, body: 'msg 2' })

    const input = new PassThrough()
    const output = new PassThrough()
    const server = new McpStdioServer({
      tools: createImTerminalTools(duty),
      redactionSecret: duty.getRedactionSecret(),
      input,
      output,
    })

    const lines: string[] = []
    output.on('data', (chunk: Buffer) => {
      for (const l of chunk.toString('utf8').split('\n')) {
        if (l.trim()) lines.push(l.trim())
      }
    })

    const run = server.start()
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })}\n`)
    input.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'im_send',
          arguments: {
            roomId,
            body: 'should block as stale',
            expectedLatestEventId: p1.eventId,
          },
        },
      })}\n`,
    )
    input.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'im_send',
          arguments: {
            roomId,
            messages: ['mcp part 1', 'mcp part 2'],
            segmentDelayMs: 5,
            expectedLatestEventId: p2.eventId,
            txnId: 'mcp-q-1',
          },
        },
      })}\n`,
    )
    input.end()
    await run

    const responses = lines.map((l) => JSON.parse(l) as { id: number; result: Record<string, unknown> })
    const listRes = responses.find((r) => r.id === 1)
    const tools =
      (listRes?.result.tools as Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }>) ?? []
    expect(tools.map((t) => t.name)).toEqual([
      'im_whoami',
      'im_rooms',
      'im_read',
      'im_send',
      'im_room_manage',
      'im_wait',
    ])
    const imSendTool = tools.find((t) => t.name === 'im_send')
    expect(Object.keys(imSendTool?.inputSchema.properties ?? {})).toEqual(
      expect.arrayContaining(['expectedLatestEventId', 'force', 'messages', 'segmentDelayMs']),
    )

    const staleToolRes = responses.find((r) => r.id === 2)?.result as {
      isError: boolean
      structuredContent: SendStaleConversationResult
    }
    expect(staleToolRes.isError).toBe(false)
    expect(staleToolRes.structuredContent.ok).toBe(false)
    expect(staleToolRes.structuredContent.status).toBe('stale_conversation')
    expect(staleToolRes.structuredContent.actualLatestEventId).toBe(p2.eventId)

    const queueToolRes = responses.find((r) => r.id === 3)?.result as {
      isError: boolean
      structuredContent: SendQueuedSuccessResult
    }
    expect(queueToolRes.isError).toBe(false)
    expect(queueToolRes.structuredContent.ok).toBe(true)
    expect(queueToolRes.structuredContent.sentCount).toBe(2)
    expect(queueToolRes.structuredContent.sentEvents.map((s) => s.txnId)).toEqual(['mcp-q-1-p0', 'mcp-q-1-p1'])
  })
})
