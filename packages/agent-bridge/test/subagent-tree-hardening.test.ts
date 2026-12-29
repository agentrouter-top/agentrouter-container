import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import type { Stats } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_MAX_TRANSCRIPT_BYTES,
  collectAgySubagentTreeUsage,
  collectBaselineTreeCursors,
  extractAgyTranscriptSteps,
  getAgyTranscriptPath,
} from '../src/subagent-tree.ts'
import { readSwarmMemberChildren } from '../src/subagent-tree/subagent-discovery.ts'
import { parseTranscriptContent } from '../src/subagent-tree/transcript-parser.ts'
import { readAndParseTranscriptWithRetry } from '../src/subagent-tree/transcript-reader.ts'

const tempDirs: string[] = []

async function makeTempAppDataDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ar-subagent-tree-hardening-'))
  tempDirs.push(dir)
  return dir
}

async function writeTranscript(appDataDir: string, convId: string, lines: unknown[]): Promise<string> {
  const filePath = getAgyTranscriptPath(convId, { AGY_APP_DATA_DIR: appDataDir })
  await mkdir(path.dirname(filePath), { recursive: true })
  const body = lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n'
  await writeFile(filePath, body, 'utf8')
  return filePath
}

async function writeSwarmMembers(appDataDir: string, convId: string, raw: string): Promise<string> {
  const membersPath = path.join(appDataDir, 'brain', convId, '.system_generated', 'swarm', 'members.json')
  await mkdir(path.dirname(membersPath), { recursive: true })
  await writeFile(membersPath, raw, 'utf8')
  return membersPath
}

afterEach(async () => {
  while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true })
})

