// Top-level CLI argument dispatcher for `agentrouter-bridge`.
import os from 'node:os'
import path from 'node:path'
import {
  isOperatorCliSubcommand,
  isOperatorDigestSubcommand,
  parseOperatorCliArgs,
} from '../operator-cli.ts'
import { resolveToolProfile } from '../tool-profiles.ts'
import { DEFAULT_DRAIN_MAX_WAIT_MS } from '../watch.ts'
import { parseDocSubcommandArgs } from './parse-doc-args.ts'
import { parseIntArg, type ParsedCliArgs } from './parse-shared.ts'
import {
  finalizeSignalSubcommandArgs,
  initSignalFlagState,
  tryConsumeSignalFlag,
} from './parse-signal-args.ts'
import {
  finalizeWatchArgs,
  initWatchFlagState,
  tryConsumeWatchFlag,
} from './parse-watch-args.ts'

export function parseCliArgs(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
): ParsedCliArgs {
  if (
    argv[0] === 'operator' &&
    (isOperatorCliSubcommand(argv[1]) || isOperatorDigestSubcommand(argv[1]))
  ) {
    const rest = argv.slice(2)
    if (rest.includes('--help') || rest.includes('-h')) return { mode: 'help' }
    if (rest.includes('--version') || rest.includes('-v')) return { mode: 'version' }
    return parseOperatorCliArgs(argv[1] as Parameters<typeof parseOperatorCliArgs>[0], rest, env)
  }

  if (isOperatorCliSubcommand(argv[0]) || isOperatorDigestSubcommand(argv[0])) {
    const rest = argv.slice(1)
    if (rest.includes('--help') || rest.includes('-h')) return { mode: 'help' }
    if (rest.includes('--version') || rest.includes('-v')) return { mode: 'version' }
    return parseOperatorCliArgs(argv[0] as Parameters<typeof parseOperatorCliArgs>[0], rest, env)
  }

  if (argv[0] === 'doc-assemble' || argv[0] === 'doc-ci' || argv[0] === 'doc-diagram') {
    return parseDocSubcommandArgs(argv[0], argv.slice(1))
  }

  let subcommand: 'mcp' | 'watch' | 'sidecar' | 'signal-wait' | 'signal-ack' | 'signal-reply' =
    'mcp'
  let startIdx = 0
  if (
    argv[0] === 'watch' ||
    argv[0] === 'mcp' ||
    argv[0] === 'sidecar' ||
    argv[0] === 'signal-wait' ||
    argv[0] === 'signal-ack' ||
    argv[0] === 'signal-reply'
  ) {
    subcommand = argv[0]
    startIdx = 1
  }

  const isMcp = subcommand === 'mcp'
  let url = (isMcp ? env.AR_WATCH_BRIDGE_URL?.trim() : undefined) || env.AR_BRIDGE_URL || ''
  let token = (isMcp ? env.AR_WATCH_BRIDGE_TOKEN?.trim() : undefined) || env.AR_BRIDGE_TOKEN || ''
  let agentId =
    (isMcp ? env.AR_WATCH_AGENT_ID?.trim() : undefined) ||
    env.AR_AGENT_ID ||
    (subcommand === 'sidecar'
      ? `sidecar-${os.hostname()}`
      : subcommand === 'signal-wait'
        ? `wait-${os.hostname()}`
        : `local-${os.hostname()}`)
  const defaultWorkDir = (isMcp ? env.AR_WATCH_WORK_DIR?.trim() : undefined) || env.AR_WORK_DIR
  let workDir = defaultWorkDir
    ? path.resolve(defaultWorkDir)
    : path.resolve(process.cwd(), 'ar-work')
  let explicitWorkDir: string | undefined
  let toolProfileRaw = env.AR_TOOL_PROFILE || undefined

  const signalState = initSignalFlagState(env)
  const watchState = initWatchFlagState(env)

  for (let i = startIdx; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!arg) continue
    if (arg === '--help' || arg === '-h') return { mode: 'help' }
    if (arg === '--version' || arg === '-v') return { mode: 'version' }
    if (arg === '--timeout-ms' && argv[i + 1]) {
      const parsedTimeout = Math.max(
        0,
        parseIntArg(
          argv[++i],
          subcommand === 'signal-wait' ? 0 : DEFAULT_DRAIN_MAX_WAIT_MS,
          '--timeout-ms',
        ),
      )
      watchState.drainTimeoutMs = parsedTimeout
      signalState.waitTimeoutMs = parsedTimeout
      continue
    }
    if (arg === '--url' && argv[i + 1]) { url = argv[++i]!; continue }
    if (arg === '--token' && argv[i + 1]) { token = argv[++i]!; continue }
    if (arg === '--agent-id' && argv[i + 1]) { agentId = argv[++i]!; continue }
    if (arg === '--work-dir' && argv[i + 1]) {
      explicitWorkDir = argv[++i]!
      workDir = path.resolve(explicitWorkDir)
      continue
    }
    if (arg === '--tool-profile' && argv[i + 1]) { toolProfileRaw = argv[++i]!; continue }

    const sigIdx = tryConsumeSignalFlag(arg, argv, i, signalState)
    if (sigIdx >= 0) { i = sigIdx; continue }

    const watchIdx = tryConsumeWatchFlag(arg, argv, i, watchState)
    if (watchIdx >= 0) { i = watchIdx; continue }

    if (
      (subcommand === 'signal-ack' || subcommand === 'signal-reply') &&
      !arg.startsWith('-') &&
      !signalState.ackSignalId
    ) {
      signalState.ackSignalId = arg.trim()
    }
  }

  if (
    subcommand === 'signal-wait' ||
    subcommand === 'sidecar' ||
    subcommand === 'signal-ack' ||
    subcommand === 'signal-reply'
  ) {
    return finalizeSignalSubcommandArgs(subcommand, signalState, {
      url,
      token,
      agentId,
      explicitWorkDir,
      agyBin: watchState.agyBin,
      once: watchState.once,
      logFile: watchState.logFile,
      env,
    })
  }

  if (subcommand === 'watch' && watchState.drain) {
    return {
      mode: 'watch-drain',
      config: {
        workDir,
        pid: watchState.drainPid,
        reason: watchState.drainReason,
        wait: watchState.drainWait,
        timeoutMs: watchState.drainTimeoutMs,
        maxWaitMs: watchState.drainMaxWaitMs,
      },
    }
  }

  if (isMcp && env.AR_WATCH_MCP_FORCE_ENV === '1') {
    if (env.AR_WATCH_BRIDGE_URL?.trim()) url = env.AR_WATCH_BRIDGE_URL.trim()
    if (env.AR_WATCH_BRIDGE_TOKEN?.trim()) token = env.AR_WATCH_BRIDGE_TOKEN.trim()
    if (env.AR_WATCH_AGENT_ID?.trim()) agentId = env.AR_WATCH_AGENT_ID.trim()
    if (env.AR_WATCH_WORK_DIR?.trim()) workDir = path.resolve(env.AR_WATCH_WORK_DIR.trim())
  }

  if (!url) throw new Error('Missing AR_BRIDGE_URL (or --url). Run with --help for usage.')
  if (!token) throw new Error('Missing AR_BRIDGE_TOKEN (or --token). Run with --help for usage.')

  if (subcommand === 'watch') {
    return finalizeWatchArgs(watchState, { url, token, agentId, workDir })
  }

  const toolProfile = resolveToolProfile(toolProfileRaw, env)
  return {
    mode: 'run',
    config: { url, token, agentId, workDir, toolProfile },
  }
}
