import { spawn } from 'node:child_process'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import type { Project } from '@agentrouter-top/container-protocol'
import { parseCliArgs, redactCliFatalError } from '../src/cli.ts'
import {
  buildAgyWarmFrontdeskCommand,
  buildRunnerCommand,
  buildRunnerEnv,
  type RunnerTurnRequest,
  type WatchConfig,
} from '../src/watch.ts'
import { filterSafeSandboxdEnv } from '../src/watch/sandboxd/config-and-tokens.ts'

const openServers: http.Server[] = []
afterEach(async () => {
  while (openServers.length > 0) {
    const s = openServers.pop()!
    s.closeAllConnections?.()
    await new Promise<void>((r) => s.close(() => r()))
  }
})

function makeTurnReq(projectId: string, sandboxDir: string): RunnerTurnRequest {
  const now = new Date().toISOString()
  return {
    project: {
      id: projectId,
      containerId: 'miniprogram-devops-v1',
      subject: 'sub_1',
      title: `Project ${projectId}`,
      status: 'in_progress',
      workflowMode: 'direct',
      uploadUnlocked: true,
      paymentStatus: 'paid',
      deliveryReleaseMode: 'auto',
      intakeData: {},
      claimedBy: 'watch-prod',
      leaseExpiresAt: null,
      preferredExecutorId: null,
      sessionEpoch: 1,
      handoffSummary: null,
      handoffSummarySeq: 0,
      currentStageId: null,
      activeHoldId: null,
      lastEventSeq: 1,
      studioStatus: null,
      usageSummary: null,
      createdAt: now,
      updatedAt: now,
    } as Project,
    sandboxDir,
    promptFile: path.join(sandboxDir, '.ar-prompt.md'),
    promptText: 'Reply to customer',
    reason: 'customer_events',
    newCustomerEvents: [],
    lastEventSeq: 1,
    lane: 'frontdesk',
    conversationId: null,
    signal: new AbortController().signal,
  }
}