describe('subagent-tree hardening (Iteration 8)', () => {
  it('1. retries swarm members.json on Windows lock errors (EBUSY/EPERM/EACCES) & partial JSON, while failing fast on ENOENT', async () => {
    const appDataDir = await makeTempAppDataDir()
    const env = { AGY_APP_DATA_DIR: appDataDir }

    // 1a. ENOENT returns immediately with 0ms sleep even with huge retryDelaysMs
    const startMs = Date.now()
    const missing = await readSwarmMemberChildren('no-swarm-conv', env, { retryDelaysMs: [0, 5_000, 5_000] })
    expect(missing).toEqual([])
    expect(Date.now() - startMs).toBeLessThan(500)

    // 1b. Transient EBUSY + EACCES + truncated mid-write partial JSON recover on retry
    let attempts = 0
    const fakeStat = { isSymbolicLink: () => false, isFile: () => true } as unknown as Stats
    const recovered = await readSwarmMemberChildren('swarm-root-1', env, {
      retryDelaysMs: [0, 1, 1, 1],
      fsHooks: {
        lstat: (async () => {
          attempts += 1
          if (attempts === 1) throw Object.assign(new Error('file busy'), { code: 'EBUSY' })
          return fakeStat
        }) as unknown as typeof import('node:fs/promises').lstat,
        readFile: (async () => {
          if (attempts === 2) throw Object.assign(new Error('sharing violation'), { code: 'EACCES' })
          if (attempts === 3) return '{"members":[{"conversation_id":"worker-1","role":"builder"'
          return JSON.stringify({
            members: {
              builder: { conversation_id: 'worker-1', applied_model: 'gemini-3-pro' },
              verifier: { conversation_id: 'worker-2', role: 'qa-verifier', desired_model: 'claude-opus' },
            },
          })
        }) as unknown as typeof import('node:fs/promises').readFile,
      },
    })

    expect(attempts).toBe(4)
    expect(recovered).toEqual([
      { conversationId: 'worker-1', role: 'builder', typeName: 'swarm', model: 'gemini-3-pro' },
      { conversationId: 'worker-2', role: 'qa-verifier', typeName: 'swarm', model: 'claude-opus' },
    ])

    // 1c. Symlinked members.json is refused immediately
    const realTarget = path.join(appDataDir, 'outside-members.json')
    await writeFile(realTarget, JSON.stringify({ members: [{ conversation_id: 'escaped-worker' }] }), 'utf8')
    const linkDir = path.join(appDataDir, 'brain', 'symlink-root', '.system_generated', 'swarm')
    await mkdir(linkDir, { recursive: true })
    await symlink(realTarget, path.join(linkDir, 'members.json'))
    expect(await readSwarmMemberChildren('symlink-root', env, { retryDelaysMs: [0, 10] })).toEqual([])
  })

  it('2. discovers and bills active swarm children even when parent transcript.jsonl is momentarily absent', async () => {
    const appDataDir = await makeTempAppDataDir()
    const env = { AGY_APP_DATA_DIR: appDataDir }

    // Parent root has NO transcript.jsonl, ONLY swarm/members.json (partial JSON rewritten mid-retry)
    const membersPath = await writeSwarmMembers(appDataDir, 'swarm-parent-no-log', '{"members":[')
    await writeTranscript(appDataDir, 'swarm-worker-a', [
      { step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-3-pro', input_tokens: 1200, cache_read_tokens: 400, output_tokens: 300 },
    ])
    await writeTranscript(appDataDir, 'swarm-worker-b', [
      { step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'claude-sonnet', input_tokens: 800, cache_read_tokens: 100, output_tokens: 200 },
    ])

    const timer = setTimeout(() => {
      void writeFile(
        membersPath,
        JSON.stringify({
          members: [
            { conversation_id: 'swarm-worker-a', role: 'backend-builder', applied_model: 'gemini-3-pro' },
            { conversation_id: 'swarm-worker-b', role: 'frontend-builder', applied_model: 'claude-sonnet' },
          ],
        }),
        'utf8',
      )
    }, 25)

    try {
      const result = await collectAgySubagentTreeUsage({
        projectId: 'prj_swarm_missing_parent',
        rootConversationId: 'swarm-parent-no-log',
        env,
        retryDelaysMs: [0, 40, 80, 120],
      })
      expect(result.foundRootFile).toBe(false)
      expect(result.subagentRunsCount).toBe(2)
      expect(result.treeSnapshot.totalNodes).toBe(3)
      expect(result.totals).toEqual({ inputTokens: 2000, cacheReadTokens: 500, outputTokens: 500, totalSteps: 2 })
      expect(result.nextCursors['swarm-worker-a']).toBe(0)
      expect(result.nextCursors['swarm-worker-b']).toBe(0)
      expect(result.nextCursors['swarm-parent-no-log']).toBeUndefined()
      expect(result.idempotencyKey).toMatch(/^agy-tree:prj_swarm_missing_parent:swarm-parent-no-log:/)
    } finally {
      clearTimeout(timer)
    }
  })

  it('3. streams oversized transcripts line-by-line above maxTranscriptBytes with exact parity to fast-path readFile', async () => {
    expect(DEFAULT_MAX_TRANSCRIPT_BYTES).toBe(64 * 1024 * 1024)
    const appDataDir = await makeTempAppDataDir()
    const env = { AGY_APP_DATA_DIR: appDataDir }

    const lines: unknown[] = []
    for (let i = 0; i < 120; i += 1) {
      lines.push({
        step_index: i,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'gemini-3-pro',
        input_tokens: 100 + i,
        cache_read_tokens: 50,
        output_tokens: 20,
        thinking: `Step ${i} planning summary`,
        ...(i === 10
          ? { tool_calls: [{ id: 'tc-sub-1', name: 'invoke_subagent', args: { Role: 'analyst', TypeName: 'researcher' } }] }
          : {}),
      })
      if (i === 10) {
        lines.push({
          step_index: 1000,
          type: 'GENERIC',
          tool_call_id: 'tc-sub-1',
          status: 'DONE',
          text: 'Created the following subagent:\n{"conversationId":"stream-child-1","role":"analyst"}\nDone.',
        })
      }
    }
    lines.push('{"step_index": 9999, "status": "RUNNING", "truncated_partial')

    const transcriptPath = await writeTranscript(appDataDir, 'long-customer-conv', lines)
    await writeTranscript(appDataDir, 'stream-child-1', [
      { step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-3-flash', input_tokens: 500, cache_read_tokens: 0, output_tokens: 150 },
    ])

    const fast = await readAndParseTranscriptWithRetry(transcriptPath, -1, { retryDelaysMs: [0], maxTranscriptBytes: 10 * 1024 * 1024 })
    const streamed = await readAndParseTranscriptWithRetry(transcriptPath, -1, { retryDelaysMs: [0], maxTranscriptBytes: 512 })
    expect(fast.foundFile).toBe(true)
    expect(fast.usedStreaming).toBe(false)
    expect(streamed.foundFile).toBe(true)
    expect(streamed.usedStreaming).toBe(true)
    expect(streamed.parsed).toEqual(fast.parsed)
    expect(streamed.parsed?.billedSteps).toHaveLength(120)
    expect(streamed.parsed?.children).toHaveLength(1)

    const extracted = await extractAgyTranscriptSteps('long-customer-conv', 117, { env, retryDelaysMs: [0], maxTranscriptBytes: 512 })
    expect(extracted.foundFile).toBe(true)
    expect(extracted.steps.map((s) => s.stepIndex)).toEqual([118, 119])
    expect(extracted.maxStepIndex).toBe(1000)

    const tree = await collectAgySubagentTreeUsage({
      projectId: 'prj_stream_guard',
      rootConversationId: 'long-customer-conv',
      cursors: { 'long-customer-conv': 118 },
      env,
      retryDelaysMs: [0],
      maxTranscriptBytes: 512,
    })
    expect(tree.subagentRunsCount).toBe(1)
    expect(tree.totals.totalSteps).toBe(2)
    expect(tree.totals.inputTokens).toBe(219 + 500)

    const baseline = await collectBaselineTreeCursors({
      rootConversationId: 'long-customer-conv',
      env,
      retryDelaysMs: [0],
      maxTranscriptBytes: 512,
    })
    expect(baseline['long-customer-conv']).toBe(1000)
    expect(baseline['stream-child-1']).toBe(0)
  })

  it('4. merges repeated same-step_index lines monotonically (Math.max per counter) and never downgrades DONE back to RUNNING', () => {
    const raw = [
      // Step 0: repeated DONE lines with differing highs -> merge monotonically via Math.max
      JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-3-pro', input_tokens: 1500, cache_read_tokens: 200, output_tokens: 180, created_at: '2026-12-29T06:00:00.000Z' }),
      JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 900, cache_read_tokens: 650, output_tokens: 240 }),
      // Step 1: DONE followed by stale out-of-order RUNNING line -> stay DONE & preserve max tokens
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-3-pro', input_tokens: 2200, cache_read_tokens: 900, output_tokens: 310 }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'RUNNING', input_tokens: 400, cache_read_tokens: 100, output_tokens: 25 }),
      // Step 2: must NOT be clamped by stale out-of-order RUNNING line on step 1
      JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-3-pro', input_tokens: 800, cache_read_tokens: 300, output_tokens: 90 }),
    ].join('\n')

    const parsed = parseTranscriptContent(raw, -1)
    expect(parsed.status).toBe('done')
    expect(parsed.earliestRunningStepIndex).toBeNull()
    expect(parsed.maxCompletedStepIndex).toBe(2)
    expect(parsed.billedSteps).toEqual([
      { stepIndex: 0, model: 'gemini-3-pro', inputTokens: 1500, cacheReadTokens: 650, outputTokens: 240, createdAt: '2026-12-29T06:00:00.000Z' },
      { stepIndex: 1, model: 'gemini-3-pro', inputTokens: 2200, cacheReadTokens: 900, outputTokens: 310 },
      { stepIndex: 2, model: 'gemini-3-pro', inputTokens: 800, cacheReadTokens: 300, outputTokens: 90 },
    ])
    expect(parsed.allStepsTotals).toEqual({ stepCount: 3, inputTokens: 4500, cacheReadTokens: 1850, outputTokens: 640 })

    // Contrast: genuinely still-RUNNING billable step MUST still clamp billing
    const stillRunning = parseTranscriptContent(
      [
        JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 500, output_tokens: 50 }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'RUNNING', input_tokens: 300, output_tokens: 10 }),
        JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 700, output_tokens: 80 }),
      ].join('\n'),
      -1,
    )
    expect(stillRunning.status).toBe('running')
    expect(stillRunning.earliestRunningStepIndex).toBe(1)
    expect(stillRunning.maxCompletedStepIndex).toBe(0)
    expect(stillRunning.billedSteps.map((s) => s.stepIndex)).toEqual([0])
  })
})
