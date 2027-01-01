import {
  MaterialsLandedEventBodySchema,
  type CardStatus,
  type CardType,
  type MilestoneStatus,
  type ProjectEvent,
  type TurnStatusState,
  type UiComponentStatus,
  type UiComponentType,
} from '@agentrouter-top/container-protocol'

const componentTypes: Record<CardType, UiComponentType> = {
  clarification_form: 'form',
  approval_gate: 'choice',
  analysis_report: 'report',
  deliverable_bundle: 'artifact',
  vault_proposal: 'vault_proposal',
}

const componentStatuses: Record<CardStatus, UiComponentStatus> = {
  responded: 'resolved',
  expired: 'dismissed',
  superseded: 'superseded',
  open: 'open',
}

const milestoneToTurnStatus: Record<MilestoneStatus, TurnStatusState> = {
  started: 'running',
  in_progress: 'running',
  completed: 'done',
  blocked: 'failed',
}

function isCleanHumanText(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (!trimmed) return false
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return false
  return true
}

export function parseEventsFormatParam(url: URL): 'raw' | 'v2' {
  const normalized = url.searchParams.get('normalized')
  return url.searchParams.get('format') === 'v2' || normalized === '1' || normalized === 'true'
    ? 'v2'
    : 'raw'
}

/**
 * Strict customer-facing allowlist projection for `format=v2` event streams.
 * ONLY permits the 6 customer-facing kinds:
 *   1. `text` (normalizing `meta.eventKind === 'materials_landed'` -> `materials_landed`; drops internal whispers)
 *   2. `materials_landed`
 *   3. `ui_component` (including legacy `card` normalized to `ui_component`)
 *   4. `ui_interaction` (including legacy `card_response` normalized to `ui_interaction`)
 *   5. `system_notice`
 *   6. `turn_status` (including clean non-JSON human-readable `milestone` normalized to `turn_status`)
 * Everything else (`team_activity`, `turn_trace`, `coordinator_receipt`, `subagent_tree`, `agent_handoff`,
 * `agent_challenge`, `canvas_activity`, `file_updated`, `annotation*`, etc.) returns `null` and is dropped.
 */
export function normalizeProjectEventForStream(event: ProjectEvent): ProjectEvent | null {
  const { payload } = event

  if (payload.kind === 'text') {
    const meta = payload.meta
    if (meta && (meta.internal === true || meta.whisper === true || meta.visibility === 'internal')) {
      return null
    }
    if (meta?.eventKind === 'materials_landed') {
      const files = Array.isArray(meta.files) ? meta.files : payload.attachments ?? []
      const destinationLabel =
        typeof meta.destinationLabel === 'string' && meta.destinationLabel
          ? meta.destinationLabel.slice(0, 120)
          : meta.destination === 'personal_space'
            ? '我的资料'
            : '当前空间'
      const landed = MaterialsLandedEventBodySchema.safeParse({
        kind: 'materials_landed',
        batchId: meta.batchId ?? event.id,
        destination: meta.destination ?? 'project',
        destinationLabel,
        fileCount: meta.fileCount ?? files.length,
        folderNames: meta.folderNames,
        files,
      })
      return landed.success ? { ...event, payload: landed.data } : event
    }
    return event
  }

  if (payload.kind === 'materials_landed') {
    return event
  }

  if (payload.kind === 'ui_component') {
    return event
  }

  if (payload.kind === 'card') {
    const { card, cardId, status } = payload
    const interactive = card.type !== 'analysis_report'
    const summary = card.type === 'clarification_form' ? card.description : card.summary
    return {
      ...event,
      payload: {
        kind: 'ui_component',
        componentId: cardId,
        componentType: componentTypes[card.type],
        title: card.title.slice(0, 300),
        summary: summary?.slice(0, 4000),
        interactive,
        requiresBell: interactive,
        status: componentStatuses[status],
        props: { ...card, legacyCardType: card.type },
      },
    }
  }

  if (payload.kind === 'ui_interaction') {
    return event
  }

  if (payload.kind === 'card_response') {
    return {
      ...event,
      payload: {
        kind: 'ui_interaction',
        componentId: payload.cardId,
        componentType: componentTypes[payload.cardType],
        action: payload.action,
        values: payload.values,
        selectedIds: payload.approvedItemIds,
        comment: payload.comment,
      },
    }
  }

  if (payload.kind === 'system_notice') {
    return event
  }

  if (payload.kind === 'turn_status') {
    return event
  }

  if (payload.kind === 'milestone') {
    if (!isCleanHumanText(payload.label)) return null
    const detail = isCleanHumanText(payload.summary) ? payload.summary.trim().slice(0, 240) : undefined
    return {
      ...event,
      payload: {
        kind: 'turn_status',
        turnId: `milestone:${payload.stageId}`.slice(0, 128),
        status: milestoneToTurnStatus[payload.status],
        label: payload.label.trim().slice(0, 120),
        ...(detail ? { detail } : {}),
        ...(payload.lane ? { lane: payload.lane } : {}),
      },
    }
  }

  // Strict allowlist: drop all internal telemetry & non-customer event kinds on format=v2
  return null
}

export function projectEventsForV2Stream(events: readonly ProjectEvent[]): ProjectEvent[] {
  const out: ProjectEvent[] = []
  for (const evt of events) {
    const projected = normalizeProjectEventForStream(evt)
    if (projected) out.push(projected)
  }
  return out
}
