import path from 'node:path'
import { resolveCliStreamProfile } from '@agentrouter-top/container-protocol'
import { canPassAgyEffortFlag } from './entitlements-effort.ts'
import { resolveWatchWorkerId } from './handoff.ts'
import {
  normalizeDispatchModelTier,
  resolveWatchLaneEffort,
  resolveWatchLaneModel,
} from './model-tier-routing.ts'
import {
  MAX_INLINE_PROMPT_CHARS,
  STUDIO_DISPATCH_FILENAME,
  STUDIO_NOTES_FILENAME,
  STUDIO_STATUS_FILENAME,
  type RunnerTurnRequest,
  type WatchConfig,
} from './types.ts'
import {
  assertSafeWin32ModelArg,
  assertSafeWin32PathArg,
  isSafeWin32PathArg,
  assertSafeWin32ShellToken,
  buildSafeWin32AgyPointerPrompt,
  resolveWindowsNodeShim,
  sanitizePromptTitle,
  shouldUseShellForBinary,
  type BuildRunnerCommandOptions,
  type SafeBuiltRunnerCommand,
} from './win32-command-safety.ts'

export {
  DEFAULT_FAST_WORKER_AGY_EFFORT,
  DEFAULT_FAST_WORKER_AGY_MODEL,
  isForbiddenFastTierModel,
  isLegacyFrontdeskProfileModel,
  normalizeDispatchModelTier,
  resolveFastWorkerEffort,
  resolveFastWorkerModel,
  resolveWatchLaneEffort,
  resolveWatchLaneModel,
} from './model-tier-routing.ts'

export {
  extractStepActivitiesFromStreamJsonFrame,
  parseNonNegInt,
  parseStreamToolArgs,
  parseUsageObject,
  type StreamJsonStepActivity,
} from './stream-json-activity.ts'

export {
  parseRunnerJsonOutput,
  StreamJsonTurnAccumulator,
  type FinalizedStreamJsonTurn,
  type StreamJsonTurnAccumulatorOptions,
} from './stream-json-accumulator.ts'

export {
  parseWindowsNodeShimContent,
  resolveWindowsNodeShim,
  sanitizePromptTitle,
  shouldUseShellForBinary,
  type BuildRunnerCommandOptions,
  type ResolvedWindowsNodeShim,
  type ResolveWindowsShimOptions,
  type SafeBuiltRunnerCommand,
} from './win32-command-safety.ts'

export function buildInlinePromptArg(
  req: RunnerTurnRequest,
  maxChars = MAX_INLINE_PROMPT_CHARS,
): string {
  if (req.promptText.length <= maxChars) {
    return req.promptText
  }
  const laneLabel =
    req.lane === 'frontdesk'
      ? 'fast Frontdesk Coordinator'
      : req.lane === 'worker'
        ? 'Background Studio Worker'
        : 'autonomous Business Container'
  const safeTitle = sanitizePromptTitle(req.project.title)
  return [
    `Process ${laneLabel} turn (${req.reason}) for project ${req.project.id} ("${safeTitle}").`,
    `Read the complete turn instructions and context from: ${req.promptFile}`,
    `Project sandbox directory: ${req.sandboxDir}`,
    'Use the connected Business Container MCP tools to execute this turn, then exit immediately without calling container_wait_reply.',
  ].join('\n')
}

export function resolveLaneModel(config: WatchConfig, req: RunnerTurnRequest): string | undefined {
  return resolveWatchLaneModel(config, req, process.env)
}

export function resolveLaneEffort(config: WatchConfig, req: RunnerTurnRequest): string | undefined {
  return resolveWatchLaneEffort(config, req, process.env)
}

