// Autonomous Local Fulfillment Daemon (`agent-bridge watch`) for AgentRouter Business Containers (ABP v1).
// Strictly domain-agnostic: polls container projects & events at zero idle AI token cost,
// claims open projects, syncs sandboxes, persists per-project session/cursor state across restarts,
// and dispatches turns to any pluggable local AI CLI runner (`agy`, `claude`, `codex`, `custom`).
import { spawn, type ChildProcess } from 'node:child_process'
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { ContainerDefinition, Project, ProjectEvent } from '@agentrouter-top/container-protocol'
import { AgentBridgeClient, BridgeHttpError } from './client.ts'
import { HeartbeatManager } from './heartbeat.ts'
import { getProjectSandboxDir, syncProjectSandbox, type SyncSandboxResult } from './sandbox.ts'

export type WatchRunnerKind = 'agy' | 'claude' | 'codex' | 'custom'

export interface WatchConfig {
  url: string
  token: string
  agentId: string
  workDir: string
  runner: WatchRunnerKind
  model?: string
  effort?: string
  pollIntervalMs: number
  leaseTtlSeconds: number
  instructionsFile?: string
  customCmd?: string
  once: boolean
  logFile?: string
  maxConcurrentRuns: number
  runTimeoutMs: number
  agyBin?: string
  claudeBin?: string
  codexBin?: string
  agySkipPermissions: boolean
  agyNoServer: boolean
  smartStartupSeed: boolean
}

export interface ProjectWatchState {
  version: 1
  projectId: string
  runner: WatchRunnerKind
  conversationId: string | null
  lastHandledSeq: number
  initialized: boolean
  lastRunAt: string | null
  lastRunStatus: 'ok' | 'error' | null
  lastError: string | null
  turnCount: number
}

export interface RunnerTurnRequest {
  project: Project
  sandboxDir: string
  promptFile: string
  promptText: string
  conversationId: string | null
  reason: 'new_project' | 'customer_events'
  newCustomerEvents: ProjectEvent[]
  lastEventSeq: number
  signal: AbortSignal
}

export interface RunnerTurnResult {
  exitCode: number
  conversationId: string | null
  durationMs: number
  stdoutSummary?: string
  stderrSummary?: string
  timedOut?: boolean
  errorMessage?: string
}

export type WatchRunnerExecutor = (req: RunnerTurnRequest) => Promise<RunnerTurnResult>

export interface WatchPollSummary {
  projectsScanned: number
  triggered: string[]
  seededIdle: string[]
  skippedTerminal: string[]
  skippedOtherAgent: string[]
  skippedInFlight: string[]
  idle: string[]
}

export interface AgentWatchDaemonOptions {
  config: WatchConfig
  client?: AgentBridgeClient
  heartbeats?: HeartbeatManager
  runnerExecutor?: WatchRunnerExecutor
  logToStdout?: boolean
  baseRetryMs?: number
  onLog?: (line: string) => void
}

export interface BuiltRunnerCommand {
  command: string
  args: string[]
  shell: boolean
  cwd: string
  env: NodeJS.ProcessEnv
}

export interface ParsedRunnerJsonOutput {
  conversationId: string | null
  status?: string
  numTurns?: number
  durationSeconds?: number
}

const WATCH_STATE_FILENAME = '.ar-watch-state.json'
const WATCH_PROMPT_FILENAME = '.ar-watch-prompt.md'
const TERMINAL_PROJECT_STATUSES = new Set<string>(['completed', 'cancelled', 'purged'])
const MAX_INLINE_PROMPT_CHARS = 3500
const MAX_EVENT_PAGES = 50
const MAX_RETRY_BACKOFF_MS = 300_000

export function isWatchRunnerKind(value: string): value is WatchRunnerKind {
  return value === 'agy' || value === 'claude' || value === 'codex' || value === 'custom'
}

/**
 * Redact bridge credentials and bearer tokens from any operational log or error string.
 */
export function redactSecrets(text: string, secrets: readonly string[] = []): string {
  let out = text
  for (const secret of secrets) {
    if (!secret || secret.length < 4) continue
    out = out.split(secret).join('[REDACTED]')
    const encoded = encodeURIComponent(secret)
    if (encoded !== secret) {
      out = out.split(encoded).join('[REDACTED]')
    }
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
  out = out.replace(/\bar_brg_[A-Za-z0-9._-]+\b/g, '[REDACTED]')
  out = out.replace(/(AR_BRIDGE_TOKEN\s*[:=]\s*)([^\s"',;]+)/gi, '$1[REDACTED]')
  return out
}

/**
 * Parse JSON output from local AI CLIs (`agy --output-format json`, `claude --output-format json`, etc.)
 * to extract persistent conversation/session IDs.
 */
export function parseRunnerJsonOutput(stdout: string): ParsedRunnerJsonOutput {
  const trimmed = stdout.trim()
  if (!trimmed) {
    return { conversationId: null }
  }

  const candidates: string[] = [trimmed]
  const lines = trimmed.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]?.trim()
    if (line && line.startsWith('{') && line.endsWith('}')) {
      candidates.push(line)
    }
  }

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as Record<string, unknown>
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      const rawId =
        parsed.conversation_id ??
        parsed.conversationId ??
        parsed.session_id ??
        parsed.sessionId
      const conversationId =
        typeof rawId === 'string' && rawId.trim().length > 0 ? rawId.trim() : null
      const status = typeof parsed.status === 'string' ? parsed.status : undefined
      const numTurns = typeof parsed.num_turns === 'number' ? parsed.num_turns : undefined
      const durationSeconds =
        typeof parsed.duration_seconds === 'number' ? parsed.duration_seconds : undefined
      if (conversationId || status !== undefined || numTurns !== undefined) {
        return { conversationId, status, numTurns, durationSeconds }
      }
    } catch {
      // Try next candidate line
    }
  }

  return { conversationId: null }
}

