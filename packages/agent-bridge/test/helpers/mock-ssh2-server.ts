import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import path from 'node:path'
import {
  formatSshSha256Fingerprint,
  type Ssh2ChannelLike,
  type Ssh2ClientLike,
  type Ssh2ConnectConfigLike,
  type Ssh2DirItemLike,
  type Ssh2SftpLike,
  type Ssh2StatsLike,
} from '../../src/ssh-workspace/index.ts'

export interface MemNode {
  kind: 'file' | 'dir' | 'symlink'
  content: Buffer
  mode: number
  mtimeSec: number
  symlinkTarget?: string
}

export class MockSsh2Channel extends EventEmitter implements Ssh2ChannelLike {
  readonly stderr = new EventEmitter()
  destroyed = false
  close() {
    this.destroyed = true
  }
  destroy() {
    this.destroyed = true
  }
  signal() {}
}

export class MockSsh2Server {
  readonly hostKeyBlob: Buffer
  readonly hostKeyFingerprint: string
  readonly fs = new Map<string, MemNode>()
  readonly clients: MockSsh2Client[] = []
  connectCount = 0
  sftpOpenCount = 0
  execCommands: string[] = []
  failNextRename = false
  rgAvailable = true
  rgExitCodeOverride: number | null = null
  deniedPaths = new Set<string>()
  execHandler?: (cmd: string, ch: MockSsh2Channel, client: MockSsh2Client) => void

  constructor(hostKeyLabel = 'mock-server-ed25519') {
    this.hostKeyBlob = Buffer.concat([Buffer.from('ssh-ed25519:'), Buffer.from(hostKeyLabel)])
    this.hostKeyFingerprint = formatSshSha256Fingerprint(
      crypto.createHash('sha256').update(this.hostKeyBlob).digest(),
    )
    this.mkdirSync('/srv/app')
  }

  mkdirSync(p: string) {
    const norm = path.posix.normalize(p).replace(/\/+$/, '') || '/'
    const parts = norm.split('/').filter(Boolean)
    let cur = ''
    for (const seg of parts) {
      cur = `${cur}/${seg}`
      if (!this.fs.has(cur)) {
        this.fs.set(cur, { kind: 'dir', content: Buffer.alloc(0), mode: 0o755, mtimeSec: 1_760_000_000 })
      }
    }
    if (norm === '/') {
      this.fs.set('/', { kind: 'dir', content: Buffer.alloc(0), mode: 0o755, mtimeSec: 1_760_000_000 })
    }
  }

  writeFileSync(p: string, data: string | Buffer, mode = 0o644) {
    const norm = path.posix.normalize(p)
    const parent = path.posix.dirname(norm)
    if (!this.fs.has(parent)) this.mkdirSync(parent)
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8')
    this.fs.set(norm, { kind: 'file', content: buf, mode, mtimeSec: 1_760_000_000 })
  }

  symlinkSync(linkPath: string, targetPath: string) {
    const norm = path.posix.normalize(linkPath)
    const parent = path.posix.dirname(norm)
    if (!this.fs.has(parent)) this.mkdirSync(parent)
    this.fs.set(norm, {
      kind: 'symlink',
      content: Buffer.alloc(0),
      mode: 0o777,
      mtimeSec: 1_760_000_000,
      symlinkTarget: targetPath,
    })
  }

  resolveRealpath(rawPath: string): string | null {
    const norm = path.posix.normalize(rawPath).replace(/\/+$/, '') || '/'
    const parts = norm.split('/').filter(Boolean)
    let cur = ''
    for (let i = 0; i < parts.length; i += 1) {
      cur = `${cur}/${parts[i]}`
      const node = this.fs.get(cur)
      if (!node) return null
      if (node.kind === 'symlink' && node.symlinkTarget) {
        const nextTarget = node.symlinkTarget.startsWith('/')
          ? node.symlinkTarget
          : path.posix.resolve(path.posix.dirname(cur), node.symlinkTarget)
        const rest = parts.slice(i + 1)
        const combined = rest.length > 0 ? path.posix.join(nextTarget, ...rest) : nextTarget
        return this.resolveRealpath(combined)
      }
    }
    return cur || '/'
  }

  createClient(): MockSsh2Client {
    const c = new MockSsh2Client(this)
    this.clients.push(c)
    return c
  }
}

export class MockSsh2Client extends EventEmitter implements Ssh2ClientLike {
  private readonly server: MockSsh2Server
  connected = false
  closed = false

  constructor(server: MockSsh2Server) {
    super()
    this.server = server
  }

  connect(config: Ssh2ConnectConfigLike): void {
    this.server.connectCount += 1
    queueMicrotask(() => {
      if (config.hostVerifier && !config.hostVerifier(this.server.hostKeyBlob)) {
        this.closed = true
        this.emit('error', new Error('Handshake failed: host key verification rejected'))
        this.emit('close')
        return
      }
      this.connected = true
      this.emit('ready')
    })
  }

  dropUnexpectedly(): void {
    this.connected = false
    this.closed = true
    this.emit('close')
  }