describe('Multi-Instance Watch MCP Env Isolation (#1610)', () => {
  it('defaults agyNoServer=true on Watch CLI (with AR_WATCH_AGY_NO_SERVER=0 / --agy-shared-server opt-out) and passes --no-server on warm Frontdesk & cold agy commands', () => {
    const parsedDefault = parseCliArgs(['watch'], {
      AR_BRIDGE_URL: 'https://desk.agentrouter.top',
      AR_BRIDGE_TOKEN: 'ar_brg_prod_tok',
      AR_AGENT_ID: 'watch-desk-prod',
    })
    expect(parsedDefault.mode).toBe('watch')
    if (parsedDefault.mode !== 'watch') return
    expect(parsedDefault.config.agyNoServer).toBe(true)

    const req = makeTurnReq('prj_prod_01', path.join(os.tmpdir(), 'ar-prod', 'prj_prod_01'))
    const warmCmd = buildAgyWarmFrontdeskCommand(parsedDefault.config, req)
    const coldCmd = buildRunnerCommand(parsedDefault.config, req)
    expect(warmCmd.args).toContain('--no-server')
    expect(coldCmd.args).toContain('--no-server')
    expect(warmCmd.env.AR_WATCH_BRIDGE_URL).toBe('https://desk.agentrouter.top')
    expect(warmCmd.env.AR_WATCH_BRIDGE_TOKEN).toBe('ar_brg_prod_tok')
    expect(warmCmd.env.AR_WATCH_AGENT_ID).toBe('watch-desk-prod')
    expect(warmCmd.env.AR_WATCH_MCP_FORCE_ENV).toBe('1')

    // Explicit opt-outs still work
    const envOptOut = parseCliArgs(['watch'], {
      AR_BRIDGE_URL: 'https://desk.agentrouter.top',
      AR_BRIDGE_TOKEN: 'ar_brg_prod_tok',
      AR_WATCH_AGY_NO_SERVER: '0',
    })
    expect(envOptOut.mode === 'watch' && envOptOut.config.agyNoServer).toBe(false)

    const flagOptOut = parseCliArgs(['watch', '--agy-shared-server'], {
      AR_BRIDGE_URL: 'https://desk.agentrouter.top',
      AR_BRIDGE_TOKEN: 'ar_brg_prod_tok',
    })
    expect(flagOptOut.mode === 'watch' && flagOptOut.config.agyNoServer).toBe(false)
  })

  it('prevents stale hardcoded global mcp_config.json env & argv from clobbering concurrent dev-doc / dev-miniprogram / prod-desk Watch MCP children', () => {
    const prodWatchConfig: WatchConfig = {
      url: 'https://desk.agentrouter.top',
      token: 'ar_brg_prod_desk_secret_111',
      agentId: 'watch-desk-prod',
      workDir: path.resolve(os.tmpdir(), 'ar-work-prod-desk'),
      runner: 'agy',
      pollIntervalMs: 3000,
      leaseTtlSeconds: 120,
      once: false,
      maxConcurrentRuns: 2,
      runTimeoutMs: 60_000,
      agySkipPermissions: true,
      agyNoServer: true,
      smartStartupSeed: true,
    }
    const req = makeTurnReq('prj_prod_99', path.join(prodWatchConfig.workDir, 'prj_prod_99'))
    const runnerEnv = buildRunnerEnv(prodWatchConfig, req, 'Gemini Helium (Low)')

    // Simulate global ~/.gemini/config/mcp_config.json overlaying dev-doc AR_BRIDGE_* env AND hardcoded CLI flags
    const clobberedEnv: Record<string, string | undefined> = {
      ...runnerEnv,
      AR_BRIDGE_URL: 'https://dev-app-ad-5sg5vnk2pl.agentrouter.art',
      AR_BRIDGE_TOKEN: 'ar_brg_stale_dev_secret_999',
      AR_AGENT_ID: 'watch-dev-doc',
      AR_WORK_DIR: path.resolve(os.tmpdir(), 'ar-work-dev-doc'),
    }

    const parsedMcp = parseCliArgs(
      ['mcp', '--url', 'https://stale-cli-arg.example.test', '--token', 'ar_brg_stale_arg_000'],
      clobberedEnv,
    )
    expect(parsedMcp.mode).toBe('run')
    if (parsedMcp.mode === 'run') {
      expect(parsedMcp.config.url).toBe('https://desk.agentrouter.top')
      expect(parsedMcp.config.token).toBe('ar_brg_prod_desk_secret_111')
      expect(parsedMcp.config.agentId).toBe('watch-desk-prod')
      expect(parsedMcp.config.workDir).toBe(prodWatchConfig.workDir)
    }

    // Non-MCP subcommands (watch) ignore AR_WATCH_BRIDGE_* and keep standard CLI > AR_BRIDGE_* precedence
    const parsedWatch = parseCliArgs(['watch', '--url', 'https://explicit-watch.example.test'], clobberedEnv)
    expect(parsedWatch.mode).toBe('watch')
    if (parsedWatch.mode === 'watch') {
      expect(parsedWatch.config.url).toBe('https://explicit-watch.example.test')
      expect(parsedWatch.config.token).toBe('ar_brg_stale_dev_secret_999')
    }

    // Secret hygiene: AR_WATCH_BRIDGE_TOKEN is redacted in fatal errors & excluded from sandboxd env
    const redacted = redactCliFatalError(
      new Error(`boom ${prodWatchConfig.token}`),
      [],
      { AR_WATCH_BRIDGE_TOKEN: prodWatchConfig.token },
    )
    expect(redacted).not.toContain(prodWatchConfig.token)
    const safeSandboxEnv = filterSafeSandboxdEnv(runnerEnv)
    expect(safeSandboxEnv.AR_WATCH_BRIDGE_TOKEN).toBeUndefined()
    expect(safeSandboxEnv.AR_BRIDGE_TOKEN).toBeUndefined()
  })

  it('routes real OS stdio MCP child (`cli.ts mcp`) to Watch target server even when global AR_BRIDGE_* points elsewhere', async () => {
    let prodHitAuth = ''
    let devHitCount = 0
    const prodServer = http.createServer((req, res) => {
      prodHitAuth = String(req.headers.authorization ?? '')
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ projects: [] }))
    })
    const devServer = http.createServer((_req, res) => {
      devHitCount += 1
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { code: 'wrong_server', message: 'hit dev instead of prod' } }))
    })
    openServers.push(prodServer, devServer)
    await new Promise<void>((r) => prodServer.listen(0, '127.0.0.1', () => r()))
    await new Promise<void>((r) => devServer.listen(0, '127.0.0.1', () => r()))
    const prodUrl = `http://127.0.0.1:${(prodServer.address() as { port: number }).port}`
    const devUrl = `http://127.0.0.1:${(devServer.address() as { port: number }).port}`

    const cliPath = fileURLToPath(new URL('../src/cli.ts', import.meta.url))
    const child = spawn(process.execPath, [cliPath, 'mcp'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        // Stale global mcp_config.json values pointing at dev
        AR_BRIDGE_URL: devUrl,
        AR_BRIDGE_TOKEN: 'ar_brg_wrong_dev_token',
        AR_AGENT_ID: 'stale-dev-agent',
        // Authoritative Watch-injected values pointing at prod
        AR_WATCH_BRIDGE_URL: prodUrl,
        AR_WATCH_BRIDGE_TOKEN: 'ar_brg_real_prod_token',
        AR_WATCH_AGENT_ID: 'watch-desk-prod',
        AR_WATCH_WORK_DIR: os.tmpdir(),
        AR_WATCH_MCP_FORCE_ENV: '1',
      },
    })

    let stderrBuf = ''
    child.stderr.on('data', (c) => { stderrBuf += c.toString('utf8') })

    const responseLine = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`MCP child timeout; stderr=${stderrBuf}`)), 8_000)
      let outBuf = ''
      child.stdout.on('data', (chunk) => {
        outBuf += chunk.toString('utf8')
        const idx = outBuf.indexOf('\n')
        if (idx >= 0) {
          clearTimeout(timer)
          resolve(outBuf.slice(0, idx).trim())
        }
      })
      child.once('error', (e) => { clearTimeout(timer); reject(e) })
      child.once('exit', (code) => { if (!outBuf.includes('\n')) { clearTimeout(timer); reject(new Error(`MCP child exited early (${code}); stderr=${stderrBuf}`)) } })
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'container_list_projects', arguments: {} } })}\n`,
      )
    })

    child.kill('SIGTERM')
    const parsed = JSON.parse(responseLine) as { result?: { isError?: boolean } }
    expect(parsed.result?.isError).not.toBe(true)
    expect(prodHitAuth).toBe('Bearer ar_brg_real_prod_token')
    expect(devHitCount).toBe(0)
    expect(stderrBuf).toContain('source=watch_forced')
    expect(stderrBuf).not.toContain('ar_brg_real_prod_token')
    expect(stderrBuf).not.toContain('ar_brg_wrong_dev_token')
  }, 15_000)
})
