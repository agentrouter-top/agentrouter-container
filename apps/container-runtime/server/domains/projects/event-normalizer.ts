import {
  MaterialsLandedEventBodySchema,
  type CardStatus,
  type CardType,
  type ProjectEvent,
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

export function parseEventsFormatParam(url: URL): 'raw' | 'v2' {
  const normalized = url.searchParams.get('normalized')
  return url.searchParams.get('format') === 'v2' || normalized === '1' || normalized === 'true'
    ? 'v2'
    : 'raw'
}

export function normalizeProjectEventForStream(event: ProjectEvent): ProjectEvent {
  const { payload } = event
  if (payload.kind === 'text' && payload.meta?.eventKind === 'materials_landed') {
    const { meta } = payload
    const files = Array.isArray(meta.files) ? meta.files : payload.attachments ?? []
    const destinationLabel = typeof meta.destinationLabel === 'string' && meta.destinationLabel
      ? meta.destinationLabel.slice(0, 120)
      : meta.destination === 'personal_space' ? '我的资料' : '当前空间'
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
  return event
}
