// Per-command read-only allowlist checkers with strict pre-subcommand flag parsing (zero flag-value spoofing).

const SIMPLE_READONLY_BINARIES = new Set([
  'uptime', 'uname', 'whoami', 'id', 'df', 'free', 'lsblk', 'nproc',
  'lscpu', 'ps', 'stat', 'wc', 'head', 'cat', 'ls', 'pwd', 'which', 'grep',
])

const HOSTNAME_READONLY_FLAGS = new Set([
  '-f', '--fqdn', '--long', '-s', '--short', '-i', '--ip-address',
  '-I', '--all-ip-addresses', '-d', '--domain', '-a', '--alias', '-A', '--all-fqdns',
])
const DATE_READONLY_BOOL_FLAGS = new Set(['-u', '--utc', '--universal', '-R', '--rfc-email', '-I', '--iso-8601'])
const DATE_READONLY_VAL_FLAGS = new Set(['-d', '--date', '-r', '--reference', '--rfc-3339'])

const SYSTEMCTL_READONLY_SUBCOMMANDS = new Set([
  'status', 'is-active', 'is-enabled', 'is-failed', 'show',
  'list-units', 'list-unit-files', 'list-timers',
])
const SYSTEMCTL_SAFE_BOOL_FLAGS = new Set([
  '--no-pager', '--plain', '--full', '--quiet', '-q', '--user', '--system',
  '--all', '-a', '--no-legend', '--failed', '--value',
])
const SYSTEMCTL_SAFE_VAL_FLAGS = new Set(['-t', '--type', '--state', '-p', '--property', '-n', '--lines', '-o', '--output'])
const SYSTEMCTL_BLOCKED_PREFIXES = ['-H', '--host', '-M', '--machine', '--root']

const JOURNALCTL_SAFE_BOOL_FLAGS = new Set([
  '--no-pager', '--no-hostname', '-r', '--reverse', '-e', '--pager-end',
  '-k', '--dmesg', '-b', '--boot', '-q', '--quiet', '--utc', '-a', '--all',
  '-x', '--catalog', '--disk-usage', '--list-boots', '--user', '--system',
])
const JOURNALCTL_SAFE_VAL_FLAGS = new Set([
  '-u', '--unit', '-n', '--lines', '-S', '--since', '-U', '--until',
  '-p', '--priority', '-o', '--output', '-t', '--identifier', '-g', '--grep', '-b', '--boot',
])

const DOCKER_READONLY_SUBCOMMANDS = new Set(['ps', 'inspect', 'logs', 'images', 'info', 'version'])
const DOCKER_COMPOSE_READONLY_SUBCOMMANDS = new Set(['ps', 'logs', 'config', 'images', 'version'])
const DOCKER_COMPOSE_GLOBAL_VAL_FLAGS = new Set([
  '-f', '--file', '-p', '--project-name', '--env-file', '--profile', '--project-directory',
])

const GIT_READONLY_SUBCOMMANDS = new Set([
  'status', 'log', 'diff', 'branch', 'rev-parse', 'show', 'remote', 'tag', 'describe',
])
const GIT_BRANCH_SAFE_FLAGS = new Set([
  '-a', '--all', '-r', '--remotes', '-v', '-vv', '--verbose', '--list',
  '--show-current', '--merged', '--no-merged', '--contains', '--no-contains',
  '--no-color', '--color', '--abbrev', '--no-abbrev',
])
const GIT_TAG_SAFE_FLAGS = new Set([
  '-l', '--list', '--contains', '--no-contains', '--merged', '--no-merged',
  '--points-at', '--color', '--no-color',
])

function hasCombinedShortFlag(arg: string, letter: string): boolean {
  return /^-[a-zA-Z]+$/.test(arg) && arg.slice(1).includes(letter)
}

function splitLongFlag(arg: string): { name: string; hasEq: boolean } {
  const eq = arg.indexOf('=')
  return eq === -1 ? { name: arg, hasEq: false } : { name: arg.slice(0, eq), hasEq: true }
}

