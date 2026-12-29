// Layer 2b Q3 Persistent Message Queue & Auto-Drain Controller (`v5-stream`).

import {
  getQueuedMessagesForProject,
  removeQueuedMessage,
} from '../../modules/state.js'
import { createQ3Queue } from './q3-queue.js'

export function createStreamQueueController({
  layer2Mount,
  doc,
  storageOverride,
  state,
  getProjectId,
  isEngineRunning,
  isUserStopped,
  clearStoppedLatch,
  onSteerQueued,
  onSendMessage,
  onEditInComposer,
  syncFromState,
}) {
  let drainingQueue = false

  const q3Queue = layer2Mount
    ? createQ3Queue({
        mountEl: layer2Mount,
        doc,
        onSendNow: (item) => {
          clearStoppedLatch()
          removeQueuedMessage(item.id, storageOverride, state)
          syncFromState()
          if (typeof onSteerQueued === 'function') {
            void onSteerQueued(item)
          } else {
            const replyToSeq = item.replyToSeq ?? item.quote?.replyToSeq ?? null
            const replyToExcerpt = item.replyToExcerpt ?? item.quote?.replyToExcerpt ?? null
            void onSendMessage?.(item.body, {
              prioritySteer: true,
              quote: item.quote,
              ...(replyToSeq ? { replyToSeq } : {}),
              ...(replyToExcerpt ? { replyToExcerpt } : {}),
            })
          }
        },
        onEdit: (item) => {
          removeQueuedMessage(item.id, storageOverride, state)
          if (item.quote) state.activeQuote = { ...item.quote }
          onEditInComposer(item.body)
          syncFromState()
        },
        onDelete: (item) => {
          removeQueuedMessage(item.id, storageOverride, state)
          syncFromState()
        },
      })
    : null

  async function drainNextQueuedMessage() {
    if (drainingQueue || isUserStopped() || isEngineRunning()) return false
    const pid = getProjectId()
    const items = getQueuedMessagesForProject(pid, state.queuedMessages)
    if (items.length === 0) return false
    const next = items[0]
    drainingQueue = true
    try {
      removeQueuedMessage(next.id, storageOverride, state)
      syncFromState({ skipDrain: true })
      const replyToSeq = next.replyToSeq ?? next.quote?.replyToSeq ?? null
      const replyToExcerpt = next.replyToExcerpt ?? next.quote?.replyToExcerpt ?? null
      await onSendMessage?.(next.body, {
        fromQueue: true,
        quote: next.quote,
        ...(replyToSeq ? { replyToSeq } : {}),
        ...(replyToExcerpt ? { replyToExcerpt } : {}),
      })
      return true
    } finally {
      drainingQueue = false
      syncFromState()
    }
  }

  return { q3Queue, drainNextQueuedMessage }
}
