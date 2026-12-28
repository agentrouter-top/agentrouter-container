#!/usr/bin/env node
// Standalone CLI daemon entrypoint for `sandboxd`.
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import {
  DEFAULT_REPLAY_CACHE_MAX_ENTRIES,
  DEFAULT_REPLAY_CACHE_MAX_TTL_MS,
  ReplayCache,
  isRequireAllowlistEnabled,
} from './auth.ts'
import { DockerSandboxExecutor, LocalProcessExecutor } from './executor.ts'
import { createSandboxServer } from './server.ts'
import type { ExecutorBackend } from './types.ts'

function parseIntEnv(name: string, fallback: number): number {
  const raw = process.env[name]
  if (!raw) return fallback
  const num = Number.parseInt(raw, 10)
  return Number.isFinite(num) && num > 0 ? num : fallback
}

export async function startSandboxDaemon(): Promise<void> {
  const host = process.env.SANDBOXD_HOST || '0.0.0.0'
  const port = parseIntEnv('SANDBOXD_PORT', 8090)
  const tokenSecret = process.env.SANDBOXD_TOKEN_SECRET
  const sandboxRoot = path.resolve(
    process.env.SANDBOXD_SANDBOX_ROOT || '/var/lib/ar-sandbox/workspaces',
  )
  const backendRaw = (process.env.SANDBOXD_BACKEND || 'docker').trim().toLowerCase()
  const backend: ExecutorBackend = backendRaw === 'local' ? 'local' : 'docker'

  const maxConcurrentExecs = parseIntEnv('SANDBOXD_MAX_CONCURRENT', 16)
  const defaultTimeoutMs = parseIntEnv('SANDBOXD_DEFAULT_TIMEOUT_SEC', 120) * 1000
  const maxTimeoutMs = parseIntEnv('SANDBOXD_MAX_TIMEOUT_SEC', 600) * 1000
  const autoCreateWorkspace = process.env.SANDBOXD_AUTO_CREATE_WORKSPACE === 'true'
  const requireAllowlist = isRequireAllowlistEnabled()
  const dockerRuntime = process.env.SANDBOXD_DOCKER_RUNTIME?.trim() || undefined
  const replayCacheMaxEntries = parseIntEnv(
    'SANDBOXD_REPLAY_CACHE_MAX_ENTRIES',
    DEFAULT_REPLAY_CACHE_MAX_ENTRIES,
  )
  const replayCacheMaxTtlMs =
    parseIntEnv(
      'SANDBOXD_REPLAY_CACHE_MAX_TTL_SEC',
      Math.floor(DEFAULT_REPLAY_CACHE_MAX_TTL_MS / 1000),
    ) * 1000
  const replayCache = new ReplayCache({
    maxEntries: replayCacheMaxEntries,
    maxTtlMs: replayCacheMaxTtlMs,
  })

  await mkdir(sandboxRoot, { recursive: true })

  const executor =
    backend === 'local'
      ? new LocalProcessExecutor()
      : new DockerSandboxExecutor({
          dockerBin: process.env.SANDBOXD_DOCKER_BIN || 'docker',
          image: process.env.SANDBOXD_DOCKER_IMAGE || 'agentrouter-sandbox-base:latest',
          runtime: dockerRuntime,
          memoryLimit: process.env.SANDBOXD_MEMORY_LIMIT || '2g',
          cpuLimit: process.env.SANDBOXD_CPU_LIMIT || '2',
          pidsLimit: parseIntEnv('SANDBOXD_PIDS_LIMIT', 128),
          tmpfsSize: process.env.SANDBOXD_TMPFS_SIZE || '512m',
          user: process.env.SANDBOXD_CONTAINER_USER || '10001:10001',
          egressNetworkName: process.env.SANDBOXD_EGRESS_NETWORK || undefined,
        })

  const handle = createSandboxServer({
    tokenSecret,
    sandboxRoot,
    executor,
    autoCreateWorkspace,
    maxConcurrentExecs,
    defaultTimeoutMs,
    maxTimeoutMs,
    replayCache,
    requireAllowlist,
  })

  const bound = await handle.listen(port, host)
  console.log(
    `[sandboxd] listening on ${bound.host}:${bound.port} (backend=${backend}, runtime=${dockerRuntime ?? 'default'}, requireAllowlist=${requireAllowlist}, root=${sandboxRoot}, maxConcurrent=${maxConcurrentExecs})`,
  )

  let shuttingDown = false
  const shutdown = async (signal: string) => {
    if (shuttingDown) return
    shuttingDown = true
    console.log(`[sandboxd] received ${signal}, draining active executions...`)
    try {
      await handle.close()
      process.exit(0)
    } catch (err) {
      console.error('[sandboxd] shutdown error:', err)
      process.exit(1)
    }
  }

  process.once('SIGINT', () => void shutdown('SIGINT'))
  process.once('SIGTERM', () => void shutdown('SIGTERM'))
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))

if (isDirectRun) {
  startSandboxDaemon().catch((err) => {
    console.error('[sandboxd] fatal startup error:', err instanceof Error ? err.message : err)
    process.exit(1)
  })
}