function checkRgReadOnly(args: readonly string[]): { allowed: boolean; reason: string } {
  for (const a of args) {
    if (a === '--') break
    if (a === '--pre' || a.startsWith('--pre=') || a === '--pre-glob' || a.startsWith('--pre-glob=')) {
      return { allowed: false, reason: '`rg --pre` executes an arbitrary preprocessor and requires approval' }
    }
  }
  return { allowed: true, reason: 'Read-only `rg` search inspection' }
}

function checkDateReadOnly(args: readonly string[]): { allowed: boolean; reason: string } {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!
    if (a.startsWith('+')) continue
    if (!a.startsWith('-')) {
      return { allowed: false, reason: 'Positional `date` argument sets system clock and requires approval' }
    }
    const { name, hasEq } = splitLongFlag(a)
    if (name === '-s' || name === '--set' || name === '-f' || name === '--file') {
      return { allowed: false, reason: `Mutating \`date ${name}\` flag requires approval` }
    }
    if (DATE_READONLY_BOOL_FLAGS.has(name)) continue
    if (DATE_READONLY_VAL_FLAGS.has(name)) {
      if (!hasEq) i += 1
      continue
    }
    return { allowed: false, reason: `Unrecognized \`date\` flag (${a}) requires approval` }
  }
  return { allowed: true, reason: 'Read-only `date` query' }
}

function checkHostnameReadOnly(args: readonly string[]): { allowed: boolean; reason: string } {
  for (const a of args) {
    if (!HOSTNAME_READONLY_FLAGS.has(a)) {
      return { allowed: false, reason: `\`hostname ${a}\` may mutate hostname and requires approval` }
    }
  }
  return { allowed: true, reason: 'Read-only `hostname` query' }
}

function checkSystemctlReadOnly(args: readonly string[]): { allowed: boolean; reason: string } {
  for (const a of args) {
    if (SYSTEMCTL_BLOCKED_PREFIXES.some((p) => a === p || a.startsWith(`${p}=`))) {
      return { allowed: false, reason: `\`systemctl ${a}\` target override requires approval` }
    }
  }
  let idx = 0
  while (idx < args.length && args[idx]!.startsWith('-')) {
    const { name, hasEq } = splitLongFlag(args[idx]!)
    if (SYSTEMCTL_SAFE_BOOL_FLAGS.has(name)) {
      idx += 1
      continue
    }
    if (SYSTEMCTL_SAFE_VAL_FLAGS.has(name)) {
      idx += hasEq ? 1 : 2
      continue
    }
    return { allowed: false, reason: `Unrecognized pre-subcommand \`systemctl\` flag (${args[idx]}) requires approval` }
  }
  const sub = args[idx]
  if (sub && SYSTEMCTL_READONLY_SUBCOMMANDS.has(sub)) {
    return { allowed: true, reason: `Read-only \`systemctl ${sub}\` inspection` }
  }
  return { allowed: false, reason: `Mutating or unrecognized \`systemctl\` subcommand (${sub ?? 'none'})` }
}

function checkJournalctlReadOnly(args: readonly string[]): { allowed: boolean; reason: string } {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!
    if (!a.startsWith('-')) continue
    if (a === '--follow' || hasCombinedShortFlag(a, 'f')) {
      return { allowed: false, reason: 'Streaming `journalctl -f` requires approval' }
    }
    const { name, hasEq } = splitLongFlag(a)
    if (JOURNALCTL_SAFE_BOOL_FLAGS.has(name)) continue
    if (JOURNALCTL_SAFE_VAL_FLAGS.has(name)) {
      if (!hasEq) i += 1
      continue
    }
    return { allowed: false, reason: `Mutating or unrecognized \`journalctl\` flag (${a}) requires approval` }
  }
  return { allowed: true, reason: 'Read-only bounded `journalctl` log inspection' }
}

