import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { AuthService } from './auth.ts'
import { loadRuntimeConfig, type RuntimeConfig } from './config.ts'
import { bootstrapSchema, createDatabasePool } from './db.ts'
import { createContainerRuntimeServer, type ContainerRuntimeServer } from './http.ts'
import { SandboxStorage } from './storage.ts'
import { ContainerStore } from './store.ts'

export interface RunningContainerRuntime {
  config: RuntimeConfig
  store: ContainerStore
  server: ContainerRuntimeServer
  baseUrl: string
  close: () => Promise<void>
}

export async function startContainerRuntime(
  env: Record<string, string | undefined> = process.env,
): Promise<RunningContainerRuntime> {
  const config = loadRuntimeConfig(env)
  const pool = createDatabasePool(config.databaseUrl)
  const storage = new SandboxStorage(config.storageDir)

  await storage.ensureWritable()
  await bootstrapSchema(pool)

  const store = new ContainerStore({
    pool,
    storage,
    container: config.container,
  })
  await store.syncContainerConfig()

  const auth = new AuthService({
    authMode: config.authMode,
    bridgeToken: config.bridgeToken,
    adminToken: config.adminToken,
    sessionSecret: config.sessionSecret,
    cookieSecure: config.cookieSecure,
    oidc: config.oidc,
  })

  const server = createContainerRuntimeServer({ config, store, auth })
  const baseUrl = await server.start()

  return {
    config,
    store,
    server,
    baseUrl,
    close: async () => {
      await server.stop()
      await pool.end()
    },
  }
}

const isDirectMain =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))

if (isDirectMain) {
  startContainerRuntime()
    .then((runtime) => {
      process.stdout.write(
        `[container-runtime] listening on ${runtime.baseUrl} (recipe=${runtime.config.container.id}, auth=${runtime.config.authMode}, storage=${runtime.config.storageDir})\n`,
      )
      const shutdown = async (signal: string) => {
        process.stdout.write(`[container-runtime] received ${signal}, shutting down...\n`)
        try {
          await runtime.close()
        } finally {
          process.exit(0)
        }
      }
      process.once('SIGINT', () => void shutdown('SIGINT'))
      process.once('SIGTERM', () => void shutdown('SIGTERM'))
    })
    .catch((err) => {
      process.stderr.write(
        `[container-runtime] fatal startup error: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
      )
      process.exit(1)
    })
}
