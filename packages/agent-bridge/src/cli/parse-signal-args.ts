// CLI argument parsers for `sidecar`, `signal-wait`, `signal-ack`, and `signal-reply`.
import {
  DEFAULT_SIDECAR_AGENTAPI_MODEL,
  DEFAULT_WAIT_COALESCE_MS,
  MAX_A2A_AUTO_HOPS,
  isPlatformMessageAudience,
  isPlatformNotifyCustomerPolicy,
  isPlatformSignalSeverity,
  isSidecarSinkKind,
  isSignalWaitSource,
  resolveSignalSpoolDir,
  type PlatformSignalSeverity,
  type SidecarSinkKind,
  type SignalWaitSource,
} from '../sidecar/index.ts'
import {
  parseBoolEnv,
  parseIntArg,
  parseTopicsCsv,
  type ParsedCliArgs,
} from './parse-shared.ts'

export interface SignalFlagState {
  spoolDirRaw?: string
  signalTopicsRaw?: string
  minSeverityRaw?: string
  sidecarSinkRaw: string
  targetConversationId?: string
  agentapiBin?: string
  agentapiModel: string
  signalAgyBin?: string
  dangerouslySkipPermissions: boolean
  autoAck: boolean
  waitSourceRaw: string
  consumerId: string
  afterSeq?: number
  waitTimeoutMs: number
  coalesceMs: number
  includeLocalHooks: boolean
  ackSignalId?: string
  ackStatusRaw: string
  replyStatusRaw?: string
  ackActorId?: string
  ackNote?: string
  replyMessage?: string
  replyAudienceRaw: string
  replyNotifyCustomerRaw: string
  replyExpectAgentReply: boolean
  replyMaxAutoHops: number
  replyThreadStatusRaw?: string
  replyActorRoleRaw: string
  replyAuthorName?: string
  replyIdempotencyKey?: string
}

export function initSignalFlagState(env: Record<string, string | undefined>): SignalFlagState {
  return {
    spoolDirRaw: env.AR_SIGNAL_SPOOL_DIR || undefined,
    signalTopicsRaw: env.AR_SIGNAL_TOPICS || undefined,
    minSeverityRaw: env.AR_SIGNAL_MIN_SEVERITY || undefined,
    sidecarSinkRaw: env.AR_SIGNAL_SINK || 'spool',
    targetConversationId: env.AR_SIGNAL_TARGET_CONV_ID || undefined,
    agentapiBin: env.AR_SIGNAL_AGENTAPI_BIN || undefined,
    agentapiModel: env.AR_SIGNAL_AGENTAPI_MODEL || DEFAULT_SIDECAR_AGENTAPI_MODEL,
    signalAgyBin: env.AR_SIGNAL_AGY_BIN || undefined,
    dangerouslySkipPermissions: false,
    autoAck: parseBoolEnv(env.AR_SIGNAL_AUTO_ACK, false),
    waitSourceRaw: 'auto',
    consumerId: env.AR_SIGNAL_CONSUMER_ID?.trim() || 'default',
    waitTimeoutMs: 0,
    coalesceMs: DEFAULT_WAIT_COALESCE_MS,
    includeLocalHooks: false,
    ackStatusRaw: 'acked',
    replyAudienceRaw: 'agent_only',
    replyNotifyCustomerRaw: 'next_turn',
    replyExpectAgentReply: false,
    replyMaxAutoHops: MAX_A2A_AUTO_HOPS,
    replyActorRoleRaw: 'platform_agent',
  }
}