function buildInlinePromptArg(req: RunnerTurnRequest): string {
  if (req.promptText.length <= MAX_INLINE_PROMPT_CHARS) {
    return req.promptText
  }
  return [
    `Process autonomous Business Container turn (${req.reason}) for project ${req.project.id} ("${req.project.title}").`,
    `Read the complete turn instructions and new customer event details from: ${req.promptFile}`,
    `Project sandbox directory: ${req.sandboxDir}`,
    'Use the connected Business Container MCP tools to respond and advance this project, then exit immediately without calling container_wait_reply.',
  ].join('\n')
}

function shouldUseShellForBinary(command: string): boolean {
  if (process.platform !== 'win32') return false
  return /\.(cmd|bat)$/i.test(command)
}

/**
 * Construct the exact OS command, arguments, cwd, and environment for the configured local AI CLI runner.
 */
export function buildRunnerCommand(
  config: WatchConfig,
  req: RunnerTurnRequest,
): BuiltRunnerCommand {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AR_BRIDGE_URL: config.url,
    AR_BRIDGE_TOKEN: config.token,
    AR_AGENT_ID: config.agentId,
    AR_WORK_DIR: config.workDir,
    AR_PROJECT_ID: req.project.id,
    AR_SANDBOX_DIR: req.sandboxDir,
    AR_PROMPT_FILE: req.promptFile,
    AR_SESSION_ID: req.conversationId ?? '',
    AR_TURN_REASON: req.reason,
    AR_LAST_EVENT_SEQ: String(req.lastEventSeq),
  }

  const inlinePrompt = buildInlinePromptArg(req)

  if (config.runner === 'agy') {
    const command = config.agyBin || 'agy'
    const args: string[] = ['-p', inlinePrompt]
    if (req.conversationId) {
      args.push('--conversation', req.conversationId)
    }
    args.push('--mode', 'auto')
    if (config.agySkipPermissions) {
      args.push('--dangerously-skip-permissions')
    }
    args.push('--output-format', 'json')
    if (config.model) {
      args.push('--model', config.model)
    }
    if (config.effort) {
      args.push('--effort', config.effort)
    }
    args.push('--add-dir', req.sandboxDir)
    if (config.agyNoServer) {
      args.push('--no-server')
    }
    return {
      command,
      args,
      shell: shouldUseShellForBinary(command),
      cwd: req.sandboxDir,
      env,
    }
  }

  if (config.runner === 'claude') {
    const command = config.claudeBin || 'claude'
    const args: string[] = ['-p', inlinePrompt, '--output-format', 'json']
    if (req.conversationId) {
      args.push('--resume', req.conversationId)
    }
    if (config.model) {
      args.push('--model', config.model)
    }
    return {
      command,
      args,
      shell: shouldUseShellForBinary(command),
      cwd: req.sandboxDir,
      env,
    }
  }

  if (config.runner === 'codex') {
    const command = config.codexBin || 'codex'
    const args: string[] = req.conversationId
      ? ['exec', 'resume', req.conversationId, inlinePrompt]
      : ['exec', inlinePrompt]
    if (config.model) {
      args.push('--model', config.model)
    }
    return {
      command,
      args,
      shell: shouldUseShellForBinary(command),
      cwd: req.sandboxDir,
      env,
    }
  }

  // `custom` runner: executes user-provided shell command with safe env vars
  // (`AR_PROJECT_ID`, `AR_SANDBOX_DIR`, `AR_PROMPT_FILE`, `AR_SESSION_ID`).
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