  sftp(cb: (err: Error | null | undefined, sftp?: Ssh2SftpLike) => void): void {
    if (!this.connected || this.closed) {
      cb(new Error('Not connected'))
      return
    }
    this.server.sftpOpenCount += 1
    const fsMap = this.server.fs
    const server = this.server
    const mkStats = (n: MemNode): Ssh2StatsLike => ({
      size: n.content.length,
      mode: n.mode,
      mtime: n.mtimeSec,
      isDirectory: () => n.kind === 'dir',
      isFile: () => n.kind === 'file',
      isSymbolicLink: () => n.kind === 'symlink',
    })

    const sftp: Ssh2SftpLike = {
      stat: (p, done) => {
        if (!this.connected) return done(new Error('Connection closed'))
        const norm = path.posix.normalize(p)
        if (server.deniedPaths.has(norm)) return done(Object.assign(new Error(`EACCES: ${p}`), { code: 'EACCES' }))
        const real = server.resolveRealpath(norm)
        const node = real ? fsMap.get(real) : undefined
        if (!node) return done(Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' }))
        done(null, mkStats(node))
      },
      lstat: (p, done) => {
        if (!this.connected) return done(new Error('Connection closed'))
        const norm = path.posix.normalize(p)
        if (server.deniedPaths.has(norm)) return done(Object.assign(new Error(`EACCES: ${p}`), { code: 'EACCES' }))
        // POSIX lstat(2) resolves parent directory symlinks and inspects the final entry without dereferencing it.
        const parentReal = norm === '/' ? '/' : server.resolveRealpath(path.posix.dirname(norm))
        const lookup = norm === '/' ? '/' : parentReal ? path.posix.join(parentReal, path.posix.basename(norm)) : null
        const node = lookup ? fsMap.get(lookup) : undefined
        if (!node) return done(Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' }))
        done(null, mkStats(node))
      },
      realpath: (p, done) => {
        if (!this.connected) return done(new Error('Connection closed'))
        const norm = path.posix.normalize(p)
        if (server.deniedPaths.has(norm)) return done(Object.assign(new Error(`EACCES: ${p}`), { code: 'EACCES' }))
        const real = server.resolveRealpath(norm)
        if (!real) return done(Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' }))
        done(null, real)
      },
      readdir: (p, done) => {
        if (!this.connected) return done(new Error('Connection closed'))
        const norm = path.posix.normalize(p).replace(/\/+$/, '') || '/'
        const dirNode = fsMap.get(norm)
        if (!dirNode || dirNode.kind !== 'dir') return done(new Error(`ENOTDIR: ${p}`))
        const prefix = norm === '/' ? '/' : `${norm}/`
        const items: Ssh2DirItemLike[] = []
        for (const [k, node] of fsMap.entries()) {
          if (!k.startsWith(prefix) || k === norm) continue
          const rest = k.slice(prefix.length)
          if (rest.includes('/')) continue
          items.push({ filename: rest, attrs: mkStats(node) })
        }
        done(null, items)
      },
      readFile: (p, done) => {
        if (!this.connected) return done(new Error('Connection closed'))
        const node = fsMap.get(path.posix.normalize(p))
        if (!node || node.kind !== 'file') return done(new Error(`ENOENT: ${p}`))
        done(null, Buffer.from(node.content))
      },
      writeFile: (p, data, optsOrCb, maybeCb) => {
        const cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb!
        const mode = typeof optsOrCb === 'object' && optsOrCb?.mode ? optsOrCb.mode : 0o644
        if (!this.connected) return cb(new Error('Connection closed'))
        fsMap.set(path.posix.normalize(p), {
          kind: 'file',
          content: Buffer.from(data),
          mode,
          mtimeSec: 1_760_000_001,
        })
        cb(null)
      },
      ext_openssh_rename: (oldP, newP, done) => {
        if (!this.connected) return done(new Error('Connection closed'))
        if (server.failNextRename) {
          server.failNextRename = false
          return done(new Error('EIO: simulated rename failure'))
        }
        const src = fsMap.get(path.posix.normalize(oldP))
        if (!src) return done(new Error(`ENOENT: ${oldP}`))
        fsMap.set(path.posix.normalize(newP), src)
        fsMap.delete(path.posix.normalize(oldP))
        done(null)
      },
      rename: (oldP, newP, done) => {
        sftp.ext_openssh_rename!(oldP, newP, done)
      },
      unlink: (p, done) => {
        fsMap.delete(path.posix.normalize(p))
        done(null)
      },
      mkdir: (p, optsOrCb, maybeCb) => {
        const cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb!
        server.mkdirSync(p)
        cb(null)
      },
      chmod: (p, mode, done) => {
        const n = fsMap.get(path.posix.normalize(p))
        if (n) n.mode = mode
        done(null)
      },
      end: () => {},
    }
    cb(null, sftp)
  }

  exec(command: string, cb: (err: Error | null | undefined, stream?: Ssh2ChannelLike) => void): void {
    if (!this.connected || this.closed) {
      cb(new Error('Connection closed'))
      return
    }
    this.server.execCommands.push(command)
    const ch = new MockSsh2Channel()
    cb(null, ch)

    if (this.server.execHandler) {
      this.server.execHandler(command, ch, this)
      return
    }

    queueMicrotask(() => {
      if (command.startsWith("'rg'")) {
        if (this.server.rgExitCodeOverride !== null) {
          ch.stderr.emit('data', 'regex parse error\n')
          ch.emit('close', this.server.rgExitCodeOverride)
          return
        }
        if (!this.server.rgAvailable) {
          ch.stderr.emit('data', 'sh: rg: not found\n')
          ch.emit('close', 127)
          return
        }
        ch.emit('data', '/srv/app/src/app.ts:2:7:const target = "hello"\n')
        ch.emit('close', 0)
        return
      }
      if (command.startsWith("'grep'")) {
        ch.emit('data', '/srv/app/src/app.ts:2:const target = "hello"\n')
        ch.emit('close', 0)
        return
      }
      ch.emit('data', `ran:${command}\n`)
      ch.emit('close', 0)
    })
  }

  end(): void {
    if (this.closed) return
    this.connected = false
    this.closed = true
    this.emit('close')
  }

  destroy(): void {
    this.end()
  }
}
