// Fail-closed customer `approval_gate` verification guard for mutating Mini-Program
// and Customer-Server Ops actions (`container_mp_upload`, `container_ops_execute`).
import type { GetEventsResponse, ProjectEvent } from '@agentrouter-top/container-protocol'

export type ApprovalGuardErrorCode =
  | 'approval_required'
  | 'approval_not_found'
  | 'approval_invalid_card_type'
  | 'approval_card_inactive'
  | 'approval_expired'
  | 'approval_pending'
  | 'approval_rejected'

export class ApprovalGuardError extends Error {
  readonly code: ApprovalGuardErrorCode
  readonly projectId: string
  readonly approvalCardId: string

  constructor(
    code: ApprovalGuardErrorCode,
    message: string,
    projectId: string,
    approvalCardId: string,
  ) {
    super(message)
    this.name = 'ApprovalGuardError'
    this.code = code
    this.projectId = projectId
    this.approvalCardId = approvalCardId
  }
}

export interface ApprovalEventsClient {
  getEvents: (
    projectId: string,
    options?: { afterSeq?: number; limit?: number },
  ) => Promise<GetEventsResponse>
}

export interface VerifyApprovalOptions {
  now?: () => Date
  maxPages?: number
  pageLimit?: number
}

export interface VerifiedApprovalResult {
  approved: true
  projectId: string
  approvalCardId: string
  cardSeq: number
  responseSeq: number
  cardTitle: string
  approvedAt: string
  approvedBy: string
  comment?: string
}

const DECISIVE_ACTIONS = new Set(['approve', 'reject', 'request_revision', 'dismiss'])

async function fetchProjectEventsBounded(
  client: ApprovalEventsClient,
  projectId: string,
  maxPages: number,
  pageLimit: number,
): Promise<ProjectEvent[]> {
  const all: ProjectEvent[] = []
  let afterSeq = 0
  for (let page = 0; page < maxPages; page += 1) {
    const res = await client.getEvents(projectId, { afterSeq, limit: pageLimit })
    if (res.events.length === 0) break
    all.push(...res.events)
    if (!res.hasMore) break
    const nextSeq = res.lastSeq > afterSeq
      ? res.lastSeq
      : Math.max(...res.events.map((ev) => ev.seq))
    if (nextSeq <= afterSeq) break
    afterSeq = nextSeq
  }
  return all
}

export async function verifyApprovalGateCard(
  client: ApprovalEventsClient,
  projectId: string,
  rawApprovalCardId: string | undefined | null,
  options: VerifyApprovalOptions = {},
): Promise<VerifiedApprovalResult> {
  const approvalCardId = rawApprovalCardId?.trim() ?? ''
  if (!approvalCardId) {
    throw new ApprovalGuardError(
      'approval_required',
      'Mutating action blocked: an approved `approval_gate` card (`approvalCardId`) is required.',
      projectId,
      '',
    )
  }

  const now = options.now ?? (() => new Date())
  const maxPages = Math.max(1, Math.min(options.maxPages ?? 20, 50))
  const pageLimit = Math.max(10, Math.min(options.pageLimit ?? 500, 1000))
  const events = await fetchProjectEventsBounded(client, projectId, maxPages, pageLimit)

  let cardEvent: ProjectEvent | null = null
  for (const ev of events) {
    if (ev.payload.kind === 'card' && ev.payload.cardId === approvalCardId) {
      cardEvent = ev
    }
  }

  if (!cardEvent || cardEvent.payload.kind !== 'card') {
    throw new ApprovalGuardError(
      'approval_not_found',
      `Mutating action blocked: approval card "${approvalCardId}" was not found in project timeline.`,
      projectId,
      approvalCardId,
    )
  }

  if (cardEvent.payload.card.type !== 'approval_gate') {
    throw new ApprovalGuardError(
      'approval_invalid_card_type',
      `Mutating action blocked: card "${approvalCardId}" has type "${cardEvent.payload.card.type}", expected "approval_gate".`,
      projectId,
      approvalCardId,
    )
  }

  if (cardEvent.payload.status === 'expired' || cardEvent.payload.status === 'superseded') {
    throw new ApprovalGuardError(
      'approval_card_inactive',
      `Mutating action blocked: approval card "${approvalCardId}" is "${cardEvent.payload.status}".`,
      projectId,
      approvalCardId,
    )
  }

  const card = cardEvent.payload.card
  if (card.expiresAt) {
    const expiresMs = Date.parse(card.expiresAt)
    if (Number.isFinite(expiresMs) && expiresMs <= now().getTime()) {
      throw new ApprovalGuardError(
        'approval_expired',
        `Mutating action blocked: approval card "${approvalCardId}" expired at ${card.expiresAt}.`,
        projectId,
        approvalCardId,
      )
    }
  }

  if (card.approvalStatus === 'rejected') {
    throw new ApprovalGuardError(
      'approval_rejected',
      `Mutating action blocked: approval card "${approvalCardId}" is marked rejected.`,
      projectId,
      approvalCardId,
    )
  }

  let latestDecision: ProjectEvent | null = null
  for (const ev of events) {
    if (ev.seq <= cardEvent.seq) continue
    if (ev.payload.kind !== 'card_response') continue
    if (ev.payload.cardId !== approvalCardId) continue
    if (ev.payload.cardType !== 'approval_gate') continue
    if (DECISIVE_ACTIONS.has(ev.payload.action)) {
      latestDecision = ev
    }
  }

  if (!latestDecision || latestDecision.payload.kind !== 'card_response') {
    throw new ApprovalGuardError(
      'approval_pending',
      `Mutating action blocked: approval card "${approvalCardId}" has not been approved by the customer yet.`,
      projectId,
      approvalCardId,
    )
  }

  if (latestDecision.payload.action !== 'approve') {
    throw new ApprovalGuardError(
      'approval_rejected',
      `Mutating action blocked: latest decision on approval card "${approvalCardId}" is "${latestDecision.payload.action}", not "approve".`,
      projectId,
      approvalCardId,
    )
  }

  return {
    approved: true,
    projectId,
    approvalCardId,
    cardSeq: cardEvent.seq,
    responseSeq: latestDecision.seq,
    cardTitle: card.title,
    approvedAt: latestDecision.createdAt,
    approvedBy: latestDecision.actor.name || latestDecision.actor.role,
    ...(latestDecision.payload.comment ? { comment: latestDecision.payload.comment } : {}),
  }
}
