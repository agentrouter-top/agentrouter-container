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
            void onSendMessage?.(item.body, { prioritySteer: true, quote: item.quote })
          }
        },
        onEdit: (item) => {
          removeQueuedMessage(item.id, storageOverride, state)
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
      await onSendMessage?.(next.body, { fromQueue: true, quote: next.quote })
      return true
    } finally {
      drainingQueue = false
      syncFromState()
    }
  }

  return { q3Queue, drainNextQueuedMessage }
}
