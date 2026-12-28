// In-Process Per-Project Coalesced SSE Hub (`sse-project-hub.ts`).
// Eliminates the O(N_tabs) Postgres polling cliff by sharing ONE coalesced background poller
// and ONE `eventsBus` listener per active `projectId`, with an instant `< 5ms` local wakeup
// hook (`notifyProjectEvent(projectId)`) and automatic zero-leak teardown on last disconnect.
import type { EventEmitter } from 'node:events'
import type { Pool } from 'pg'
import type { ProjectEvent } from '@agentrouter-top/container-protocol'
import { buildManualReleaseEventFilter, isLiveTeamBoardSseEvent } from './event-hydration.ts'

export interface SseHubStoreLike {
  readonly pool: Pool
  readonly eventsBus: EventEmitter
  getEvents(
    projectId: string,
    options?: {
      afterSeq?: number
      limit?: number
    },
  ): Promise<{
    projectId: string
    events: ProjectEvent[]
    lastSeq: number
    hasMore: boolean
  }>
}

export interface SseProjectSubscriber {
  lastSentSeq: number
  initialSynced: boolean
  readonly isCustomerNonOperator: boolean
  readonly liveTeamBoardEntitled: boolean
  isManualReleaseActive(): boolean
  isClosed(): boolean
  deliverEvent(evt: ProjectEvent): void
  deliverSynced(lastSeq: number): void
}

interface ProjectChannelState {
  readonly projectId: string
  readonly subscribers: Set<SseProjectSubscriber>
  readonly pollIntervalMs: number
  pollTimer: ReturnType<typeof setInterval> | null
  readonly onBusEvent: () => void
  microtaskQueued: boolean
  polling: boolean
  pollRequested: boolean
}

// Active hubs indexed by `projectId` ONLY while >= 1 subscriber is attached (auto-pruned on empty).
const activeHubsByProject = new Map<string, Set<SseProjectHub>>()

function registerActiveHubProject(projectId: string, hub: SseProjectHub): void {
  let set = activeHubsByProject.get(projectId)
  if (!set) {
    set = new Set<SseProjectHub>()
    activeHubsByProject.set(projectId, set)
  }
  set.add(hub)
}

function unregisterActiveHubProject(projectId: string, hub: SseProjectHub): void {
  const set = activeHubsByProject.get(projectId)
  if (!set) return
  set.delete(hub)
  if (set.size === 0) {
    activeHubsByProject.delete(projectId)
  }
}

/**
 * Fast-path local wakeup hook: immediately wakes all in-process coalesced SSE channels
 * watching `projectId` so local writes fan out in `< 5ms` via ONE shared DB read.
 */
export function notifyProjectEvent(projectId: string): void {
  const hubs = activeHubsByProject.get(projectId)
  if (!hubs || hubs.size === 0) return
  for (const hub of [...hubs]) {
    hub.notifyProject(projectId)
  }
}

export class SseProjectHub {
  private readonly store: SseHubStoreLike
  private readonly channels = new Map<string, ProjectChannelState>()

  constructor(store: SseHubStoreLike) {
    this.store = store
  }

  subscribe(
    projectId: string,
    subscriber: SseProjectSubscriber,
    options: { pollIntervalMs: number },
  ): () => void {
    const pollIntervalMs = Math.max(50, Math.floor(options.pollIntervalMs || 1000))
    let channel = this.channels.get(projectId)
    if (!channel) {
      const onBusEvent = () => {
        this.schedulePoll(projectId)
      }
      channel = {
        projectId,
        subscribers: new Set<SseProjectSubscriber>(),
        pollIntervalMs,
        pollTimer: null,
        onBusEvent,
        microtaskQueued: false,
        polling: false,
        pollRequested: false,
      }
      channel.pollTimer = setInterval(() => {
        void this.runPoll(channel!)
      }, pollIntervalMs)
      channel.pollTimer.unref?.()
      this.store.eventsBus.on(`project:${projectId}`, onBusEvent)
      this.channels.set(projectId, channel)
      registerActiveHubProject(projectId, this)
    }

    channel.subscribers.add(subscriber)
    // Coalesce burst connections in the same tick into ONE initial DB poll.
    this.schedulePoll(projectId)

    let unsubscribed = false
    return () => {
      if (unsubscribed) return
      unsubscribed = true
      const current = this.channels.get(projectId)
      if (!current) return
      current.subscribers.delete(subscriber)
      if (current.subscribers.size === 0) {
        this.teardownChannel(current)
      }
    }
  }

  notifyProject(projectId: string): void {
    this.schedulePoll(projectId)
  }

  getActiveProjectCount(): number {
    return this.channels.size
  }

