// Generic In-Memory Business Container Server (Product 1 Reference Runtime + Test Harness).
// Zero external dependencies (pure Node `node:http` + `node:crypto` + `@agentrouter-top/container-protocol`).
// Implements BOTH:
//   - Customer API (`/api/container/v1/...`) with `X-Subject` tenant isolation
//   - Agent Bridge Protocol (`ABP v1`, `/api/bridge/v1/...`) with scoped Bearer token auth + real SSE
//   - Atomic credit wallet & ledger (`¥1 = 100 credits`: grant, topup, hold, settle, release)
//   - Project sandbox file storage (SHA-256) & Customer Vault with 1-click proposal commits
import { createHash, randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  ABP_PROTOCOL_VERSION,
  ClaimProjectRequestSchema,
  ContainerDefinitionSchema,
  CreateProjectInputSchema,
  CreateVaultProfileInputSchema,
  HeartbeatRequestSchema,
  PLATFORM_CAPABILITY_CATALOG,
  PostAgentEventInputSchema,
  ProposeVaultRequestSchema,
  PublishDeliverablesRequestSchema,
  ReleaseProjectRequestSchema,
  RespondCardRequestSchema,
  SafeRelativePathSchema,
  SandboxAreaSchema,
  StudioStatusSummarySchema,
  TopUpCreditsRequestSchema,
  UnlockUploadRequestSchema,
  UpdateStudioStatusRequestSchema,
  UpsertVaultItemInputSchema,
  type CapabilityCatalog,
  type ContainerDefinition,
  type CreditAccount,
  type CreditHold,
  type CreditLedgerEntry,
  type DeliverableFileRef,
  type InteractiveCard,
  type PaymentStatus,
  type Project,
  type ProjectEvent,
  type ProjectStatus,
  type SandboxFile,
  type VaultItem,
  type VaultProfile,
  type WorkflowMode,
} from '@agentrouter-top/container-protocol'

export const DEFAULT_GENERIC_CONTAINER: ContainerDefinition = ContainerDefinitionSchema.parse({
  id: 'generic-workspace-v1',
  version: '1.0.0',
  name: 'Generic Business Container',
  description: 'Domain-agnostic Product 1 container with frontdoor, sandbox, collab channel, and credit billing.',
  branding: {
    title: 'Business Container',
    locale: 'en-US',
  },
  primitives: [
    { id: 'frontdoor', enabled: true, tier: 'starter', config: {} },
    { id: 'sandbox_storage', enabled: true, tier: 'standard', config: {} },
    { id: 'collab_channel', enabled: true, tier: 'standard', config: {} },
    { id: 'billing_credits', enabled: true, tier: 'standard', config: {} },
    { id: 'model_compute', enabled: false, tier: 'payg', config: {} },
  ],
  intake: {
    fields: [],
    vaultMount: { enabled: true, profileType: 'default', label: 'Vault', required: false },
  },
  stages: [],
  pricingPolicy: {
    currency: 'CNY',
    creditsPerYuan: 100,
    holdOnApprovalGate: true,
    settleOnDeliverablePublish: true,
    starterGrantCredits: 0,
    tiers: [],
  },
})

export interface MockContainerServerOptions {
  container?: ContainerDefinition
  catalog?: CapabilityCatalog
  bridgeToken?: string
}

interface StoredFile {
  meta: SandboxFile
  bytes: Uint8Array
}

interface CardRecord {
  cardId: string
  projectId: string
  card: InteractiveCard
  status: 'open' | 'responded' | 'expired' | 'superseded'
}

class HttpFailure extends Error {
  readonly status: number
  readonly code: string
  readonly details?: Record<string, unknown>

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message)
    this.status = status
    this.code = code
    this.details = details
  }
}

export class InMemoryContainerServer {
  readonly container: ContainerDefinition
  readonly catalog: CapabilityCatalog
  readonly bridgeToken: string

  private server: Server | null = null
  private baseUrlValue: string | null = null
  private readonly projects = new Map<string, Project>()
  private readonly files = new Map<string, StoredFile>()
  private readonly eventsByProject = new Map<string, ProjectEvent[]>()
  private readonly cardsById = new Map<string, CardRecord>()
  private readonly idempotentEvents = new Map<string, ProjectEvent>()
  private readonly vaultProfiles = new Map<string, VaultProfile>()
  private readonly vaultItems = new Map<string, VaultItem>()
  private readonly creditAccounts = new Map<string, CreditAccount>()
  private readonly creditHolds = new Map<string, CreditHold>()
  private readonly creditLedger: CreditLedgerEntry[] = []
  private readonly ledgerByIdempotency = new Map<string, CreditLedgerEntry>()
  private readonly sseSubscribers = new Map<string, Set<ServerResponse>>()

  constructor(options: MockContainerServerOptions = {}) {
    this.container = options.container ?? DEFAULT_GENERIC_CONTAINER
    this.catalog = options.catalog ?? PLATFORM_CAPABILITY_CATALOG
    this.bridgeToken = options.bridgeToken ?? 'ar_brg_test_token'
  }

  get baseUrl(): string {
    if (!this.baseUrlValue) {
      throw new Error('InMemoryContainerServer is not started yet')
    }
    return this.baseUrlValue
  }

