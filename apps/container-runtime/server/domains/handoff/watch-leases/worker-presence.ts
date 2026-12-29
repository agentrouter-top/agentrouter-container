import type { PoolClient } from 'pg'
import {
  WatchWorkerHeartbeatRequestSchema,
  type WatchWorkerHeartbeatResponse,
  type WatchWorkerStatus,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../../db.ts'
import type { StoreDomainContext } from '../../shared/types.ts'
import {
  mapWorkerHeartbeatResponse,
  mapWorkerStatusForBridgeExecutors,
  type WatchWorkerPresenceTxInput,
} from './types-and-mappers.ts'

export async function recordWorkerHeartbeat(
  ctx: StoreDomainContext,
  rawBody: unknown,
  fallbackAgentId?: string,
): Promise<WatchWorkerHeartbeatResponse> {
  const body = WatchWorkerHeartbeatRequestSchema.parse(rawBody)
  const nowMs = Date.now()
  const cooldownMs = body.cooldownUntil ? Date.parse(body.cooldownUntil) : NaN
  const inActiveCooldown = Number.isFinite(cooldownMs) && cooldownMs > nowMs

  let effectiveStatus: WatchWorkerStatus = body.status
  if (body.draining === true && effectiveStatus !== 'offline') {
    effectiveStatus = 'draining'
  } else if (inActiveCooldown && effectiveStatus === 'online') {
    effectiveStatus = 'cooldown'
  }
  const draining = effectiveStatus === 'draining'
  const effectiveHeadroom =
    effectiveStatus === 'cooldown' || inActiveCooldown
      ? 0
      : Math.max(0, Math.min(100, Math.trunc(body.quotaHeadroomPct)))
  const activeRuns = Math.max(0, Math.trunc(body.activeRuns ?? body.activeProjects ?? 0))
  const maxConcurrent = Math.max(1, Math.trunc(body.maxConcurrent ?? body.maxConcurrency ?? 3))
  const agentId = body.agentId?.trim() || fallbackAgentId?.trim() || body.workerId
  const mergedCapabilities: Record<string, unknown> = {
    ...body.capabilities,
    ...(body.runner ? { runner: body.runner } : {}),
    ...(body.bridgeVersion ? { bridgeVersion: body.bridgeVersion } : {}),
    ...(body.pid ? { pid: body.pid } : {}),
  }
  const mergedMetadata: Record<string, unknown> = {
    ...body.metadata,
    ...mergedCapabilities,
  }

  return withTransaction(ctx.pool, async (client) => {
    const { rows } = await client.query(
      `INSERT INTO watch_workers (
         worker_id, agent_id, host_os, auth_mode, account_fingerprint,
         status, draining, active_projects, active_runs, max_concurrency, max_concurrent,
         quota_headroom_pct, quota_5h_used_pct, quota_source, quota_reset_at, cooldown_until,
         capabilities, metadata_json, last_heartbeat_at, updated_at
       ) VALUES (
         $1, $2, COALESCE($3, 'unknown'), COALESCE($4, 'keyring'), $5,
         $6, $7, $8, $8, $9, $9,
         $10, $11, $12, $13, $14,
         $15::jsonb, $16::jsonb, NOW(), NOW()
       )
       ON CONFLICT (worker_id) DO UPDATE SET
         agent_id = CASE WHEN EXCLUDED.agent_id <> '' THEN EXCLUDED.agent_id ELSE watch_workers.agent_id END,
         host_os = COALESCE($3, watch_workers.host_os),
         auth_mode = COALESCE($4, watch_workers.auth_mode),
         account_fingerprint = COALESCE(EXCLUDED.account_fingerprint, watch_workers.account_fingerprint),
         status = EXCLUDED.status,
         draining = EXCLUDED.draining,
         active_projects = EXCLUDED.active_projects,
         active_runs = EXCLUDED.active_runs,
         max_concurrency = EXCLUDED.max_concurrency,
         max_concurrent = EXCLUDED.max_concurrent,
         quota_headroom_pct = EXCLUDED.quota_headroom_pct,
         quota_5h_used_pct = COALESCE(EXCLUDED.quota_5h_used_pct, watch_workers.quota_5h_used_pct),
         quota_source = EXCLUDED.quota_source,
         quota_reset_at = COALESCE(EXCLUDED.quota_reset_at, watch_workers.quota_reset_at),
         cooldown_until = EXCLUDED.cooldown_until,
         capabilities = watch_workers.capabilities || EXCLUDED.capabilities,
         metadata_json = watch_workers.metadata_json || EXCLUDED.metadata_json,
         last_heartbeat_at = NOW(),
         updated_at = NOW()
       RETURNING *`,
      [
        body.workerId,
        agentId,
        body.hostOs ?? null,
        body.authMode ?? null,
        body.accountFingerprint ?? null,
        effectiveStatus,
        draining,
        activeRuns,
        maxConcurrent,
        effectiveHeadroom,
        body.quota5hUsedPct ?? null,
        effectiveStatus === 'cooldown' && body.quotaSource === 'unknown'
          ? 'rate_limit_429'
          : body.quotaSource,
        body.quotaResetAt ?? null,
        body.cooldownUntil ?? null,
        JSON.stringify(mergedCapabilities),
        JSON.stringify(mergedMetadata),
      ],
    )

    // Dual-write bridge_executors for 100% backward compatibility with operator-fleet & legacy affinity
    await client.query(
      `INSERT INTO bridge_executors (
         executor_id, last_seen_at, active_runs, max_concurrent, status,
         pid, runner, bridge_version, updated_at
       ) VALUES ($1, NOW(), $2, $3, $4, $5, $6, $7, NOW())
       ON CONFLICT (executor_id) DO UPDATE SET
         last_seen_at = NOW(),
         active_runs = EXCLUDED.active_runs,
         max_concurrent = EXCLUDED.max_concurrent,
         status = EXCLUDED.status,
         pid = COALESCE(EXCLUDED.pid, bridge_executors.pid),
         runner = COALESCE(EXCLUDED.runner, bridge_executors.runner),
         bridge_version = COALESCE(EXCLUDED.bridge_version, bridge_executors.bridge_version),
         updated_at = NOW()`,
      [
        body.workerId,
        activeRuns,
        maxConcurrent,
        mapWorkerStatusForBridgeExecutors(effectiveStatus),
        body.pid ?? null,
        body.runner ?? null,
        body.bridgeVersion ?? null,
      ],
    )

    // Per SPEC §2.3: when a worker transitions to draining, flag its in-flight project leases as draining
    if (draining) {
      await client.query(
        `UPDATE project_watch_leases
         SET status = 'draining', updated_at = NOW()
         WHERE holder_worker_id = $1 AND status = 'active'`,
        [body.workerId],
      )
    }

    return mapWorkerHeartbeatResponse(rows[0]!)
  })
}

/**
 * Ensure a worker row exists inside an active transaction while preserving previously reported
 * quota / cooldown / draining state unless explicitly provided in `input`.
 */
export async function upsertWorkerPresenceTx(
  client: PoolClient,
  input: WatchWorkerPresenceTxInput,
): Promise<void> {
  const workerId = input.workerId.trim().slice(0, 128)
  if (!workerId) return

  const cooldownMs = input.cooldownUntil ? Date.parse(input.cooldownUntil) : NaN
  const inExplicitCooldown = Number.isFinite(cooldownMs) && cooldownMs > Date.now()
  let explicitStatus: WatchWorkerStatus | null = input.status ?? null
  if (input.draining === true) {
    explicitStatus = 'draining'
  } else if (inExplicitCooldown) {
    explicitStatus = 'cooldown'
  }
  const explicitDraining: boolean | null =
    input.draining !== undefined
      ? input.draining
      : explicitStatus !== null
        ? explicitStatus === 'draining'
        : null
  const explicitHeadroom: number | null = inExplicitCooldown
    ? 0
    : input.quotaHeadroomPct !== undefined
      ? Math.max(0, Math.min(100, Math.trunc(input.quotaHeadroomPct)))
      : null

  const activeRuns =
    input.activeRuns !== undefined ? Math.max(0, Math.trunc(input.activeRuns)) : null
  const maxConcurrent =
    input.maxConcurrent !== undefined ? Math.max(1, Math.trunc(input.maxConcurrent)) : null
  const agentId = input.agentId?.trim() || workerId
  const hasCooldownArg = input.cooldownUntil !== undefined
  const capabilitiesJson = input.capabilities ? JSON.stringify(input.capabilities) : null
  const metadataJson = input.metadata ? JSON.stringify(input.metadata) : null

  await client.query(
    `INSERT INTO watch_workers (
       worker_id, agent_id, host_os, auth_mode, account_fingerprint,
       status, draining, active_projects, active_runs, max_concurrency, max_concurrent,
       quota_headroom_pct, quota_5h_used_pct, quota_source, quota_reset_at, cooldown_until,
       capabilities, metadata_json, last_heartbeat_at, updated_at
     ) VALUES (
       $1, $2, COALESCE($3, 'unknown'), COALESCE($4, 'keyring'), $5,
       COALESCE($6, 'online'), COALESCE($7, FALSE), COALESCE($8, 0), COALESCE($8, 0), COALESCE($9, 3), COALESCE($9, 3),
       COALESCE($10, 100), $11, COALESCE($12, 'unknown'), $13, $14,
       COALESCE($15::jsonb, '{}'::jsonb), COALESCE($16::jsonb, '{}'::jsonb), NOW(), NOW()
     )
     ON CONFLICT (worker_id) DO UPDATE SET
       agent_id = CASE WHEN $2 <> '' THEN $2 ELSE watch_workers.agent_id END,
       host_os = COALESCE($3, watch_workers.host_os),
       auth_mode = COALESCE($4, watch_workers.auth_mode),
       account_fingerprint = COALESCE($5, watch_workers.account_fingerprint),
       status = COALESCE(
         $6,
         CASE
           WHEN watch_workers.status = 'offline' THEN 'online'
           WHEN watch_workers.status = 'cooldown' AND (watch_workers.cooldown_until IS NULL OR watch_workers.cooldown_until <= NOW()) THEN 'online'
           ELSE watch_workers.status
         END
       ),
       draining = COALESCE($7, watch_workers.draining),
       active_projects = COALESCE($8, watch_workers.active_projects),
       active_runs = COALESCE($8, watch_workers.active_runs),
       max_concurrency = COALESCE($9, watch_workers.max_concurrency),
       max_concurrent = COALESCE($9, watch_workers.max_concurrent),
       quota_headroom_pct = COALESCE($10, watch_workers.quota_headroom_pct),
       quota_5h_used_pct = COALESCE($11, watch_workers.quota_5h_used_pct),
       quota_source = COALESCE($12, watch_workers.quota_source),
       quota_reset_at = COALESCE($13, watch_workers.quota_reset_at),
       cooldown_until = CASE WHEN $17::boolean THEN $14 ELSE watch_workers.cooldown_until END,
       capabilities = CASE WHEN $15::jsonb IS NOT NULL THEN watch_workers.capabilities || $15::jsonb ELSE watch_workers.capabilities END,
       metadata_json = CASE WHEN $16::jsonb IS NOT NULL THEN watch_workers.metadata_json || $16::jsonb ELSE watch_workers.metadata_json END,
       last_heartbeat_at = NOW(),
       updated_at = NOW()`,
    [
      workerId,
      agentId,
      input.hostOs ?? null,
      input.authMode ?? null,
      input.accountFingerprint ?? null,
      explicitStatus,
      explicitDraining,
      activeRuns,
      maxConcurrent,
      explicitHeadroom,
      input.quota5hUsedPct ?? null,
      input.quotaSource ?? null,
      input.quotaResetAt ?? null,
      input.cooldownUntil ?? null,
      capabilitiesJson,
      metadataJson,
      hasCooldownArg,
    ],
  )
}
