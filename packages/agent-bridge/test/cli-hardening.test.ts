import { createServer } from 'node:http'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  isDirectCliEntrypoint,
  parseCliArgs,
  redactCliFatalError,
  runBridgeCli,
} from '../src/cli.ts'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ar-cli-hardening-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('agent-bridge CLI hardening (Iteration 9)', () => {
  it('1. isDirectCliEntrypoint handles Windows drive-letter/path casing, symlinks, and POSIX case sensitivity', async () => {
    // 1a. Windows drive-letter & directory casing differences must match
    expect(
      isDirectCliEntrypoint(
        'd:\\AgentTeam\\agentrouter-container\\packages\\agent-bridge\\src\\cli.ts',
        'file:///D:/agentteam/agentrouter-container/packages/agent-bridge/src/cli.ts',
        'win32',
        (p) => p,
      ),
    ).toBe(true)

    expect(
      isDirectCliEntrypoint(
        'D:/AgentTeam/packages/agent-bridge/src/cli.ts',
        'file:///d:/AgentTeam/packages/agent-bridge/src/cli.ts',
        'win32',
        (p) => p,
      ),
    ).toBe(true)

    // 1b. POSIX preserves strict case sensitivity
    expect(
      isDirectCliEntrypoint(
        '/opt/AgentRouter/src/cli.ts',
        'file:///opt/agentrouter/src/cli.ts',
        'linux',
        (p) => p,
      ),
    ).toBe(false)
    expect(
      isDirectCliEntrypoint(
        '/opt/agentrouter/src/cli.ts',
        'file:///opt/agentrouter/src/cli.ts',
        'linux',
        (p) => p,
      ),
    ).toBe(true)

    // 1c. Real symlinked bin shim resolves to true via realpathSync
    const dir = await makeTempDir()
    const targetFile = path.join(dir, 'cli.ts')
    const binLink = path.join(dir, 'agentrouter-bridge')
    await writeFile(targetFile, '// cli\n', 'utf8')
    await symlink(targetFile, binLink)
    expect(isDirectCliEntrypoint(binLink, pathToFileURL(targetFile).href)).toBe(true)

    // 1d. Unrelated script / missing argv1 / invalid metaUrl fail cleanly
    expect(isDirectCliEntrypoint(undefined, pathToFileURL(targetFile).href)).toBe(false)
    expect(isDirectCliEntrypoint('', pathToFileURL(targetFile).href)).toBe(false)
    expect(isDirectCliEntrypoint('/tmp/other.ts', pathToFileURL(targetFile).href, 'linux', (p) => p)).toBe(false)
    expect(isDirectCliEntrypoint(targetFile, 'not-a-file-url')).toBe(false)
  })

  it('2. redactCliFatalError redacts sandboxd, agentapi, bridge, operator, admin, and telemetry secrets from env and both flag forms', () => {
    const sBridge = 'brg_secret_alpha_9911'
    const sOp = 'op_secret_beta_9922'
    const sAdmin = 'adm_secret_gamma_9933'
    const sTelemetry = 'art_secret_delta_9944'
    const sArSandboxd = 'ar_sbx_secret_eps_9955'
    const sAgentSandboxd = 'ag_sbx_secret_zeta_9966'
    const sFlagSandboxdSpace = 'flag_sbx_space_9977'
    const sFlagSandboxdEq = 'flag_sbx_eq_9988'
    const sFlagAgentApiSpace = 'flag_agapi_space_9991'
    const sFlagAgentApiEq = 'flag_agapi_eq_9992'

    const rawErr = new Error(
      [
        `bridge=${sBridge}`,
        `op=${sOp}`,
        `admin=${sAdmin}`,
        `telemetry=${sTelemetry}`,
        `arSbx=${sArSandboxd}`,
        `agSbx=${sAgentSandboxd}`,
        `sbxSpace=${sFlagSandboxdSpace}`,
        `sbxEq=${sFlagSandboxdEq}`,
        `agapiSpace=${sFlagAgentApiSpace}`,
        `agapiEq=${sFlagAgentApiEq}`,
      ].join(' '),
    )

    const argv = [
      'watch',
      '--sandboxd-token-secret',
      sFlagSandboxdSpace,
      `--sandboxd-token-secret=${sFlagSandboxdEq}`,
      '--agentapi-token',
      sFlagAgentApiSpace,
      `--agentapi-token=${sFlagAgentApiEq}`,
    ]
    const env: Record<string, string | undefined> = {
      AR_BRIDGE_TOKEN: sBridge,
      AR_OPERATOR_TOKEN: sOp,
      AR_ADMIN_TOKEN: sAdmin,
      AR_STORE_TELEMETRY_TOKEN: sTelemetry,
      AR_SANDBOXD_TOKEN_SECRET: sArSandboxd,
      AGENTROUTER_SANDBOXD_TOKEN_SECRET: sAgentSandboxd,
    }

    const safe = redactCliFatalError(rawErr, argv, env)
    for (const secret of [
      sBridge,
      sOp,
      sAdmin,
      sTelemetry,
      sArSandboxd,
      sAgentSandboxd,
      sFlagSandboxdSpace,
      sFlagSandboxdEq,
      sFlagAgentApiSpace,
      sFlagAgentApiEq,
    ]) {
      expect(safe).not.toContain(secret)
    }
    expect(safe).toContain('[REDACTED]')

    // Also handles plain string errors with --token=val & --operator-token val
    const safeStr = redactCliFatalError(
      'boom tok_plain_111 and op_plain_222',
      ['--token=tok_plain_111', '--operator-token', 'op_plain_222'],
      {},
    )
    expect(safeStr).not.toContain('tok_plain_111')
    expect(safeStr).not.toContain('op_plain_222')
  })

  it('3. runBridgeCli(watch --once) cleans up SIGINT/SIGTERM/SIGUSR2 listeners in try/finally', async () => {
    const workDir = await makeTempDir()
    const server = createServer((req, res) => {
      const url = req.url ?? '/'
      res.setHeader('content-type', 'application/json')
      if (url.startsWith('/api/bridge/v1/projects')) {
        res.end(JSON.stringify({ projects: [] }))
        return
      }
      if (url.startsWith('/api/bridge/v1/agent-profile')) {
        res.statusCode = 404
        res.end(JSON.stringify({ error: 'not_found' }))
        return
      }
      res.end(JSON.stringify({ ok: true }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0
    const baseUrl = `http://127.0.0.1:${port}`

    const beforeSigint = process.listenerCount('SIGINT')
    const beforeSigterm = process.listenerCount('SIGTERM')
    const beforeSigusr2 = process.platform !== 'win32' ? process.listenerCount('SIGUSR2') : 0

    try {
      await runBridgeCli([
        'watch',
        '--once',
        '--url',
        baseUrl,
        '--token',
        'ar_brg_listener_test',
        '--work-dir',
        workDir,
        '--no-sse',
        '--no-seed',
      ])
      expect(process.listenerCount('SIGINT')).toBe(beforeSigint)
      expect(process.listenerCount('SIGTERM')).toBe(beforeSigterm)
      if (process.platform !== 'win32') {
        expect(process.listenerCount('SIGUSR2')).toBe(beforeSigusr2)
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('4. preserves parseCliArgs subcommand parity across doc-*, signal-*, sidecar, watch-drain, watch, and mcp', () => {
    expect(parseCliArgs(['--help'], {})).toEqual({ mode: 'help' })
    expect(parseCliArgs(['watch', '--version'], {})).toEqual({ mode: 'version' })

    const docCi = parseCliArgs(['doc-ci', '--sandbox', '/tmp/sbx', '--paths', 'a.md,b.md', '--fail-on-warn'], {})
    expect(docCi.mode).toBe('doc-ci')
    if (docCi.mode === 'doc-ci') {
      expect(docCi.config.paths).toEqual(['a.md', 'b.md'])
      expect(docCi.config.failOnWarn).toBe(true)
    }

    const drain = parseCliArgs(['watch', '--drain', '--pid', 'all', '--reason', 'upgrade', '--timeout-ms', '5000'], {})
    expect(drain.mode).toBe('watch-drain')
    if (drain.mode === 'watch-drain') {
      expect(drain.config.pid).toBe('all')
      expect(drain.config.reason).toBe('upgrade')
      expect(drain.config.timeoutMs).toBe(5000)
    }

    const sigWait = parseCliArgs(
      ['signal-wait', '--source', 'spool', '--topics', 'ops,billing', '--timeout-ms', '1500'],
      {},
    )
    expect(sigWait.mode).toBe('signal-wait')
    if (sigWait.mode === 'signal-wait') {
      expect(sigWait.config.topics).toEqual(['ops', 'billing'])
      expect(sigWait.config.timeoutMs).toBe(1500)
    }

    const watchParsed = parseCliArgs(
      ['watch', '--url', 'https://c.example', '--token', 'tok_1', '--once', '--sandboxd', '--sandboxd-network-mode', 'egress_allowlist'],
      { AR_WATCH_AGY_BIN: '/usr/local/bin/agy' },
    )
    expect(watchParsed.mode).toBe('watch')
    if (watchParsed.mode === 'watch') {
      expect(watchParsed.config.once).toBe(true)
      expect(watchParsed.config.sandboxd?.enabled).toBe(true)
      expect(watchParsed.config.sandboxd?.networkMode).toBe('egress_allowlist')
    }
  })
})
