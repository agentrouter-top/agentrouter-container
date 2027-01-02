#!/usr/bin/env node
// AgentRouter Business Container Bridge CLI:
//   - Default / `mcp`: MCP stdio server for interactive or tool-calling local AI Agents
//   - `watch`: 100% autonomous zero-idle-cost Dual-Lane fulfillment daemon (`agy`, `claude`, `codex`, `custom`)
import { appendFile, mkdir } from 'node:fs/promises'
import path from 'node:path'
import { HELP_TEXT } from './cli/help-text.ts'
import { parseCliArgs } from './cli/parse-args.ts'
import { isDirectCliEntrypoint, redactCliFatalError } from './cli/parse-shared.ts'
import { runBridgeMcpServer, runOperatorMcpServer } from './cli/run-mcp.ts'
import { executeWatchDrainCli } from './cli/watch-drain.ts'
import { runSandboxDocAssemble } from './doc-assembler.ts'
import { runSandboxDocCi } from './doc-ci.ts'
import { runSandboxDocDiagram } from './doc-diagram.ts'
import { executeOperatorCli } from './operator-cli.ts'
import {
  AgentSignalSidecar,
  executeSignalAck,
  executeSignalReply,
  resolveSignalWaitSource,
  waitForSignals,
} from './sidecar/index.ts'
import { DEFAULT_SSE_IDLE_TIMEOUT_MS, waitForSignalsSseWithWatchdog } from './signal-wait-sse.ts'
import { AgentWatchDaemon } from './watch.ts'

export {
  isDirectCliEntrypoint,
  redactCliFatalError,
  type BridgeCliConfig,
  type DocAssembleCliConfig,
  type DocCiCliConfig,
  type DocDiagramCliConfig,
  type ParsedCliArgs,
  type WatchDrainCliConfig,
  type WatchDrainCliResult,
} from './cli/parse-shared.ts'
export { parseCliArgs } from './cli/parse-args.ts'
export { executeWatchDrainCli } from './cli/watch-drain.ts'