/** Consume one signal/sidecar CLI flag; returns updated index `>= i` if consumed, or `-1` if unmatched. */
export function tryConsumeSignalFlag(
  arg: string,
  argv: string[],
  i: number,
  s: SignalFlagState,
): number {
  if (arg === '--spool-dir' && argv[i + 1]) { s.spoolDirRaw = argv[++i]!; return i }
  if (arg === '--topics' && argv[i + 1]) { s.signalTopicsRaw = argv[++i]!; return i }
  if (arg === '--min-severity' && argv[i + 1]) { s.minSeverityRaw = argv[++i]!; return i }
  if (arg === '--sink' && argv[i + 1]) { s.sidecarSinkRaw = argv[++i]!; return i }
  if (arg === '--target-conv' && argv[i + 1]) { s.targetConversationId = argv[++i]!; return i }
  if (arg === '--agentapi-bin' && argv[i + 1]) { s.agentapiBin = argv[++i]!; return i }
  if (arg === '--agentapi-model' && argv[i + 1]) { s.agentapiModel = argv[++i]!; return i }
  if (arg === '--agy-bin' && argv[i + 1]) { s.signalAgyBin = argv[++i]!; return i }
  if (arg === '--dangerously-skip-permissions') { s.dangerouslySkipPermissions = true; return i }
  if (arg === '--auto-ack') { s.autoAck = true; return i }
  if (arg === '--source' && argv[i + 1]) { s.waitSourceRaw = argv[++i]!; return i }
  if (arg === '--consumer-id' && argv[i + 1]) { s.consumerId = argv[++i]!.trim() || 'default'; return i }
  if (arg === '--after-seq' && argv[i + 1]) {
    const parsedAfterSeq = parseIntArg(argv[++i], 0, '--after-seq')
    if (parsedAfterSeq < 0) throw new Error(`Invalid non-negative integer for --after-seq: ${parsedAfterSeq}`)
    s.afterSeq = parsedAfterSeq
    return i
  }
  if (arg === '--coalesce-ms' && argv[i + 1]) {
    s.coalesceMs = Math.max(0, parseIntArg(argv[++i], DEFAULT_WAIT_COALESCE_MS, '--coalesce-ms'))
    return i
  }
  if (arg === '--include-local-hooks') { s.includeLocalHooks = true; return i }
  if (arg === '--status' && i + 1 < argv.length) {
    const nextStatus = argv[++i]!
    s.ackStatusRaw = nextStatus
    s.replyStatusRaw = nextStatus
    return i
  }
  if (arg === '--actor-id' && i + 1 < argv.length) { s.ackActorId = argv[++i]!.trim() || undefined; return i }
  if (arg === '--note' && i + 1 < argv.length) { s.ackNote = argv[++i]!; return i }
  if ((arg === '--message' || arg === '-m') && i + 1 < argv.length) { s.replyMessage = argv[++i]!; return i }
  if (arg === '--audience' && i + 1 < argv.length) { s.replyAudienceRaw = argv[++i]!; return i }
  if (arg === '--notify-customer' && i + 1 < argv.length) { s.replyNotifyCustomerRaw = argv[++i]!; return i }
  if (arg === '--expect-reply') { s.replyExpectAgentReply = true; return i }
  if (arg === '--max-auto-hops' && i + 1 < argv.length) {
    s.replyMaxAutoHops = parseIntArg(argv[++i], MAX_A2A_AUTO_HOPS, '--max-auto-hops')
    return i
  }
  if (arg === '--thread-status' && i + 1 < argv.length) { s.replyThreadStatusRaw = argv[++i]!; return i }
  if (arg === '--actor-role' && i + 1 < argv.length) { s.replyActorRoleRaw = argv[++i]!; return i }
  if (arg === '--author-name' && i + 1 < argv.length) { s.replyAuthorName = argv[++i]!; return i }
  if (arg === '--idempotency-key' && i + 1 < argv.length) { s.replyIdempotencyKey = argv[++i]!; return i }
  if ((arg === '--signal-id' || arg === '--id') && i + 1 < argv.length) {
    s.ackSignalId = argv[++i]!.trim() || undefined
    return i
  }
  return -1
}

