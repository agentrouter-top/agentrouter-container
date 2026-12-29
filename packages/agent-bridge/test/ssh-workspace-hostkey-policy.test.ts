import crypto from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  SshHostKeyError,
  SshPolicyDeniedError,
  SshWorkspaceError,
  assertSshActionAllowed,
  buildCompactUnifiedDiff,
  buildSafeEnvPrefix,
  classifyShellCommand,
  classifySshWorkspaceAction,
  formatSshSha256Fingerprint,
  normalizeTargetKey,
  posixShellQuote,
  redactSshSecrets,
  resolveRemoteWorkspacePath,
  verifyPresentedHostKey,
  type SshWorkspaceTarget,
} from '../src/ssh-workspace/index.ts'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {})
  }
})

function makeHostKeyBlob(label: string): { blob: Buffer; b64: string; fingerprint: string } {
  const blob = Buffer.concat([Buffer.from('ssh-ed25519-wire:'), Buffer.from(label)])
  const digest = crypto.createHash('sha256').update(blob).digest()
  return {
    blob,
    b64: blob.toString('base64'),
    fingerprint: formatSshSha256Fingerprint(digest),
  }
}

function makeHashedKnownHostToken(host: string, port: number): string {
  const salt = crypto.randomBytes(20)
  const hostToken = port === 22 ? host.toLowerCase() : `[${host.toLowerCase()}]:${port}`
  const hmac = crypto.createHmac('sha1', salt).update(hostToken).digest()
  return `|1|${salt.toString('base64')}|${hmac.toString('base64')}`
}

