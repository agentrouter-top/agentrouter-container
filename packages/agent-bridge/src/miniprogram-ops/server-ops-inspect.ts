// Strictly read-only Customer-Server Ops inspection (`container_ops_inspect`) and bounded
// secret-redacted log tailing (`container_ops_logs`) over allowlisted `shell: false` SSH commands.
import type { PostAgentEventInput, PostEventResponse } from '@agentrouter-top/container-protocol'
import {
  execFileBounded,
  probeHttpHealth,
  probeTlsCertExpiry,
  type ExecFileFn,
  type HttpHealthProbeResult,
  type TlsCertProbeResult,
  type TlsProbeFn,
} from './exec-and-probes.ts'
import {
  assertSafeContainerName,
  assertSafeHost,
  assertSafeHttpHealthUrl,
  assertSafeKeyFilePath,
  assertSafePort,
  assertSafeSshUser,
  assertSafeUnitName,
  assertSafeVarLogPath,
  clampUtf8Bytes,
  redactOpsSecrets,
} from './safety-and-redaction.ts'

export const OPS_INSPECT_CHECKS = [
  'uptime', 'df_h', 'free_m', 'docker_ps', 'systemctl_status', 'http_health', 'tls_cert_expiry', 'nginx_test',
] as const
export type OpsInspectCheck = (typeof OPS_INSPECT_CHECKS)[number]

export interface SshConnectionConfig {
  host: string
  port?: number
  user?: string
  identityFile?: string
  connectTimeoutSec?: number
}

export interface OpsInspectHooks {
  execFileFn?: ExecFileFn
  fetchImpl?: typeof fetch
  tlsProbeFn?: TlsProbeFn
  now?: () => Date
}

export interface OpsInspectEventClient {
  postEvent: (projectId: string, input: PostAgentEventInput) => Promise<PostEventResponse>
}

export interface OpsInspectInput extends SshConnectionConfig {
  projectId?: string
  checks?: OpsInspectCheck[]
  serviceUnits?: string[]
  httpHealthUrls?: string[]
  tlsTargets?: Array<{ host: string; port?: number }>
  timeoutMs?: number
  postHealthEvent?: boolean
}

export interface ServerHealthSnapshot {
  host: string
  status: 'healthy' | 'degraded' | 'down'
  checkedAt: string
  uptime?: string
  metrics: {
    loadAvg?: string
    diskUsedPct?: number
    diskAvailable?: string
    memoryUsedMb?: number
    memoryTotalMb?: number
    memoryUsedPct?: number
  }
  docker: Array<{ name: string; status: string; image: string; healthy: boolean }>
  units: Array<{ unit: string; activeState: string; subState: string; healthy: boolean }>
  http: HttpHealthProbeResult[]
  tls: TlsCertProbeResult[]
  checks: Array<{ check: string; ok: boolean; detail: string }>
}

export function buildSshArgs(conn: SshConnectionConfig, remoteCommand: string): string[] {
  const host = assertSafeHost(conn.host)
  const port = assertSafePort(conn.port ?? 22)
  const user = assertSafeSshUser(conn.user ?? 'deploy')
  const connectTimeoutSec = Math.max(2, Math.min(Math.trunc(conn.connectTimeoutSec ?? 8), 30))
  const identityFile = conn.identityFile?.trim()
    ? assertSafeKeyFilePath(conn.identityFile, 'identityFile')
    : undefined
  const args = [
    '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new',
    '-o', `ConnectTimeout=${connectTimeoutSec}`, '-o', 'ServerAliveInterval=10',
    '-o', 'ServerAliveCountMax=2', '-p', String(port),
  ]
  if (identityFile) args.push('-i', identityFile)
  args.push('--', `${user}@${host}`, remoteCommand)
  return args
}

async function runSshReadOnly(
  conn: SshConnectionConfig,
  remoteCommand: string,
  timeoutMs: number,
  hooks?: OpsInspectHooks,
) {
  const extraSecrets = conn.identityFile ? [conn.identityFile] : undefined
  return execFileBounded('ssh', buildSshArgs(conn, remoteCommand), {
    timeoutMs,
    maxOutputBytes: 32 * 1024,
    extraSecrets,
    execFileFn: hooks?.execFileFn,
  })
}