function checkDockerReadOnly(args: readonly string[]): { allowed: boolean; reason: string } {
  const sub = args[0]
  if (!sub || sub.startsWith('-')) {
    return { allowed: false, reason: 'Docker global flags or missing subcommand require approval' }
  }
  if (sub === 'compose') {
    let idx = 1
    while (idx < args.length && args[idx]!.startsWith('-')) {
      const { name, hasEq } = splitLongFlag(args[idx]!)
      if (DOCKER_COMPOSE_GLOBAL_VAL_FLAGS.has(name)) {
        idx += hasEq ? 1 : 2
        continue
      }
      return { allowed: false, reason: `Unrecognized \`docker compose\` global flag (${args[idx]}) requires approval` }
    }
    const cSub = args[idx]
    const cRest = args.slice(idx + 1)
    if (!cSub || !DOCKER_COMPOSE_READONLY_SUBCOMMANDS.has(cSub)) {
      return { allowed: false, reason: `Mutating \`docker compose ${cSub ?? ''}\` requires approval` }
    }
    if (cSub === 'logs' && cRest.some((a) => a === '--follow' || a.startsWith('--follow=') || hasCombinedShortFlag(a, 'f'))) {
      return { allowed: false, reason: 'Streaming `docker compose logs -f` requires approval' }
    }
    if (cSub === 'config' && cRest.some((a) => a === '-o' || a === '--output' || a.startsWith('--output=') || hasCombinedShortFlag(a, 'o'))) {
      return { allowed: false, reason: '`docker compose config --output` writes files and requires approval' }
    }
    return { allowed: true, reason: `Read-only \`docker compose ${cSub}\` inspection` }
  }
  if (sub === 'stats') {
    return args.slice(1).includes('--no-stream')
      ? { allowed: true, reason: 'Read-only one-shot `docker stats --no-stream`' }
      : { allowed: false, reason: 'Streaming `docker stats` requires approval' }
  }
  if (DOCKER_READONLY_SUBCOMMANDS.has(sub)) {
    if (sub === 'logs' && args.slice(1).some((a) => a === '--follow' || a.startsWith('--follow=') || hasCombinedShortFlag(a, 'f'))) {
      return { allowed: false, reason: 'Streaming `docker logs -f` requires approval' }
    }
    return { allowed: true, reason: `Read-only \`docker ${sub}\` inspection` }
  }
  return { allowed: false, reason: `Mutating \`docker ${sub}\` operation requires approval` }
}

function checkGitReadOnly(args: readonly string[]): { allowed: boolean; reason: string } {
  let idx = 0
  while (idx < args.length && args[idx]!.startsWith('-')) {
    const a = args[idx]!
    if (a === '--no-pager') {
      idx += 1
      continue
    }
    if (a === '-C') {
      idx += 2
      continue
    }
    return { allowed: false, reason: `Git pre-subcommand flag (${a}) requires approval` }
  }
  const sub = args[idx]
  if (!sub || !GIT_READONLY_SUBCOMMANDS.has(sub)) {
    return { allowed: false, reason: `Mutating or non-read-only \`git ${sub ?? ''}\` requires approval` }
  }
  const rest = args.slice(idx + 1)
  for (const a of rest) {
    if (a === '--') break
    if (
      a === '--output' || a.startsWith('--output=') ||
      a === '--ext-diff' || a === '--textconv' ||
      a === '-c' || a.startsWith('-c') ||
      a.startsWith('--exec') || a.startsWith('--upload-pack') ||
      a.startsWith('--config-env') || a.startsWith('--git-dir') || a.startsWith('--work-tree')
    ) {
      return { allowed: false, reason: `Unsafe \`git ${sub}\` flag (${a}) requires approval` }
    }
  }
  if (sub === 'branch') {
    for (const a of rest) {
      const { name } = splitLongFlag(a)
      if (!a.startsWith('-') || (!GIT_BRANCH_SAFE_FLAGS.has(name) && !name.startsWith('--sort') && !name.startsWith('--format'))) {
        return { allowed: false, reason: `Mutating or non-listing \`git branch\` arg (${a}) requires approval` }
      }
    }
  }
  if (sub === 'tag') {
    for (const a of rest) {
      const { name } = splitLongFlag(a)
      if (!a.startsWith('-') || (!GIT_TAG_SAFE_FLAGS.has(name) && !name.startsWith('--sort') && !name.startsWith('--format') && !/^-n\d*$/.test(a))) {
        return { allowed: false, reason: `Mutating or non-listing \`git tag\` arg (${a}) requires approval` }
      }
    }
  }
  if (sub === 'remote') {
    const ok =
      rest.length === 0 ||
      (rest.length === 1 && (rest[0] === '-v' || rest[0] === '--verbose')) ||
      rest[0] === 'show' ||
      rest[0] === 'get-url'
    if (!ok) return { allowed: false, reason: 'Mutating `git remote` operation requires approval' }
  }
  return { allowed: true, reason: `Read-only \`git ${sub}\` inspection` }
}

