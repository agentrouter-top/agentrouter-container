import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

// @ts-expect-error Untyped browser ESM module tested in Node
import * as api from '../web/modules/api.js'
import {
  A4_HEIGHT_PX,
  A4_WIDTH_PX,
  V5_QUEUED_MESSAGES_STORAGE_KEY,
  clearQueuedMessages,
  computeA4FitScale,
  enqueueQueuedMessage,
  getChatProjectId,
  getPreviewProjectId,
  getQueuedMessagesForProject,
  hydrateQueuedMessages,
  hydrateStudioSpecialistsIntoV5State,
  hydrateV5EventIntoState,
  hydrateV5EventsBatch,
  markAllCrossProjectNotificationsRead,
  markCrossProjectNotificationRead,
  removeQueuedMessage,
  resetV5TurnTelemetryState,
  setActiveLeftTab,
  setActiveSpace,
  setInlineRatingState,
  state,
  syncChatAndPreviewProject,
  updateQueuedMessage,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/modules/state.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createProjectSession, shouldTriggerMetaRefreshForEvent } from '../web/views/project-session.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.resolve(__dirname, '..', 'web')

function makeJsonResponse(status: number, body: unknown, headers: Record<string, string> = {}) {
  const hdrs = new Map<string, string>([['content-type', 'application/json']])
  for (const [k, v] of Object.entries(headers)) hdrs.set(k.toLowerCase(), v)
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k: string) => hdrs.get(k.toLowerCase()) ?? null },
    json: async () => body,
    text: async () => JSON.stringify(body),
  }
}

function makeMemoryStorage() {
  const map = new Map<string, string>()
  return {
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => {
      map.set(k, String(v))
    },
    removeItem: (k: string) => {
      map.delete(k)
    },
    clear: () => map.clear(),
  }
}

function resetV5State() {
  syncChatAndPreviewProject({ project: null, files: [], annotations: [], masterDoc: null })
  resetV5TurnTelemetryState()
  state.projects = []
  state.events = []
  state.lastSeq = 0
  state.closeSse = null
  state.sseStatus = 'idle'
  state.sseConnectionState = 'connected'
  state.sseReconnectAttempt = 0
  state.sseReconnectNextRetryAt = null
  state.sseRecoveredAt = null
  state.studioStatus = null
  state.activeSpace = 'repo'
  state.personalSpaceFiles = []
  state.personalSpaceGroups = []
  state.personalSpaceLooseFiles = []
  state.personalSpaceTotalBytes = 0
  state.personalSpaceUploadErrors = []
  state.railCollapsed = false
  state.railSearchQuery = ''
  state.activeLeftTab = 'brief'
  state.activeReadme = null
  state.a4ZoomMode = 'fit'
  state.a4ZoomScale = 1.0
  state.marginNotesVisible = true
  state.activePreviewFile = null
  state.activeVersionDiff = null
  state.queuedMessages = []
  state.inlineRatingState = 'hidden'
  state.inlineRatingScore = null
  state.inlineRatingTrigger = null
  state.crossProjectNotifications = []
  state.previewUpdatedProjectIds = {}
  state.viewMode = 'workroom'
  state.layer = 'workroom'
}