  getSubscriberCount(projectId: string): number {
    return this.channels.get(projectId)?.subscribers.size ?? 0
  }

  hasActivePoller(projectId: string): boolean {
    return this.channels.get(projectId)?.pollTimer !== null && this.channels.has(projectId)
  }

  private teardownChannel(channel: ProjectChannelState): void {
    if (channel.pollTimer) {
      clearInterval(channel.pollTimer)
      channel.pollTimer = null
    }
    this.store.eventsBus.off(`project:${channel.projectId}`, channel.onBusEvent)
    this.channels.delete(channel.projectId)
    unregisterActiveHubProject(channel.projectId, this)
  }

  private schedulePoll(projectId: string): void {
    const channel = this.channels.get(projectId)
    if (!channel || channel.subscribers.size === 0) return
    if (channel.polling) {
      channel.pollRequested = true
      return
    }
    if (channel.microtaskQueued) return
    channel.microtaskQueued = true
    queueMicrotask(() => {
      channel.microtaskQueued = false
      if (this.channels.get(projectId) !== channel || channel.subscribers.size === 0) return
      void this.runPoll(channel)
    })
  }

  private async runPoll(channel: ProjectChannelState): Promise<void> {
    if (channel.subscribers.size === 0) {
      this.teardownChannel(channel)
      return
    }
    if (channel.polling) {
      channel.pollRequested = true
      return
    }
    channel.polling = true
    try {
      while (channel.subscribers.size > 0 && this.channels.get(channel.projectId) === channel) {
        channel.pollRequested = false

        // Prune any closed subscribers before computing min cursor.
        for (const sub of [...channel.subscribers]) {
          if (sub.isClosed()) {
            channel.subscribers.delete(sub)
          }
        }
        if (channel.subscribers.size === 0) {
          this.teardownChannel(channel)
          break
        }

        let minSeq = Infinity
        for (const sub of channel.subscribers) {
          if (sub.lastSentSeq < minSeq) minSeq = sub.lastSentSeq
        }
        const afterSeq = Number.isFinite(minSeq) ? Math.max(0, minSeq) : 0

        const page = await this.store.getEvents(channel.projectId, {
          afterSeq,
          limit: 100,
        })

        // Compute manual-release working-area filter AT MOST ONCE per page if any subscriber needs it.
        let manualReleaseFilter: ((evt: ProjectEvent) => boolean) | null = null
        if (page.events.length > 0) {
          let needsManualFilter = false
          for (const sub of channel.subscribers) {
            if (!sub.isClosed() && sub.isCustomerNonOperator && sub.isManualReleaseActive()) {
              needsManualFilter = true
              break
            }
          }
          if (needsManualFilter) {
            manualReleaseFilter = await buildManualReleaseEventFilter(
              this.store.pool,
              channel.projectId,
            )
          }
        }

        for (const sub of [...channel.subscribers]) {
          if (sub.isClosed()) {
            channel.subscribers.delete(sub)
            continue
          }
          const applyManualFilter =
            manualReleaseFilter !== null && sub.isCustomerNonOperator && sub.isManualReleaseActive()

          for (const evt of page.events) {
            if (sub.isClosed()) break
            if (evt.seq <= sub.lastSentSeq) continue
            sub.lastSentSeq = evt.seq
            if (applyManualFilter && !manualReleaseFilter!(evt)) {
              continue
            }
            if (
              sub.isCustomerNonOperator &&
              !sub.liveTeamBoardEntitled &&
              isLiveTeamBoardSseEvent(evt)
            ) {
              continue
            }
            sub.deliverEvent(evt)
          }

          if (!sub.isClosed() && page.lastSeq > sub.lastSentSeq) {
            sub.lastSentSeq = page.lastSeq
          }

          if (!page.hasMore && !channel.pollRequested && !sub.initialSynced && !sub.isClosed()) {
            sub.initialSynced = true
            sub.deliverSynced(sub.lastSentSeq)
          }
        }

        if (channel.subscribers.size === 0) {
          this.teardownChannel(channel)
          break
        }
        if (!page.hasMore && !channel.pollRequested) {
          break
        }
      }
    } catch {
      // Transient DB errors will retry on the next coalesced poll tick or wakeup unless empty.
    } finally {
      channel.polling = false
      if (channel.subscribers.size === 0 && this.channels.get(channel.projectId) === channel) {
        this.teardownChannel(channel)
      }
    }
  }
}

const storeHubs = new WeakMap<object, SseProjectHub>()

export function getSseProjectHub(store: SseHubStoreLike): SseProjectHub {
  let hub = storeHubs.get(store)
  if (!hub) {
    hub = new SseProjectHub(store)
    storeHubs.set(store, hub)
  }
  return hub
}