export function isReadOnlyArgv(tokens: readonly string[]): { allowed: boolean; reason: string } {
  if (tokens.length === 0) return { allowed: false, reason: 'Empty command' }
  const cmd = tokens[0]!
  const args = tokens.slice(1)

  if (cmd === 'rg') return checkRgReadOnly(args)
  if (cmd === 'date') return checkDateReadOnly(args)
  if (cmd === 'hostname') return checkHostnameReadOnly(args)
  if (cmd === 'systemctl') return checkSystemctlReadOnly(args)
  if (cmd === 'journalctl') return checkJournalctlReadOnly(args)
  if (cmd === 'docker') return checkDockerReadOnly(args)
  if (cmd === 'git') return checkGitReadOnly(args)

  if (cmd === 'tail') {
    const follows = args.some((a) => a === '--follow' || a.startsWith('--follow=') || hasCombinedShortFlag(a, 'f') || hasCombinedShortFlag(a, 'F'))
    return follows
      ? { allowed: false, reason: 'Unbounded streaming `tail -f` requires approval' }
      : { allowed: true, reason: 'Read-only bounded `tail` inspection' }
  }
  if (cmd === 'ss') {
    const kills = args.some((a) => a === '--kill' || hasCombinedShortFlag(a, 'K'))
    return kills
      ? { allowed: false, reason: '`ss -K` closes sockets and requires approval' }
      : { allowed: true, reason: 'Read-only socket inspection (`ss`)' }
  }
  if (SIMPLE_READONLY_BINARIES.has(cmd)) {
    return { allowed: true, reason: `Allowlisted read-only inspection binary (\`${cmd}\`)` }
  }
  if (cmd === 'nginx') {
    const safeFlags = new Set(['-t', '-T', '-v', '-V', '-c', '-p', '-q'])
    let hasSafeAction = false
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!
      if (a === '-s') return { allowed: false, reason: '`nginx -s` signal/reload requires approval' }
      if (a === '-t' || a === '-T' || a === '-v' || a === '-V') hasSafeAction = true
      if (a === '-c' || a === '-p') {
        i += 1
        continue
      }
      if (!safeFlags.has(a)) return { allowed: false, reason: `Unrecognized nginx flag (${a}) requires approval` }
    }
    return hasSafeAction
      ? { allowed: true, reason: 'Read-only `nginx` config/version check' }
      : { allowed: false, reason: 'Starting `nginx` daemon requires approval' }
  }
  if (cmd === 'caddy') {
    return args[0] === 'version' || args[0] === 'validate'
      ? { allowed: true, reason: `Read-only \`caddy ${args[0]}\` check` }
      : { allowed: false, reason: `\`caddy ${args[0] ?? ''}\` requires approval` }
  }
  if (cmd === 'certbot') {
    return args[0] === 'certificates'
      ? { allowed: true, reason: 'Read-only `certbot certificates` check' }
      : { allowed: false, reason: 'Mutating `certbot` operation requires approval' }
  }
  if ((cmd === 'node' || cmd === 'npm' || cmd === 'python3') && args.length === 1 && (args[0] === '-v' || args[0] === '--version')) {
    return { allowed: true, reason: `Read-only version probe (\`${cmd} ${args[0]}\`)` }
  }
  return { allowed: false, reason: `Command \`${cmd}\` is not in the read-only inspection allowlist` }
}