export function buildRunnerEnv(
  config: WatchConfig,
  req: RunnerTurnRequest,
  effectiveModel: string | undefined,
): NodeJS.ProcessEnv {
  // Security boundary: NEVER leak global daemon `config.token` into child runner / MCP env
  // whenever the server issued a project-scoped `req.leaseToken`.
  const effectiveBridgeToken = req.leaseToken?.trim() || config.token
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AR_BRIDGE_URL: config.url,
    AR_BRIDGE_TOKEN: effectiveBridgeToken,
    AR_AGENT_ID: config.agentId,
    AR_WORK_DIR: config.workDir,
    // Watch-authoritative MCP override keys immune to static AR_BRIDGE_* in global mcp_config.json
    AR_WATCH_BRIDGE_URL: config.url,
    AR_WATCH_BRIDGE_TOKEN: effectiveBridgeToken,
    AR_WATCH_AGENT_ID: config.agentId,
    AR_WATCH_WORK_DIR: config.workDir,
    AR_WATCH_MCP_FORCE_ENV: '1',
    AR_PROJECT_ID: req.project.id,
    AR_SANDBOX_DIR: req.sandboxDir,
    AR_PROMPT_FILE: req.promptFile,
    AR_SESSION_ID: req.conversationId ?? '',
    AR_TURN_REASON: req.reason,
    AR_WATCH_LANE: req.lane ?? 'single',
    AR_WATCH_WORKSPACE_MODE: req.workspaceMode ?? config.workspaceMode ?? 'cloud_mcp',
    AR_TURN_TEMP_DIR: req.turnTempDir ?? '',
    AR_WATCH_EFFECTIVE_MODEL: effectiveModel ?? '',
    AR_WATCH_STRICT_ISOLATION: (req.strictIsolation ?? config.strictIsolation) ? '1' : '0',
    AR_STUDIO_DISPATCH_TYPE: req.dispatch?.taskType ?? '',
    AR_STUDIO_MODEL_TIER: normalizeDispatchModelTier(req.dispatch?.modelTier) ?? '',
    AR_DISPATCH_ID: req.dispatch?.dispatchId ?? '',
    AR_WAVE_ID: req.dispatch?.waveId ?? '',
    AR_SPECIALIST_ROLE: req.dispatch?.specialistRole ?? '',
    AR_WORK_ITEM_ID: req.dispatch?.workItemId ?? '',
    AR_TARGET_SCOPE: req.dispatch?.targetScope ?? '',
    AR_ANNOTATION_IDS: req.dispatch?.annotationIds?.join(',') ?? '',
    AR_STUDIO_DISPATCH_FILE: path.join(req.sandboxDir, STUDIO_DISPATCH_FILENAME),
    AR_STUDIO_NOTES_FILE: path.join(req.sandboxDir, STUDIO_NOTES_FILENAME),
    AR_STUDIO_STATUS_FILE: path.join(req.sandboxDir, STUDIO_STATUS_FILENAME),
    AR_LAST_EVENT_SEQ: String(req.lastEventSeq),
    AR_CLI_STREAM_PROFILE_JSON: JSON.stringify(
      req.cliStreamProfile ?? resolveCliStreamProfile(null),
    ),
  }
  // Hard privilege scrub: NEVER inherit parent operator, admin, daemon, or sandboxd secrets into project children.
  delete env.AR_OPERATOR_TOKEN
  delete env.AR_ADMIN_TOKEN
  delete env.OPERATOR_TOKEN
  delete env.ADMIN_TOKEN
  delete env.BRIDGE_TOKEN
  delete env.AR_STORE_TELEMETRY_TOKEN
  delete env.AGENTROUTER_SANDBOXD_TOKEN_SECRET
  delete env.SANDBOXD_TOKEN_SECRET

  if (req.leaseTokenExpiresAt?.trim()) {
    env.AR_LEASE_TOKEN_EXPIRES_AT = req.leaseTokenExpiresAt.trim()
  } else {
    delete env.AR_LEASE_TOKEN_EXPIRES_AT
  }
  const resolvedWorkerId = req.workerId?.trim() || resolveWatchWorkerId(config)
  if (resolvedWorkerId) {
    env.AR_WATCH_WORKER_ID = resolvedWorkerId
    env.AGENTROUTER_WORKER_ID = resolvedWorkerId
  }
  if (req.leaseEpoch !== undefined && Number.isInteger(req.leaseEpoch) && req.leaseEpoch >= 0) {
    env.AR_LEASE_EPOCH = String(req.leaseEpoch)
  } else {
    delete env.AR_LEASE_EPOCH
  }

  const effectiveProfile = req.isolationProfileId ?? config.isolationProfileId
  if (effectiveProfile) {
    env.AR_WATCH_ISOLATION_PROFILE = effectiveProfile
  } else {
    delete env.AR_WATCH_ISOLATION_PROFILE
  }

  // Dual-Role Gentle Time-Awareness Guard role wiring (CONTRACT.md Section 3.4)
  if (req.lane === 'frontdesk') {
    env.AR_COORD_ROLE = 'frontdesk'
    env.AR_COORD_GUARD_ENABLED = '1'
    env.AR_FRONTDESK_SOLO_LIMIT_SEC = process.env.AR_FRONTDESK_SOLO_LIMIT_SEC || '60'
    env.AR_FRONTDESK_SOLO_COOLDOWN_SEC = process.env.AR_FRONTDESK_SOLO_COOLDOWN_SEC || '180'
    delete env.AR_SWARM_ROLE
  } else if (req.lane === 'worker') {
    env.AR_COORD_ROLE = 'worker'
    env.AR_SWARM_ROLE = 'worker'
  }
  return env
}

