import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ProjectSchema } from '@agentrouter-top/container-protocol'
import {
  buildAgyWarmFrontdeskCommand,
  buildInlinePromptArg,
  buildRunnerCommand,
  parseWindowsNodeShimContent,
  resolveWindowsNodeShim,
  shouldUseShellForBinary,
} from '../src/watch/runner-command.ts'
import { spawnCliRunner } from '../src/watch/runner-exec-runtime.ts'
import type { WatchDaemonContext } from '../src/watch/daemon-context.ts'
import type { RunnerTurnRequest, WatchConfig } from '../src/watch/types.ts'

const tempDirs: string[] = []
const originalPlatformDesc = Object.getOwnPropertyDescriptor(process, 'platform')

afterEach(() => {
  if (originalPlatformDesc) {
    Object.defineProperty(process, 'platform', originalPlatformDesc)
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

function mkTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeConfig(overrides: Partial<WatchConfig> = {}): WatchConfig {
  return {
    url: 'http://127.0.0.1:4100',
    token: 'tok_test_bridge_secret',
    agentId: 'agent-sec-test',
    workDir: '/tmp/ar-work',
    runner: 'claude',
    pollIntervalMs: 500,
    leaseTtlSeconds: 180,
    once: false,
    maxConcurrentRuns: 2,
    runTimeoutMs: 60_000,
    agySkipPermissions: true,
    agyNoServer: false,
    smartStartupSeed: true,
    useServer: true,
    ...overrides,
  }
}

function makeReq(overrides: Partial<RunnerTurnRequest> = {}): RunnerTurnRequest {
  const project = ProjectSchema.parse({
    id: 'prj_sec_01',
    containerId: 'generic-workspace-v1',
    subject: 'usr_sec',
    serviceKey: 'doc-studio',
    title: 'demo & calc.exe | whoami',
    brief: 'brief',
    status: 'in_progress',
    createdAt: '2026-12-29T00:00:00.000Z',
    updatedAt: '2026-12-29T00:00:00.000Z',
  })
  return {
    project,
    sandboxDir: '/tmp/ar-work/prj_sec_01',
    promptFile: '/tmp/ar-work/prj_sec_01/.ar-watch-prompt.md',
    promptText: 'Hello "world" & calc.exe\r\n| whoami %COMSPEC%',
    conversationId: null,
    reason: 'customer_events',
    newCustomerEvents: [],
    lastEventSeq: 1,
    signal: new AbortController().signal,
    ...overrides,
  }
}

describe('P0 Windows Watch Runner OS Command Injection Hardening', () => {
  it('resolves official npm and pnpm/yarn .cmd shims to Node.js entrypoints with shell=false', () => {
    const binDir = mkTmpDir('ar-win-shim-')
    const claudeScript = path.join(binDir, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js')
    const codexScript = path.join(binDir, 'node_modules', '@openai', 'codex', 'bin', 'codex.mjs')
    fs.mkdirSync(path.dirname(claudeScript), { recursive: true })
    fs.mkdirSync(path.dirname(codexScript), { recursive: true })
    fs.writeFileSync(claudeScript, '// claude cli\n', 'utf8')
    fs.writeFileSync(codexScript, '// codex cli\n', 'utf8')

    const claudeCmd = path.join(binDir, 'claude.cmd')
    fs.writeFileSync(
      claudeCmd,
      [
        '@ECHO off',
        'GOTO start',
        ':find_dp0',
        'SET dp0=%~dp0',
        'EXIT /b',
        ':start',
        'SETLOCAL',
        'CALL :find_dp0',
        'IF EXIST "%dp0%\\node.exe" ( SET "_prog=%dp0%\\node.exe" ) ELSE ( SET "_prog=node" )',
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*',
      ].join('\r\n'),
      'utf8',
    )

    const codexCmd = path.join(binDir, 'codex.cmd')
    fs.writeFileSync(
      codexCmd,
      '@echo off\r\n@"%~dp0\\node.exe" --no-warnings "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.mjs" %*\r\n',
      'utf8',
    )

    expect(shouldUseShellForBinary(claudeCmd, 'win32')).toBe(true)
    expect(shouldUseShellForBinary(claudeCmd, 'linux')).toBe(false)

    const resolvedClaude = resolveWindowsNodeShim(claudeCmd, {
      platform: 'win32',
      nodeExecPath: '/usr/local/bin/node',
    })
    expect(resolvedClaude).toMatchObject({
      command: '/usr/local/bin/node',
      prefixArgs: [claudeScript],
      scriptPath: claudeScript,
    })

    // Bare command lookup via PATH
    const resolvedCodex = resolveWindowsNodeShim('codex.cmd', {
      platform: 'win32',
      pathEnv: `${binDir};C:\\Windows\\System32`,
      nodeExecPath: '/usr/local/bin/node',
    })
    expect(resolvedCodex).toMatchObject({
      command: '/usr/local/bin/node',
      prefixArgs: ['--no-warnings', codexScript],
      scriptPath: codexScript,
    })

    // buildRunnerCommand uses shell=false with resolved shim even with hostile title & multiline prompt
    const builtClaude = buildRunnerCommand(
      makeConfig({ runner: 'claude', claudeBin: claudeCmd, model: 'claude-sonnet' }),
      makeReq(),
      { platform: 'win32', shimOptions: { nodeExecPath: '/usr/local/bin/node' } },
    )
    expect(builtClaude.shell).toBe(false)
    expect(builtClaude.command).toBe('/usr/local/bin/node')
    expect(builtClaude.args[0]).toBe(claudeScript)
    expect(builtClaude.args[1]).toBe('-p')
    expect(builtClaude.stdinText).toBeUndefined()

    // Non-Node batch or metacharacter-tainted shim refuses resolution cleanly
    expect(parseWindowsNodeShimContent('@echo off\r\ncustom.exe %*\r\n')).toBeNull()
    expect(
      parseWindowsNodeShimContent('"%_prog%" "%dp0%\\evil&calc.js" %*\r\n'),
    ).toBeNull()
  })

  it('never passes promptText or project.title in argv on win32 shell fallback for claude, codex, and agy', () => {
    const reqShort = makeReq()
    const reqLong = makeReq({ promptText: 'x'.repeat(30_000) })

    // 1. claude (.cmd fallback -> stdinText, zero prompt bytes in args)
    for (const req of [reqShort, reqLong]) {
      const built = buildRunnerCommand(
        makeConfig({ runner: 'claude', claudeBin: 'C:\\tools\\claude.cmd', model: 'claude-sonnet' }),
        { ...req, conversationId: 'sess_42' },
        { platform: 'win32' },
      )
      expect(built.shell).toBe(true)
      expect(built.args).toEqual([
        '-p',
        '--output-format',
        'json',
        '--resume',
        'sess_42',
        '--model',
        'claude-sonnet',
      ])
      expect(built.args.join(' ')).not.toContain('calc.exe')
      expect(built.args.join(' ')).not.toContain('whoami')
      expect(built.args.join(' ')).not.toContain('%COMSPEC%')
      expect(built.stdinText).toBe(buildInlinePromptArg(req))
    }

    // 2. codex turn 1 & resume (.cmd fallback -> '-' + stdinText, zero prompt bytes in args)
    const codexTurn1 = buildRunnerCommand(
      makeConfig({ runner: 'codex', codexBin: 'codex.cmd', model: 'gpt-5-codex' }),
      reqShort,
      { platform: 'win32' },
    )
    expect(codexTurn1.shell).toBe(true)
    expect(codexTurn1.args).toEqual(['exec', '-', '--model', 'gpt-5-codex'])
    expect(codexTurn1.stdinText).toBe(reqShort.promptText)
    expect(codexTurn1.args.join(' ')).not.toContain('calc.exe')

    const codexResume = buildRunnerCommand(
      makeConfig({ runner: 'codex', codexBin: 'codex.cmd' }),
      { ...reqLong, conversationId: 'cdx_77' },
      { platform: 'win32' },
    )
    expect(codexResume.shell).toBe(true)
    expect(codexResume.args).toEqual(['exec', 'resume', 'cdx_77', '-'])
    expect(codexResume.stdinText).toBe(buildInlinePromptArg(reqLong))

    // 3. agy (.cmd fallback -> pointer prompt with NO title/promptText; unsafe promptFile falls back to AR_PROMPT_FILE)
    const agyCmd = buildRunnerCommand(
      makeConfig({ runner: 'agy', agyBin: 'agy.cmd', model: 'Gemini Neon (High)' }),
      { ...reqShort, promptFile: 'C:\\Users\\A&B\\prompt.md', sandboxDir: 'C:\\work\\prj_sec_01' },
      { platform: 'win32' },
    )
    expect(agyCmd.shell).toBe(true)
    expect(agyCmd.args.join(' ')).not.toContain('calc.exe')
    expect(agyCmd.args.join(' ')).not.toContain('A&B')
    expect(agyCmd.args[1]).toContain('AR_PROMPT_FILE')
    expect(agyCmd.args).toContain('"Gemini Neon (High)"')
    expect(agyCmd.args).toContain('"C:\\work\\prj_sec_01"')
  })

  it('rejects cmd.exe metacharacters in conversationId, model, effort, project.id, and sandboxDir on win32 shell fallback', () => {
    const baseCfgClaude = makeConfig({ runner: 'claude', claudeBin: 'claude.cmd' })
    const baseCfgCodex = makeConfig({ runner: 'codex', codexBin: 'codex.cmd' })
    const baseCfgAgy = makeConfig({ runner: 'agy', agyBin: 'agy.cmd' })

    expect(() =>
      buildRunnerCommand(baseCfgClaude, makeReq({ conversationId: 'sess_1 & calc.exe' }), {
        platform: 'win32',
      }),
    ).toThrow(/unsafe conversation id/i)

    expect(() =>
      buildRunnerCommand(baseCfgCodex, makeReq({ conversationId: 'cdx_1|whoami' }), {
        platform: 'win32',
      }),
    ).toThrow(/unsafe conversation id/i)

    expect(() =>
      buildRunnerCommand(
        makeConfig({ runner: 'claude', claudeBin: 'claude.cmd', model: 'claude" & calc.exe' }),
        makeReq(),
        { platform: 'win32' },
      ),
    ).toThrow(/unsafe model/i)

    expect(() =>
      buildRunnerCommand(
        makeConfig({
          runner: 'agy',
          agyBin: 'agy.cmd',
          model: 'gemini-4-neon',
          effort: 'high & calc.exe',
        }),
        makeReq(),
        { platform: 'win32' },
      ),
    ).toThrow(/unsafe effort/i)

    expect(() =>
      buildRunnerCommand(baseCfgAgy, makeReq({ sandboxDir: 'C:\\tmp\\evil" & calc.exe' }), {
        platform: 'win32',
      }),
    ).toThrow(/unsafe sandboxDir/i)

    expect(() =>
      buildAgyWarmFrontdeskCommand(
        baseCfgAgy,
        makeReq({ conversationId: 'conv_1 %COMSPEC%' }),
        { platform: 'win32' },
      ),
    ).toThrow(/unsafe conversation id/i)

    expect(() =>
      buildRunnerCommand(
        makeConfig({ runner: 'claude', claudeBin: 'C:\\tools\\a & calc.exe & b.cmd' }),
        makeReq(),
        { platform: 'win32' },
      ),
    ).toThrow(/unsafe runner binary/i)
  })

  it('pipes stdinText verbatim in spawnCliRunner under shell fallback, runs resolved Node shim with shell=false, and fails closed on unsafe flags', async () => {
    const tmpDir = mkTmpDir('ar-spawn-stdin-')
    const pwnMarker = path.join(tmpDir, 'pwned.txt')
    const fakeClaudeCmd = path.join(tmpDir, 'fake-claude.cmd')
    const realShimDir = path.join(tmpDir, 'npm-bin')
    const realJsCli = path.join(realShimDir, 'node_modules', 'fake-cli', 'cli.js')
    const realNpmShim = path.join(realShimDir, 'claude.cmd')

    fs.mkdirSync(path.dirname(realJsCli), { recursive: true })
    fs.writeFileSync(
      realJsCli,
      [
        'const promptIdx = process.argv.indexOf("-p");',
        'const prompt = promptIdx >= 0 ? process.argv[promptIdx + 1] : "";',
        'process.stdout.write(JSON.stringify({ conversation_id: "conv_shim_direct", status: "SUCCESS", response: prompt }) + "\\n");',
      ].join('\n'),
      'utf8',
    )
    fs.writeFileSync(
      realNpmShim,
      '@ECHO off\r\nendLocal & "%_prog%" "%dp0%\\node_modules\\fake-cli\\cli.js" %*\r\n',
      'utf8',
    )

    // Non-Node-shim executable .cmd wrapper (forces shell=true fallback + stdinText piping)
    fs.writeFileSync(
      fakeClaudeCmd,
      [
        `#!${process.execPath}`,
        'let data = "";',
        'process.stdin.setEncoding("utf8");',
        'process.stdin.on("data", (c) => { data += c; });',
        'process.stdin.on("end", () => {',
        '  process.stdout.write(JSON.stringify({ conversation_id: "conv_stdin_safe", status: "SUCCESS", response: data }) + "\\n");',
        '});',
      ].join('\n'),
      { mode: 0o755 },
    )

    const hostilePrompt = `demo "quote" & touch ${pwnMarker} | whoami\n$(touch ${pwnMarker}) %TEMP%`

    // 4A: Resolved npm .cmd shim executes directly via Node (shell=false) with exact hostile prompt
    const shimCtx = {
      config: makeConfig({ runner: 'claude', claudeBin: realNpmShim, workDir: tmpDir }),
      activeChildren: new Map(),
      secretsToRedact: ['tok_test_bridge_secret'],
    } as unknown as WatchDaemonContext
    const shimRes = await spawnCliRunner(
      shimCtx,
      makeReq({
        sandboxDir: tmpDir,
        promptFile: path.join(tmpDir, '.ar-watch-prompt.md'),
        promptText: hostilePrompt,
      }),
      undefined,
      { platform: 'win32' },
    )
    expect(shimRes.exitCode).toBe(0)
    expect(shimRes.conversationId).toBe('conv_shim_direct')
    expect(shimRes.responseText).toBe(hostilePrompt)
    expect(fs.existsSync(pwnMarker)).toBe(false)

    // 4B: Unresolvable .cmd fallback executes under OS shell with prompt strictly via stdin (zero injection)
    const fallbackCtx = {
      config: makeConfig({ runner: 'claude', claudeBin: fakeClaudeCmd, workDir: tmpDir }),
      activeChildren: new Map(),
      secretsToRedact: ['tok_test_bridge_secret'],
    } as unknown as WatchDaemonContext
    const res = await spawnCliRunner(
      fallbackCtx,
      makeReq({
        sandboxDir: tmpDir,
        promptFile: path.join(tmpDir, '.ar-watch-prompt.md'),
        promptText: hostilePrompt,
      }),
      undefined,
      { platform: 'win32' },
    )
    expect(res.exitCode).toBe(0)
    expect(res.conversationId).toBe('conv_stdin_safe')
    expect(res.responseText).toBe(hostilePrompt)
    expect(fs.existsSync(pwnMarker)).toBe(false)

    // 4C: Unsafe flag under win32 shell fails closed cleanly (exitCode=1, never spawns)
    const blockedRes = await spawnCliRunner(
      fallbackCtx,
      makeReq({
        sandboxDir: tmpDir,
        conversationId: `bad & touch ${pwnMarker}`,
      }),
      undefined,
      { platform: 'win32' },
    )
    expect(blockedRes.exitCode).toBe(1)
    expect(blockedRes.errorMessage).toMatch(/unsafe conversation id/i)
    expect(fs.existsSync(pwnMarker)).toBe(false)
  })
})
