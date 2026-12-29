import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ProjectSchema } from '@agentrouter-top/container-protocol'
import { runSandboxDocBuild } from '../src/doc-build/index.ts'
import { buildHeaderXml } from '../src/doc-build/styles-and-parts.ts'
import { parseXmlDocument, readZipEntries } from '../src/ooxml-zip-xml.ts'
import { resolveSafeSandboxPath, sanitizeSegment } from '../src/path-safety.ts'
import type { WatchDaemonContext } from '../src/watch/daemon-context.ts'
import { tryExecuteViaSandboxd } from '../src/watch/sandboxd-exec-runtime.ts'
import { SandboxdClientError, formatCommandForSandboxd } from '../src/watch/sandboxd/config-and-tokens.ts'
import type { RunnerTurnRequest, WatchConfig } from '../src/watch/types.ts'
import { runFfmpegTranscodeToMp3 } from '../src/watch/voice.ts'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

function makeMockWatchCtx(
  capturedExecInputs: Array<Record<string, unknown>>,
  overrides?: { strict?: boolean; runner?: WatchConfig['runner']; customCmd?: string },
): WatchDaemonContext {
  const project = ProjectSchema.parse({
    id: 'prj_r2_bundle_b',
    containerId: 'generic-workspace-v1',
    subject: 'usr_r2',
    title: 'R2 Bundle B Security Project',
    status: 'open',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  })
  const config = {
    url: 'http://127.0.0.1:4100',
    token: 'brg_test_token_1234567890',
    agentId: 'agent_r2',
    workDir: '/tmp/ar-work',
    runner: overrides?.runner ?? 'claude',
    claudeBin: 'claude',
    customCmd: overrides?.customCmd,
    sandboxd: {
      enabled: true,
      strict: Boolean(overrides?.strict),
      endpoint: 'http://127.0.0.1:8090',
      networkMode: 'none' as const,
      defaultTimeoutMs: 30_000,
      healthTtlMs: 15_000,
      healthTimeoutMs: 3_000,
      tokenTtlSec: 300,
    },
  } as unknown as WatchConfig

  return {
    config,
    executorId: 'worker_r2',
    secretsToRedact: ['brg_test_token_1234567890'],
    log: vi.fn(),
    leaseManager: { getLeaseEpoch: () => 1 },
    sandboxdClient: {
      checkHealth: vi.fn(async () => ({ healthy: true, checkedAtMs: Date.now(), backend: 'local' })),
      exec: vi.fn(async (input: Record<string, unknown>) => {
        capturedExecInputs.push(input)
        return {
          execId: 'exec_r2_1',
          exitCode: 0,
          signal: null,
          timedOut: false,
          cancelled: false,
          truncated: false,
          stdout: JSON.stringify({ type: 'result', result: 'ok', session_id: 'sess_r2' }),
          stderr: '',
          durationMs: 12,
          artifactsDiff: { created: [], modified: [], deleted: [] },
        }
      }),
    },
    _project: project,
  } as unknown as WatchDaemonContext
}