function resolveRunnerExecutable(
  rawCommand: string,
  opts?: BuildRunnerCommandOptions,
): { command: string; prefixArgs: string[]; useShell: boolean } {
  const platform = opts?.platform ?? process.platform
  if (!shouldUseShellForBinary(rawCommand, platform)) {
    return { command: rawCommand, prefixArgs: [], useShell: false }
  }
  const resolvedShim = resolveWindowsNodeShim(rawCommand, {
    ...opts?.shimOptions,
    platform,
  })
  if (resolvedShim) {
    return {
      command: resolvedShim.command,
      prefixArgs: resolvedShim.prefixArgs,
      useShell: false,
    }
  }
  if (!isSafeWin32PathArg(rawCommand)) {
    throw new Error(
      "Refusing to execute unsafe runner binary path via Windows shell (contains cmd.exe metacharacters).",
    )
  }
  return { command: rawCommand.trim(), prefixArgs: [], useShell: true }
}

/**
 * Construct the exact OS command, arguments, cwd, and environment for the configured local AI CLI runner.
 * On Windows `.cmd`/`.bat` shims, resolves npm shims directly to Node (`shell: false`) when possible;
 * otherwise keeps untrusted prompt/title bytes strictly off `cmd.exe` (piped via `stdinText` or `AR_PROMPT_FILE`)
 * and enforces strict allowlist validation on all remaining CLI flags.
 */