export async function runServerOpsInspect(
  input: OpsInspectInput,
  client?: OpsInspectEventClient,
  hooks?: OpsInspectHooks,
): Promise<{ ok: true; serverHealth: ServerHealthSnapshot; eventSeq?: number }> {
  const host = assertSafeHost(input.host)
  const port = assertSafePort(input.port ?? 22)
  const user = assertSafeSshUser(input.user ?? 'deploy')
  const conn: SshConnectionConfig = { host, port, user, identityFile: input.identityFile }
  const timeoutMs = Math.max(1_000, Math.min(input.timeoutMs ?? 15_000, 45_000))
  const checks = input.checks && input.checks.length > 0
    ? [...new Set(input.checks)]
    : (['uptime', 'df_h', 'free_m', 'docker_ps'] as OpsInspectCheck[])
  const units = (input.serviceUnits ?? []).map(assertSafeUnitName)
  const httpUrls = (input.httpHealthUrls ?? []).map(assertSafeHttpHealthUrl)
  const tlsTargets = (input.tlsTargets ?? []).map((t) => ({
    host: assertSafeHost(t.host),
    port: assertSafePort(t.port ?? 443),
  }))

  const metrics: ServerHealthSnapshot['metrics'] = {}
  const docker: ServerHealthSnapshot['docker'] = []
  const unitRows: ServerHealthSnapshot['units'] = []
  const http: HttpHealthProbeResult[] = []
  const tls: TlsCertProbeResult[] = []
  const checkLog: ServerHealthSnapshot['checks'] = []
  let uptime: string | undefined
  let downCount = 0
  let degradedCount = 0

  for (const check of checks) {
    if (check === 'uptime') {
      const r = await runSshReadOnly(conn, 'uptime', timeoutMs, hooks)
      const ok = r.exitCode === 0
      if (!ok) downCount += 1
      uptime = r.stdout.trim().split('\n')[0] || undefined
      const loadMatch = uptime?.match(/load averages?:\s*([^\n]+)$/i)
      if (loadMatch?.[1]) metrics.loadAvg = loadMatch[1].trim()
      checkLog.push({ check, ok, detail: uptime || r.stderr.slice(0, 200) })
    } else if (check === 'df_h') {
      const r = await runSshReadOnly(conn, 'df -h -P /', timeoutMs, hooks)
      const ok = r.exitCode === 0
      if (!ok) degradedCount += 1
      const dataLine = r.stdout.trim().split('\n').slice(1).find((l) => l.trim().length > 0) ?? ''
      const cols = dataLine.trim().split(/\s+/)
      const pct = cols[4] ? Number.parseInt(cols[4].replace('%', ''), 10) : Number.NaN
      if (Number.isFinite(pct)) {
        metrics.diskUsedPct = pct
        if (pct >= 85) degradedCount += 1
      }
      if (cols[3]) metrics.diskAvailable = cols[3]
      checkLog.push({ check, ok, detail: dataLine || r.stderr.slice(0, 200) })
    } else if (check === 'free_m') {
      const r = await runSshReadOnly(conn, 'free -m', timeoutMs, hooks)
      const ok = r.exitCode === 0
      if (!ok) degradedCount += 1
      const memLine = r.stdout.split('\n').find((l) => /^Mem:/i.test(l.trim())) ?? ''
      const cols = memLine.trim().split(/\s+/)
      const total = Number.parseInt(cols[1] ?? '', 10)
      const used = Number.parseInt(cols[2] ?? '', 10)
      if (Number.isFinite(total) && total > 0 && Number.isFinite(used)) {
        metrics.memoryTotalMb = total
        metrics.memoryUsedMb = used
        metrics.memoryUsedPct = Math.round((used / total) * 100)
        if (metrics.memoryUsedPct >= 90) degradedCount += 1
      }
      checkLog.push({ check, ok, detail: memLine || r.stderr.slice(0, 200) })
    } else if (check === 'docker_ps') {
      const r = await runSshReadOnly(conn, 'docker ps --format "{{.Names}}\\t{{.Status}}\\t{{.Image}}"', timeoutMs, hooks)
      const ok = r.exitCode === 0
      if (!ok) degradedCount += 1
      for (const line of r.stdout.split('\n').map((l) => l.trim()).filter(Boolean)) {
        const [name = '', status = '', image = ''] = line.split('\t')
        const healthy = /^Up\b/i.test(status) && !/\(unhealthy\)/i.test(status)
        if (!healthy) degradedCount += 1
        docker.push({ name, status, image, healthy })
      }
      checkLog.push({ check, ok, detail: ok ? `${docker.length} containers` : r.stderr.slice(0, 200) })
    } else if (check === 'systemctl_status') {
      for (const unit of units) {
        const r = await runSshReadOnly(
          conn,
          `systemctl show --property=ActiveState,SubState --value ${unit}`,
          timeoutMs,
          hooks,
        )
        const lines = r.stdout.trim().split('\n').map((l) => l.trim())
        const activeState = lines[0] || (r.exitCode === 0 ? 'unknown' : 'unreachable')
        const subState = lines[1] || ''
        const healthy = r.exitCode === 0 && activeState === 'active'
        if (!healthy) downCount += 1
        unitRows.push({ unit, activeState, subState, healthy })
        checkLog.push({ check: `systemctl:${unit}`, ok: healthy, detail: `${activeState}${subState ? ` (${subState})` : ''}` })
      }
    } else if (check === 'http_health') {
      for (const url of httpUrls) {
        const res = await probeHttpHealth(url, { timeoutMs: Math.min(timeoutMs, 10_000), fetchImpl: hooks?.fetchImpl })
        if (!res.ok) downCount += 1
        http.push(res)
        checkLog.push({ check: `http:${url}`, ok: res.ok, detail: res.ok ? `HTTP ${res.statusCode} (${res.latencyMs}ms)` : (res.error ?? `HTTP ${res.statusCode}`) })
      }
    } else if (check === 'nginx_test') {
      const r = await runSshReadOnly(conn, 'nginx -t', timeoutMs, hooks)
      const ok = r.exitCode === 0
      if (!ok) degradedCount += 1
      const detail = (r.stderr || r.stdout).trim().split('\n').slice(-2).join(' | ').slice(0, 200)
      checkLog.push({ check, ok, detail: detail || (ok ? 'syntax ok' : 'nginx -t failed') })
    } else if (check === 'tls_cert_expiry') {
      const targets = tlsTargets.length > 0 ? tlsTargets : [{ host, port: 443 }]
      for (const t of targets) {
        const res = await probeTlsCertExpiry(t.host, t.port, { timeoutMs: Math.min(timeoutMs, 10_000), tlsProbeFn: hooks?.tlsProbeFn })
        if (!res.ok) downCount += 1
        else if (res.daysRemaining !== null && res.daysRemaining <= 14) degradedCount += 1
        tls.push(res)
        checkLog.push({ check: `tls:${t.host}:${t.port}`, ok: res.ok, detail: res.ok ? `${res.daysRemaining}d remaining` : (res.error ?? 'expired') })
      }
    }
  }

  const status: ServerHealthSnapshot['status'] =
    downCount > 0 ? 'down' : degradedCount > 0 ? 'degraded' : 'healthy'
  const serverHealth: ServerHealthSnapshot = {
    host,
    status,
    checkedAt: (hooks?.now ?? (() => new Date()))().toISOString(),
    ...(uptime ? { uptime } : {}),
    metrics,
    docker,
    units: unitRows,
    http,
    tls,
    checks: checkLog,
  }

  let eventSeq: number | undefined
  if (input.postHealthEvent && input.projectId && client) {
    const posted = await client.postEvent(input.projectId, {
      payload: {
        kind: 'text',
        body: `### 服务器健康巡检快照（${host}）\n- 状态：\`${status}\`\n- 检查项：${checkLog.length} 项`,
        format: 'markdown',
        attachments: [],
        meta: { opsInspectSnapshot: serverHealth, serverHealth },
      },
    })
    eventSeq = posted.event.seq
  }

  return { ok: true, serverHealth, ...(eventSeq !== undefined ? { eventSeq } : {}) }
}