export async function runBridgeCli(argv: string[] = process.argv.slice(2)): Promise<void> {
  const parsed = parseCliArgs(argv)
  if (parsed.mode === 'help') {
    process.stderr.write(HELP_TEXT)
    return
  }
  if (parsed.mode === 'version') {
    process.stderr.write('agentrouter-bridge 0.1.0\n')
    return
  }

  if (parsed.mode === 'doc-assemble') {
    const result = await runSandboxDocAssemble(parsed.config)
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    if (!result.ok) process.exitCode = 1
    return
  }

  if (parsed.mode === 'doc-ci') {
    const result = await runSandboxDocCi(parsed.config)
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    if (!result.ok) process.exitCode = 1
    return
  }

  if (parsed.mode === 'doc-diagram') {
    const result = await runSandboxDocDiagram(parsed.config)
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return
  }

  if (parsed.mode === 'watch-drain') {
    const result = await executeWatchDrainCli(parsed.config)
    process.stdout.write(`${JSON.stringify(result)}\n`)
    if (result.timedOut) process.exitCode = 1
    return
  }

  if (parsed.mode === 'sidecar') {
    const sidecar = new AgentSignalSidecar({ config: parsed.config })
    let shuttingDown = false
    const handleSignal = () => {
      if (shuttingDown) return
      shuttingDown = true
      void sidecar.stop().finally(() => process.exit(0))
    }
    process.once('SIGINT', handleSignal)
    process.once('SIGTERM', handleSignal)
    try {
      const summary = await sidecar.start()
      if (parsed.config.once && summary) process.stdout.write(`${JSON.stringify(summary)}\n`)
    } finally {
      process.off('SIGINT', handleSignal)
      process.off('SIGTERM', handleSignal)
    }
    return
  }

  if (parsed.mode === 'signal-wait') {
    const abortController = new AbortController()
    const handleSignal = () => abortController.abort()
    process.once('SIGINT', handleSignal)
    process.once('SIGTERM', handleSignal)
    try {
      const resolvedSource = await resolveSignalWaitSource(parsed.config)
      const envIdleMs = Number(process.env.AR_SIGNAL_SSE_IDLE_TIMEOUT_MS)
      const idleTimeoutMs =
        Number.isFinite(envIdleMs) && envIdleMs >= 20 ? Math.floor(envIdleMs) : DEFAULT_SSE_IDLE_TIMEOUT_MS
      const result =
        resolvedSource === 'sse'
          ? await waitForSignalsSseWithWatchdog(parsed.config, {
              signal: abortController.signal,
              idleTimeoutMs,
            })
          : await waitForSignals(parsed.config, { signal: abortController.signal })
      process.stdout.write(`${JSON.stringify(result)}\n`)
      if (result.interrupted) process.exitCode = 130
      else if (result.timedOut) process.exitCode = 124
      else if (!result.ok) process.exitCode = 1
    } finally {
      process.off('SIGINT', handleSignal)
      process.off('SIGTERM', handleSignal)
    }
    return
  }

  if (parsed.mode === 'signal-ack') {
    process.stdout.write(`${JSON.stringify(await executeSignalAck(parsed.config))}\n`)
    return
  }

  if (parsed.mode === 'signal-reply') {
    process.stdout.write(`${JSON.stringify(await executeSignalReply(parsed.config))}\n`)
    return
  }

  if (parsed.mode === 'op-mcp') {
    await runOperatorMcpServer(parsed.connection)
    return
  }

  if (
    parsed.mode === 'op-pulse' ||
    parsed.mode === 'op-fleet' ||
    parsed.mode === 'op-digest' ||
    parsed.mode === 'op-audit' ||
    parsed.mode === 'op-users' ||
    parsed.mode === 'op-projects' ||
    parsed.mode === 'op-grant' ||
    parsed.mode === 'op-override' ||
    parsed.mode === 'op-control'
  ) {
    const result = await executeOperatorCli(parsed)
    process.stdout.write(`${result.output}\n`)
    return
  }

  if (parsed.mode === 'watch') {
    const daemon = new AgentWatchDaemon({ config: parsed.config })
    let hardStopping = false
    const handleHardStop = () => {
      if (hardStopping) return
      hardStopping = true
      void daemon.stop().finally(() => process.exit(0))
    }
    const handleGracefulDrain = (reason: string) => {
      if (hardStopping) return
      if (daemon.isDraining()) {
        handleHardStop()
        return
      }
      void daemon.drain({ reason }).finally(() => process.exit(0))
    }
    const handleSigterm = () => handleGracefulDrain('sigterm')
    const handleSigusr2 = () => handleGracefulDrain('sigusr2')
    process.on('SIGINT', handleHardStop)
    process.on('SIGTERM', handleSigterm)
    if (process.platform !== 'win32') process.on('SIGUSR2', handleSigusr2)
    try {
      await daemon.start()
    } finally {
      process.off('SIGINT', handleHardStop)
      process.off('SIGTERM', handleSigterm)
      if (process.platform !== 'win32') process.off('SIGUSR2', handleSigusr2)
    }
    return
  }

  await runBridgeMcpServer(parsed.config)
}

// Execute only when run directly as the main entrypoint.
if (isDirectCliEntrypoint(process.argv[1], import.meta.url)) {
  runBridgeCli().catch(async (err) => {
    const cliArgs = process.argv.slice(2)
    const safe = redactCliFatalError(err, cliArgs, process.env)
    if (cliArgs[0] === 'watch') {
      const logFileEnv = process.env.AR_WATCH_LOG_FILE?.trim()
      const workDirEnv = process.env.AR_WORK_DIR?.trim()
      const logPath =
        logFileEnv || (workDirEnv ? path.join(path.resolve(workDirEnv), 'watch.log') : null)
      if (logPath) {
        try {
          await mkdir(path.dirname(logPath), { recursive: true })
          const line = `[${new Date().toISOString()}] [ERROR] watch_fatal pid=${process.pid} error=${JSON.stringify(safe.replace(/\s+/g, ' ').trim().slice(0, 500))}\n`
          await appendFile(logPath, line, 'utf8')
        } catch {
          // Best-effort fatal log append
        }
      }
    }
    process.stderr.write(`[agent-bridge] fatal: ${safe}\n`)
    process.exit(1)
  })
}