  async start(port = 0): Promise<string> {
    if (this.server) return this.baseUrl
    this.server = createServer((req, res) => {
      void this.handleRequest(req, res)
    })
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject)
      this.server!.listen(port, '127.0.0.1', () => resolve())
    })
    const addr = this.server.address() as AddressInfo
    this.baseUrlValue = `http://127.0.0.1:${addr.port}`
    return this.baseUrlValue
  }

  async stop(): Promise<void> {
    for (const set of this.sseSubscribers.values()) {
      for (const res of set) {
        try {
          res.end()
        } catch {
          // ignore
        }
      }
      set.clear()
    }
    this.sseSubscribers.clear()
    if (!this.server) return
    const s = this.server
    this.server = null
    this.baseUrlValue = null
    s.closeAllConnections?.()
    await new Promise<void>((resolve) => s.close(() => resolve()))
  }

  // ---- Direct Credit Ledger Primitives (also exposed over HTTP) ------------------------------------------

  getOrCreateCreditAccount(subject: string): CreditAccount {
    let acc = this.creditAccounts.get(subject)
    if (!acc) {
      acc = {
        subject,
        balanceCredits: 0,
        heldCredits: 0,
        currency: 'CNY',
        creditsPerYuan: 100,
        updatedAt: nowIso(),
      }
      this.creditAccounts.set(subject, acc)
    }
    return acc
  }

  grantCredits(
    subject: string,
    amountCredits: number,
    reason: string,
    idempotencyKey = `grant_${randomUUID()}`,
  ): CreditLedgerEntry {
    return this.applyCreditDeposit(subject, 'grant', amountCredits, reason, idempotencyKey)
  }

  topUpCredits(
    subject: string,
    amountCredits: number,
    reason: string,
    idempotencyKey: string,
  ): CreditLedgerEntry {
    return this.applyCreditDeposit(subject, 'topup', amountCredits, reason, idempotencyKey)
  }

  private applyCreditDeposit(
    subject: string,
    type: 'grant' | 'topup',
    amountCredits: number,
    reason: string,
    idempotencyKey: string,
  ): CreditLedgerEntry {
    const existing = this.ledgerByIdempotency.get(idempotencyKey)
    if (existing) return existing
    if (!Number.isInteger(amountCredits) || amountCredits <= 0) {
      throw new HttpFailure(400, 'invalid_amount', 'amountCredits must be a positive integer')
    }
    const acc = this.getOrCreateCreditAccount(subject)
    acc.balanceCredits += amountCredits
    acc.updatedAt = nowIso()

    const entry: CreditLedgerEntry = {
      id: `led_${randomUUID().slice(0, 12)}`,
      subject,
      type,
      amountCredits,
      balanceAfter: acc.balanceCredits,
      heldAfter: acc.heldCredits,
      idempotencyKey,
      reason,
      metadata: {},
      createdAt: acc.updatedAt,
    }
    this.creditLedger.push(entry)
    this.ledgerByIdempotency.set(idempotencyKey, entry)
    return entry
  }

  holdCredits(
    subject: string,
    projectId: string,
    cardId: string | undefined,
    amountCredits: number,
    reason: string,
    idempotencyKey: string,
  ): { hold: CreditHold; entry: CreditLedgerEntry } {
    const existingEntry = this.ledgerByIdempotency.get(idempotencyKey)
    if (existingEntry?.holdId) {
      const existingHold = this.creditHolds.get(existingEntry.holdId)
      if (existingHold) return { hold: existingHold, entry: existingEntry }
    }

    const acc = this.getOrCreateCreditAccount(subject)
    if (acc.balanceCredits < amountCredits) {
      throw new HttpFailure(
        402,
        'insufficient_credits',
        `Insufficient credits: need ${amountCredits}, available ${acc.balanceCredits}`,
        { requiredCredits: amountCredits, availableCredits: acc.balanceCredits },
      )
    }

    const ts = nowIso()
    acc.balanceCredits -= amountCredits
    acc.heldCredits += amountCredits
    acc.updatedAt = ts

    const hold: CreditHold = {
      id: `hld_${randomUUID().slice(0, 12)}`,
      subject,
      projectId,
      cardId,
      amountCredits,
      status: 'held',
      createdAt: ts,
      resolvedAt: null,
    }
    this.creditHolds.set(hold.id, hold)

    const entry: CreditLedgerEntry = {
      id: `led_${randomUUID().slice(0, 12)}`,
      subject,
      type: 'hold',
      amountCredits,
      balanceAfter: acc.balanceCredits,
      heldAfter: acc.heldCredits,
      projectId,
      holdId: hold.id,
      idempotencyKey,
      reason,
      metadata: cardId ? { cardId } : {},
      createdAt: ts,
    }
    this.creditLedger.push(entry)
    this.ledgerByIdempotency.set(idempotencyKey, entry)
    return { hold, entry }
  }

  settleHold(
    holdId: string,
    reason: string,
    idempotencyKey: string,
  ): { hold: CreditHold; entry: CreditLedgerEntry } {
    const existingEntry = this.ledgerByIdempotency.get(idempotencyKey)
    if (existingEntry?.holdId) {
      const existingHold = this.creditHolds.get(existingEntry.holdId)
      if (existingHold) return { hold: existingHold, entry: existingEntry }
    }

    const hold = this.creditHolds.get(holdId)
    if (!hold) {
      throw new HttpFailure(404, 'hold_not_found', `Credit hold not found: ${holdId}`)
    }
    if (hold.status !== 'held') {
      throw new HttpFailure(409, 'hold_already_resolved', `Credit hold ${holdId} is already ${hold.status}`)
    }

    const acc = this.getOrCreateCreditAccount(hold.subject)
    const ts = nowIso()
    acc.heldCredits -= hold.amountCredits
    acc.updatedAt = ts
    hold.status = 'settled'
    hold.resolvedAt = ts

    const entry: CreditLedgerEntry = {
      id: `led_${randomUUID().slice(0, 12)}`,
      subject: hold.subject,
      type: 'settle',
      amountCredits: hold.amountCredits,
      balanceAfter: acc.balanceCredits,
      heldAfter: acc.heldCredits,
      projectId: hold.projectId,
      holdId: hold.id,
      idempotencyKey,
      reason,
      metadata: {},
      createdAt: ts,
    }
    this.creditLedger.push(entry)
    this.ledgerByIdempotency.set(idempotencyKey, entry)
    return { hold, entry }
  }

  releaseHold(
    holdId: string,
    reason: string,
    idempotencyKey: string,
  ): { hold: CreditHold; entry: CreditLedgerEntry } {
    const existingEntry = this.ledgerByIdempotency.get(idempotencyKey)
    if (existingEntry?.holdId) {
      const existingHold = this.creditHolds.get(existingEntry.holdId)
      if (existingHold) return { hold: existingHold, entry: existingEntry }
    }

    const hold = this.creditHolds.get(holdId)
    if (!hold) {
      throw new HttpFailure(404, 'hold_not_found', `Credit hold not found: ${holdId}`)
    }
    if (hold.status !== 'held') {
      throw new HttpFailure(409, 'hold_already_resolved', `Credit hold ${holdId} is already ${hold.status}`)
    }

    const acc = this.getOrCreateCreditAccount(hold.subject)
    const ts = nowIso()
    acc.heldCredits -= hold.amountCredits
    acc.balanceCredits += hold.amountCredits
    acc.updatedAt = ts
    hold.status = 'released'
    hold.resolvedAt = ts

    const entry: CreditLedgerEntry = {
      id: `led_${randomUUID().slice(0, 12)}`,
      subject: hold.subject,
      type: 'release',
      amountCredits: hold.amountCredits,
      balanceAfter: acc.balanceCredits,
      heldAfter: acc.heldCredits,
      projectId: hold.projectId,
      holdId: hold.id,
      idempotencyKey,
      reason,
      metadata: {},
      createdAt: ts,
    }
    this.creditLedger.push(entry)
    this.ledgerByIdempotency.set(idempotencyKey, entry)
    return { hold, entry }
  }

  getCreditStatus(subject: string) {
    return {
      account: this.getOrCreateCreditAccount(subject),
      holds: [...this.creditHolds.values()].filter(h => h.subject === subject),
      ledger: this.creditLedger.filter(l => l.subject === subject),
    }
  }

  // ---- Event Timeline Helpers ----------------------------------------------------------------------------

  private appendEvent(
    project: Project,
    actor: ProjectEvent['actor'],
    payload: ProjectEvent['payload'],
    idempotencyKey?: string,
  ): { event: ProjectEvent; deduplicated: boolean } {
    if (idempotencyKey) {
      const composite = `${project.id}:${idempotencyKey}`
      const existing = this.idempotentEvents.get(composite)
      if (existing) {
        return { event: existing, deduplicated: true }
      }
    }

    const list = this.eventsByProject.get(project.id) ?? []
    const seq = list.length + 1
    const ts = nowIso()
    const event: ProjectEvent = {
      seq,
      id: `evt_${randomUUID().slice(0, 12)}`,
      projectId: project.id,
      actor,
      createdAt: ts,
      payload,
    }
    list.push(event)
    this.eventsByProject.set(project.id, list)

    project.lastEventSeq = seq
    project.updatedAt = ts

    if (idempotencyKey) {
      this.idempotentEvents.set(`${project.id}:${idempotencyKey}`, event)
    }

    if (payload.kind === 'card') {
      this.cardsById.set(payload.cardId, {
        cardId: payload.cardId,
        projectId: project.id,
        card: payload.card,
        status: payload.status,
      })
    }

    // Push live to SSE subscribers.
    const subs = this.sseSubscribers.get(project.id)
    if (subs) {
      const frame = `id: ${event.seq}\nevent: project_event\ndata: ${JSON.stringify(event)}\n\n`
      for (const res of subs) {
        try {
          res.write(frame)
        } catch {
          subs.delete(res)
        }
      }
    }

    return { event, deduplicated: false }
  }

  // ---- HTTP Request Router -------------------------------------------------------------------------------

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const method = (req.method ?? 'GET').toUpperCase()
      const pathname = url.pathname

      if (pathname.startsWith('/api/bridge/v1')) {
        this.requireBridgeAuth(req)
        await this.routeBridge(method, pathname, url, req, res)
        return
      }

      if (pathname.startsWith('/api/container/v1')) {
        await this.routeCustomer(method, pathname, url, req, res)
        return
      }

      sendJson(res, 404, { error: { code: 'not_found', message: `Route not found: ${method} ${pathname}` } })
    } catch (err) {
      if (err instanceof HttpFailure) {
        sendJson(res, err.status, {
          error: { code: err.code, message: err.message, details: err.details },
        })
        return
      }
      const message = err instanceof Error ? err.message : String(err)
      sendJson(res, 400, { error: { code: 'bad_request', message } })
    }
  }

  private requireBridgeAuth(req: IncomingMessage): void {
    const header = req.headers.authorization ?? ''
    if (header !== `Bearer ${this.bridgeToken}`) {
      throw new HttpFailure(401, 'unauthorized', 'Invalid or missing scoped Bearer token')
    }
  }

  private requireSubject(req: IncomingMessage): string {
    const raw = req.headers['x-subject']
    const subject = Array.isArray(raw) ? raw[0] : raw
    if (!subject || !subject.trim()) {
      throw new HttpFailure(401, 'unauthorized', 'Missing tenant subject header (X-Subject)')
    }
    return subject.trim()
  }

  private getProjectOrThrow(projectId: string, expectedSubject?: string): Project {
    const project = this.projects.get(projectId)
    if (!project) {
      throw new HttpFailure(404, 'project_not_found', `Project not found: ${projectId}`)
    }
    if (expectedSubject && project.subject !== expectedSubject) {
      throw new HttpFailure(403, 'forbidden', 'Project belongs to a different subject')
    }
    return project
  }

  // ---- ABP v1 Bridge Routes ------------------------------------------------------------------------------

  private async routeBridge(
    method: string,
    pathname: string,
    url: URL,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    if (method === 'GET' && pathname === '/api/bridge/v1/catalog') {
      sendJson(res, 200, {
        protocolVersion: ABP_PROTOCOL_VERSION,
        catalog: this.catalog,
        container: this.container,
      })
      return
    }

    if (method === 'GET' && pathname === '/api/bridge/v1/projects') {
      const statusParam = url.searchParams.get('status')
      const statuses = statusParam
        ? (statusParam.split(',').filter(Boolean) as ProjectStatus[])
        : null
      const limit = Number(url.searchParams.get('limit') ?? '50')
      let list = [...this.projects.values()]
      if (statuses && statuses.length > 0) {
        const set = new Set(statuses)
        list = list.filter(p => set.has(p.status))
      }
      list.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      sendJson(res, 200, { projects: list.slice(0, Math.max(1, Math.min(100, limit))) })
      return
    }

    // Match /api/bridge/v1/projects/:projectId/...
    const match = pathname.match(/^\/api\/bridge\/v1\/projects\/([^/]+)(\/.*)?$/)
    if (!match) {
      throw new HttpFailure(404, 'not_found', `Bridge route not found: ${method} ${pathname}`)
    }
    const projectId = decodeURIComponent(match[1]!)
    const rest = match[2] ?? ''
    const project = this.getProjectOrThrow(projectId)

    if (method === 'POST' && rest === '/claim') {
      const body = ClaimProjectRequestSchema.parse(await readJsonBody(req))
      const now = Date.now()
      if (
        project.claimedBy &&
        project.claimedBy !== body.agentId &&
        project.leaseExpiresAt &&
        Date.parse(project.leaseExpiresAt) > now
      ) {
        throw new HttpFailure(
          409,
          'already_claimed',
          `Project ${projectId} is currently leased by ${project.claimedBy}`,
        )
      }
      const leaseExpiresAt = new Date(now + body.leaseTtlSeconds * 1000).toISOString()
      project.claimedBy = body.agentId
      project.leaseExpiresAt = leaseExpiresAt
      if (project.status === 'open' || project.status === 'draft') {
        project.status = 'claimed'
      }
      project.updatedAt = nowIso()
      sendJson(res, 200, {
        project,
        leaseTtlSeconds: body.leaseTtlSeconds,
        leaseExpiresAt,
      })
      return
    }

    if (method === 'POST' && rest === '/heartbeat') {
      const body = HeartbeatRequestSchema.parse(await readJsonBody(req))
      if (project.claimedBy && project.claimedBy !== body.agentId) {
        throw new HttpFailure(409, 'lease_owned_by_other', `Project leased by ${project.claimedBy}`)
      }
      const leaseExpiresAt = new Date(Date.now() + body.leaseTtlSeconds * 1000).toISOString()
      project.claimedBy = body.agentId
      project.leaseExpiresAt = leaseExpiresAt
      project.updatedAt = nowIso()
      sendJson(res, 200, {
        projectId: project.id,
        agentId: body.agentId,
        leaseExpiresAt,
      })
      return
    }

    if (method === 'POST' && rest === '/release') {
      const body = ReleaseProjectRequestSchema.parse(await readJsonBody(req))
      if (!project.claimedBy) {
        throw new HttpFailure(409, 'lease_not_active', `Project ${projectId} is not currently claimed`)
      }
      if (project.claimedBy !== body.agentId) {
        throw new HttpFailure(409, 'lease_owned_by_other', `Project leased by ${project.claimedBy}`)
      }
      project.claimedBy = null
      project.leaseExpiresAt = null
      if (project.status === 'claimed') {
        project.status = 'open'
      }
      project.updatedAt = nowIso()
      const actorAgentId = headerStr(req, 'x-agent-id') ?? body.agentId
      this.appendEvent(
        project,
        { role: 'agent', id: actorAgentId },
        {
          kind: 'milestone',
          stageId: project.currentStageId ?? 'handoff',
          label: 'Agent released project lease',
          status: 'in_progress',
          summary: body.reason ?? `Released by ${body.agentId}`,
        },
      )
      sendJson(res, 200, {
        project,
        releasedBy: body.agentId,
      })
      return
    }

    if (method === 'GET' && rest === '/sandbox') {
      const projectFiles = [...this.files.values()]
        .filter(f => f.meta.projectId === project.id)
        .map(f => ({
          ...f.meta,
          downloadPath: `/api/bridge/v1/projects/${encodeURIComponent(project.id)}/sandbox/files/${encodeURIComponent(f.meta.id)}/content`,
        }))

      let vault: { profile: VaultProfile; items: VaultItem[] } | null = null
      if (project.mountedVaultProfileId) {
        const profile = this.vaultProfiles.get(project.mountedVaultProfileId)
        if (profile && profile.subject === project.subject) {
          const items = [...this.vaultItems.values()].filter(i => i.profileId === profile.id)
          vault = { profile, items }
        }
      }

      sendJson(res, 200, { project, files: projectFiles, vault })
      return
    }

    const fileContentMatch = rest.match(/^\/sandbox\/files\/([^/]+)\/content$/)
    if (method === 'GET' && fileContentMatch) {
      const fileId = decodeURIComponent(fileContentMatch[1]!)
      const stored = this.files.get(fileId)
      if (!stored || stored.meta.projectId !== project.id) {
        throw new HttpFailure(404, 'file_not_found', `Sandbox file not found: ${fileId}`)
      }
      res.writeHead(200, {
        'Content-Type': stored.meta.mimeType,
        'Content-Length': String(stored.bytes.byteLength),
        'X-Content-Sha256': stored.meta.sha256,
      })
      res.end(Buffer.from(stored.bytes))
      return
    }

    if (method === 'POST' && rest === '/sandbox/files') {
      const bytes = await readRawBody(req)
      const area = SandboxAreaSchema.parse(headerStr(req, 'x-sandbox-area') ?? 'deliverables')
      const relPath = SafeRelativePathSchema.parse(
        decodeURIComponent(headerStr(req, 'x-sandbox-path') ?? ''),
      )
      const filename = decodeURIComponent(headerStr(req, 'x-sandbox-filename') ?? relPath.split('/').pop() ?? 'file')
      const mimeType = headerStr(req, 'x-sandbox-mime-type') ?? 'application/octet-stream'
      const versionHeader = headerStr(req, 'x-sandbox-version')
      const expectedSha = headerStr(req, 'x-sandbox-sha256')
      const sha256 = createHash('sha256').update(bytes).digest('hex')
      if (expectedSha && expectedSha !== sha256) {
        throw new HttpFailure(400, 'sha256_mismatch', 'Uploaded payload SHA-256 does not match header')
      }
      const meta: SandboxFile = {
        id: `fil_${randomUUID().slice(0, 12)}`,
        projectId: project.id,
        subject: project.subject,
        area,
        path: relPath,
        filename,
        mimeType,
        bytes: bytes.byteLength,
        sha256,
        version: versionHeader ? decodeURIComponent(versionHeader) : undefined,
        uploadedBy: 'agent',
        createdAt: nowIso(),
      }
      this.files.set(meta.id, { meta, bytes })
      sendJson(res, 201, {
        file: {
          ...meta,
          downloadPath: `/api/bridge/v1/projects/${encodeURIComponent(project.id)}/sandbox/files/${encodeURIComponent(meta.id)}/content`,
        },
      })
      return
    }

    if (method === 'GET' && rest === '/events') {
      const afterSeq = Math.max(0, Number(url.searchParams.get('afterSeq') ?? '0'))
      const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit') ?? '100')))
      const all = this.eventsByProject.get(project.id) ?? []
      const filtered = all.filter(e => e.seq > afterSeq)
      const page = filtered.slice(0, limit)
      const lastSeq = page.length > 0 ? page[page.length - 1]!.seq : afterSeq
      sendJson(res, 200, {
        projectId: project.id,
        events: page,
        lastSeq,
        hasMore: filtered.length > limit,
      })
      return
    }

    if (method === 'GET' && rest === '/events/stream') {
      const cursorCandidates = [
        url.searchParams.get('afterSeq'),
        url.searchParams.get('cursor'),
        headerStr(req, 'last-event-id'),
      ]
      let afterSeq = 0
      for (const raw of cursorCandidates) {
        if (!raw) continue
        const n = Number(raw)
        if (Number.isFinite(n) && n > afterSeq) {
          afterSeq = Math.floor(n)
        }
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      })
      res.write(`: connected ${project.id}\n\n`)

      const backlog = (this.eventsByProject.get(project.id) ?? []).filter(e => e.seq > afterSeq)
      for (const evt of backlog) {
        res.write(`id: ${evt.seq}\nevent: project_event\ndata: ${JSON.stringify(evt)}\n\n`)
      }

      let subs = this.sseSubscribers.get(project.id)
      if (!subs) {
        subs = new Set()
        this.sseSubscribers.set(project.id, subs)
      }
      subs.add(res)
      req.on('close', () => {
        subs?.delete(res)
      })
      return
    }

    if (method === 'POST' && rest === '/events') {
      const body = PostAgentEventInputSchema.parse(await readJsonBody(req))
      const agentId = headerStr(req, 'x-agent-id') ?? project.claimedBy ?? 'agent'

      let payload: ProjectEvent['payload']
      if (body.payload.kind === 'card') {
        const cardId = body.payload.cardId ?? `crd_${randomUUID().slice(0, 12)}`
        payload = {
          kind: 'card',
          cardId,
          card: body.payload.card,
          status: 'open',
        }
        if (
          body.payload.card.type === 'clarification_form' ||
          body.payload.card.type === 'approval_gate'
        ) {
          project.status = 'awaiting_customer'
        }
      } else {
        payload = body.payload
        if (body.payload.kind === 'milestone') {
          project.currentStageId = body.payload.stageId
          if (project.status === 'claimed') project.status = 'in_progress'
        }
      }

      const { event, deduplicated } = this.appendEvent(
        project,
        { role: 'agent', id: agentId },
        payload,
        body.idempotencyKey,
      )
      sendJson(res, deduplicated ? 200 : 201, { event, deduplicated })
      return
    }

    if (method === 'POST' && rest === '/deliverables') {
      const body = PublishDeliverablesRequestSchema.parse(await readJsonBody(req))
      const agentId = headerStr(req, 'x-agent-id') ?? project.claimedBy ?? 'agent'
      const deliverables: DeliverableFileRef[] = []

      for (const ref of body.files) {
        const stored = this.files.get(ref.fileId)
        if (!stored || stored.meta.projectId !== project.id) {
          throw new HttpFailure(404, 'file_not_found', `Deliverable file not found: ${ref.fileId}`)
        }
        deliverables.push({
          fileId: stored.meta.id,
          filename: stored.meta.filename,
          path: stored.meta.path,
          mimeType: stored.meta.mimeType,
          bytes: stored.meta.bytes,
          sha256: stored.meta.sha256,
          role: ref.role,
          description: ref.description,
        })
      }

      let settledHold: CreditHold | null = null
      let ledgerEntry: CreditLedgerEntry | null = null
      const holdIdToSettle =
        body.settleHoldId ??
        (this.container.pricingPolicy?.settleOnDeliverablePublish ? project.activeHoldId ?? undefined : undefined)

      if (holdIdToSettle) {
        const settled = this.settleHold(
          holdIdToSettle,
          `Settle hold on deliverable ${body.version} (${project.id})`,
          body.idempotencyKey ? `settle:${body.idempotencyKey}` : `settle:${holdIdToSettle}`,
        )
        settledHold = settled.hold
        ledgerEntry = settled.entry
        if (project.activeHoldId === holdIdToSettle) {
          project.activeHoldId = null
        }
      }

      const projectEvents = this.eventsByProject.get(project.id) ?? []
      const priorDeliverablesCount = projectEvents.filter(
        e => e.payload.kind === 'card' && e.payload.card.type === 'deliverable_bundle',
      ).length
      const priorRevisionRequests = projectEvents.filter(
        e =>
          e.payload.kind === 'card_response' &&
          e.payload.cardType === 'deliverable_bundle' &&
          e.payload.action === 'request_changes',
      ).length
      const outcomeFees = this.container.pricingPolicy?.outcomeFees
      const computedRemaining = outcomeFees
        ? Math.max(0, outcomeFees.includedFreeRevisions - priorRevisionRequests)
        : undefined
      const computedNextFee = outcomeFees
        ? computedRemaining! > 0
          ? 0
          : outcomeFees.revisionRequestCredits
        : undefined

      const cardId = `crd_${randomUUID().slice(0, 12)}`
      const { event } = this.appendEvent(
        project,
        { role: 'agent', id: agentId },
        {
          kind: 'card',
          cardId,
          status: 'open',
          card: {
            type: 'deliverable_bundle',
            version: body.version,
            title: body.title,
            summary: body.summary,
            files: deliverables,
            matrix: body.matrix,
            revisionNumber: body.revisionNumber ?? priorDeliverablesCount,
            includedRevisionsRemaining: body.includedRevisionsRemaining ?? computedRemaining,
            nextRevisionFeeCredits: body.nextRevisionFeeCredits ?? computedNextFee,
            settleHoldId: settledHold?.id,
            settledCredits: settledHold?.amountCredits,
            acceptLabel: 'Accept Deliverables',
            requestChangesLabel: 'Request Changes',
          },
        },
        body.idempotencyKey,
      )
      project.status = 'delivered'
      project.updatedAt = nowIso()

      sendJson(res, 201, {
        event,
        deliverables,
        settledHold,
        ledgerEntry,
      })
      return
    }

    if (method === 'POST' && rest === '/vault-proposals') {
      const body = ProposeVaultRequestSchema.parse(await readJsonBody(req))
      const agentId = headerStr(req, 'x-agent-id') ?? project.claimedBy ?? 'agent'
      const cardId = `crd_${randomUUID().slice(0, 12)}`

      const { event, deduplicated } = this.appendEvent(
        project,
        { role: 'agent', id: agentId },
        {
          kind: 'card',
          cardId,
          status: 'open',
          card: {
            type: 'vault_proposal',
            title: body.title,
            summary: body.summary,
            targetProfileId: body.targetProfileId ?? project.mountedVaultProfileId ?? undefined,
            items: body.items,
            approveAllLabel: 'Save Selected to Vault',
            dismissLabel: 'Skip',
          },
        },
        body.idempotencyKey,
      )
      sendJson(res, deduplicated ? 200 : 201, { event, deduplicated })
      return
    }

    if (method === 'POST' && rest === '/studio-status') {
      const body = UpdateStudioStatusRequestSchema.parse(await readJsonBody(req))
      const studioStatus = StudioStatusSummarySchema.parse({
        state: body.state,
        taskType: body.taskType ?? null,
        summary: body.summary ?? null,
        startedAt: body.startedAt ?? null,
        updatedAt: nowIso(),
      })
      project.studioStatus = studioStatus
      project.updatedAt = nowIso()
      sendJson(res, 200, { project, studioStatus })
      return
    }

    if (method === 'POST' && rest === '/unlock-upload') {
      const body = UnlockUploadRequestSchema.parse(await readJsonBody(req))
      const agentId = headerStr(req, 'x-agent-id') ?? project.claimedBy ?? 'container-runtime'
      project.uploadUnlocked = true
      project.updatedAt = nowIso()
      this.appendEvent(
        project,
        { role: 'system', id: agentId },
        {
          kind: 'milestone',
          stageId: project.currentStageId ?? 'consult',
          label: '材料上传已解锁',
          status: 'completed',
          summary: body.reason?.trim() || '顾问已为您开放材料上传通道，可以直接上传需求文件。',
          lane: 'system',
        },
      )
      sendJson(res, 200, { project })
      return
    }

    throw new HttpFailure(404, 'not_found', `Bridge route not found: ${method} ${pathname}`)
  }

  // ---- Companion Customer Container Routes ---------------------------------------------------------------

  private async routeCustomer(
    method: string,
    pathname: string,
    _url: URL,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    if (method === 'GET' && pathname === '/api/container/v1/definition') {
      sendJson(res, 200, { container: this.container, catalog: this.catalog })
      return
    }

    const subject = this.requireSubject(req)

    if (method === 'GET' && pathname === '/api/container/v1/credits') {
      sendJson(res, 200, this.getCreditStatus(subject))
      return
    }

    if (method === 'POST' && pathname === '/api/container/v1/credits/topup') {
      const body = TopUpCreditsRequestSchema.parse(await readJsonBody(req))
      const entry = this.topUpCredits(subject, body.amountCredits, body.reason, body.idempotencyKey)
      sendJson(res, 201, { account: this.getOrCreateCreditAccount(subject), entry })
      return
    }

    if (method === 'GET' && pathname === '/api/container/v1/vault/profiles') {
      const profiles = [...this.vaultProfiles.values()].filter(p => p.subject === subject)
      sendJson(res, 200, { profiles })
      return
    }

    if (method === 'POST' && pathname === '/api/container/v1/vault/profiles') {
      const body = CreateVaultProfileInputSchema.parse(await readJsonBody(req))
      const ts = nowIso()
      const profile: VaultProfile = {
        id: `vpf_${randomUUID().slice(0, 12)}`,
        subject,
        containerId: this.container.id,
        profileType: body.profileType,
        name: body.name,
        description: body.description,
        metadata: body.metadata,
        createdAt: ts,
        updatedAt: ts,
      }
      this.vaultProfiles.set(profile.id, profile)
      sendJson(res, 201, { profile })
      return
    }

    const vaultProfileMatch = pathname.match(/^\/api\/container\/v1\/vault\/profiles\/([^/]+)(\/items)?$/)
    if (vaultProfileMatch) {
      const profileId = decodeURIComponent(vaultProfileMatch[1]!)
      const isItems = vaultProfileMatch[2] === '/items'
      const profile = this.vaultProfiles.get(profileId)
      if (!profile) throw new HttpFailure(404, 'vault_profile_not_found', `Vault profile not found: ${profileId}`)
      if (profile.subject !== subject) throw new HttpFailure(403, 'forbidden', 'Vault profile belongs to another subject')

      if (method === 'GET' && !isItems) {
        const items = [...this.vaultItems.values()].filter(i => i.profileId === profileId)
        sendJson(res, 200, { profile, items })
        return
      }
      if (method === 'POST' && isItems) {
        const body = UpsertVaultItemInputSchema.parse(await readJsonBody(req))
        const ts = nowIso()
        const item: VaultItem = {
          id: `vit_${randomUUID().slice(0, 12)}`,
          profileId,
          subject,
          category: body.category,
          title: body.title,
          summary: body.summary,
          content: body.content,
          fileIds: body.fileIds,
          tags: body.tags,
          verified: true,
          expiresAt: body.expiresAt ?? null,
          createdAt: ts,
          updatedAt: ts,
        }
        this.vaultItems.set(item.id, item)
        sendJson(res, 201, { item })
        return
      }
    }

    if (method === 'GET' && pathname === '/api/container/v1/projects') {
      const list = [...this.projects.values()].filter(p => p.subject === subject)
      sendJson(res, 200, { projects: list })
      return
    }

    if (method === 'POST' && pathname === '/api/container/v1/projects') {
      const body = CreateProjectInputSchema.parse(await readJsonBody(req))
      if (body.mountedVaultProfileId) {
        const vp = this.vaultProfiles.get(body.mountedVaultProfileId)
        if (!vp || vp.subject !== subject) {
          throw new HttpFailure(403, 'invalid_vault_profile', 'Mounted vault profile does not exist or is not owned by subject')
        }
      }
      const ts = nowIso()
      const workflowMode: WorkflowMode = body.workflowMode ?? 'direct'
      const paymentStatus: PaymentStatus = 'unpaid'
      const uploadUnlocked = workflowMode === 'direct'
      const project: Project = {
        id: `prj_${randomUUID().slice(0, 12)}`,
        containerId: this.container.id,
        subject,
        title: body.title,
        status: 'open',
        workflowMode,
        paymentStatus,
        uploadUnlocked,
        studioStatus: null,
        currentStageId: workflowMode === 'consult' ? 'consult' : (this.container.stages[0]?.id ?? null),
        intakeData: body.intakeData,
        mountedVaultProfileId: body.mountedVaultProfileId ?? null,
        claimedBy: null,
        leaseExpiresAt: null,
        activeHoldId: null,
        lastEventSeq: 0,
        createdAt: ts,
        updatedAt: ts,
      }
      this.projects.set(project.id, project)
      this.eventsByProject.set(project.id, [])
      sendJson(res, 201, { project })
      return
    }

    const projectFileMatch = pathname.match(/^\/api\/container\/v1\/projects\/([^/]+)\/files$/)
    if (method === 'POST' && projectFileMatch) {
      const projectId = decodeURIComponent(projectFileMatch[1]!)
      const project = this.getProjectOrThrow(projectId, subject)
      const bytes = await readRawBody(req)
      const relPath = SafeRelativePathSchema.parse(
        decodeURIComponent(headerStr(req, 'x-sandbox-path') ?? 'input.bin'),
      )
      const filename = decodeURIComponent(headerStr(req, 'x-sandbox-filename') ?? relPath.split('/').pop() ?? 'input.bin')
      const mimeType = headerStr(req, 'x-sandbox-mime-type') ?? 'application/octet-stream'
      const sha256 = createHash('sha256').update(bytes).digest('hex')
      const meta: SandboxFile = {
        id: `fil_${randomUUID().slice(0, 12)}`,
        projectId: project.id,
        subject,
        area: 'inputs',
        path: relPath,
        filename,
        mimeType,
        bytes: bytes.byteLength,
        sha256,
        uploadedBy: 'customer',
        createdAt: nowIso(),
      }
      this.files.set(meta.id, { meta, bytes })
      sendJson(res, 201, { file: meta })
      return
    }

    const projectEventsMatch = pathname.match(/^\/api\/container\/v1\/projects\/([^/]+)\/events$/)
    if (method === 'POST' && projectEventsMatch) {
      const projectId = decodeURIComponent(projectEventsMatch[1]!)
      const project = this.getProjectOrThrow(projectId, subject)
      if (project.status === 'cancelled' || project.status === 'completed') {
        throw new HttpFailure(409, 'project_closed', `Project ${projectId} is already ${project.status}`)
      }
      const raw = (await readJsonBody(req)) as {
        body?: unknown
        format?: unknown
        attachments?: unknown
        idempotencyKey?: unknown
      }
      const attachments = Array.isArray(raw.attachments) ? raw.attachments : []
      const trimmedBody = typeof raw.body === 'string' ? raw.body.trim() : ''
      if (!trimmedBody && attachments.length === 0) {
        throw new HttpFailure(400, 'invalid_message', 'Message body must be a non-empty string')
      }
      const format = raw.format === 'markdown' ? 'markdown' : 'plain'
      const idempotencyKey =
        typeof raw.idempotencyKey === 'string' && raw.idempotencyKey.trim()
          ? raw.idempotencyKey.trim()
          : undefined
      if (project.status === 'awaiting_customer') {
        project.status = 'in_progress'
      }
      const { event, deduplicated } = this.appendEvent(
        project,
        { role: 'customer', id: subject },
        {
          kind: 'text',
          body: trimmedBody || '[语音消息]',
          format,
          attachments,
        },
        idempotencyKey,
      )
      sendJson(res, deduplicated ? 200 : 201, { event, deduplicated })
      return
    }

    const respondMatch = pathname.match(/^\/api\/container\/v1\/projects\/([^/]+)\/cards\/([^/]+)\/respond$/)
    if (method === 'POST' && respondMatch) {
      const projectId = decodeURIComponent(respondMatch[1]!)
      const cardId = decodeURIComponent(respondMatch[2]!)
      const project = this.getProjectOrThrow(projectId, subject)
      if (project.status === 'cancelled' || project.status === 'completed') {
        throw new HttpFailure(409, 'project_closed', `Project ${projectId} is already ${project.status}`)
      }
      const cardRec = this.cardsById.get(cardId)
      if (!cardRec || cardRec.projectId !== project.id) {
        throw new HttpFailure(404, 'card_not_found', `Card not found: ${cardId}`)
      }
      const body = RespondCardRequestSchema.parse(await readJsonBody(req))

      let creditHold: CreditHold | null = null
      let creditLedgerEntry: CreditLedgerEntry | null = null
      let chargedCredits: number | undefined
      const committedVaultItems: VaultItem[] = []

      if (cardRec.card.type === 'approval_gate') {
        const mustHold = Boolean(
          cardRec.card.quote &&
            cardRec.card.quote.credits > 0 &&
            (cardRec.card.requireCreditHold || project.workflowMode === 'consult'),
        )
        if (body.action === 'approve' && mustHold && cardRec.card.quote) {
          const held = this.holdCredits(
            subject,
            project.id,
            cardId,
            cardRec.card.quote.credits,
            `Hold for approval_gate ${cardId}`,
            body.idempotencyKey ? `hold:${body.idempotencyKey}` : `hold:${cardId}`,
          )
          creditHold = held.hold
          creditLedgerEntry = held.entry
          chargedCredits = cardRec.card.quote.credits
          project.activeHoldId = held.hold.id
          project.uploadUnlocked = true
          project.paymentStatus = 'held'
          project.status = 'in_progress'
        } else if (body.action === 'reject') {
          if (project.activeHoldId) {
            this.releaseHold(project.activeHoldId, `Release hold on reject ${cardId}`, `release:${cardId}`)
            project.activeHoldId = null
          }
          project.status = 'cancelled'
        } else if (body.action === 'approve') {
          project.uploadUnlocked = true
          project.paymentStatus = 'paid'
          project.status = 'in_progress'
        } else {
          project.status = 'in_progress'
        }
      } else if (cardRec.card.type === 'clarification_form') {
        project.status = 'in_progress'
      } else if (cardRec.card.type === 'deliverable_bundle' && body.action === 'accept') {
        if (project.activeHoldId) {
          const settled = this.settleHold(
            project.activeHoldId,
            `Settle remaining hold on acceptance (${project.id})`,
            `settle:accept:${cardId}`,
          )
          creditLedgerEntry = settled.entry
          project.activeHoldId = null
        }
        project.status = 'completed'
      } else if (cardRec.card.type === 'deliverable_bundle' && body.action === 'request_changes') {
        if (!body.comment || !body.comment.trim()) {
          throw new HttpFailure(400, 'revision_comment_required', 'Revision feedback comment is required')
        }
        const projectEvents = this.eventsByProject.get(project.id) ?? []
        const priorRequests = projectEvents.filter(
          e =>
            e.payload.kind === 'card_response' &&
            e.payload.cardType === 'deliverable_bundle' &&
            e.payload.action === 'request_changes',
        ).length
        const outcomeFees = this.container.pricingPolicy?.outcomeFees
        const revisionFee = outcomeFees
          ? priorRequests < outcomeFees.includedFreeRevisions
            ? 0
            : outcomeFees.revisionRequestCredits
          : 0
        if (body.expectedCredits !== undefined && body.expectedCredits !== revisionFee) {
          throw new HttpFailure(
            409,
            'fee_mismatch',
            `Expected ${body.expectedCredits} credits but authoritative revision fee is ${revisionFee}`,
            { expectedCredits: body.expectedCredits, actualCredits: revisionFee },
          )
        }
        if (revisionFee > 0) {
          if (project.activeHoldId) {
            throw new HttpFailure(409, 'active_hold_exists', 'An unresolved credit hold already exists on this project')
          }
          const held = this.holdCredits(
            subject,
            project.id,
            cardId,
            revisionFee,
            `Escrow hold for revision request on ${cardRec.card.version}`,
            body.idempotencyKey
              ? `hold:${body.idempotencyKey}`
              : `hold:rev:${cardId}:${project.lastEventSeq}`,
          )
          creditHold = held.hold
          creditLedgerEntry = held.entry
          project.activeHoldId = held.hold.id
        }
        chargedCredits = revisionFee
        project.status = 'in_progress'
      } else if (cardRec.card.type === 'vault_proposal' && body.action === 'commit_vault') {
        const selectedIds = new Set(
          body.approvedItemIds && body.approvedItemIds.length > 0
            ? body.approvedItemIds
            : cardRec.card.items.map(i => i.proposalItemId),
        )
        let targetProfileId = cardRec.card.targetProfileId ?? project.mountedVaultProfileId
        if (!targetProfileId || !this.vaultProfiles.has(targetProfileId)) {
          const ts = nowIso()
          const autoProfile: VaultProfile = {
            id: `vpf_${randomUUID().slice(0, 12)}`,
            subject,
            containerId: this.container.id,
            profileType: this.container.vaultSchema?.profileType ?? 'default',
            name: `${subject} Vault`,
            metadata: {},
            createdAt: ts,
            updatedAt: ts,
          }
          this.vaultProfiles.set(autoProfile.id, autoProfile)
          targetProfileId = autoProfile.id
          project.mountedVaultProfileId = autoProfile.id
        }

        const ts = nowIso()
        for (const proposal of cardRec.card.items) {
          if (!selectedIds.has(proposal.proposalItemId)) continue
          const item: VaultItem = {
            id: `vit_${randomUUID().slice(0, 12)}`,
            profileId: targetProfileId,
            subject,
            category: proposal.category,
            title: proposal.title,
            summary: proposal.summary,
            content: proposal.content,
            fileIds: proposal.sourceFileIds,
            tags: proposal.tags,
            verified: true,
            expiresAt: proposal.expiresAt ?? null,
            createdAt: ts,
            updatedAt: ts,
          }
          this.vaultItems.set(item.id, item)
          committedVaultItems.push(item)
        }
      }

      cardRec.status = 'responded'
      const { event } = this.appendEvent(
        project,
        { role: 'customer', id: subject },
        {
          kind: 'card_response',
          cardId,
          cardType: cardRec.card.type,
          action: body.action,
          values: body.values,
          approvedItemIds: body.approvedItemIds,
          attachmentFileIds: body.attachmentFileIds,
          chargedCredits,
          comment: body.comment,
          creditHoldId: creditHold?.id,
          vaultCommitIds: committedVaultItems.length > 0 ? committedVaultItems.map(i => i.id) : undefined,
        },
        body.idempotencyKey,
      )

      sendJson(res, 200, {
        event,
        creditHold,
        creditLedgerEntry,
        committedVaultItems,
      })
      return
    }

    throw new HttpFailure(404, 'not_found', `Customer route not found: ${method} ${pathname}`)
  }
}

function nowIso(): string {
  return new Date().toISOString()
}

function headerStr(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name.toLowerCase()]
  if (Array.isArray(value)) return value[0]
  return value
}

async function readRawBody(req: IncomingMessage): Promise<Uint8Array> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
  }
  const combined = Buffer.concat(chunks)
  return new Uint8Array(combined.buffer, combined.byteOffset, combined.byteLength)
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const raw = await readRawBody(req)
  if (raw.byteLength === 0) return {}
  return JSON.parse(Buffer.from(raw).toString('utf8'))
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = Buffer.from(JSON.stringify(payload))
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.byteLength),
  })
  res.end(body)
}