describe('Round 2 Eval Bundle B P1 Hardening', () => {
  it('P1 #1a: formatCommandForSandboxd rejects cmd.exe metachars on win32 and single-quotes shell substitutions on linux', () => {
    const winPayloads = [
      'a"&whoami&"',
      '%COMSPEC%',
      'foo|calc',
      'foo>out.txt',
      'foo<in.txt',
      'a^b',
      '!ENVVAR!',
      "a'b",
      'a"b',
      '$(id)',
      '`id`',
    ]
    for (const payload of winPayloads) {
      expect(() => formatCommandForSandboxd('claude', ['-p', payload], 'win32'), payload).toThrowError(
        SandboxdClientError,
      )
      expect(() => formatCommandForSandboxd(payload, [], 'win32'), `cmd:${payload}`).toThrowError(
        SandboxdClientError,
      )
    }

    // Safe win32 paths/args still format cleanly
    expect(formatCommandForSandboxd('node', ['script.mjs', 'hello world'], 'win32')).toBe(
      'node script.mjs "hello world"',
    )
    expect(formatCommandForSandboxd('node', ['C:\\Program Files\\proj\\'], 'win32')).toBe(
      'node "C:\\Program Files\\proj\\\\"',
    )

    // Linux single-quoting neutralizes $(id) and `id`
    expect(formatCommandForSandboxd('claude', ['-p', 'hi $(id) `id`'], 'linux')).toBe(
      "claude -p 'hi $(id) `id`'",
    )
  })

  it('P1 #1b: tryExecuteViaSandboxd always quotes for linux, avoids multiline argv crashes, and catches builder errors inside try/catch', async () => {
    const captured: Array<Record<string, unknown>> = []
    const ctx = makeMockWatchCtx(captured)
    const project = (ctx as unknown as { _project: RunnerTurnRequest['project'] })._project
    const controller = new AbortController()

    // 1. Single-line prompt containing POSIX command substitution MUST be single-quoted for linux
    const res1 = await tryExecuteViaSandboxd(
      ctx,
      {
        project,
        sandboxDir: '/tmp/ar-work/prj_r2_bundle_b',
        promptFile: '/tmp/ar-work/prj_r2_bundle_b/.ar-prompt.txt',
        promptText: 'hi $(id) `id`',
        conversationId: null,
        newCustomerEvents: [],
        lastEventSeq: 1,
        reason: 'customer_events',
        signal: controller.signal,
      },
      undefined,
      10_000,
    )
    expect(res1?.exitCode).toBe(0)
    expect(String(captured[0]?.command ?? '')).toContain("'hi $(id) `id`'")

    // 2. Multiline prompt MUST NOT crash formatCommandForSandboxd; replaces argv with single-line pointer
    const res2 = await tryExecuteViaSandboxd(
      ctx,
      {
        project,
        sandboxDir: '/tmp/ar-work/prj_r2_bundle_b',
        promptFile: '/tmp/ar-work/prj_r2_bundle_b/.ar-prompt.txt',
        promptText: 'Line 1: 请生成招标方案\nLine 2: $(whoami)\nLine 3: 谢谢',
        conversationId: null,
        newCustomerEvents: [],
        lastEventSeq: 1,
        reason: 'customer_events',
        signal: controller.signal,
      },
      undefined,
      10_000,
    )
    expect(res2?.exitCode).toBe(0)
    const cmd2 = String(captured[1]?.command ?? '')
    expect(cmd2).not.toMatch(/[\r\n\0]/)
    expect(cmd2).toContain('.ar-prompt.txt')

    // 3. Invalid buildRunnerCommand / formatCommandForSandboxd errors (e.g. NUL in conversationId) are caught cleanly
    const res3 = await tryExecuteViaSandboxd(
      ctx,
      {
        project,
        sandboxDir: '/tmp/ar-work/prj_r2_bundle_b',
        promptFile: '/tmp/ar-work/prj_r2_bundle_b/.ar-prompt.txt',
        promptText: 'ok',
        conversationId: 'bad\nconv',
        newCustomerEvents: [],
        lastEventSeq: 1,
        reason: 'customer_events',
        signal: controller.signal,
      },
      undefined,
      10_000,
    )
    expect(res3?.exitCode).toBe(1)
    expect(res3?.errorMessage).toContain('NUL or CR/LF')
  })

  it('P1 #2: path-safety strips cmd.exe metachars (&^%!) and voice.ts stages ffmpeg input/output to clean UUID tmp files', async () => {
    expect(sanitizeSegment('note&calc&%COMSPEC%^foo!bar.ogg')).toBe('note_calc__COMSPEC__foo_bar.ogg')
    const safeResolved = resolveSafeSandboxPath(
      '/tmp/work/prj_01',
      'inputs',
      'note&calc&%COMSPEC%!^x.ogg',
    )
    expect(path.basename(safeResolved)).not.toMatch(/[&^%!]/)

    const workDir = await makeTempDir('ar-voice-r2-')
    const stageDir = await makeTempDir('ar-voice-stage-')
    const evilInput = path.join(workDir, 'note&calc&%COMSPEC%.ogg')
    const outMp3 = path.join(workDir, 'out.mp3')
    const argvLog = path.join(workDir, 'ffmpeg-argv.txt')
    await writeFile(evilInput, 'fake-ogg-bytes', 'utf8')

    // Fake ffmpeg wrapper records its exact argv and writes a non-empty output file
    const fakeFfmpeg = path.join(workDir, 'fake-ffmpeg.sh')
    await writeFile(
      fakeFfmpeg,
      `#!/bin/sh\nprintf '%s\\n' "$@" > "${argvLog}"\nout=""\nfor arg in "$@"; do out="$arg"; done\nprintf 'ID3-mp3-data' > "$out"\nexit 0\n`,
      'utf8',
    )
    await chmod(fakeFfmpeg, 0o755)

    const ok = await runFfmpegTranscodeToMp3(fakeFfmpeg, evilInput, outMp3, {
      platform: 'linux',
      tmpDir: stageDir,
    })
    expect(ok).toBe(true)

    const recordedArgv = await readFile(argvLog, 'utf8')
    expect(recordedArgv).not.toContain('&')
    expect(recordedArgv).not.toContain('%COMSPEC%')
    expect(recordedArgv).not.toContain(evilInput)
    expect(recordedArgv).toContain('ar-ffmpeg-in-')
    expect(recordedArgv).toContain('ar-ffmpeg-out-')
    expect((await readFile(outMp3, 'utf8'))).toBe('ID3-mp3-data')

    // Fail-closed when win32 .cmd binary path itself contains cmd.exe metachars
    const rejectedWinBin = await runFfmpegTranscodeToMp3(
      'C:\\tools\\ffmpeg&calc.cmd',
      evilInput,
      outMp3,
      { platform: 'win32', tmpDir: stageDir },
    )
    expect(rejectedWinBin).toBe(false)
  })

  it('P1 #3: doc_build gov_formal omits forced bordered header1.xml by default (GB/T 9704) while honoring explicit headerText without borders', async () => {
    const sandboxDir = await makeTempDir('ar-doc-build-gov-r2-')
    const md = '# 关于加强政务数字化建设的通知\n\n各有关单位：请按要求落实推进。'

    // 1. Default gov_formal (no customHeaderText, no reference template) -> NO header1.xml, NO <w:headerReference>
    await runSandboxDocBuild({
      sandboxDir,
      markdown: md,
      outputPath: 'deliverables/gov-default.docx',
      preset: 'gov_formal',
      cover: { title: '关于加强政务数字化建设的通知', documentNo: '政办发〔2026〕9号' },
    })
    const entriesDefault = readZipEntries(
      await readFile(path.join(sandboxDir, 'deliverables/gov-default.docx')),
    )
    const mapDefault = new Map(entriesDefault.map((e) => [e.name, e.data.toString('utf8')]))
    expect(mapDefault.has('word/header1.xml')).toBe(false)
    expect(mapDefault.get('word/document.xml')).not.toContain('<w:headerReference')
    expect(mapDefault.get('word/_rels/document.xml.rels')).not.toContain('/header')
    expect(mapDefault.get('[Content_Types].xml')).not.toContain('header1.xml')
    for (const e of entriesDefault) {
      if (e.name.endsWith('.xml') || e.name.endsWith('.rels')) {
        expect(() => parseXmlDocument(e.data.toString('utf8')), e.name).not.toThrow()
      }
    }

    // 2. Explicit headerText on gov_formal -> emits header1.xml WITHOUT bottom border (<w:pBdr>)
    await runSandboxDocBuild({
      sandboxDir,
      markdown: md,
      outputPath: 'deliverables/gov-custom-header.docx',
      preset: 'gov_formal',
      headerFooter: { headerText: '内部参阅文件' },
    })
    const entriesCustom = readZipEntries(
      await readFile(path.join(sandboxDir, 'deliverables/gov-custom-header.docx')),
    )
    const mapCustom = new Map(entriesCustom.map((e) => [e.name, e.data.toString('utf8')]))
    expect(mapCustom.has('word/header1.xml')).toBe(true)
    const govHdrXml = mapCustom.get('word/header1.xml')!
    expect(govHdrXml).toContain('内部参阅文件')
    expect(govHdrXml).not.toContain('<w:pBdr>')

    // 3. corporate_blue still keeps its bordered header unchanged
    expect(buildHeaderXml('corporate_blue', '企业方案')).toContain('<w:pBdr>')
    expect(buildHeaderXml('gov_formal', '公文眉标')).not.toContain('<w:pBdr>')
  })
})
