import { createServer } from 'node:http'
import { describe, expect, it } from 'vitest'
import {
  SandboxdClient,
  SandboxdClientError,
  formatCommandForSandboxd,
  resolveSandboxdConfigFromEnv,
} from '../src/watch/sandboxd-client.ts'
import { readBoundedStreamText } from '../src/watch/sandboxd/transport.ts'

const TEST_SECRET = 'sandboxd_hardening_secret_key_99887766'

function makeConfig(endpoint: string) {
  return resolveSandboxdConfigFromEnv(
    {
      AGENTROUTER_SANDBOXD_ENABLED: '1',
      AGENTROUTER_SANDBOXD_ENDPOINT: endpoint,
      AGENTROUTER_SANDBOXD_TOKEN_SECRET: TEST_SECRET,
      AGENTROUTER_SANDBOXD_HEALTH_TIMEOUT_MS: '250',
    },
    { defaultTimeoutMs: 1_000 },
  )
}

describe('sandboxd-client hardening (Iteration 10)', () => {
  it('1. keeps execution deadline armed across the entire body stream (both native HTTP and fetchImpl)', async () => {
    // 1a. Native http transport: headers + first NDJSON start frame arrive immediately, then body stalls forever
    const stalledServer = createServer((req, res) => {
      if (req.url === '/v1/exec') {
        res.writeHead(200, {
          'Content-Type': 'application/x-ndjson',
          'X-Exec-Id': 'exec_stall_http',
        })
        res.write(`${JSON.stringify({ type: 'start', execId: 'exec_stall_http', projectId: 'prj_1' })}\n`)
        // Intentionally never end() to simulate stalled mid-body stream
        return
      }
      res.writeHead(200)
      res.end('{}')
    })
    await new Promise<void>((resolve) => stalledServer.listen(0, '127.0.0.1', resolve))
    const port = (stalledServer.address() as { port: number }).port

    try {
      const client = new SandboxdClient({
        config: makeConfig(`http://127.0.0.1:${port}`),
        requestTimeoutOverheadMs: 40,
      })
      const started = Date.now()
      await expect(
        client.exec({
          projectId: 'prj_1',
          workspaceRoot: 'prj_1',
          command: 'echo hi',
          timeoutMs: 120,
        }),
      ).rejects.toMatchObject({
        code: 'SANDBOXD_UNAVAILABLE',
        message: expect.stringContaining('timed out'),
      })
      expect(Date.now() - started).toBeLessThan(1_500)
    } finally {
      await new Promise<void>((resolve) => {
        stalledServer.closeAllConnections?.()
        stalledServer.close(() => resolve())
      })
    }

    // 1b. fetchImpl transport: headers resolve immediately, body ReadableStream stalls indefinitely
    let readerCancelled = false
    const mockFetch: typeof fetch = async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              `${JSON.stringify({ type: 'start', execId: 'exec_stall_fetch', projectId: 'prj_1' })}\n`,
            ),
          )
        },
        cancel() {
          readerCancelled = true
        },
      })
      return new Response(body, {
        status: 200,
        headers: { 'Content-Type': 'application/x-ndjson' },
      })
    }

    const fetchClient = new SandboxdClient({
      config: makeConfig('http://mock.sandboxd.local'),
      fetchImpl: mockFetch,
      requestTimeoutOverheadMs: 30,
    })
    const t0 = Date.now()
    await expect(
      fetchClient.exec({
        projectId: 'prj_1',
        workspaceRoot: 'prj_1',
        command: 'echo hi',
        timeoutMs: 100,
      }),
    ).rejects.toMatchObject({
      code: 'SANDBOXD_UNAVAILABLE',
      message: expect.stringContaining('timed out'),
    })
    expect(Date.now() - t0).toBeLessThan(1_500)
    expect(readerCancelled).toBe(true)
  })

  it('2. decodes multi-byte UTF-8 CJK/emoji NDJSON lines split byte-by-byte across chunks with zero corruption', async () => {
    const chinesePayload = '序章工作台交付报告：合规校验通过，金额 ¥12,345.67 🚀'
    const ndjson =
      [
        JSON.stringify({ type: 'start', execId: 'exec_utf8', projectId: 'prj_utf8' }),
        JSON.stringify({ type: 'stdout', data: chinesePayload }),
        JSON.stringify({ type: 'exit', execId: 'exec_utf8', exitCode: 0, timedOut: false, cancelled: false, truncated: false }),
      ].join('\n') + '\n'
    const fullBytes = Buffer.from(ndjson, 'utf8')

    // Stream 2 bytes at a time so every 3-byte Chinese char and 4-byte emoji is guaranteed to split across chunks!
    const splitFetch: typeof fetch = async () => {
      let offset = 0
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (offset >= fullBytes.length) {
            controller.close()
            return
          }
          controller.enqueue(fullBytes.subarray(offset, Math.min(offset + 2, fullBytes.length)))
          offset += 2
        },
      })
      return new Response(body, { status: 200, headers: { 'Content-Type': 'application/x-ndjson' } })
    }

    const liveChunks: string[] = []
    const client = new SandboxdClient({
      config: makeConfig('http://mock.sandboxd.local'),
      fetchImpl: splitFetch,
    })
    const result = await client.exec({
      projectId: 'prj_utf8',
      workspaceRoot: 'prj_utf8',
      command: 'echo zh',
      onStdout: (c) => liveChunks.push(c),
    })

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe(chinesePayload)
    expect(result.stdout).not.toContain('\uFFFD')
    expect(liveChunks.join('')).toBe(chinesePayload)
  })

  it('3. bounds readBoundedStreamText (stops draining immediately) and caps NDJSON stdout/stderr to maxOutputBytes', async () => {
    // 3a. Infinite byte stream stops immediately once maxBytes is reached (does not drain forever)
    let chunksPulled = 0
    let iteratorClosed = false
    const hugeStream: AsyncIterable<Buffer> = {
      async *[Symbol.asyncIterator]() {
        try {
          while (chunksPulled < 10_000) {
            chunksPulled += 1
            yield Buffer.alloc(100, 0x61) // 100 bytes of 'a'
          }
        } finally {
          iteratorClosed = true
        }
      },
    }
    const text = await readBoundedStreamText(hugeStream, 250)
    expect(Buffer.byteLength(text, 'utf8')).toBe(250)
    expect(text).toBe('a'.repeat(250))
    expect(chunksPulled).toBe(3)
    expect(iteratorClosed).toBe(true)

    // 3b. NDJSON stdout/stderr accumulation respects maxOutputBytes and sets truncated=true without corrupting UTF-8
    const bigCjkChunk = '中文输出'.repeat(40) // 480 bytes per chunk
    const ndjson =
      [
        JSON.stringify({ type: 'start', execId: 'exec_cap', projectId: 'prj_cap' }),
        JSON.stringify({ type: 'stdout', data: bigCjkChunk }),
        JSON.stringify({ type: 'stdout', data: bigCjkChunk }),
        JSON.stringify({ type: 'stderr', data: 'E'.repeat(500) }),
        JSON.stringify({ type: 'exit', execId: 'exec_cap', exitCode: 0, timedOut: false, cancelled: false, truncated: false }),
      ].join('\n') + '\n'

    const client = new SandboxdClient({
      config: makeConfig('http://mock.sandboxd.local'),
      fetchImpl: async () =>
        new Response(ndjson, { status: 200, headers: { 'Content-Type': 'application/x-ndjson' } }),
    })
    const result = await client.exec({
      projectId: 'prj_cap',
      workspaceRoot: 'prj_cap',
      command: 'echo huge',
      maxOutputBytes: 128,
    })
    expect(result.truncated).toBe(true)
    expect(Buffer.byteLength(result.stdout, 'utf8')).toBeLessThanOrEqual(128)
    expect(Buffer.byteLength(result.stderr, 'utf8')).toBeLessThanOrEqual(128)
    expect(result.stdout).not.toContain('\uFFFD')
  })

  it('4. scrubs tokenSecret & Bearer AR-SBX tokens from checkHealth/exec errors and rejects NUL/CR/LF in formatCommandForSandboxd', async () => {
    let seenAuthHeader = ''
    const leakyFetch: typeof fetch = async (url, init) => {
      const headers = new Headers(init?.headers)
      seenAuthHeader = headers.get('authorization') ?? ''
      if (String(url).endsWith('/healthz')) {
        return new Response(`bad secret=${TEST_SECRET} auth=${seenAuthHeader}`, { status: 500 })
      }
      return new Response(
        JSON.stringify({
          code: 'AUTH_FAIL',
          error: `rejected ${seenAuthHeader} secret=${TEST_SECRET}\x07`,
        }),
        { status: 403, headers: { 'Content-Type': 'application/json' } },
      )
    }

    const client = new SandboxdClient({
      config: makeConfig('http://mock.sandboxd.local'),
      fetchImpl: leakyFetch,
    })

    const health = await client.checkHealth(true)
    expect(health.healthy).toBe(false)
    expect(health.error).not.toContain(TEST_SECRET)
    expect(health.error).toContain('[REDACTED]')

    let caughtErr: unknown
    try {
      await client.exec({ projectId: 'prj_sec', workspaceRoot: 'prj_sec', command: 'echo ok' })
    } catch (err) {
      caughtErr = err
    }
    expect(caughtErr).toBeInstanceOf(SandboxdClientError)
    const msg = (caughtErr as SandboxdClientError).message
    const rawJwt = seenAuthHeader.replace(/^Bearer\s+/i, '')
    expect(rawJwt.length).toBeGreaterThan(20)
    expect(msg).not.toContain(TEST_SECRET)
    expect(msg).not.toContain(rawJwt)
    expect(msg).not.toContain('\x07')

    // Reject NUL, CR, LF in command (with or without args) and in args
    expect(() => formatCommandForSandboxd('echo\nwhoami', [])).toThrowError(SandboxdClientError)
    expect(() => formatCommandForSandboxd('echo\rwhoami', [])).toThrowError(SandboxdClientError)
    expect(() => formatCommandForSandboxd('echo\0whoami', [])).toThrowError(SandboxdClientError)
    expect(() => formatCommandForSandboxd('echo', ['ok', 'line1\nline2'])).toThrowError(SandboxdClientError)
    expect(() => formatCommandForSandboxd('echo', ['a\rb'], 'win32')).toThrowError(SandboxdClientError)
    expect(() => formatCommandForSandboxd('echo', ['a\0b'], 'linux')).toThrowError(SandboxdClientError)
    expect(formatCommandForSandboxd('node', ['script.mjs', 'hello world'], 'linux')).toBe("node script.mjs 'hello world'")
    expect(formatCommandForSandboxd('node', ['script.mjs', 'hello world'], 'win32')).toBe('node script.mjs "hello world"')
  })
})