describe('XuZhang V5 Frontend Shared Contract Foundation', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
    resetV5State()
  })

  it('exposes every V5 client API endpoint from V5_MODULE_CONTRACTS §7 with abort & retry support', async () => {
    const calls: Array<{ url: string; method: string; body?: unknown; headers?: Record<string, string> }> = []
    let readmeAttempts = 0

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const method = init?.method || 'GET'
        calls.push({
          url,
          method,
          body: init?.body,
          headers: init?.headers as Record<string, string> | undefined,
        })

        if (url === '/api/personal-space/files' && method === 'GET') {
          return makeJsonResponse(200, {
            ownerSubject: 'usr_1',
            totalFiles: 1,
            totalBytes: 128,
            groups: [],
            looseFiles: [{ id: 'spf_1', filename: 'notes.pdf', previewKind: 'pdf' }],
            files: [{ id: 'spf_1', filename: 'notes.pdf', previewKind: 'pdf' }],
          })
        }
        if (url === '/api/personal-space/upload' && method === 'POST') {
          const pathHeader = decodeURIComponent(
            ((init?.headers as Record<string, string>)?.['X-Space-Path'] || ''),
          )
          if (pathHeader.includes('too-big')) {
            return makeJsonResponse(413, {
              error: { code: 'file_too_large', message: '超过单文件上限 (50 MB)' },
            })
          }
          return makeJsonResponse(201, {
            file: { id: 'spf_new', path: pathHeader, filename: pathHeader.split('/').pop(), previewKind: 'pdf' },
            uploaded: [{ id: 'spf_new', path: pathHeader }],
            totalFiles: 2,
            errors: [],
          })
        }
        if (url === '/api/personal-space/files/spf_1' && method === 'DELETE') {
          return makeJsonResponse(200, { deleted: true, id: 'spf_1' })
        }
        if (url === '/api/projects/prj_1/files/import-shared' && method === 'POST') {
          return makeJsonResponse(201, { file: { id: 'fil_linked' } })
        }
        if (url === '/api/projects/prj_1/readme' && method === 'GET') {
          readmeAttempts += 1
          if (readmeAttempts === 1) {
            return makeJsonResponse(503, { error: { code: 'upstream_unavailable', message: 'busy' } })
          }
          return makeJsonResponse(200, {
            projectId: 'prj_1',
            title: '测试工程',
            markdown: '# 测试工程\n',
            source: 'file',
            version: 'v0.3',
          })
        }
        if (url === '/api/projects/prj_1/readme' && method === 'PUT') {
          return makeJsonResponse(200, { projectId: 'prj_1', version: 'v0.4', fileId: 'fil_readme' })
        }
        if (url === '/api/projects/prj_1/versions' && method === 'GET') {
          return makeJsonResponse(200, { projectId: 'prj_1', currentVersion: 'v0.4', versions: [] })
        }
        if (url === '/api/projects/prj_1/versions/ver_2/diff?compareTo=ver_1' && method === 'GET') {
          return makeJsonResponse(200, {
            projectId: 'prj_1',
            fromVersion: 'ver_1',
            toVersion: 'ver_2',
            stats: { added: 3, removed: 1 },
            lines: [],
          })
        }
        if (url === '/api/projects/prj_1/versions/ver_1/restore' && method === 'POST') {
          return makeJsonResponse(201, { ok: true, restoredFromVersion: 'v0.1', newVersion: 'v0.5' })
        }
        if (url === '/api/feedback/rating' && method === 'POST') {
          return makeJsonResponse(201, { ok: true, feedback: { id: 'fbk_1', rating: 5 }, deduplicated: false })
        }
        if (url === '/api/feedback' && method === 'POST') {
          return makeJsonResponse(201, { ok: true, feedback: { id: 'fbk_2' }, deduplicated: false })
        }
        if (url.startsWith('/api/feedback?') && method === 'GET') {
          return makeJsonResponse(200, { summary: { totalCount: 2 }, items: [], pagination: { limit: 20, offset: 0, hasMore: false } })
        }
        if (url === '/api/projects' && method === 'POST') {
          return makeJsonResponse(201, { project: { id: 'prj_zero', title: '零资料项目' } })
        }
        if (url === '/api/projects' && method === 'GET') {
          return makeJsonResponse(200, {
            projects: [{ id: 'prj_zero', title: '零资料项目', fileCount: 1, hasReadme: true, latestVersion: 'v0.1' }],
          })
        }
        return makeJsonResponse(404, { error: 'not_found' })
      }),
    )

    // Personal Space APIs
    const ps = await api.listPersonalSpaceFiles()
    expect(ps.totalFiles).toBe(1)

    expect(api.buildPersonalSpaceContentUrl('spf_1')).toBe('/api/personal-space/files/spf_1/content')
    expect(api.buildPersonalSpaceContentUrl('spf_1', { download: true })).toBe(
      '/api/personal-space/files/spf_1/content?download=1',
    )

    const goodFile = new File(['hello'], 'brief.pdf', { type: 'application/pdf' })
    Object.defineProperty(goodFile, 'webkitRelativePath', { value: '补充件/brief.pdf' })
    const badFile = new File(['big'], 'too-big.pdf', { type: 'application/pdf' })
    const upRes = await api.uploadPersonalSpaceFiles([goodFile, badFile], { maxRetries: 0 })
    expect(upRes.uploaded).toHaveLength(1)
    expect(upRes.errors).toHaveLength(1)
    expect(upRes.errors[0].code).toBe('file_too_large')
    expect(upRes.errors[0].retryable).toBe(false)
    expect(upRes.errors[0].filename).toBe('too-big.pdf')

    const delRes = await api.deletePersonalSpaceFile('spf_1')
    expect(delRes.deleted).toBe(true)

    const linkRes = await api.linkPersonalSpaceFileToProject('prj_1', 'spf_1')
    expect(linkRes.file.id).toBe('fil_linked')

    // README with transient 503 retry -> 200
    const readme = await api.getProjectReadme('prj_1', { retries: 2, sleepFn: async () => {} })
    expect(readme.version).toBe('v0.3')
    expect(readmeAttempts).toBe(2)

    // AbortSignal rejects cleanly before hitting fetch
    const ac = new AbortController()
    ac.abort()
    await expect(api.getProjectVersions('prj_1', { signal: ac.signal })).rejects.toMatchObject({
      name: 'AbortError',
    })

    // README update, Versions, Diff, Restore
    const updatedReadme = await api.updateProjectReadme('prj_1', {
      markdown: '# Updated',
      version: 'v0.4',
      summary: '同步目录',
    })
    expect(updatedReadme.version).toBe('v0.4')

    const versions = await api.getProjectVersions('prj_1')
    expect(versions.currentVersion).toBe('v0.4')

    const diff = await api.getProjectVersionDiff('prj_1', 'ver_2', 'ver_1')
    expect(diff.stats).toEqual({ added: 3, removed: 1 })

    const restored = await api.restoreProjectVersion('prj_1', 'ver_1')
    expect(restored.newVersion).toBe('v0.5')

    // Experience rating client-side validation + POST
    await expect(api.submitExperienceRating({ projectId: 'prj_1', rating: 6 })).rejects.toMatchObject({
      code: 'invalid_rating',
      status: 400,
    })
    const rated = await api.submitExperienceRating({
      projectId: 'prj_1',
      rating: 5,
      comment: 'A4 预览顺手',
      trigger: 'delivery_closeout',
    })
    expect(rated.ok).toBe(true)

    const fbk = await api.submitUserFeedback({
      projectId: 'prj_1',
      category: 'feature_request',
      summary: '希望支持快捷键切换版本',
    })
    expect(fbk.ok).toBe(true)

    const inbox = await api.listFeedbackInbox({ limit: 20, category: 'praise', minRating: 4 })
    expect(inbox.summary.totalCount).toBe(2)
    expect(calls.some((c) => c.url === '/api/feedback?limit=20&category=praise&minRating=4')).toBe(true)

    // Zero-file project creation & enriched repo listing
    const created = await api.createZeroFileProject({ title: '零资料项目' })
    expect(created.project.id).toBe('prj_zero')
    const zeroBody = JSON.parse(
      String(calls.find((c) => c.url === '/api/projects' && c.method === 'POST')?.body || '{}'),
    )
    expect(zeroBody).toMatchObject({ title: '零资料项目', zeroFile: true, workflowMode: 'direct' })

    const repos = await api.listEngineeringRepos()
    expect(repos.projects[0]).toMatchObject({
      id: 'prj_zero',
      fileCount: 1,
      hasReadme: true,
      latestVersion: 'v0.1',
    })
  })

  it('persists queuedMessages across page refreshes in localStorage and supports A4 scaling & V5 state helpers', () => {
    const storage = makeMemoryStorage()

    const q1 = enqueueQueuedMessage({ id: 'q_1', projectId: 'prj_a', body: '顺便把 SLA 改成 15 分钟' }, storage)
    const q2 = enqueueQueuedMessage({ id: 'q_2', projectId: 'prj_a', body: '加上 18 人驻场承诺' }, storage)
    expect(q1?.id).toBe('q_1')
    expect(q2?.id).toBe('q_2')
    expect(storage.getItem(V5_QUEUED_MESSAGES_STORAGE_KEY)).toContain('SLA')

    // Simulate full browser reload: wipe in-memory state, rehydrate from localStorage
    state.queuedMessages = []
    const hydrated = hydrateQueuedMessages(storage)
    expect(hydrated).toHaveLength(2)
    expect(getQueuedMessagesForProject('prj_a')).toHaveLength(2)
    expect(getQueuedMessagesForProject('prj_b')).toHaveLength(0)

    // Edit (✎) & Delete (×) persist cleanly
    updateQueuedMessage('q_1', { body: '顺便把 SLA 改成 10 分钟' }, storage)
    expect(state.queuedMessages[0].body).toBe('顺便把 SLA 改成 10 分钟')
    const removed = removeQueuedMessage('q_2', storage)
    expect(removed?.id).toBe('q_2')
    expect(hydrateQueuedMessages(storage)).toHaveLength(1)

    clearQueuedMessages('prj_a', storage)
    expect(storage.getItem(V5_QUEUED_MESSAGES_STORAGE_KEY)).toBeNull()

    // Exact Rigid A4 scaling math
    expect(A4_WIDTH_PX).toBe(794)
    expect(A4_HEIGHT_PX).toBe(1123)
    expect(computeA4FitScale(700, true)).toBe(0.64)
    expect(computeA4FitScale(700, false)).toBe(0.84)
    expect(computeA4FitScale(1400, true)).toBe(1.0)
    expect(computeA4FitScale(400, true)).toBe(0.45)

    // State enum guards
    expect(setActiveSpace('personal')).toBe('personal')
    expect(setActiveSpace('invalid')).toBe('personal')
    expect(setActiveLeftTab('swarm')).toBe('swarm')
    expect(setActiveLeftTab('unknown')).toBe('swarm')
    expect(setInlineRatingState('followup', { score: 4, trigger: 'milestone_idle' })).toBe('followup')
    expect(state.inlineRatingScore).toBe(4)
  })

  it('decouples Left Preview switching (Repo A <-> Repo B <-> Personal Space) from Right 40% SSE stream, queuedMessages, and composer draft', async () => {
    const dispatched: Array<{ type: string; detail: unknown }> = []
    const prevWin = globalThis.window
    ;(globalThis as unknown as { window: unknown }).window = {
      innerWidth: 1440,
      dispatchEvent: (e: { type: string; detail: unknown }) => {
        dispatched.push({ type: e.type, detail: e.detail })
        return true
      },
    }

    try {
      const projA = { id: 'prj_a', title: '工程仓库 A', status: 'in_progress' }
      const projB = { id: 'prj_b', title: '工程仓库 B', status: 'delivered' }
      syncChatAndPreviewProject({ project: projA, files: [], annotations: [] })
      const originalEvents = [{ seq: 1, actor: { role: 'customer' }, payload: { kind: 'text', body: '主对话消息' } }]
      state.events = originalEvents
      state.lastSeq = 1
      const closeSseSpy = vi.fn()
      state.closeSse = closeSseSpy
      const storage = makeMemoryStorage()
      enqueueQueuedMessage({ id: 'q_keep', projectId: 'prj_a', body: '保留排队消息' }, storage)
      hydrateV5EventIntoState({
        seq: 2,
        createdAt: '2026-12-26T02:00:00.000Z',
        payload: {
          kind: 'team_activity',
          taskType: 'cli_thought',
          dispatchId: 'th_keep',
          status: 'working',
          targetScope: 'ms:4200',
          targetSection: '正在校核主文档参数…',
          summary: '正在校核主文档参数…',
        },
      })

      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
          if (url === '/api/container/v1/projects/prj_b') {
            return makeJsonResponse(200, { project: projB, files: [{ id: 'f_b', filename: 'b.docx' }], events: [], annotations: [] })
          }
          if (url === '/api/projects/prj_b/readme') {
            return makeJsonResponse(200, { projectId: 'prj_b', title: '工程仓库 B', markdown: '# B', source: 'file', version: 'v0.2' })
          }
          if (url === '/api/personal-space/files') {
            return makeJsonResponse(200, {
              ownerSubject: 'usr_1',
              totalFiles: 2,
              totalBytes: 2048,
              groups: [{ folder: '补充件', fileCount: 2, files: [] }],
              looseFiles: [],
              files: [{ id: 'spf_1', filename: '批注.jpg', previewKind: 'image' }],
            })
          }
          return makeJsonResponse(404, { error: 'not_found' })
        }),
      )

      const session = createProjectSession({
        workspaceCanvas: { hasUnsavedChanges: () => false, switchPreviewProject: vi.fn() },
        renderCanvasProjectTabs: vi.fn(),
        updateOpenCanvasButton: vi.fn(),
        updateSpaceTriggerBadges: vi.fn(),
        renderCurrentStudioDrawer: vi.fn(),
      })

      // 1. Switch Repo A -> Repo B
      await session.switchPreviewProject('prj_b')
      expect(state.activeSpace).toBe('repo')
      expect(getPreviewProjectId()).toBe('prj_b')
      expect(state.activeReadme?.version).toBe('v0.2')

      // 2. Switch Repo B -> Personal Space
      await session.switchPreviewSpace('personal')
      expect(state.activeSpace).toBe('personal')
      expect(state.personalSpaceFiles).toHaveLength(1)

      // 3. Switch Personal Space -> Repo B
      await session.switchPreviewSpace('repo')
      expect(state.activeSpace).toBe('repo')
      expect(getPreviewProjectId()).toBe('prj_b')

      // Right 40% persistent single-conversation invariants MUST stay 100% untouched!
      expect(getChatProjectId()).toBe('prj_a')
      expect(state.activeProjectId).toBe('prj_a')
      expect(state.events).toBe(originalEvents)
      expect(state.lastSeq).toBe(1)
      expect(closeSseSpy).not.toHaveBeenCalled()
      expect(state.queuedMessages).toHaveLength(1)
      expect(state.queuedMessages[0].id).toBe('q_keep')
      expect(state.s2dProcessRowsById.th_keep?.summary).toBe('正在校核主文档参数…')
      expect(dispatched.filter((d) => d.type === 'xuzhang:preview-space-change')).toHaveLength(3)
    } finally {
      ;(globalThis as unknown as { window: unknown }).window = prevWin
    }
  })

  it('wires SSE canvas_focus, reconnect countdown + recovered status, cross-project notifications, and full team_activity/specialists V5 hydration', async () => {
    vi.useFakeTimers()
    const dispatched: Array<{ type: string; detail: Record<string, unknown> }> = []
    const prevWin = globalThis.window
    ;(globalThis as unknown as { window: unknown }).window = {
      innerWidth: 1440,
      dispatchEvent: (e: { type: string; detail: Record<string, unknown> }) => {
        dispatched.push({ type: e.type, detail: e.detail })
        return true
      },
    }

    const instances: Array<{
      url: string
      onopen: (() => void) | null
      onerror: ((err: unknown) => void) | null
      emit: (name: string, payload: unknown) => void
      close: () => void
    }> = []

    class MockEventSource {
      url: string
      onopen: (() => void) | null = null
      onerror: ((err: unknown) => void) | null = null
      private listeners = new Map<string, Array<(msg: { data: string }) => void>>()
      constructor(url: string) {
        this.url = url
        instances.push(this)
      }
      addEventListener(name: string, fn: (msg: { data: string }) => void) {
        const list = this.listeners.get(name) ?? []
        list.push(fn)
        this.listeners.set(name, list)
      }
      emit(name: string, payload: unknown) {
        for (const fn of this.listeners.get(name) ?? []) {
          fn({ data: JSON.stringify(payload) })
        }
      }
      close() {}
    }

    const prevES = globalThis.EventSource
    ;(globalThis as unknown as { EventSource: unknown }).EventSource = MockEventSource
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => makeJsonResponse(200, { events: [], project: { id: 'prj_chat', title: '主工程' }, files: [] })),
    )

    try {
      const chatProj = { id: 'prj_chat', title: '主工程', status: 'in_progress' }
      syncChatAndPreviewProject({ project: chatProj, files: [] })

      const session = createProjectSession({
        renderTeamOpsSurfaces: vi.fn(),
        renderTimeline: vi.fn(),
        refreshFrontdeskIndicator: vi.fn(),
        renderCurrentStudioDrawer: vi.fn(),
        renderWorkroomChrome: vi.fn(),
        refreshCreditsAndSync: vi.fn(async () => {}),
        refreshProjectsOnly: vi.fn(async () => {}),
        workspaceCanvas: { upsertAnnotation: vi.fn(), invalidateBufferCache: vi.fn(), notifyFileUpdated: vi.fn() },
        renderComposerStagedBar: vi.fn(),
      })

      session.connectWorkroomSse('prj_chat')
      expect(instances).toHaveLength(1)
      instances[0]!.onopen?.()
      expect(state.sseConnectionState).toBe('connected')

      // 1. SSE event: canvas_focus -> updates V5 left canvas state + dispatches xuzhang:canvas-focus
      instances[0]!.emit('canvas_focus', {
        focusId: 'foc_abc123',
        projectId: 'prj_chat',
        view: 'doc',
        fileId: 'fil_99',
        basename: '技术方案总稿_v2.4.docx',
        section: '§4.2',
        page: 86,
        highlight: '18 人本地化全时驻场运维团队',
      })
      const focusEvt = dispatched.find((d) => d.type === 'xuzhang:canvas-focus')
      expect(focusEvt?.detail).toMatchObject({
        focusId: 'foc_abc123',
        view: 'doc',
        fileId: 'fil_99',
        section: '§4.2',
        page: 86,
      })
      expect(state.activeLeftTab).toBe('doc')
      expect(state.activePreviewFile?.id).toBe('fil_99')

      // 2. SSE disconnect -> reconnecting with backoff countdown -> reconnect -> recovered!
      instances[0]!.onerror?.(new Error('network drop'))
      expect(state.sseConnectionState).toBe('reconnecting')
      const reconnectingEvt = dispatched.filter((d) => d.type === 'xuzhang:sse-status').at(-1)
      expect(reconnectingEvt?.detail).toMatchObject({
        state: 'reconnecting',
        status: 'reconnecting',
        recovered: false,
      })
      expect(Number(reconnectingEvt?.detail.remainingSeconds)).toBeGreaterThanOrEqual(1)

      await vi.advanceTimersByTimeAsync(2000)
      expect(instances.length).toBeGreaterThanOrEqual(2)
      instances.at(-1)!.onopen?.()
      expect(state.sseConnectionState).toBe('connected')
      const recoveredEvt = dispatched.filter((d) => d.type === 'xuzhang:sse-status').at(-1)
      expect(recoveredEvt?.detail).toMatchObject({
        state: 'connected',
        status: 'recovered',
        recovered: true,
      })

      // 3. Hydrate team_activity (cli_thought, process_event, canvas_focus, feedback, background_tasks, swarm_snapshot, swarm_post)
      instances.at(-1)!.emit('project_event', {
        seq: 10,
        createdAt: '2026-12-26T02:10:00.000Z',
        payload: {
          kind: 'team_activity',
          taskType: 'cli_thought',
          dispatchId: 'th_1',
          waveId: 'turn_1',
          status: 'working',
          targetScope: 'ms:4500',
          targetSection: '正在比对补遗条款…',
          summary: '正在比对补遗条款…',
        },
      })
      expect(state.s2dProcessRowsById.th_1).toMatchObject({
        kind: 'thought',
        status: 'running',
        durationMs: 4500,
      })

      // In-place update on same eventId th_1 -> done!
      instances.at(-1)!.emit('project_event', {
        seq: 11,
        createdAt: '2026-12-26T02:10:12.000Z',
        payload: {
          kind: 'team_activity',
          taskType: 'cli_thought',
          dispatchId: 'th_1',
          waveId: 'turn_1',
          status: 'done',
          targetScope: 'ms:16500',
          targetSection: '已完成补遗条款比对',
          summary: '已完成补遗条款比对',
        },
      })
      expect(state.s2dProcessRowOrder.filter((id: string) => id === 'th_1')).toHaveLength(1)
      expect(state.s2dProcessRowsById.th_1).toMatchObject({
        kind: 'thought',
        status: 'done',
        durationMs: 16500,
      })

      instances.at(-1)!.emit('project_event', {
        seq: 12,
        createdAt: '2026-12-26T02:10:15.000Z',
        payload: {
          kind: 'team_activity',
          taskType: 'process_event',
          dispatchId: 'pe_msg_1',
          status: 'done',
          targetScope: 'message_subagent|done|已联络 1 位专才|620',
          targetSection: 'tech-writer',
          summary: '已通知补充 18 人驻场条款',
        },
      })
      expect(state.s2dProcessRowsById.pe_msg_1).toMatchObject({
        kind: 'message_subagent',
        status: 'done',
        verb: '已联络 1 位专才',
        durationMs: 620,
      })

      instances.at(-1)!.emit('project_event', {
        seq: 13,
        createdAt: '2026-12-26T02:10:16.000Z',
        payload: {
          kind: 'team_activity',
          taskType: 'feedback',
          dispatchId: 'fbk_evt_1',
          status: 'done',
          targetScope: 'feedback|done|已提交改进反馈|',
          summary: '已提交改进反馈 (不含项目原文)',
        },
      })
      expect(state.s2dProcessRowsById.fbk_evt_1).toMatchObject({
        kind: 'feedback',
        status: 'done',
        verb: '已提交改进反馈',
      })

      instances.at(-1)!.emit('project_event', {
        seq: 14,
        createdAt: '2026-12-26T02:10:18.000Z',
        payload: {
          kind: 'team_activity',
          taskType: 'swarm_snapshot',
          summary: JSON.stringify({
            swarmId: 'sw_1',
            title: '技术标联合编审',
            postCount: 283,
            overview: { percent: 80, doneMilestones: 4, totalMilestones: 5, streams: [{ name: '技术章', done: 3, total: 4 }] },
            roster: [{ name: 'writer-a', model: 'Astra 6.3', status: 'working', lastPostAgo: '1m' }],
            completedFolded: ['analyst-1'],
            posts: [{ seq: 282, time: '14:20', who: 'writer-a', tag: 'done', preview: '完成第4章', detail: '完成第4章全部表格' }],
          }),
        },
      })
      instances.at(-1)!.emit('project_event', {
        seq: 15,
        createdAt: '2026-12-26T02:10:22.000Z',
        payload: {
          kind: 'team_activity',
          taskType: 'swarm_post',
          summary: JSON.stringify({
            seq: 283,
            time: '14:22',
            who: 'qa-1',
            tag: 'pass',
            preview: '核验 PASS',
            detail: '全部 18 人条款核验 PASS',
          }),
        },
      })
      expect(state.swarmBoardState?.postCount).toBe(283)
      expect(state.swarmBoardState?.posts.map((p: { seq: number }) => p.seq)).toEqual([282, 283])

      // 4. StudioStatusSummary.specialists hydration (strict clickable: primitive === 'swarm')
      instances.at(-1)!.emit('studio_status', {
        projectId: 'prj_chat',
        studioStatus: {
          state: 'running',
          updatedAt: '2026-12-26T02:10:25.000Z',
          specialists: [
            { role: 'sw_main', label: '标书专家团', state: 'working', taskType: 'swarm|283', dispatchId: '2026-12-26T02:05:00.000Z', summary: '讨论推进中' },
            { role: 'tw_1', label: '条款核对组', state: 'working', taskType: 'teamwork|', dispatchId: '2026-12-26T02:07:00.000Z', summary: '协同核验中…' },
            { role: 'ag_1', label: '核价专员', state: 'queued', taskType: 'agent|Astra 6.3', dispatchId: '2026-12-26T02:08:00.000Z', summary: '等待回执中…' },
            { role: 'cr_1', label: '截标巡检', state: 'working', taskType: 'cron|21:17:40', dispatchId: '2026-12-26T02:00:00.000Z', summary: '持续值守' },
          ],
        },
      })
      expect(state.backgroundTasks).toHaveLength(4)
      const byPrim = new Map(state.backgroundTasks.map((t: { primitive: string }) => [t.primitive, t]))
      expect(byPrim.get('swarm')).toMatchObject({ name: '标书专家团', clickable: true, postCount: 283 })
      expect(byPrim.get('teamwork')).toMatchObject({ name: '条款核对组', clickable: false })
      expect(byPrim.get('agent')).toMatchObject({ name: '核价专员', model: 'Astra 6.3', state: 'waiting', clickable: false })
      expect(byPrim.get('cron')).toMatchObject({ name: '截标巡检', model: '21:17:40', clickable: false })

      // 5. Cross-project background completion notification -> xuzhang:cross-project-notify
      session.reconcileCrossProjectCompletions([
        { id: 'prj_chat', title: '主工程', status: 'in_progress', studioStatus: { state: 'running' } },
        { id: 'prj_bg', title: '可研报告', status: 'in_progress', studioStatus: { state: 'running' } },
      ])
      session.reconcileCrossProjectCompletions([
        { id: 'prj_chat', title: '主工程', status: 'in_progress', studioStatus: { state: 'running' } },
        { id: 'prj_bg', title: '可研报告', status: 'delivered', studioStatus: { state: 'idle' }, primaryDocFileId: 'fil_bg1' },
      ])
      const notifyEvt = dispatched.find((d) => d.type === 'xuzhang:cross-project-notify')
      expect(notifyEvt?.detail).toMatchObject({
        projectId: 'prj_bg',
        projectTitle: '可研报告',
        read: false,
      })
      expect(state.crossProjectNotifications).toHaveLength(1)
      markCrossProjectNotificationRead(state.crossProjectNotifications[0].id)
      expect(state.crossProjectNotifications[0].read).toBe(true)
      markAllCrossProjectNotificationsRead()

      // Batch replay helper
      const batch = hydrateV5EventsBatch(state.events, state.studioStatus)
      expect(batch.s2dProcessRowsById.th_1?.status).toBe('done')
      expect(batch.backgroundTasks).toHaveLength(4)

      state.closeSse?.()
    } finally {
      ;(globalThis as unknown as { window: unknown }).window = prevWin
      ;(globalThis as unknown as { EventSource: unknown }).EventSource = prevES
    }
  })

  it('locks V5 Misty Alabaster tokens in tokens.css (zero backdrop-filter) and Wave 2 mount hooks in index.html', async () => {
    const [tokensCss, indexHtml, stylesCss] = await Promise.all([
      readFile(path.join(WEB_DIR, 'styles', 'tokens.css'), 'utf8'),
      readFile(path.join(WEB_DIR, 'index.html'), 'utf8'),
      readFile(path.join(WEB_DIR, 'styles.css'), 'utf8'),
    ])

    const requiredTokens = [
      '--v5-desk: #F6F5F9;',
      '--v5-rail: #FAF9FC;',
      '--v5-paper: #FFFFFF;',
      '--v5-ink: #151320;',
      '--v5-indigo: #5B4D96;',
      '--v5-hairline: #ECEAF4;',
      '--v5-a4-w: 794px;',
      '--v5-a4-h: 1123px;',
      '--v5-rail-w: 212px;',
      '--v5-rail-w-compact: 196px;',
    ]
    for (const token of requiredTokens) {
      expect(tokensCss, `missing locked V5 token: ${token}`).toContain(token)
    }
    expect(tokensCss.toLowerCase()).not.toContain('backdrop-filter')

    // All 4 Wave 2 modular mount slots in index.html
    expect(indexHtml).toContain('data-v5-module="v5-shell"')
    expect(indexHtml).toContain('data-v5-module="v5-canvas"')
    expect(indexHtml).toContain('data-v5-module="v5-swarm"')
    expect(indexHtml).toContain('data-v5-module="v5-stream"')

    // Placeholder comments for all 4 Wave 2 modules in styles.css
    expect(stylesCss).toContain('v5-shell')
    expect(stylesCss).toContain('v5-canvas')
    expect(stylesCss).toContain('v5-swarm')
    expect(stylesCss).toContain('v5-stream')
  })

  it('eliminates SSE telemetry -> refreshActiveProjectMeta storm, coalesces substantive refreshes (>=400ms + in-flight lock), batches rAF UI syncs & appends 2,000 events in O(1)', async () => {
    vi.useFakeTimers()
    const dispatched: Array<{ type: string; detail: Record<string, unknown> }> = []
    const rafQueue: Array<() => void> = []
    let nextRafId = 1

    const prevWin = globalThis.window
    const prevES = globalThis.EventSource
    const prevRaf = globalThis.requestAnimationFrame
    const prevCancelRaf = globalThis.cancelAnimationFrame

    ;(globalThis as unknown as { window: unknown }).window = {
      innerWidth: 1440,
      dispatchEvent: (e: { type: string; detail: Record<string, unknown> }) => {
        dispatched.push({ type: e.type, detail: e.detail })
        return true
      },
    }
    ;(globalThis as unknown as { requestAnimationFrame: unknown }).requestAnimationFrame = (cb: () => void) => {
      rafQueue.push(cb)
      return nextRafId++
    }
    ;(globalThis as unknown as { cancelAnimationFrame: unknown }).cancelAnimationFrame = () => {}

    const flushRaf = () => {
      const batch = rafQueue.splice(0)
      for (const cb of batch) cb()
    }

    const instances: Array<{
      onopen: (() => void) | null
      emit: (name: string, payload: unknown) => void
      close: () => void
    }> = []
    class MockES {
      onopen: (() => void) | null = null
      onerror: ((err: unknown) => void) | null = null
      private listeners = new Map<string, Array<(msg: { data: string }) => void>>()
      constructor() { instances.push(this) }
      addEventListener(name: string, fn: (msg: { data: string }) => void) {
        const list = this.listeners.get(name) ?? []
        list.push(fn)
        this.listeners.set(name, list)
      }
      emit(name: string, payload: unknown) {
        for (const fn of this.listeners.get(name) ?? []) fn({ data: JSON.stringify(payload) })
      }
      close() {}
    }
    ;(globalThis as unknown as { EventSource: unknown }).EventSource = MockES

    let detailFetchCount = 0
    const pendingGate: { release: (() => void) | null } = { release: null }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === '/api/container/v1/projects/prj_storm') {
          detailFetchCount += 1
          if (pendingGate.release === null && detailFetchCount === 2) {
            await new Promise<void>((resolve) => {
              pendingGate.release = resolve
            })
          }
          return makeJsonResponse(200, {
            project: { id: 'prj_storm', title: 'Storm Test', status: 'in_progress' },
            files: [{ id: 'f_1', filename: 'a.docx' }],
            events: [],
            annotations: [],
          })
        }
        return makeJsonResponse(200, { events: [] })
      }),
    )

    try {
      // Pure predicate unit checks
      for (const telemetryKind of ['team_activity', 'turn_trace', 'cli_thought', 'cli_action', 'coordinator_receipt', 'subagent_tree']) {
        expect(shouldTriggerMetaRefreshForEvent({ payload: { kind: telemetryKind } })).toBe(false)
      }
      for (const substantiveKind of ['file_updated', 'deliverable', 'card', 'card_response', 'milestone', 'annotation_resolution']) {
        expect(shouldTriggerMetaRefreshForEvent({ payload: { kind: substantiveKind } })).toBe(true)
      }
      expect(shouldTriggerMetaRefreshForEvent({ actor: { role: 'agent' }, payload: { kind: 'text', body: 'done' } })).toBe(true)
      expect(shouldTriggerMetaRefreshForEvent({ actor: { role: 'customer' }, payload: { kind: 'text', body: 'hi' } })).toBe(false)

      syncChatAndPreviewProject({ project: { id: 'prj_storm', title: 'Storm Test', status: 'in_progress' }, files: [] })
      const renderTimeline = vi.fn()
      const renderTeamOpsSurfaces = vi.fn()
      const notifyFileUpdated = vi.fn()

      const session = createProjectSession({
        renderTeamOpsSurfaces,
        renderTimeline,
        refreshFrontdeskIndicator: vi.fn(),
        renderCurrentStudioDrawer: vi.fn(),
        renderWorkroomChrome: vi.fn(),
        refreshCreditsAndSync: vi.fn(async () => {}),
        refreshProjectsOnly: vi.fn(async () => {}),
        workspaceCanvas: { upsertAnnotation: vi.fn(), invalidateBufferCache: vi.fn(), notifyFileUpdated },
        renderComposerStagedBar: vi.fn(),
      })

      session.connectWorkroomSse('prj_storm')
      instances[0]!.onopen?.()

      // 1. Burst 50 telemetry events in 1 animation frame -> ZERO /projects/:id fetches & coalesced into 1 rAF sync!
      for (let seq = 1; seq <= 50; seq += 1) {
        instances[0]!.emit('project_event', {
          seq,
          createdAt: '2026-12-26T08:00:00.000Z',
          payload: {
            kind: 'team_activity',
            taskType: 'turn_trace',
            dispatchId: 'trace_frontdesk_1',
            summary: JSON.stringify({ rows: [{ id: `r_${seq}`, kind: 'read', status: 'done', verb: '查阅了文件', summary: `file_${seq}` }] }),
          },
        })
      }
      // Also emit coordinator_receipt & subagent_tree
      instances[0]!.emit('project_event', { seq: 51, createdAt: '2026-12-26T08:00:01.000Z', payload: { kind: 'coordinator_receipt', stage: 'working' } })
      instances[0]!.emit('project_event', { seq: 52, createdAt: '2026-12-26T08:00:02.000Z', payload: { kind: 'subagent_tree', nodes: [] } })

      flushRaf()
      await vi.advanceTimersByTimeAsync(1000)

      expect(detailFetchCount).toBe(0)
      expect(dispatched.filter((d) => d.type === 'xuzhang:v5-state-sync')).toHaveLength(1)
      expect(renderTimeline).toHaveBeenCalledTimes(1)

      // 2. Burst 4 substantive events (`file_updated` x3 + agent `text` reply) within 100ms -> coalesced into 1 single fetch after >= 400ms!
      instances[0]!.emit('project_event', { seq: 53, payload: { kind: 'file_updated', fileId: 'f_1', version: 'v1' } })
      instances[0]!.emit('project_event', { seq: 54, payload: { kind: 'file_updated', fileId: 'f_2', version: 'v1' } })
      instances[0]!.emit('project_event', { seq: 55, payload: { kind: 'file_updated', fileId: 'f_3', version: 'v1' } })
      instances[0]!.emit('project_event', { seq: 56, actor: { role: 'agent' }, payload: { kind: 'text', body: '已完成更新' } })

      await vi.advanceTimersByTimeAsync(350)
      expect(detailFetchCount).toBe(0) // still debouncing (< 400ms)
      await vi.advanceTimersByTimeAsync(150)
      expect(detailFetchCount).toBe(1) // coalesced single fetch!
      expect(notifyFileUpdated).toHaveBeenCalledTimes(3)
      flushRaf()

      // 3. In-flight lock deduplicates concurrent direct refreshActiveProjectMeta() calls
      const p1 = session.refreshActiveProjectMeta()
      const p2 = session.refreshActiveProjectMeta()
      const p3 = session.refreshActiveProjectMeta()
      expect(detailFetchCount).toBe(2) // only 1 in-flight fetch started
      pendingGate.release?.()
      await Promise.all([p1, p2, p3])
      // 1 in-flight + at most 1 coalesced trailing refresh (NOT 3!)
      expect(detailFetchCount).toBe(3)

      // 4. O(1) monotonic insertion handles 2,000 events cleanly in order + rejects duplicates + handles out-of-order seq
      for (let seq = 57; seq <= 2056; seq += 1) {
        session.applyIncomingProjectEvent({ seq, payload: { kind: 'team_activity', taskType: 'cli_action', summary: `s${seq}` } })
      }
      expect(session.applyIncomingProjectEvent({ seq: 1500, payload: { kind: 'team_activity' } }).added).toBe(false)
      expect(session.applyIncomingProjectEvent({ seq: 0, payload: { kind: 'team_activity' } }).added).toBe(true)
      expect(state.events[0].seq).toBe(0)
      expect(state.events[state.events.length - 1].seq).toBe(2056)

      // 5. Simulate exact 385-event page-load SSE drain under active V5 shell + mounted v5Stream:
      // MUST skip hidden legacy renderTimeline & renderTeamOpsSurfaces, coalesce to 1 rAF state-sync & <=1 debounced meta refresh!
      const prevDoc = globalThis.document
      ;(globalThis as unknown as { document: unknown }).document = {
        getElementById: (id: string) => (id === 'app' ? { classList: { contains: (c: string) => c === 'v5-shell-active' } } : null),
      }
      ;(globalThis.window as unknown as { __v5Stream?: unknown }).__v5Stream = { syncFromState: vi.fn(), destroy: vi.fn(), s2dStream: {} }
      try {
        renderTimeline.mockClear()
        renderTeamOpsSurfaces.mockClear()
        dispatched.length = 0
        const fetchesBeforeDrain = detailFetchCount

        for (let seq = 2057; seq <= 2441; seq += 1) {
          const isText = seq % 30 === 0
          instances[0]!.emit('project_event', {
            seq,
            createdAt: '2026-12-26T08:10:00.000Z',
            actor: { role: isText ? 'agent' : 'system' },
            payload: isText
              ? { kind: 'text', body: `历史消息 #${seq}` }
              : { kind: 'team_activity', taskType: 'turn_trace', dispatchId: 'tr_drain', summary: '{"rows":[]}' },
          })
        }
        flushRaf()
        await vi.advanceTimersByTimeAsync(1000)

        expect(renderTimeline).toHaveBeenCalledTimes(0)
        expect(renderTeamOpsSurfaces).toHaveBeenCalledTimes(0)
        expect(dispatched.filter((d) => d.type === 'xuzhang:v5-state-sync')).toHaveLength(1)
        expect(detailFetchCount - fetchesBeforeDrain).toBe(1) // 1 coalesced fetch instead of 385!
      } finally {
        ;(globalThis as unknown as { document: unknown }).document = prevDoc
        delete (globalThis.window as unknown as { __v5Stream?: unknown }).__v5Stream
      }

      state.closeSse?.()
      session.stopFallbackPolling()
    } finally {
      ;(globalThis as unknown as { window: unknown }).window = prevWin
      ;(globalThis as unknown as { EventSource: unknown }).EventSource = prevES
      ;(globalThis as unknown as { requestAnimationFrame: unknown }).requestAnimationFrame = prevRaf
      ;(globalThis as unknown as { cancelAnimationFrame: unknown }).cancelAnimationFrame = prevCancelRaf
    }
  })

  it('sends cache: no-store by default in apiFetch, opens SSE at true detail.lastEventSeq (0 historical replay), and guards catch-up until sse_synced arrives', async () => {
    vi.useFakeTimers()
    const dispatched: Array<{ type: string; detail: Record<string, unknown> }> = []
    const fetchCalls: Array<{ url: string; init?: RequestInit }> = []
    let detailRefreshCount = 0

    const prevWin = globalThis.window
    const prevES = globalThis.EventSource
    ;(globalThis as unknown as { window: unknown }).window = {
      innerWidth: 1440,
      dispatchEvent: (e: { type: string; detail: Record<string, unknown> }) => {
        dispatched.push({ type: e.type, detail: e.detail })
        return true
      },
    }

    const instances: Array<{
      url: string
      onopen: (() => void) | null
      onerror: ((err: unknown) => void) | null
      emit: (name: string, payload: unknown) => void
      close: () => void
    }> = []
    class MockCatchupES {
      url: string
      onopen: (() => void) | null = null
      onerror: ((err: unknown) => void) | null = null
      private listeners = new Map<string, Array<(msg: { data: string }) => void>>()
      constructor(url: string) {
        this.url = url
        instances.push(this)
      }
      addEventListener(name: string, fn: (msg: { data: string }) => void) {
        const list = this.listeners.get(name) ?? []
        list.push(fn)
        this.listeners.set(name, list)
      }
      emit(name: string, payload: unknown) {
        for (const fn of [...(this.listeners.get(name) ?? [])]) {
          fn({ data: JSON.stringify(payload) })
        }
      }
      close() {}
    }
    ;(globalThis as unknown as { EventSource: unknown }).EventSource = MockCatchupES

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        fetchCalls.push({ url, init })
        if (url === '/api/container/v1/projects/prj_tail') {
          detailRefreshCount += 1
          return makeJsonResponse(200, {
            project: {
              id: 'prj_tail',
              title: 'Tail Hydration Project',
              status: 'in_progress',
              lastEventSeq: 1500,
              studioStatus: { state: 'idle' },
            },
            files: [],
            events: [
              { seq: 1480, createdAt: '2026-12-26T14:50:00.000Z', actor: { role: 'customer' }, payload: { kind: 'text', body: '最后一轮提问' } },
              { seq: 1495, createdAt: '2026-12-26T14:51:00.000Z', actor: { role: 'agent' }, payload: { kind: 'text', body: '最后一轮已完成答复' } },
            ],
            annotations: [],
            lastEventSeq: 1500,
            hasOlderEvents: true,
            oldestLoadedSeq: 1480,
          })
        }
        if (url.includes('/master-doc')) return makeJsonResponse(200, { available: false })
        if (url.includes('/readme')) return makeJsonResponse(200, { markdown: '# Brief' })
        if (url.includes('/events?')) return makeJsonResponse(200, { events: [], lastSeq: 1500, hasMore: false })
        return makeJsonResponse(200, { ok: true })
      }),
    )

    try {
      // 1. apiFetch defaults to cache: 'no-store' and respects explicit override
      await api.apiFetch('/api/health')
      expect(fetchCalls[0]?.init).toMatchObject({ credentials: 'same-origin', cache: 'no-store' })
      await api.apiFetch('/api/changelog', { cache: 'no-cache' })
      expect(fetchCalls[1]?.init).toMatchObject({ credentials: 'same-origin', cache: 'no-cache' })

      // 2. openProject initializes state.lastSeq to true detail.lastEventSeq (1500, NOT max(events)=1495!)
      const session = createProjectSession({
        seenTimelineProjectId: null,
        seenTimelineEventKeys: new Set(),
        cancelInlineProjectRename: vi.fn(),
        clearComposerQuote: vi.fn(),
        renderComposerAttachments: vi.fn(),
        showBanner: vi.fn(),
        enterWorkroomLayer: vi.fn(),
        setViewMode: vi.fn(),
        syncBrowserUrl: vi.fn(),
        renderWorkroomChrome: vi.fn(),
        renderComposerStagedBar: vi.fn(),
        renderTimeline: vi.fn(),
        refreshAccountAndProjectDrawers: vi.fn(),
        renderTeamOpsSurfaces: vi.fn(),
        refreshFrontdeskIndicator: vi.fn(),
        renderCurrentStudioDrawer: vi.fn(),
        refreshCreditsAndSync: vi.fn(async () => {}),
        refreshProjectsOnly: vi.fn(async () => {}),
        workspaceCanvas: {
          setProjectContext: vi.fn(),
          invalidateBufferCache: vi.fn(),
          notifyFileUpdated: vi.fn(),
          isOpen: () => true,
        },
      })

      await session.openProject('prj_tail')
      expect(state.lastSeq).toBe(1500)
      expect(state.hasOlderEvents).toBe(true)
      expect(state.oldestLoadedSeq).toBe(1480)
      expect(state.awaitingFrontdesk).toBe(false)
      expect(state.sseCatchingUp).toBe(false)
      expect(instances).toHaveLength(1)
      expect(instances[0]!.url).toContain('cursor=1500&afterSeq=1500')

      // Initial open connected + sse_synced
      instances[0]!.onopen?.()
      instances[0]!.emit('sse_synced', { projectId: 'prj_tail', lastSeq: 1500 })
      expect(state.sseCatchingUp).toBe(false)

      // 3. Simulate network drop -> reconnect behind tail -> catch-up suppresses metaRefresh, fallback poll & cross-project toasts until sse_synced!
      setActiveSpace('personal')
      const refreshesBeforeDrop = detailRefreshCount
      const fallbackPollsBeforeDrop = fetchCalls.filter((c) => c.url.includes('/events?')).length
      dispatched.length = 0
      state.crossProjectNotifications = []

      instances[0]!.onerror?.(new Error('network_blip'))
      await vi.advanceTimersByTimeAsync(2000)
      expect(instances.length).toBeGreaterThanOrEqual(2)
      const reconnectedEs = instances.at(-1)!
      reconnectedEs.onopen?.()

      // Recovered connection enters sseCatchingUp=true and does NOT fire a racing limit=100 fallback poll!
      expect(state.sseCatchingUp).toBe(true)
      expect(fetchCalls.filter((c) => c.url.includes('/events?')).length).toBe(fallbackPollsBeforeDrop)

      // Emit missed historical events during catch-up (unreplied customer -> file_updated -> agent reply)
      reconnectedEs.emit('project_event', {
        seq: 1501,
        createdAt: '2026-12-26T14:55:00.000Z',
        actor: { role: 'customer' },
        payload: { kind: 'text', body: '离线期间发出的追问' },
      })
      reconnectedEs.emit('project_event', {
        seq: 1502,
        createdAt: '2026-12-26T14:55:30.000Z',
        actor: { role: 'agent' },
        payload: { kind: 'file_updated', fileId: 'fil_new', filename: '01-终稿.md', version: 'v2' },
      })
      reconnectedEs.emit('project_event', {
        seq: 1503,
        createdAt: '2026-12-26T14:56:00.000Z',
        actor: { role: 'agent' },
        payload: { kind: 'text', body: '离线期间已完成修订' },
      })

      // Advance well past 450ms debounce while STILL catching up -> ZERO meta refresh, ZERO fallback poll & ZERO cross-project toasts!
      await vi.advanceTimersByTimeAsync(1200)
      expect(detailRefreshCount).toBe(refreshesBeforeDrop)
      expect(fetchCalls.filter((c) => c.url.includes('/events?')).length).toBe(fallbackPollsBeforeDrop)
      expect(dispatched.filter((d) => d.type === 'xuzhang:cross-project-notify')).toHaveLength(0)
      expect(state.crossProjectNotifications).toHaveLength(0)

      // Now server finishes drain and emits sse_synced -> clears sseCatchingUp & flushes ONE coalesced meta refresh!
      reconnectedEs.emit('sse_synced', { projectId: 'prj_tail', lastSeq: 1503 })
      expect(state.sseCatchingUp).toBe(false)
      expect(state.lastSeq).toBe(1503)
      expect(state.awaitingFrontdesk).toBe(false)

      await vi.advanceTimersByTimeAsync(600)
      expect(detailRefreshCount).toBe(refreshesBeforeDrop + 1)

      // 4. Graceful server_restarting handover also enters sseCatchingUp until new Pod emits sse_synced!
      reconnectedEs.emit('server_restarting', { reason: 'rolling_update', retryMs: 200 })
      expect(state.sseCatchingUp).toBe(true)
      await vi.advanceTimersByTimeAsync(500)
      const handoverEs = instances.at(-1)!
      handoverEs.onopen?.()
      expect(state.sseCatchingUp).toBe(true)
      handoverEs.emit('sse_synced', { projectId: 'prj_tail', lastSeq: 1503 })
      expect(state.sseCatchingUp).toBe(false)

      state.closeSse?.()
      session.stopFallbackPolling({ cancelCoalescers: true })
    } finally {
      ;(globalThis as unknown as { window: unknown }).window = prevWin
      ;(globalThis as unknown as { EventSource: unknown }).EventSource = prevES
    }
  })
})
