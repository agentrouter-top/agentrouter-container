// Approval-gated, rollback-mandatory Customer-Server Ops execution (`container_ops_execute`).
// Strictly allowlisted systemd/docker/compose actions with pre/post health checks and sanitized audit receipts.
import type { PostAgentEventInput, PostEventResponse } from '@agentrouter-top/container-protocol'
import {
  verifyApprovalGateCard,
  type ApprovalEventsClient,
  type VerifyApprovalOptions,
} from './approval-guard.ts'
import { execFileBounded } from './exec-and-probes.ts'
import {
  assertSafeContainerName,
  assertSafeHost,
  assertSafeHttpHealthUrl,
  assertSafePort,
  assertSafeRollbackCommand,
  assertSafeSingleLineNote,
  assertSafeSshUser,
  assertSafeUnitName,
  redactOpsSecrets,
} from './safety-and-redaction.ts'
import {
  buildSshArgs,
  runServerOpsInspect,
  type OpsInspectCheck,
  type OpsInspectHooks,
  type SshConnectionConfig,
} from './server-ops-inspect.ts'

export const OPS_EXECUTE_ACTIONS = ['deploy', 'restart', 'rollback'] as const
export type OpsExecuteAction = (typeof OPS_EXECUTE_ACTIONS)[number]

export const OPS_TARGET_KINDS = ['systemd', 'docker', 'compose', 'nginx', 'caddy'] as const
export type OpsTargetKind = (typeof OPS_TARGET_KINDS)[number]

export interface OpsExecuteClient extends ApprovalEventsClient {
  postEvent: (projectId: string, input: PostAgentEventInput) => Promise<PostEventResponse>
}

export interface OpsExecuteInput extends SshConnectionConfig {
  projectId: string
  approvalCardId: string
  action: OpsExecuteAction
  targetKind: OpsTargetKind
  target: string
  rollbackCommand: string
  rollbackNote: string
  httpHealthUrl?: string
  timeoutMs?: number
  idempotencyKey?: string
}

export interface OpsExecuteHooks extends OpsInspectHooks {
  approvalOptions?: VerifyApprovalOptions
}

function buildAllowlistedActionCommand(
  action: OpsExecuteAction,
  targetKind: OpsTargetKind,
  rawTarget: string,
): { target: string; remoteCommand: string } {
  if (targetKind === 'systemd') {
    const unit = assertSafeUnitName(rawTarget)
    const verb = action === 'deploy' ? 'reload-or-restart' : 'restart'
    return { target: unit, remoteCommand: `systemctl ${verb} ${unit}` }
  }
  if (targetKind === 'docker') {
    const container = assertSafeContainerName(rawTarget)
    return { target: container, remoteCommand: `docker restart ${container}` }
  }
  if (targetKind === 'nginx') {
    const site = assertSafeUnitName(rawTarget)
    const remoteCommand =
      action === 'restart'
        ? 'nginx -t && systemctl restart nginx'
        : 'nginx -t && systemctl reload nginx'
    return { target: site, remoteCommand }
  }
  if (targetKind === 'caddy') {
    const site = assertSafeUnitName(rawTarget)
    const remoteCommand = action === 'restart' ? 'systemctl restart caddy' : 'systemctl reload caddy'
    return { target: site, remoteCommand }
  }
  const composeProject = assertSafeContainerName(rawTarget)
  const remoteCommand =
    action === 'deploy'
      ? `docker compose -p ${composeProject} up -d --remove-orphans`
      : action === 'restart'
        ? `docker compose -p ${composeProject} restart`
        : `docker compose -p ${composeProject} up -d --no-build`
  return { target: composeProject, remoteCommand }
}

async function runHealthProbe(
  conn: SshConnectionConfig,
  targetKind: OpsTargetKind,
  target: string,
  httpHealthUrl: string | undefined,
  timeoutMs: number,
  hooks?: OpsExecuteHooks,
) {
  const checks: OpsInspectCheck[] = []
  const serviceUnits: string[] = []
  const httpHealthUrls: string[] = []
  if (targetKind === 'systemd') {
    checks.push('systemctl_status')
    serviceUnits.push(target)
  } else if (targetKind === 'nginx') {
    checks.push('nginx_test', 'systemctl_status')
    serviceUnits.push('nginx.service')
  } else if (targetKind === 'caddy') {
    checks.push('systemctl_status')
    serviceUnits.push('caddy.service')
  } else {
    checks.push('docker_ps')
  }
  if (httpHealthUrl) {
    checks.push('http_health')
    httpHealthUrls.push(httpHealthUrl)
  }
  const res = await runServerOpsInspect(
    { ...conn, checks, serviceUnits, httpHealthUrls, timeoutMs: Math.min(timeoutMs, 15_000) },
    undefined,
    hooks,
  )
  return res.serverHealth
}