describe('ssh-workspace strict host-key verification & safety primitives', () => {
  it('enforces fail-closed strict host-key verification (pinned SHA-256, plain & hashed known_hosts, @revoked, zero blind TOFU)', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ar-ssh-kh-'))
    tempDirs.push(dir)
    const serverKey = makeHostKeyBlob('prod-host-key-1')
    const wrongKey = makeHostKeyBlob('mitm-evil-key')

    // 1. Fail-closed: no pins & no known_hosts -> REJECT (never blind TOFU!)
    expect(() =>
      verifyPresentedHostKey(serverKey.blob, { host: 'app.example.com', port: 22 }),
    ).toThrow(SshHostKeyError)
    try {
      verifyPresentedHostKey(serverKey.blob, { host: 'app.example.com', port: 22 })
    } catch (err) {
      expect((err as SshHostKeyError).code).toBe('host_key_unverified')
    }

    // 2. Pinned SHA-256 fingerprint match -> VERIFIED; wrong key -> host_key_mismatch
    const pinRes = verifyPresentedHostKey(serverKey.blob, {
      host: 'app.example.com',
      port: 22,
      pinnedHostKeyFingerprints: [serverKey.fingerprint],
    })
    expect(pinRes).toEqual({
      verified: true,
      fingerprint: serverKey.fingerprint,
      source: 'pinned',
    })
    expect(() =>
      verifyPresentedHostKey(wrongKey.blob, {
        host: 'app.example.com',
        port: 22,
        pinnedHostKeyFingerprints: [serverKey.fingerprint],
      }),
    ).toThrow(/mismatch/i)

    // 3. Plain known_hosts on non-default port + OpenSSH hashed |1|salt|hmac known_hosts
    const khPath = path.join(dir, 'known_hosts')
    const hashedEntry = makeHashedKnownHostToken('hashed.example.com', 2222)
    await writeFile(
      khPath,
      [
        `# comment`,
        `[custom.example.com]:2222 ssh-ed25519 ${serverKey.b64}`,
        `${hashedEntry} ssh-ed25519 ${serverKey.b64}`,
        `* ssh-ed25519 ${wrongKey.b64}`, // Wildcard MUST be ignored in strict mode!
        `@cert-authority ca.example.com ssh-ed25519 ${serverKey.b64}`, // CA line MUST NOT authorize raw host key!
        `@revoked revoked.example.com ssh-ed25519 ${serverKey.b64}`,
      ].join('\n'),
      'utf8',
    )

    expect(
      verifyPresentedHostKey(serverKey.blob, {
        host: 'custom.example.com',
        port: 2222,
        knownHostsPath: khPath,
      }).source,
    ).toBe('known_hosts')

    expect(
      verifyPresentedHostKey(serverKey.blob, {
        host: 'hashed.example.com',
        port: 2222,
        knownHostsPath: khPath,
      }).source,
    ).toBe('known_hosts')

    // Wildcard line `*` must NEVER authorize unknown host!
    expect(() =>
      verifyPresentedHostKey(wrongKey.blob, {
        host: 'unlisted.example.com',
        port: 22,
        knownHostsPath: khPath,
      }),
    ).toThrow(SshHostKeyError)

    // @revoked key MUST reject even if also pinned!
    try {
      verifyPresentedHostKey(serverKey.blob, {
        host: 'revoked.example.com',
        port: 22,
        knownHostsPath: khPath,
        pinnedHostKeyFingerprints: [serverKey.fingerprint],
      })
      expect.unreachable('expected revoked host key to throw')
    } catch (err) {
      expect(err).toBeInstanceOf(SshHostKeyError)
      expect((err as SshHostKeyError).code).toBe('host_key_revoked')
    }

    // @cert-authority line must NEVER match raw host key verification
    expect(() =>
      verifyPresentedHostKey(serverKey.blob, {
        host: 'ca.example.com',
        port: 22,
        knownHostsPath: khPath,
      }),
    ).toThrow(SshHostKeyError)

    // Unreadable explicit knownHostsPath MUST fail closed even when pinnedHostKeyFingerprints is set!
    expect(() =>
      verifyPresentedHostKey(serverKey.blob, {
        host: 'app.example.com',
        port: 22,
        knownHostsPath: path.join(dir, 'does-not-exist-known_hosts'),
        pinnedHostKeyFingerprints: [serverKey.fingerprint],
      }),
    ).toThrow(SshHostKeyError)
  })

  it('enforces remote workspaceRoot containment, POSIX quoting, env safety, and zero credential leaks', () => {
    expect(resolveRemoteWorkspacePath('/srv/app', 'src/index.ts')).toEqual({
      absolutePath: '/srv/app/src/index.ts',
      relativePath: 'src/index.ts',
    })
    expect(resolveRemoteWorkspacePath('/srv/app', '.', { allowRoot: true })).toEqual({
      absolutePath: '/srv/app',
      relativePath: '.',
    })
    expect(() => resolveRemoteWorkspacePath('/srv/app', '.', { allowRoot: false })).toThrow(SshWorkspaceError)
    expect(() => resolveRemoteWorkspacePath('/srv/app', '../../etc/passwd')).toThrow(/escapes workspaceRoot/)
    expect(() => resolveRemoteWorkspacePath('/srv/app', '/srv/app2/secret.env')).toThrow(/escapes workspaceRoot/)
    expect(() => resolveRemoteWorkspacePath('/srv/app', 'bad\0path')).toThrow(SshWorkspaceError)
    expect(() => resolveRemoteWorkspacePath('relative/root', 'a.txt')).toThrow(SshWorkspaceError)

    // Shell quoting renders injection payloads strictly inert as single-quoted literals
    expect(posixShellQuote("foo'bar $(rm -rf /) ; `id`")).toBe("'foo'\\''bar $(rm -rf /) ; `id`'")
    expect(() => posixShellQuote('bad\0arg')).toThrow(SshWorkspaceError)

    // Safe env prefix blocks LD_PRELOAD / PATH / BASH_ENV
    const envStr = buildSafeEnvPrefix({ NODE_ENV: 'production' })
    expect(envStr).toContain("DEBIAN_FRONTEND='noninteractive'")
    expect(envStr).toContain("NODE_ENV='production'")
    expect(() => buildSafeEnvPrefix({ LD_PRELOAD: '/tmp/evil.so' })).toThrow(SshWorkspaceError)
    expect(() => buildSafeEnvPrefix({ PATH: '/tmp' })).toThrow(SshWorkspaceError)

    // Pool key NEVER includes privateKey or passphrase!
    const target: SshWorkspaceTarget = {
      host: 'prod.example.com',
      port: 22,
      username: 'deploy',
      workspaceRoot: '/srv/app',
      privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nSUPER_SECRET_KEY_BODY\n-----END OPENSSH PRIVATE KEY-----',
      passphrase: 'my-secret-passphrase',
    }
    const key = normalizeTargetKey(target)
    expect(key).not.toContain('SUPER_SECRET_KEY_BODY')
    expect(key).not.toContain('my-secret-passphrase')

    const redacted = redactSshSecrets(
      `err: ${String(target.privateKey)} pass=${target.passphrase}`,
      [target.passphrase!],
    )
    expect(redacted).not.toContain('SUPER_SECRET_KEY_BODY')
    expect(redacted).not.toContain('my-secret-passphrase')

    const diff = buildCompactUnifiedDiff('app.ts', 'const a = 1\nconst b = 2\n', 'const a = 1\nconst b = 3\n')
    expect(diff).toContain('-const b = 2')
    expect(diff).toContain('+const b = 3')
  })

  it('deterministically enforces 2-tier safety policy (read_only vs approval_required vs hard-deny)', async () => {
    const target: SshWorkspaceTarget = {
      host: 'prod.example.com',
      username: 'deploy',
      workspaceRoot: '/srv/app',
    }

    // Safe read-only inspection commands
    for (const cmd of [
      'systemctl status nginx.service',
      'systemctl --no-pager is-active app.service',
      'journalctl -u nginx -n 50 --no-pager',
      'docker ps -a',
      'docker compose -f compose.yml logs --tail 50 api',
      'docker compose -p demo ps',
      'docker stats --no-stream',
      'nginx -t',
      'df -h',
      'free -m',
      'date -u +%Y-%m-%d',
      'hostname -f',
      'rg -n hello src',
      'git status --short',
      'git log -n 5 --oneline',
      'git branch --show-current',
      'tail -n 50 /var/log/nginx/error.log',
      'uptime',
    ]) {
      expect(classifyShellCommand({ command: cmd }).tier, `expected read_only: ${cmd}`).toBe('read_only')
    }

    // Chaining, redirection, streaming, flag-spoofing, and mutating subcommands -> approval_required!
    for (const cmd of [
      'rg --pre /bin/sh hello src',
      'rg --pre=/bin/sh hello src',
      'date -s 2026-01-01',
      'date --set=2026-01-01',
      'date 12291200',
      'hostname pwned-host',
      'hostname -F /tmp/name',
      'systemctl -H status stop nginx',
      'systemctl --host=status stop nginx',
      'systemctl status nginx; rm -rf /tmp/x',
      'systemctl restart nginx.service',
      'journalctl --vacuum-size=1M',
      'journalctl --rotate',
      'journalctl --flush',
      'nginx -s reload',
      'docker compose -p ps up -d',
      'docker compose -f compose.yml logs -tf api',
      'docker compose config --output /tmp/out.yml',
      'docker compose config -o /tmp/out.yml',
      'docker logs -tf api',
      'docker logs -f api',
      'tail -f /var/log/syslog',
      'git -c core.pager=sh log',
      'git -ccore.pager=sh log',
      'git --exec-path=/tmp log',
      'git --git-dir=/etc status',
      'git diff --output=/tmp/pwn',
      'git log --ext-diff',
      'git branch -C main backup',
      'git tag -f v1',
      'git push origin main',
      'cat /etc/hosts | wc -l',
      'df -h > /tmp/out',
      'ss -K dst 1.2.3.4',
      'env',
    ]) {
      expect(classifyShellCommand({ command: cmd }).tier, `expected approval_required: ${cmd}`).toBe(
        'approval_required',
      )
    }

    // Critical destructive patterns -> hard-denied even in trusted_operator mode!
    for (const bad of [
      'rm -rf /',
      'rm --no-preserve-root -rf /',
      'rm -rf /*',
      ':(){ :|:& };:',
      'mkfs.ext4 /dev/sda1',
      'dd if=/dev/zero of=/dev/sda bs=1M',
    ]) {
      const cls = classifyShellCommand({ command: bad })
      expect(cls.tier, `expected denied: ${bad}`).toBe('denied')
      await expect(
        assertSshActionAllowed({
          policyMode: 'trusted_operator',
          classification: cls,
          target,
        }),
      ).rejects.toThrow(SshPolicyDeniedError)
    }

    // Dry-run edit/write is read_only; real edit/write is approval_required
    expect(classifySshWorkspaceAction('ssh_edit_file', { path: 'a.ts', dryRun: true }).tier).toBe('read_only')
    expect(classifySshWorkspaceAction('ssh_edit_file', { path: 'a.ts', dryRun: false }).tier).toBe('approval_required')

    const mutClass = classifySshWorkspaceAction('ssh_write_file', { path: 'a.ts' })
    // Fail-closed in approval_gated without token
    await expect(
      assertSshActionAllowed({ policyMode: 'approval_gated', classification: mutClass, target }),
    ).rejects.toMatchObject({ code: 'approval_required' })

    // Fail-closed when token supplied but no approvalVerifier configured
    await expect(
      assertSshActionAllowed({
        policyMode: 'approval_gated',
        classification: mutClass,
        target,
        approval: { token: 'tok_1' },
      }),
    ).rejects.toMatchObject({ code: 'approval_rejected' })

    // Rejected by verifier
    await expect(
      assertSshActionAllowed({
        policyMode: 'approval_gated',
        classification: mutClass,
        target,
        approval: { token: 'bad_tok' },
        approvalVerifier: () => ({ approved: false, reason: 'expired card' }),
      }),
    ).rejects.toMatchObject({ code: 'approval_rejected' })

    // Approved by verifier
    await expect(
      assertSshActionAllowed({
        policyMode: 'approval_gated',
        classification: mutClass,
        target,
        approval: { token: 'ok_tok', approvalCardId: 'card_1' },
        approvalVerifier: ({ approval }) => ({ approved: approval.token === 'ok_tok' }),
      }),
    ).resolves.toBeUndefined()

    // read_only policy blocks all mutations even with token
    await expect(
      assertSshActionAllowed({
        policyMode: 'read_only',
        classification: mutClass,
        target,
        approval: { token: 'ok_tok' },
        approvalVerifier: () => ({ approved: true }),
      }),
    ).rejects.toMatchObject({ code: 'policy_read_only' })
  })
})