export interface OpsLogsInput extends SshConnectionConfig {
  source: 'docker' | 'journalctl' | 'file'
  container?: string
  serviceUnit?: string
  filePath?: string
  tailLines?: number
  maxBytes?: number
  filter?: string
  timeoutMs?: number
}

export async function runServerOpsLogs(input: OpsLogsInput, hooks?: OpsInspectHooks) {
  const host = assertSafeHost(input.host)
  const port = assertSafePort(input.port ?? 22)
  const user = assertSafeSshUser(input.user ?? 'deploy')
  const tailLines = Math.max(1, Math.min(Math.trunc(input.tailLines ?? 100), 500))
  const maxBytes = Math.max(1024, Math.min(Math.trunc(input.maxBytes ?? 32_768), 65_536))
  const timeoutMs = Math.max(1_000, Math.min(input.timeoutMs ?? 15_000, 45_000))
  const filter = input.filter?.trim().slice(0, 120) || undefined

  let target = ''
  let remoteCommand = ''
  if (input.source === 'docker') {
    if (!input.container?.trim()) throw new Error('container is required when source is "docker".')
    target = assertSafeContainerName(input.container)
    remoteCommand = `docker logs --tail ${tailLines} --timestamps ${target}`
  } else if (input.source === 'journalctl') {
    if (!input.serviceUnit?.trim()) throw new Error('serviceUnit is required when source is "journalctl".')
    target = assertSafeUnitName(input.serviceUnit)
    remoteCommand = `journalctl -u ${target} -n ${tailLines} --no-pager -o short-iso`
  } else {
    if (!input.filePath?.trim()) throw new Error('filePath is required when source is "file".')
    target = assertSafeVarLogPath(input.filePath)
    remoteCommand = `tail -n ${tailLines} -- ${target}`
  }

  const res = await runSshReadOnly({ host, port, user, identityFile: input.identityFile }, remoteCommand, timeoutMs, hooks)
  const combined = redactOpsSecrets(
    [res.stdout, res.stderr].filter((s) => s.trim().length > 0).join('\n'),
    input.identityFile ? [input.identityFile] : undefined,
  )
  let lines = combined ? combined.split('\n') : []
  if (filter) {
    const needle = filter.toLowerCase()
    lines = lines.filter((line) => line.toLowerCase().includes(needle))
  }
  const bounded = clampUtf8Bytes(lines.join('\n'), maxBytes)
  const finalLines = bounded.text ? bounded.text.split('\n') : []

  return {
    ok: res.exitCode === 0,
    exitCode: res.exitCode,
    host,
    source: input.source,
    target,
    tailLines,
    lineCount: finalLines.length,
    truncated: res.truncated || bounded.truncated,
    redacted: true as const,
    lines: finalLines,
    text: bounded.text,
    fetchedAt: (hooks?.now ?? (() => new Date()))().toISOString(),
  }
}