export async function runServerOpsExecute(
  client: OpsExecuteClient,
  input: OpsExecuteInput,
  hooks?: OpsExecuteHooks,
) {
  const host = assertSafeHost(input.host)
  const port = assertSafePort(input.port ?? 22)
  const user = assertSafeSshUser(input.user ?? 'deploy')
  const { target, remoteCommand } = buildAllowlistedActionCommand(
    input.action,
    input.targetKind,
    input.target,
  )
  const rollbackCommand = assertSafeRollbackCommand(input.rollbackCommand)
  const rollbackNote = assertSafeSingleLineNote(input.rollbackNote, 'rollbackNote', 500)
  const httpHealthUrl = input.httpHealthUrl?.trim()
    ? assertSafeHttpHealthUrl(input.httpHealthUrl)
    : undefined

  // FAIL-CLOSED: verify approved `approval_gate` BEFORE any remote command executes.
  const approval = await verifyApprovalGateCard(
    client,
    input.projectId,
    input.approvalCardId,
    hooks?.approvalOptions,
  )

  const conn: SshConnectionConfig = { host, port, user, identityFile: input.identityFile }
  const timeoutMs = Math.max(2_000, Math.min(input.timeoutMs ?? 60_000, 180_000))
  const startedAt = Date.now()

  const preHealth = await runHealthProbe(conn, input.targetKind, target, httpHealthUrl, timeoutMs, hooks)
  const execRes = await execFileBounded('ssh', buildSshArgs(conn, remoteCommand), {
    timeoutMs,
    maxOutputBytes: 32 * 1024,
    extraSecrets: input.identityFile ? [input.identityFile] : undefined,
    execFileFn: hooks?.execFileFn,
  })
  const postHealth = await runHealthProbe(conn, input.targetKind, target, httpHealthUrl, timeoutMs, hooks)

  const actionOk = execRes.exitCode === 0
  const status = !actionOk
    ? ('failed' as const)
    : postHealth.status === 'down'
      ? ('degraded_after_action' as const)
      : ('succeeded' as const)
  const executedAt = (hooks?.now ?? (() => new Date()))().toISOString()
  const durationMs = Date.now() - startedAt
  const safeRollbackCmd = redactOpsSecrets(rollbackCommand)
  const safeRollbackNote = redactOpsSecrets(rollbackNote)
  const outputSnippet = redactOpsSecrets(
    [execRes.stdout, execRes.stderr].filter((s) => s.trim().length > 0).join('\n').slice(0, 600),
    input.identityFile ? [input.identityFile] : undefined,
  )

  const opsReceipt = {
    projectId: input.projectId,
    action: input.action,
    targetKind: input.targetKind,
    target,
    host,
    port,
    approvalCardId: approval.approvalCardId,
    approvedAt: approval.approvedAt,
    approvedBy: approval.approvedBy,
    rollbackCommand: safeRollbackCmd,
    rollbackNote: safeRollbackNote,
    preHealth: { status: preHealth.status, checkedAt: preHealth.checkedAt },
    postHealth: { status: postHealth.status, checkedAt: postHealth.checkedAt },
    status,
    exitCode: execRes.exitCode,
    executedAt,
    durationMs,
    summary: `已通过审批（${approval.approvalCardId}）在 ${host} 执行 ${input.action}（${input.targetKind}:${target}），结果：${status}（前置健康：${preHealth.status} -> 后置健康：${postHealth.status}）。`,
    outputSnippet,
  }

  const body = [
    '### 服务器受控变更执行回执',
    `- **主机与目标**: \`${host}:${port}\` / \`${input.targetKind}:${target}\`（动作：\`${input.action}\`）`,
    `- **审批单**: \`${opsReceipt.approvalCardId}\`（${opsReceipt.approvedBy}）`,
    `- **健康变化**: \`${preHealth.status}\` -> \`${postHealth.status}\`（执行结果：\`${status}\`）`,
    `- **回滚预案**: \`${safeRollbackCmd}\` — ${safeRollbackNote}`,
  ].join('\n')

  const posted = await client.postEvent(input.projectId, {
    ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    payload: {
      kind: 'text',
      body,
      format: 'markdown',
      attachments: [],
      meta: { opsReceipt },
    },
  })

  return {
    ok: actionOk && postHealth.status !== 'down',
    status,
    receipt: opsReceipt,
    preHealth,
    postHealth,
    eventSeq: posted.event.seq,
  }
}