export async function readWatchState(
  workDir: string,
  projectId: string,
): Promise<ProjectWatchState | null> {
  const projectDir = getProjectSandboxDir(workDir, projectId)
  const statePath = path.join(projectDir, WATCH_STATE_FILENAME)
  try {
    const raw = await readFile(statePath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<ProjectWatchState>
    if (typeof parsed.lastHandledSeq !== 'number') return null
    const runner: WatchRunnerKind =
      typeof parsed.runner === 'string' && isWatchRunnerKind(parsed.runner)
        ? parsed.runner
        : 'agy'
    return {
      version: 1,
      projectId,
      runner,
      conversationId:
        typeof parsed.conversationId === 'string' && parsed.conversationId.length > 0
          ? parsed.conversationId
          : null,
      lastHandledSeq: parsed.lastHandledSeq,
      initialized: typeof parsed.initialized === 'boolean' ? parsed.initialized : true,
      lastRunAt: typeof parsed.lastRunAt === 'string' ? parsed.lastRunAt : null,
      lastRunStatus:
        parsed.lastRunStatus === 'ok' || parsed.lastRunStatus === 'error'
          ? parsed.lastRunStatus
          : null,
      lastError: typeof parsed.lastError === 'string' ? parsed.lastError : null,
      turnCount: typeof parsed.turnCount === 'number' ? parsed.turnCount : 0,
    }
  } catch {
    return null
  }
}

export async function writeWatchStateAtomic(
  workDir: string,
  state: ProjectWatchState,
): Promise<void> {
  const projectDir = getProjectSandboxDir(workDir, state.projectId)
  await mkdir(projectDir, { recursive: true })
  const statePath = path.join(projectDir, WATCH_STATE_FILENAME)
  const tmpPath = `${statePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`
  await writeFile(tmpPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  await rename(tmpPath, statePath)
}

function formatEventForPrompt(event: ProjectEvent): string {
  const header = `- Event #${event.seq} (${event.createdAt}) by ${event.actor.role}:${event.actor.id}`
  const p = event.payload
  if (p.kind === 'text') {
    const attachNote =
      p.attachments.length > 0
        ? `\n  Attachments: ${p.attachments.map(a => `${a.filename} (${a.fileId}, ${a.bytes} bytes)`).join(', ')}`
        : ''
    return `${header} [text]\n  ${p.body.replace(/\r?\n/g, '\n  ')}${attachNote}`
  }
  if (p.kind === 'card_response') {
    const parts: string[] = [
      `${header} [card_response] cardId=${p.cardId} cardType=${p.cardType} action=${p.action}`,
    ]
    if (p.comment) parts.push(`  Comment: ${p.comment}`)
    if (p.values && Object.keys(p.values).length > 0) {
      parts.push(`  Values: ${JSON.stringify(p.values)}`)
    }
    if (p.approvedItemIds && p.approvedItemIds.length > 0) {
      parts.push(`  ApprovedItemIds: ${JSON.stringify(p.approvedItemIds)}`)
    }
    if (p.attachmentFileIds && p.attachmentFileIds.length > 0) {
      parts.push(`  AttachmentFileIds: ${JSON.stringify(p.attachmentFileIds)}`)
    }
    if (p.chargedCredits !== undefined) {
      parts.push(`  ChargedCredits: ${p.chargedCredits}`)
    }
    if (p.creditHoldId) {
      parts.push(`  CreditHoldId: ${p.creditHoldId}`)
    }
    if (p.vaultCommitIds && p.vaultCommitIds.length > 0) {
      parts.push(`  VaultCommitIds: ${JSON.stringify(p.vaultCommitIds)}`)
    }
    return parts.join('\n')
  }
  if (p.kind === 'milestone') {
    return `${header} [milestone] stage=${p.stageId} status=${p.status} label=${p.label}`
  }
  return `${header} [card] cardId=${p.cardId} type=${p.card.type} status=${p.status}`
}

export function buildWatchPrompt(input: {
  container: ContainerDefinition | null
  project: Project
  sandboxDir: string
  syncResult: SyncSandboxResult
  reason: 'new_project' | 'customer_events'
  newCustomerEvents: ProjectEvent[]
  conversationId: string | null
  priorHandledSeq: number
  customInstructions: string | null
}): string {
  const lines: string[] = []
  const isResuming = Boolean(input.conversationId)

  lines.push('# Autonomous Business Container Turn')
  lines.push('')
  lines.push(`- Project ID: \`${input.project.id}\``)
  lines.push(`- Project Title: ${input.project.title}`)
  lines.push(`- Current Status: \`${input.project.status}\``)
  if (input.project.currentStageId) {
    lines.push(`- Current Stage: \`${input.project.currentStageId}\``)
  }
  if (input.project.activeHoldId) {
    lines.push(`- Active Credit Hold ID: \`${input.project.activeHoldId}\``)
  }
  lines.push(`- Turn Trigger: \`${input.reason}\` (${isResuming ? 'resuming existing session' : 'new local session'})`)
  lines.push(`- Local Sandbox Directory: \`${input.sandboxDir}\``)
  lines.push(`- Synced Files: ${input.syncResult.downloaded.length} newly downloaded, ${input.syncResult.skipped.length} up-to-date, ${input.syncResult.vaultItemsCount} mounted Vault items`)
  if (input.syncResult.downloaded.length > 0) {
    lines.push('- Newly Downloaded Sandbox Files:')
    for (const f of input.syncResult.downloaded) {
      lines.push(`  - \`${f.localPath}\` (area=${f.area}, remote=${f.remotePath}, ${f.bytes} bytes)`)
    }
  }

  if (!isResuming && input.container) {
    lines.push('')
    lines.push('## Container Definition Context')
    lines.push(`- Container: ${input.container.name} (\`${input.container.id}\` v${input.container.version})`)
    lines.push(`- Description: ${input.container.description}`)
    if (input.container.branding.locale) {
      lines.push(`- Locale: ${input.container.branding.locale}`)
    }
    if (input.container.stages.length > 0) {
      lines.push(
        `- Workflow Stages: ${input.container.stages.map(s => `${s.id} (${s.label})`).join(' -> ')}`,
      )
    }
    if (input.container.pricingPolicy) {
      const pp = input.container.pricingPolicy
      lines.push(
        `- Pricing Policy: ${pp.creditsPerYuan} credits = 1 ${pp.currency}, holdOnApprovalGate=${pp.holdOnApprovalGate}, settleOnDeliverablePublish=${pp.settleOnDeliverablePublish}`,
      )
      if (pp.outcomeFees) {
        const of = pp.outcomeFees
        lines.push(
          `- Outcome Fees: analysis=${of.analysisCredits}, initialDraft=${of.initialDraftCredits}, includedFreeRevisions=${of.includedFreeRevisions}, revisionRequest=${of.revisionRequestCredits}, finalAcceptance=${of.finalAcceptanceCredits}`,
        )
      }
    }
  }

  if (!isResuming && Object.keys(input.project.intakeData).length > 0) {
    lines.push('')
    lines.push('## Project Intake Data')
    lines.push('```json')
    lines.push(JSON.stringify(input.project.intakeData, null, 2))
    lines.push('```')
  }

  if (!isResuming && input.priorHandledSeq > 0) {
    lines.push('')
    lines.push('## Session Handoff Notice')
    lines.push(
      `Prior timeline events up to seq #${input.priorHandledSeq} were handled before this local AI conversation started. Call \`container_get_events\` (with \`afterSeq: 0\`) and inspect \`project.json\` / sandbox files if you need prior context before responding.`,
    )
  }

  if (input.newCustomerEvents.length > 0) {
    lines.push('')
    lines.push('## New Customer Events Since Last Handled Cursor')
    for (const evt of input.newCustomerEvents) {
      lines.push(formatEventForPrompt(evt))
    }
  } else if (input.reason === 'new_project') {
    lines.push('')
    lines.push('## Initial Project Intake')
    lines.push(
      'This project was newly submitted and claimed for you. Inspect `project.json`, any files under `inputs/`, and mounted `vault/` metadata, then begin fulfillment according to the container workflow.',
    )
  }

  if (input.customInstructions && input.customInstructions.trim().length > 0) {
    lines.push('')
    lines.push('## Operator Instructions')
    lines.push(input.customInstructions.trim())
  }

  lines.push('')
  lines.push('## Fulfillment Execution Rules')
  lines.push(
    '- Use the connected Business Container MCP tools (`container_post_message`, `container_post_card`, `container_publish_deliverables`, `container_propose_vault`, `container_get_events`, `container_sync_sandbox`, `container_catalog`) to communicate with the customer and advance the project.',
  )
  lines.push(
    '- Write any intermediate artifacts under `working/` and final deliverables under `deliverables/` inside the project sandbox directory before publishing.',
  )
  lines.push(
    '- IMPORTANT: Complete this single turn and exit immediately once your response/cards/deliverables are posted. Do NOT call `container_wait_reply` or enter a polling loop — the watch daemon automatically resumes this exact conversation when the customer replies.',
  )

  return `${lines.join('\n')}\n`
}

function isLeaseExpired(leaseExpiresAt: string | null, nowMs: number): boolean {
  if (!leaseExpiresAt) return true
  const parsed = Date.parse(leaseExpiresAt)
  if (!Number.isFinite(parsed)) return true
  return parsed <= nowMs
}

async function fetchAllEventsAfter(
  client: AgentBridgeClient,
  projectId: string,
  afterSeq: number,
): Promise<ProjectEvent[]> {
  const collected: ProjectEvent[] = []
  let cursor = afterSeq
  for (let page = 0; page < MAX_EVENT_PAGES; page += 1) {
    const res = await client.getEvents(projectId, { afterSeq: cursor, limit: 200 })
    for (const evt of res.events) {
      if (evt.seq > cursor) {
        cursor = evt.seq
        collected.push(evt)
      }
    }
    if (!res.hasMore || res.events.length === 0) break
  }
  return collected
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export class AgentWatchDaemon {
  private readonly config: WatchConfig
  private readonly client: AgentBridgeClient
  private readonly heartbeats: HeartbeatManager
  private readonly ownsHeartbeats: boolean
  private readonly runnerExecutor: WatchRunnerExecutor
  private readonly logToStdout: boolean
  private readonly baseRetryMs: number
  private readonly onLog?: (line: string) => void

  private readonly activeRuns = new Set<string>()
  private readonly activeRunPromises = new Map<string, Promise<void>>()
  private readonly activeChildren = new Map<string, ChildProcess>()
  private readonly retryState = new Map<string, { failures: number; nextRetryAt: number }>()
  private readonly secretsToRedact: string[]

  private containerCache: ContainerDefinition | null = null
  private catalogAttempted = false
  private stopController: AbortController | null = null
  private stopping = false
  private logQueue: Promise<void> = Promise.resolve()
  private logDirReady = false

  constructor(options: AgentWatchDaemonOptions) {
    this.config = options.config
    this.secretsToRedact = [options.config.token].filter(Boolean)
    this.client =
      options.client ??
      new AgentBridgeClient({
        baseUrl: options.config.url,
        token: options.config.token,
        agentId: options.config.agentId,
      })
    this.ownsHeartbeats = !options.heartbeats
    this.heartbeats =
      options.heartbeats ??
      new HeartbeatManager(this.client, {
        onError: (projectId, err) => {
          const msg = err instanceof Error ? err.message : String(err)
          this.log('WARN', 'heartbeat_error', { projectId, error: msg })
          if (err instanceof BridgeHttpError && err.status === 409) {
            this.heartbeats.stop(projectId)
          }
        },
      })
    this.runnerExecutor = options.runnerExecutor ?? ((req) => this.spawnCliRunner(req))
    this.logToStdout = options.logToStdout ?? true
    this.baseRetryMs = options.baseRetryMs ?? 30_000
    this.onLog = options.onLog
  }

  getActiveRuns(): string[] {
    return [...this.activeRuns]
  }

  private getLogFilePath(): string | null {
    if (this.config.logFile === '') return null
    return this.config.logFile ?? path.join(this.config.workDir, 'watch.log')
  }

  private log(
    level: 'INFO' | 'WARN' | 'ERROR',
    event: string,
    fields: Record<string, string | number | boolean | null | undefined> = {},
  ): void {
    const parts: string[] = [`[${new Date().toISOString()}]`, `[${level}]`, event]
    for (const [key, val] of Object.entries(fields)) {
      if (val === undefined) continue
      const str = String(val).replace(/\s+/g, ' ').trim()
      parts.push(`${key}=${str.includes(' ') ? JSON.stringify(str) : str}`)
    }
    const safeLine = redactSecrets(parts.join(' '), this.secretsToRedact)

    if (this.logToStdout) {
      process.stdout.write(`${safeLine}\n`)
    }
    this.onLog?.(safeLine)

    const logFile = this.getLogFilePath()
    if (logFile) {
      this.logQueue = this.logQueue
        .then(async () => {
          if (!this.logDirReady) {
            await mkdir(path.dirname(logFile), { recursive: true })
            this.logDirReady = true
          }
          await appendFile(logFile, `${safeLine}\n`, 'utf8')
        })
        .catch(() => {
          // Never crash watch loop on non-fatal log append failures
        })
    }
  }

  async flushLogs(): Promise<void> {
    await this.logQueue
  }

  private async ensureCatalogLoaded(): Promise<ContainerDefinition | null> {
    if (this.containerCache || this.catalogAttempted) {
      return this.containerCache
    }
    this.catalogAttempted = true
    try {
      const res = await this.client.getCatalog()
      this.containerCache = res.container
      this.log('INFO', 'connected', {
        url: this.config.url,
        agentId: this.config.agentId,
        containerId: res.container.id,
        runner: this.config.runner,
        model: this.config.model ?? 'default',
        pollMs: this.config.pollIntervalMs,
      })
    } catch (err) {
      this.catalogAttempted = false
      const msg = err instanceof Error ? err.message : String(err)
      this.log('WARN', 'catalog_fetch_failed', { error: msg })
    }
    return this.containerCache
  }

  private async ensureOwnedLeaseFresh(project: Project): Promise<void> {
    if (project.claimedBy !== this.client.agentId) return
    if (TERMINAL_PROJECT_STATUSES.has(project.status)) {
      this.heartbeats.stop(project.id)
      return
    }
    const existing = this.heartbeats.list().find(l => l.projectId === project.id)
    if (existing) return

    try {
      const res = await this.client.heartbeat(project.id, this.config.leaseTtlSeconds)
      this.heartbeats.start(project.id, this.config.leaseTtlSeconds, res.leaseExpiresAt)
      this.log('INFO', 'lease_refreshed', {
        projectId: project.id,
        leaseExpiresAt: res.leaseExpiresAt,
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.log('WARN', 'lease_refresh_failed', { projectId: project.id, error: msg })
    }
  }

  private async loadCustomInstructions(): Promise<string | null> {
    const file = this.config.instructionsFile
    if (!file) return null
    try {
      return await readFile(file, 'utf8')
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.log('WARN', 'instructions_file_unreadable', { file, error: msg })
      return null
    }
  }

  /**
   * Perform a single poll sweep across projects.
   * When `waitForRuns` is true (default for `once` mode and deterministic tests), waits for all runs spawned in this sweep.
   */
  async pollOnce(options: { waitForRuns?: boolean } = {}): Promise<WatchPollSummary> {
    const summary: WatchPollSummary = {
      projectsScanned: 0,
      triggered: [],
      seededIdle: [],
      skippedTerminal: [],
      skippedOtherAgent: [],
      skippedInFlight: [],
      idle: [],
    }

    await this.ensureCatalogLoaded()
    const { projects } = await this.client.listProjects({ limit: 100 })
    summary.projectsScanned = projects.length

    const nowMs = Date.now()
    const launchedPromises: Promise<void>[] = []

    for (const project of projects) {
      if (this.stopping) break

      if (TERMINAL_PROJECT_STATUSES.has(project.status)) {
        this.heartbeats.stop(project.id)
        this.retryState.delete(project.id)
        summary.skippedTerminal.push(project.id)
        continue
      }

      const ownedByOther =
        project.claimedBy !== null &&
        project.claimedBy !== this.client.agentId &&
        !isLeaseExpired(project.leaseExpiresAt, nowMs)
      if (ownedByOther) {
        summary.skippedOtherAgent.push(project.id)
        continue
      }

      if (this.activeRuns.has(project.id)) {
        summary.skippedInFlight.push(project.id)
        continue
      }

      const retry = this.retryState.get(project.id)
      if (retry && nowMs < retry.nextRetryAt) {
        summary.idle.push(project.id)
        continue
      }

      const state = await readWatchState(this.config.workDir, project.id)

      if (state === null) {
        // First time watch sees this project
        if (project.status === 'draft') {
          summary.idle.push(project.id)
          continue
        }

        const allEvents = await fetchAllEventsAfter(this.client, project.id, 0)
        const latestAgentSeq = allEvents.reduce(
          (max, e) => (e.actor.role === 'agent' && e.seq > max ? e.seq : max),
          0,
        )

        if (this.config.smartStartupSeed && latestAgentSeq > 0) {
          const unansweredCustomerEvents = allEvents.filter(
            e => e.actor.role === 'customer' && e.seq > latestAgentSeq,
          )
          const seededState: ProjectWatchState = {
            version: 1,
            projectId: project.id,
            runner: this.config.runner,
            conversationId: null,
            lastHandledSeq: latestAgentSeq,
            initialized: true,
            lastRunAt: null,
            lastRunStatus: null,
            lastError: null,
            turnCount: 0,
          }
          await writeWatchStateAtomic(this.config.workDir, seededState)

          if (unansweredCustomerEvents.length === 0) {
            this.log('INFO', 'startup_seeded_idle', {
              projectId: project.id,
              status: project.status,
              lastHandledSeq: latestAgentSeq,
            })
            if (project.claimedBy === this.client.agentId) {
              await this.ensureOwnedLeaseFresh(project)
            }
            summary.seededIdle.push(project.id)
            continue
          }

          if (this.activeRuns.size >= this.config.maxConcurrentRuns) {
            summary.idle.push(project.id)
            continue
          }

          const targetSeq = unansweredCustomerEvents[unansweredCustomerEvents.length - 1]!.seq
          this.log('INFO', 'startup_seeded_trigger', {
            projectId: project.id,
            status: project.status,
            lastHandledSeq: latestAgentSeq,
            unansweredCount: unansweredCustomerEvents.length,
            targetSeq,
          })
          const p = this.launchTurn({
            project,
            state: seededState,
            reason: 'customer_events',
            newCustomerEvents: unansweredCustomerEvents,
            targetSeq,
          })
          launchedPromises.push(p)
          summary.triggered.push(project.id)
          continue
        }

        // Brand-new project with no prior agent activity
        if (this.activeRuns.size >= this.config.maxConcurrentRuns) {
          summary.idle.push(project.id)
          continue
        }

        const initialCustomerEvents = allEvents.filter(e => e.actor.role === 'customer')
        const targetSeq =
          initialCustomerEvents.length > 0
            ? initialCustomerEvents[initialCustomerEvents.length - 1]!.seq
            : 0
        const freshState: ProjectWatchState = {
          version: 1,
          projectId: project.id,
          runner: this.config.runner,
          conversationId: null,
          lastHandledSeq: 0,
          initialized: false,
          lastRunAt: null,
          lastRunStatus: null,
          lastError: null,
          turnCount: 0,
        }
        const p = this.launchTurn({
          project,
          state: freshState,
          reason: 'new_project',
          newCustomerEvents: initialCustomerEvents,
          targetSeq,
        })
        launchedPromises.push(p)
        summary.triggered.push(project.id)
        continue
      }

      // Project already has local durable watch state
      if (project.claimedBy === this.client.agentId) {
        await this.ensureOwnedLeaseFresh(project)
      }

      if (!state.initialized) {
        // Prior initial turn did not complete; retry Turn 1
        if (this.activeRuns.size >= this.config.maxConcurrentRuns) {
          summary.idle.push(project.id)
          continue
        }
        const allEvents = await fetchAllEventsAfter(this.client, project.id, state.lastHandledSeq)
        const customerEvents = allEvents.filter(e => e.actor.role === 'customer')
        const targetSeq =
          customerEvents.length > 0
            ? customerEvents[customerEvents.length - 1]!.seq
            : state.lastHandledSeq
        const p = this.launchTurn({
          project,
          state,
          reason: 'new_project',
          newCustomerEvents: customerEvents,
          targetSeq,
        })
        launchedPromises.push(p)
        summary.triggered.push(project.id)
        continue
      }

      // Fast idle short-circuit: zero extra HTTP requests when no new events arrived
      if (project.lastEventSeq <= state.lastHandledSeq) {
        summary.idle.push(project.id)
        continue
      }

      const deltaEvents = await fetchAllEventsAfter(this.client, project.id, state.lastHandledSeq)
      const newCustomerEvents = deltaEvents.filter(
        e => e.actor.role === 'customer' && e.seq > state.lastHandledSeq,
      )

      if (newCustomerEvents.length === 0) {
        const maxDeltaSeq = deltaEvents.reduce(
          (max, e) => (e.seq > max ? e.seq : max),
          state.lastHandledSeq,
        )
        if (maxDeltaSeq > state.lastHandledSeq) {
          await writeWatchStateAtomic(this.config.workDir, {
            ...state,
            lastHandledSeq: maxDeltaSeq,
          })
        }
        summary.idle.push(project.id)
        continue
      }

      if (this.activeRuns.size >= this.config.maxConcurrentRuns) {
        summary.idle.push(project.id)
        continue
      }

      const targetSeq = newCustomerEvents[newCustomerEvents.length - 1]!.seq
      const p = this.launchTurn({
        project,
        state,
        reason: 'customer_events',
        newCustomerEvents,
        targetSeq,
      })
      launchedPromises.push(p)
      summary.triggered.push(project.id)
    }

    if (options.waitForRuns && launchedPromises.length > 0) {
      await Promise.allSettled(launchedPromises)
    }

    return summary
  }

  private launchTurn(params: {
    project: Project
    state: ProjectWatchState
    reason: 'new_project' | 'customer_events'
    newCustomerEvents: ProjectEvent[]
    targetSeq: number
  }): Promise<void> {
    const { project } = params
    this.activeRuns.add(project.id)
    const runPromise = this.executeProjectTurn(params).finally(() => {
      this.activeRuns.delete(project.id)
      this.activeRunPromises.delete(project.id)
    })
    this.activeRunPromises.set(project.id, runPromise)
    return runPromise
  }

  private async executeProjectTurn(params: {
    project: Project
    state: ProjectWatchState
    reason: 'new_project' | 'customer_events'
    newCustomerEvents: ProjectEvent[]
    targetSeq: number
  }): Promise<void> {
    const { project, state, reason, newCustomerEvents, targetSeq } = params
    const startedAt = Date.now()

    try {
      // 1. Claim project (or renew lease if already owned by this agent)
      const claimed = await this.client.claimProject(project.id, this.config.leaseTtlSeconds)
      this.heartbeats.start(project.id, claimed.leaseTtlSeconds, claimed.leaseExpiresAt)

      // 2. Sync sandbox inputs & Vault metadata locally
      const syncResult = await syncProjectSandbox(this.client, project.id, this.config.workDir)

      // 3. Load optional external domain instructions & build prompt
      const customInstructions = await this.loadCustomInstructions()
      const promptText = buildWatchPrompt({
        container: this.containerCache,
        project: claimed.project,
        sandboxDir: syncResult.sandboxDir,
        syncResult,
        reason,
        newCustomerEvents,
        conversationId: state.conversationId,
        priorHandledSeq: state.lastHandledSeq,
        customInstructions,
      })
      const promptFile = path.join(syncResult.sandboxDir, WATCH_PROMPT_FILENAME)
      await writeFile(promptFile, promptText, 'utf8')

      const seqsSummary =
        newCustomerEvents.length > 0
          ? newCustomerEvents.map(e => e.seq).join(',')
          : 'initial'

      this.log('INFO', 'run_start', {
        projectId: project.id,
        reason,
        runner: this.config.runner,
        resume: Boolean(state.conversationId),
        conversationId: state.conversationId ?? 'new',
        eventSeqs: seqsSummary,
        targetSeq,
        downloadedFiles: syncResult.downloaded.length,
      })

      // 4. Invoke local AI CLI runner
      const turnController = new AbortController()
      const parentSignal = this.stopController?.signal
      const combinedSignal = parentSignal
        ? AbortSignal.any([parentSignal, turnController.signal])
        : turnController.signal

      let timeoutHandle: ReturnType<typeof setTimeout> | null = null
      let didTimeout = false
      if (this.config.runTimeoutMs > 0) {
        timeoutHandle = setTimeout(() => {
          didTimeout = true
          turnController.abort()
        }, this.config.runTimeoutMs)
        timeoutHandle.unref()
      }

      let result: RunnerTurnResult
      try {
        result = await this.runnerExecutor({
          project: claimed.project,
          sandboxDir: syncResult.sandboxDir,
          promptFile,
          promptText,
          conversationId: state.conversationId,
          reason,
          newCustomerEvents,
          lastEventSeq: targetSeq,
          signal: combinedSignal,
        })
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle)
      }

      if (didTimeout && !result.timedOut) {
        result = {
          ...result,
          timedOut: true,
          exitCode: result.exitCode === 0 ? 124 : result.exitCode,
          errorMessage: result.errorMessage ?? `Runner timed out after ${this.config.runTimeoutMs}ms`,
        }
      }

      const nextConversationId = result.conversationId ?? state.conversationId
      const ok = result.exitCode === 0 && !result.timedOut && !result.errorMessage

      if (ok) {
        let safeHandledSeq = Math.max(state.lastHandledSeq, targetSeq)
        try {
          const postEvents = await fetchAllEventsAfter(this.client, project.id, safeHandledSeq)
          for (const evt of postEvents) {
            if (evt.actor.role === 'customer') {
              // Stop before any newly arrived customer event so the next poll processes it
              break
            }
            if (evt.seq > safeHandledSeq) {
              safeHandledSeq = evt.seq
            }
          }
        } catch {
          // Non-fatal: next poll will still advance past non-customer events safely
        }

        const nextState: ProjectWatchState = {
          version: 1,
          projectId: project.id,
          runner: this.config.runner,
          conversationId: nextConversationId,
          lastHandledSeq: safeHandledSeq,
          initialized: true,
          lastRunAt: new Date().toISOString(),
          lastRunStatus: 'ok',
          lastError: null,
          turnCount: state.turnCount + 1,
        }
        await writeWatchStateAtomic(this.config.workDir, nextState)
        this.retryState.delete(project.id)

        this.log('INFO', 'run_finish', {
          projectId: project.id,
          status: 'ok',
          exitCode: result.exitCode,
          durationMs: result.durationMs,
          conversationId: nextConversationId ?? 'none',
          lastHandledSeq: nextState.lastHandledSeq,
          turnCount: nextState.turnCount,
        })
      } else {
        const errorText = redactSecrets(
          result.errorMessage ||
            result.stderrSummary ||
            `Runner exited with code ${result.exitCode}`,
          this.secretsToRedact,
        )
        const nextState: ProjectWatchState = {
          ...state,
          runner: this.config.runner,
          conversationId: nextConversationId,
          lastRunAt: new Date().toISOString(),
          lastRunStatus: 'error',
          lastError: errorText.slice(0, 500),
        }
        await writeWatchStateAtomic(this.config.workDir, nextState)
        this.recordRetryBackoff(project.id)

        this.log('ERROR', 'run_finish', {
          projectId: project.id,
          status: result.timedOut ? 'timeout' : 'error',
          exitCode: result.exitCode,
          durationMs: result.durationMs,
          conversationId: nextConversationId ?? 'none',
          error: errorText.slice(0, 300),
        })
      }
    } catch (err) {
      const durationMs = Date.now() - startedAt
      if (err instanceof BridgeHttpError && err.status === 409) {
        this.log('WARN', 'claim_conflict', {
          projectId: project.id,
          code: err.code,
          durationMs,
        })
        return
      }
      const msg = redactSecrets(
        err instanceof Error ? err.message : String(err),
        this.secretsToRedact,
      )
      this.recordRetryBackoff(project.id)
      this.log('ERROR', 'run_exception', {
        projectId: project.id,
        durationMs,
        error: msg.slice(0, 300),
      })
    }
  }

  private recordRetryBackoff(projectId: string): void {
    const prev = this.retryState.get(projectId)
    const failures = (prev?.failures ?? 0) + 1
    const delayMs = Math.min(MAX_RETRY_BACKOFF_MS, this.baseRetryMs * Math.pow(2, failures - 1))
    this.retryState.set(projectId, {
      failures,
      nextRetryAt: Date.now() + delayMs,
    })
  }

  private spawnCliRunner(req: RunnerTurnRequest): Promise<RunnerTurnResult> {
    const startedAt = Date.now()
    const built = buildRunnerCommand(this.config, req)

    return new Promise<RunnerTurnResult>((resolve) => {
      let stdout = ''
      let stderr = ''
      let settled = false
      let timedOutOrAborted = false
      let killTimer: ReturnType<typeof setTimeout> | null = null

      const finish = (result: RunnerTurnResult) => {
        if (settled) return
        settled = true
        if (killTimer) clearTimeout(killTimer)
        req.signal.removeEventListener('abort', onAbort)
        this.activeChildren.delete(req.project.id)
        resolve(result)
      }

      const child = spawn(built.command, built.args, {
        cwd: built.cwd,
        env: built.env,
        shell: built.shell,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })

      this.activeChildren.set(req.project.id, child)

      const onAbort = () => {
        timedOutOrAborted = true
        try {
          child.kill('SIGTERM')
        } catch {
          // ignore
        }
        killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL')
          } catch {
            // ignore
          }
        }, 5_000)
        killTimer.unref()
      }

      if (req.signal.aborted) {
        onAbort()
      } else {
        req.signal.addEventListener('abort', onAbort, { once: true })
      }

      child.stdout?.on('data', (chunk: Buffer) => {
        // Cap captured stdout at 2 MB to avoid memory bloat
        if (stdout.length < 2_000_000) {
          stdout += chunk.toString('utf8')
        }
      })

      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderr.length < 200_000) {
          stderr += chunk.toString('utf8')
        }
      })

      child.once('error', (err) => {
        finish({
          exitCode: 1,
          conversationId: req.conversationId,
          durationMs: Date.now() - startedAt,
          errorMessage: `Failed to spawn runner "${built.command}": ${err.message}`,
        })
      })

      child.once('close', (code, signal) => {
        const durationMs = Date.now() - startedAt
        const parsed = parseRunnerJsonOutput(stdout)
        const stderrSummary = redactSecrets(stderr.trim(), this.secretsToRedact).slice(0, 400)
        const stdoutSummary = redactSecrets(stdout.trim(), this.secretsToRedact).slice(0, 400)

        let errorMessage: string | undefined
        if (timedOutOrAborted) {
          errorMessage = 'Runner aborted or timed out'
        } else if (code !== 0) {
          errorMessage =
            stderrSummary ||
            `Runner exited with code ${code ?? 'null'}${signal ? ` (signal ${signal})` : ''}`
        } else if (
          parsed.status &&
          ['ERROR', 'FAILED', 'FAILURE'].includes(parsed.status.toUpperCase())
        ) {
          errorMessage = `Runner reported status=${parsed.status}`
        }

        finish({
          exitCode: code ?? (timedOutOrAborted ? 124 : 1),
          conversationId: parsed.conversationId ?? req.conversationId,
          durationMs,
          stdoutSummary: stdoutSummary || undefined,
          stderrSummary: stderrSummary || undefined,
          timedOut: timedOutOrAborted,
          errorMessage,
        })
      })
    })
  }

  async start(): Promise<void> {
    this.stopping = false
    this.stopController = new AbortController()

    await mkdir(this.config.workDir, { recursive: true })
    this.log('INFO', 'watch_started', {
      url: this.config.url,
      agentId: this.config.agentId,
      workDir: this.config.workDir,
      runner: this.config.runner,
      model: this.config.model ?? 'default',
      pollMs: this.config.pollIntervalMs,
      once: this.config.once,
      smartStartupSeed: this.config.smartStartupSeed,
      maxConcurrent: this.config.maxConcurrentRuns,
    })

    if (this.config.once) {
      try {
        await this.pollOnce({ waitForRuns: true })
      } finally {
        if (this.ownsHeartbeats) {
          this.heartbeats.stopAll()
        }
        this.log('INFO', 'watch_once_complete', {})
        await this.flushLogs()
      }
      return
    }

    while (!this.stopping) {
      try {
        await this.pollOnce({ waitForRuns: false })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        this.log('ERROR', 'poll_error', { error: msg })
      }

      if (this.stopping) break
      await sleep(this.config.pollIntervalMs, this.stopController.signal)
    }

    await this.waitForShutdownCleanup()
  }

  private async waitForShutdownCleanup(): Promise<void> {
    const running = [...this.activeRunPromises.values()]
    if (running.length > 0) {
      await Promise.allSettled(running)
    }
    if (this.ownsHeartbeats) {
      this.heartbeats.stopAll()
    }
    this.log('INFO', 'watch_stopped', {})
    await this.flushLogs()
  }

  async stop(): Promise<void> {
    if (this.stopping) return
    this.stopping = true
    this.log('INFO', 'watch_stopping', { activeRuns: this.activeRuns.size })
    this.stopController?.abort()

    for (const child of this.activeChildren.values()) {
      try {
        child.kill('SIGTERM')
      } catch {
        // ignore
      }
    }

    await this.waitForShutdownCleanup()
  }
}
