// Shared client state & workflow phase derivation orchestrator for Warm Service Studio (Website 2).
// Preserves the single mutable `state` singleton and 100% export parity across domain slices.

import { hydrateQueuedMessages } from './state/queue-persistence.js'

export * from './state/store.js'
export * from './state/formatters.js'
export * from './state/project-slice.js'
export * from './state/billing-quota.js'
export * from './state/workflow-chat.js'
export * from './state/queue-persistence.js'
export * from './state/telemetry-tasks-swarm.js'
export * from './state/telemetry-hydrate.js'

// Hydrate persisted queued messages safely on initial module evaluation (no-op in Node without localStorage)
hydrateQueuedMessages()