export function buildRunnerCommand(
  config: WatchConfig,
  req: RunnerTurnRequest,
  opts?: BuildRunnerCommandOptions,
): SafeBuiltRunnerCommand {
  const effectiveModel = resolveLaneModel(config, req)
  const effectiveEffort = resolveLaneEffort(config, req)
  const env = buildRunnerEnv(config, req, effectiveModel)
  const inlinePrompt = buildInlinePromptArg(req)

  if (config.runner === 'agy') {
    const exec = resolveRunnerExecutable(config.agyBin || 'agy', opts)
    const agyPrompt = exec.useShell ? buildSafeWin32AgyPointerPrompt(req) : inlinePrompt
    const args: string[] = [...exec.prefixArgs, '-p', agyPrompt]
    if (req.conversationId) {
      args.push(
        '--conversation',
        exec.useShell
          ? assertSafeWin32ShellToken(req.conversationId, 'conversation id')
          : req.conversationId,
      )
    }
    args.push('--mode', 'auto')
    if (config.agySkipPermissions) {
      args.push('--dangerously-skip-permissions')
    }
    args.push('--output-format', 'stream-json')
    if (effectiveModel) {
      args.push('--model', exec.useShell ? assertSafeWin32ModelArg(effectiveModel) : effectiveModel)
    }
    if (effectiveEffort && canPassAgyEffortFlag(effectiveModel)) {
      args.push(
        '--effort',
        exec.useShell ? assertSafeWin32ShellToken(effectiveEffort, 'effort') : effectiveEffort,
      )
    }
    args.push(
      '--add-dir',
      exec.useShell ? assertSafeWin32PathArg(req.sandboxDir, 'sandboxDir') : req.sandboxDir,
    )
    if (config.agyNoServer || req.lane === 'worker') {
      args.push('--no-server')
    }
    return { command: exec.command, args, shell: exec.useShell, cwd: req.sandboxDir, env }
  }

  if (config.runner === 'claude') {
    const exec = resolveRunnerExecutable(config.claudeBin || 'claude', opts)
    const args: string[] = exec.useShell
      ? [...exec.prefixArgs, '-p', '--output-format', 'json']
      : [...exec.prefixArgs, '-p', inlinePrompt, '--output-format', 'json']
    if (req.conversationId) {
      args.push(
        '--resume',
        exec.useShell
          ? assertSafeWin32ShellToken(req.conversationId, 'conversation id')
          : req.conversationId,
      )
    }
    if (effectiveModel) {
      args.push('--model', exec.useShell ? assertSafeWin32ModelArg(effectiveModel) : effectiveModel)
    }
    return {
      command: exec.command,
      args,
      shell: exec.useShell,
      cwd: req.sandboxDir,
      env,
      ...(exec.useShell ? { stdinText: inlinePrompt } : {}),
    }
  }

  if (config.runner === 'codex') {
    const exec = resolveRunnerExecutable(config.codexBin || 'codex', opts)
    const promptArg = exec.useShell ? '-' : inlinePrompt
    const args: string[] = req.conversationId
      ? [
          ...exec.prefixArgs,
          'exec',
          'resume',
          exec.useShell
            ? assertSafeWin32ShellToken(req.conversationId, 'conversation id')
            : req.conversationId,
          promptArg,
        ]
      : [...exec.prefixArgs, 'exec', promptArg]
    if (effectiveModel) {
      args.push('--model', exec.useShell ? assertSafeWin32ModelArg(effectiveModel) : effectiveModel)
    }
    return {
      command: exec.command,
      args,
      shell: exec.useShell,
      cwd: req.sandboxDir,
      env,
      ...(exec.useShell ? { stdinText: inlinePrompt } : {}),
    }
  }

  if (!config.customCmd || !config.customCmd.trim()) {
    throw new Error('Custom watch runner requires AR_WATCH_CUSTOM_CMD (or --custom-cmd).')
  }
  return {
    command: config.customCmd,
    args: [],
    shell: true,
    cwd: req.sandboxDir,
    env,
  }
}

/**
 * Construct the persistent warm `agy` stream-json Frontdesk command.
 * Keeps the `agy` language server & MCP tools warm across consecutive customer messages so
 * subsequent Frontdesk turns skip cold CLI server boot entirely (~38ms dispatch overhead).
 */
export function buildAgyWarmFrontdeskCommand(
  config: WatchConfig,
  req: RunnerTurnRequest,
  opts?: BuildRunnerCommandOptions,
): SafeBuiltRunnerCommand {
  const effectiveModel = resolveLaneModel(config, req)
  const effectiveEffort = resolveLaneEffort(config, req)
  const exec = resolveRunnerExecutable(config.agyBin || 'agy', opts)
  const args: string[] = [
    ...exec.prefixArgs,
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
  ]
  if (req.conversationId) {
    args.push(
      '--conversation',
      exec.useShell
        ? assertSafeWin32ShellToken(req.conversationId, 'conversation id')
        : req.conversationId,
    )
  }
  if (config.agySkipPermissions) {
    args.push('--dangerously-skip-permissions')
  }
  args.push('--disable-slash-commands')
  if (effectiveModel) {
    args.push('--model', exec.useShell ? assertSafeWin32ModelArg(effectiveModel) : effectiveModel)
  }
  if (effectiveEffort && canPassAgyEffortFlag(effectiveModel)) {
    args.push(
      '--effort',
      exec.useShell ? assertSafeWin32ShellToken(effectiveEffort, 'effort') : effectiveEffort,
    )
  }
  args.push(
    '--add-dir',
    exec.useShell ? assertSafeWin32PathArg(req.sandboxDir, 'sandboxDir') : req.sandboxDir,
  )
  if (config.agyNoServer) {
    args.push('--no-server')
  }

  return {
    command: exec.command,
    args,
    shell: exec.useShell,
    cwd: req.sandboxDir,
    env: buildRunnerEnv(config, req, effectiveModel),
  }
}