export function finalizeSignalSubcommandArgs(
  subcommand: 'signal-wait' | 'sidecar' | 'signal-ack' | 'signal-reply',
  s: SignalFlagState,
  shared: {
    url: string
    token: string
    agentId: string
    explicitWorkDir?: string
    agyBin?: string
    once: boolean
    logFile?: string
    env: Record<string, string | undefined>
  },
): ParsedCliArgs {
  const { url, token, agentId, explicitWorkDir, agyBin, once, logFile, env } = shared

  if (subcommand === 'signal-wait') {
    if (!isSignalWaitSource(s.waitSourceRaw)) {
      throw new Error(`Unsupported --source "${s.waitSourceRaw}". Expected one of: auto, spool, sse.`)
    }
    let minSeverity: PlatformSignalSeverity | undefined
    if (s.minSeverityRaw) {
      const normalized = s.minSeverityRaw.trim().toLowerCase()
      if (!isPlatformSignalSeverity(normalized)) {
        throw new Error(`Unsupported --min-severity "${s.minSeverityRaw}". Expected one of: critical, high, medium, low, info.`)
      }
      minSeverity = normalized
    }
    const source: SignalWaitSource = s.waitSourceRaw
    if (source === 'sse' && (!url || !token)) {
      throw new Error('signal-wait --source sse requires AR_BRIDGE_URL (--url) and AR_BRIDGE_TOKEN (--token).')
    }
    return {
      mode: 'signal-wait',
      config: {
        source,
        spoolDir: resolveSignalSpoolDir({ spoolDir: s.spoolDirRaw, workDir: explicitWorkDir }, env),
        url: url || undefined,
        token: token || undefined,
        agentId,
        consumerId: s.consumerId,
        afterSeq: s.afterSeq,
        topics: parseTopicsCsv(s.signalTopicsRaw),
        minSeverity,
        timeoutMs: Math.max(0, s.waitTimeoutMs),
        coalesceMs: Math.max(0, s.coalesceMs),
        includeLocalHooks: s.includeLocalHooks,
      },
    }
  }

  if (subcommand === 'sidecar') {
    if (!url) throw new Error('Missing AR_BRIDGE_URL (or --url). Run with --help for usage.')
    if (!token) throw new Error('Missing AR_BRIDGE_TOKEN (or --token). Run with --help for usage.')
    const normalizedSink = s.sidecarSinkRaw.trim().toLowerCase()
    if (!isSidecarSinkKind(normalizedSink)) {
      throw new Error(`Unsupported --sink "${s.sidecarSinkRaw}". Expected one of: spool, agentapi, agy-print.`)
    }
    const sink: SidecarSinkKind = normalizedSink
    const severityStr = (s.minSeverityRaw ?? 'low').trim().toLowerCase()
    if (!isPlatformSignalSeverity(severityStr)) {
      throw new Error(`Unsupported --min-severity "${s.minSeverityRaw}". Expected one of: critical, high, medium, low, info.`)
    }
    return {
      mode: 'sidecar',
      config: {
        url,
        token,
        agentId,
        spoolDir: resolveSignalSpoolDir({ spoolDir: s.spoolDirRaw, workDir: explicitWorkDir }, env),
        topics: parseTopicsCsv(s.signalTopicsRaw),
        minSeverity: severityStr,
        sink,
        targetConversationId: s.targetConversationId?.trim() || undefined,
        agentapiBin: s.agentapiBin,
        agentapiModel: s.agentapiModel.trim() || DEFAULT_SIDECAR_AGENTAPI_MODEL,
        agyBin: s.signalAgyBin ?? agyBin,
        dangerouslySkipPermissions: s.dangerouslySkipPermissions,
        autoAck: s.autoAck,
        once,
        logFile,
      },
    }
  }

  if (subcommand === 'signal-ack') {
    if (!s.ackSignalId) {
      throw new Error('Missing signalId. Usage: agentrouter-bridge signal-ack <signalId> [--status acked|resolved] [--note <text>]')
    }
    if (!url) throw new Error('Missing AR_BRIDGE_URL (or --url). Run with --help for usage.')
    if (!token) throw new Error('Missing AR_BRIDGE_TOKEN (or --token). Run with --help for usage.')
    const status = s.ackStatusRaw.trim().toLowerCase()
    if (status !== 'acked' && status !== 'resolved') {
      throw new Error(`Unsupported --status "${s.ackStatusRaw}". Expected acked or resolved.`)
    }
    return {
      mode: 'signal-ack',
      config: { url, token, agentId, signalId: s.ackSignalId, status, actorId: s.ackActorId, note: s.ackNote },
    }
  }

  if (!s.ackSignalId) {
    throw new Error(
      'Missing signalId. Usage: agentrouter-bridge signal-reply <signalId> --message "<text>" [--audience agent_only|user_visible|all] [--notify-customer when_idle|next_turn|internal_only]',
    )
  }
  if (!url) throw new Error('Missing AR_BRIDGE_URL (or --url). Run with --help for usage.')
  if (!token) throw new Error('Missing AR_BRIDGE_TOKEN (or --token). Run with --help for usage.')
  const trimmedMessage = (s.replyMessage ?? '').trim()
  if (!trimmedMessage) throw new Error('Missing or empty --message (-m). Reply text (1..4000 chars) is required.')
  if (trimmedMessage.length > 4000) throw new Error('--message exceeds maximum length of 4000 characters.')
  const audience = s.replyAudienceRaw.trim().toLowerCase()
  if (!isPlatformMessageAudience(audience)) {
    throw new Error(`Unsupported --audience "${s.replyAudienceRaw}". Expected one of: agent_only, user_visible, all.`)
  }
  const notifyCustomer = s.replyNotifyCustomerRaw.trim().toLowerCase()
  if (!isPlatformNotifyCustomerPolicy(notifyCustomer)) {
    throw new Error(`Unsupported --notify-customer "${s.replyNotifyCustomerRaw}". Expected one of: when_idle, next_turn, internal_only.`)
  }
  if (s.replyMaxAutoHops < 1 || s.replyMaxAutoHops > MAX_A2A_AUTO_HOPS) {
    throw new Error(`Invalid --max-auto-hops "${s.replyMaxAutoHops}". Expected an integer between 1 and ${MAX_A2A_AUTO_HOPS}.`)
  }
  let status: 'acked' | 'resolved' | undefined
  if (s.replyStatusRaw !== undefined) {
    const normalizedStatus = s.replyStatusRaw.trim().toLowerCase()
    if (normalizedStatus !== 'acked' && normalizedStatus !== 'resolved') {
      throw new Error(`Unsupported --status "${s.replyStatusRaw}". Expected acked or resolved.`)
    }
    status = normalizedStatus
  }
  let threadStatus: 'open' | 'awaiting_user' | 'awaiting_platform' | 'resolved' | undefined
  if (s.replyThreadStatusRaw !== undefined) {
    const normalizedTs = s.replyThreadStatusRaw.trim().toLowerCase()
    if (
      normalizedTs !== 'open' &&
      normalizedTs !== 'awaiting_user' &&
      normalizedTs !== 'awaiting_platform' &&
      normalizedTs !== 'resolved'
    ) {
      throw new Error(`Unsupported --thread-status "${s.replyThreadStatusRaw}". Expected one of: open, awaiting_user, awaiting_platform, resolved.`)
    }
    threadStatus = normalizedTs
  }
  const actorRole = s.replyActorRoleRaw.trim().toLowerCase()
  if (actorRole !== 'platform_agent' && actorRole !== 'operator') {
    throw new Error(`Unsupported --actor-role "${s.replyActorRoleRaw}". Expected platform_agent or operator.`)
  }
  const normalizedAuthorName = s.replyAuthorName?.trim() || undefined
  const normalizedIdempotencyKey = s.replyIdempotencyKey?.trim() || undefined
  if (normalizedIdempotencyKey && normalizedIdempotencyKey.length > 128) {
    throw new Error('--idempotency-key exceeds maximum length of 128 characters.')
  }
  return {
    mode: 'signal-reply',
    config: {
      url,
      token,
      agentId,
      signalId: s.ackSignalId,
      message: trimmedMessage,
      audience,
      notifyCustomer,
      expectAgentReply: s.replyExpectAgentReply,
      maxAutoHops: s.replyMaxAutoHops,
      ...(status ? { status } : {}),
      ...(threadStatus ? { threadStatus } : {}),
      actorRole,
      actorId: s.ackActorId,
      ...(normalizedAuthorName ? { authorName: normalizedAuthorName } : {}),
      ...(normalizedIdempotencyKey ? { idempotencyKey: normalizedIdempotencyKey } : {}),
    },
  }
}
