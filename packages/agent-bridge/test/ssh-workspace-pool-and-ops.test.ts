import { describe, expect, it } from 'vitest'
import {
  SshConflictError,
  SshHostKeyError,
  SshPolicyDeniedError,
  SshWorkspace,
  SshWorkspaceError,
  SshWorkspacePool,
  createSsh2TransportDriver,
  sha256Hex,
  type SshWorkspaceTarget,
} from '../src/ssh-workspace/index.ts'
import { MockSsh2Server } from './helpers/mock-ssh2-server.ts'

describe('ssh-workspace persistent ssh2 pool & all 6 natural workspace primitives', () => {
  it('reuses a single multiplexed connection + SFTP session across 8 concurrent reads, reconnects on drop, and enforces LRU/idle eviction', async () => {
    const server = new MockSsh2Server()
    server.writeFileSync('/srv/app/README.md', 'line1\nline2\nline3\nline4')
    let fakeNow = 1_000_000

    const driver = createSsh2TransportDriver({ createClient: () => server.createClient() })
    const pool = new SshWorkspacePool({
      driver,
      maxConnections: 2,
      idleTimeoutMs: 5_000,
      reapIntervalMs: 0,
      now: () => fakeNow,
    })

    const targetA: SshWorkspaceTarget = {
      id: 'srv-a',
      host: 'a.example.com',
      username: 'deploy',
      workspaceRoot: '/srv/app',
      pinnedHostKeyFingerprints: [server.hostKeyFingerprint],
    }
    const wsA = new SshWorkspace({ pool, target: targetA })

    // 8 concurrent reads -> strictly 1 connect + 1 SFTP open
    const reads = await Promise.all(
      Array.from({ length: 8 }, () => wsA.readFile({ path: 'README.md', startLine: 2, endLine: 3 })),
    )
    expect(server.connectCount).toBe(1)
    expect(server.sftpOpenCount).toBe(1)
    for (const r of reads) {
      expect(r.content).toBe('line2\nline3')
      expect(r.totalLines).toBe(4)
      expect(r.truncated).toBe(true)
      expect(r.sha256).toBe(sha256Hex('line1\nline2\nline3\nline4'))
    }

    // Unexpected transport drop -> automatic reconnect on idempotent read
    server.clients[0]!.dropUnexpectedly()
    const afterDrop = await wsA.readFile({ path: 'README.md' })
    expect(afterDrop.content).toContain('line1')
    expect(server.connectCount).toBe(2)

    // Bounded maxConnections=2 -> opening B & C evicts oldest idle target (A)
    fakeNow += 100
    const targetB: SshWorkspaceTarget = { ...targetA, id: 'srv-b', host: 'b.example.com' }
    const targetC: SshWorkspaceTarget = { ...targetA, id: 'srv-c', host: 'c.example.com' }
    await new SshWorkspace({ pool, target: targetB }).readFile({ path: 'README.md' })
    fakeNow += 100
    await new SshWorkspace({ pool, target: targetC }).readFile({ path: 'README.md' })
    expect(pool.getStats().activeConnections).toBe(2)
    expect(pool.getStats().totalCapacityEvictions).toBe(1)

    // Idle reaper evicts expired sessions cleanly
    fakeNow += 10_000
    const reaped = await pool.reapIdle()
    expect(reaped).toBe(2)
    expect(pool.getStats().activeConnections).toBe(0)
    expect(pool.getStats().totalIdleEvictions).toBe(2)
    await pool.closeAll()
  })

  it('rejects unverified SSH host keys fail-closed and NEVER auto-retries mutating exec on disconnect', async () => {
    const server = new MockSsh2Server()
    const driver = createSsh2TransportDriver({ createClient: () => server.createClient() })
    const pool = new SshWorkspacePool({ driver, reapIntervalMs: 0 })

    // Unverified host key -> SshHostKeyError
    await expect(
      new SshWorkspace({
        pool,
        target: { host: 'prod.example.com', username: 'deploy', workspaceRoot: '/srv/app' },
      }).listDir(),
    ).rejects.toBeInstanceOf(SshHostKeyError)

    // Mutating exec dropping mid-flight MUST NOT auto-retry (prevents double-execution!)
    const target: SshWorkspaceTarget = {
      host: 'prod.example.com',
      username: 'deploy',
      workspaceRoot: '/srv/app',
      pinnedHostKeyFingerprints: [server.hostKeyFingerprint],
    }
    const ws = new SshWorkspace({ pool, target, policyMode: 'trusted_operator' })
    server.execHandler = (_cmd, ch, client) => {
      queueMicrotask(() => {
        client.dropUnexpectedly()
        ch.emit('error', new Error('Connection closed mid-exec'))
      })
    }
    await expect(ws.exec({ command: 'systemctl restart app.service' })).rejects.toBeInstanceOf(
      SshWorkspaceError,
    )
    expect(server.execCommands).toHaveLength(1)
    await pool.closeAll()
  })

  it('supports readFile, listDir, search (rg + grep fallback + injection safety), atomic editFile/writeFile, and gated exec', async () => {
    const server = new MockSsh2Server()
    server.mkdirSync('/srv/app/src')
    server.writeFileSync('/srv/app/src/app.ts', 'const a = 1\nconst target = "hello"\nconst dup = 1\nconst dup = 1\n')
    server.writeFileSync('/srv/app/.env', 'SECRET=sk-1234567890abcdef')
    server.writeFileSync('/srv/app/bin.dat', Buffer.from([0x89, 0x50, 0x4e, 0x00, 0x01]))

    const driver = createSsh2TransportDriver({ createClient: () => server.createClient() })
    const pool = new SshWorkspacePool({ driver, reapIntervalMs: 0 })
    const target: SshWorkspaceTarget = {
      host: 'app.example.com',
      username: 'deploy',
      workspaceRoot: '/srv/app',
      pinnedHostKeyFingerprints: [server.hostKeyFingerprint],
    }

    const ws = new SshWorkspace({
      pool,
      target,
      policyMode: 'approval_gated',
      approvalVerifier: ({ approval }) => ({ approved: approval.token === 'approved_token_1' }),
    })

    // 1. Binary detection & secret redaction on readFile
    expect((await ws.readFile({ path: 'bin.dat' })).binary).toBe(true)
    expect((await ws.readFile({ path: '.env', redactSecrets: true })).content).not.toContain('sk-1234567890abcdef')

    // 2. listDir: hides dotfiles by default, sorts dirs before files, recurses cleanly
    const listed = await ws.listDir({ recursive: true, maxDepth: 2 })
    expect(listed.entries.map((e) => e.relativePath)).toEqual(['src', 'src/app.ts', 'bin.dat'])

    // 3. search: safely quotes injection payload & falls back to grep if rg missing
    const searchRg = await ws.search({ query: "hello'; rm -rf / #", glob: '*.ts' })
    expect(searchRg.engine).toBe('rg')
    expect(searchRg.matches).toEqual([{ file: 'src/app.ts', line: 2, column: 7, text: 'const target = "hello"' }])
    expect(server.execCommands.at(-1)).toContain("'hello'\\''")

    server.rgAvailable = false
    const searchGrep = await ws.search({ query: 'target' })
    expect(searchGrep.engine).toBe('grep')
    expect(searchGrep.matches[0]?.file).toBe('src/app.ts')

    // 4. editFile: dryRun preview works without approval, wrong sha256 fails closed, ambiguous fails closed, atomic edit cleans tmp on error & succeeds with approval
    const initialRead = await ws.readFile({ path: 'src/app.ts' })
    const dryRes = await ws.editFile({
      path: 'src/app.ts',
      target: 'const target = "hello"',
      replacement: 'const target = "world"',
      expectedSha256: initialRead.sha256,
      dryRun: true,
    })
    expect(dryRes.dryRun).toBe(true)
    expect(dryRes.diffPreview).toContain('-const target = "hello"')
    expect(dryRes.diffPreview).toContain('+const target = "world"')

    await expect(
      ws.editFile({
        path: 'src/app.ts',
        target: 'const target = "hello"',
        replacement: 'const target = "world"',
        expectedSha256: initialRead.sha256,
      }),
    ).rejects.toBeInstanceOf(SshPolicyDeniedError)

    await expect(
      ws.editFile({
        path: 'src/app.ts',
        target: 'const target = "hello"',
        replacement: 'const target = "world"',
        expectedSha256: '0'.repeat(64),
        approval: { token: 'approved_token_1' },
      }),
    ).rejects.toBeInstanceOf(SshConflictError)

    await expect(
      ws.editFile({
        path: 'src/app.ts',
        target: 'const dup = 1',
        replacement: 'const dup = 2',
        expectedSha256: initialRead.sha256,
        approval: { token: 'approved_token_1' },
      }),
    ).rejects.toMatchObject({ code: 'target_ambiguous' })

    server.failNextRename = true
    await expect(
      ws.editFile({
        path: 'src/app.ts',
        target: 'const target = "hello"',
        replacement: 'const target = "world"',
        expectedSha256: initialRead.sha256,
        approval: { token: 'approved_token_1' },
      }),
    ).rejects.toBeInstanceOf(SshWorkspaceError)
    expect(Array.from(server.fs.keys()).filter((k) => k.includes('.ar-ssh-tmp.'))).toEqual([])
    expect(server.fs.get('/srv/app/src/app.ts')!.content.toString('utf8')).toContain('"hello"')

    const edited = await ws.editFile({
      path: 'src/app.ts',
      target: 'const target = "hello"',
      replacement: 'const target = "world"',
      expectedSha256: initialRead.sha256,
      approval: { token: 'approved_token_1' },
    })
    expect(edited.changed).toBe(true)
    expect(server.fs.get('/srv/app/src/app.ts')!.content.toString('utf8')).toContain('"world"')

    // 5. writeFile: atomic tmp+rename with createParents + expectedSha256: null create-only guard
    const created = await ws.writeFile({
      path: 'nested/dir/new.txt',
      content: 'created!',
      expectedSha256: null,
      createParents: true,
      approval: { token: 'approved_token_1' },
    })
    expect(created.created).toBe(true)
    await expect(
      ws.writeFile({
        path: 'nested/dir/new.txt',
        content: 'overwrite',
        expectedSha256: null,
        approval: { token: 'approved_token_1' },
      }),
    ).rejects.toBeInstanceOf(SshConflictError)

    // 6. exec: read-only runs without approval, mutating requires approval, timeout & stdout cap enforced
    const roExec = await ws.exec({ command: 'df -h' })
    expect(roExec.exitCode).toBe(0)
    expect(roExec.stdout).toContain("cd '/srv/app'")

    await expect(ws.exec({ command: 'systemctl restart app.service' })).rejects.toMatchObject({
      code: 'approval_required',
    })
    const mutExec = await ws.exec({
      command: 'systemctl restart app.service',
      approval: { token: 'approved_token_1', rollbackCommand: 'systemctl restart app.service' },
    })
    expect(mutExec.exitCode).toBe(0)

    server.execHandler = (_cmd, ch) => {
      ch.emit('data', 'A'.repeat(2048))
    }
    const timed = await ws.exec({ command: 'uptime', timeoutMs: 120, maxOutputBytes: 512 })
    expect(timed.timedOut).toBe(true)
    expect(timed.truncated).toBe(true)
    expect(timed.stdout.length).toBeLessThanOrEqual(512)
    expect(timed.exitCode).toBe(124)

    // 7. SFTP symlink escape defense: symlink inside workspaceRoot pointing to /etc is blocked on read/list/edit/write!
    server.mkdirSync('/etc')
    server.writeFileSync('/etc/passwd', 'root:x:0:0')
    server.symlinkSync('/srv/app/escape-dir', '/etc')
    server.symlinkSync('/srv/app/escape-file', '/etc/passwd')
    server.symlinkSync('/srv/app/internal-link', '/srv/app/src/app.ts')

    await expect(ws.readFile({ path: 'escape-file' })).rejects.toMatchObject({ code: 'invalid_path' })
    await expect(ws.readFile({ path: 'escape-dir/passwd' })).rejects.toMatchObject({ code: 'invalid_path' })
    await expect(ws.listDir({ path: 'escape-dir' })).rejects.toMatchObject({ code: 'invalid_path' })
    await expect(
      ws.writeFile({
        path: 'escape-dir/new.txt',
        content: 'pwn',
        approval: { token: 'approved_token_1' },
      }),
    ).rejects.toMatchObject({ code: 'invalid_path' })
    await expect(
      ws.writeFile({
        path: 'internal-link',
        content: 'overwrite-symlink',
        approval: { token: 'approved_token_1' },
      }),
    ).rejects.toMatchObject({ code: 'invalid_path' })

    // 8. Non-ENOENT (EACCES) on writeFile is rethrown (never silently masked as existed=false!)
    server.writeFileSync('/srv/app/locked.txt', 'secret')
    server.deniedPaths.add('/srv/app/locked.txt')
    await expect(
      ws.writeFile({
        path: 'locked.txt',
        content: 'new',
        expectedSha256: null,
        approval: { token: 'approved_token_1' },
      }),
    ).rejects.toMatchObject({ code: 'sftp_error' })

    // 9. rg exitCode=2 (invalid regex) throws immediately instead of silently falling back to grep
    server.execHandler = undefined
    server.rgAvailable = true
    server.rgExitCodeOverride = 2
    const beforeCmds = server.execCommands.length
    await expect(ws.search({ query: '[invalid', regex: true })).rejects.toMatchObject({ code: 'exec_error' })
    expect(server.execCommands.length).toBe(beforeCmds + 1)

    await pool.closeAll()
  })
})
