import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

// @ts-expect-error Untyped browser ESM module tested in Node
import { createComposerController } from '../web/views/composer-controller.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { enqueueQueuedMessage, state } from '../web/modules/state.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const VIEWS_DIR = path.resolve(__dirname, '..', 'web', 'views')

function makeInputDoc() {
  const input = { id: 'chat-input', value: '', style: { height: '' } }
  const sendBtn = { id: 'btn-chat-send', disabled: false }
  const map: Record<string, unknown> = { 'chat-input': input, 'btn-chat-send': sendBtn }
  return {
    input,
    doc: { getElementById: (id: string) => map[id] || null },
  }
}

function seedStateAndCtx(extraCtx: Record<string, unknown> = {}) {
  const { input, doc } = makeInputDoc()
  ;(globalThis as Record<string, unknown>).document = doc
  state.activeProjectId = 'prj_hard'
  state.chatProjectId = 'prj_hard'
  state.previewProjectId = 'prj_hard'
  state.activeProject = { id: 'prj_hard', title: '硬核测试工程', status: 'in_progress' }
  state.projects = [state.activeProject]
  state.events = []
  state.queuedMessages = []
  state.failedMessages = []
  state.composerPendingFiles = []
  state.stagedAnnotationsByProject = {}
  state.stagedFilesByProject = {}
  state.activeQuote = null
  state.awaitingFrontdesk = false
  state.coordinatorReceiptState = null
  state.studioStatus = { state: 'idle' }
  state.s2dProcessRowsById = {}
  state.collaborationMode = 'teamwork'
  state.viewMode = 'workroom'

  const c3Composer = { value: '', setValue: vi.fn((v: string) => { c3Composer.value = v }) }
  const ctx: Record<string, unknown> = {
    sendingMessage: false,
    ensureAiAccessBeforeAction: vi.fn(async () => true),
    createOrGetConsultProject: vi.fn(async () => ({ project: state.activeProject, isNewlyCreated: false })),
    applyIncomingProjectEvent: vi.fn(),
    syncL1InlineStatusInPlace: vi.fn(),
    renderComposerStagedBar: vi.fn(),
    renderComposerAttachments: vi.fn(),
    renderComposerRetryBar: vi.fn(),
    clearComposerQuote: vi.fn(() => { state.activeQuote = null }),
    setComposerQuote: vi.fn((q: unknown) => { state.activeQuote = q }),
    renderTimeline: vi.fn(),
    renderWorkroomChrome: vi.fn(),
    refreshActiveProjectMeta: vi.fn(async () => {}),
    refreshFrontdeskIndicator: vi.fn(),
    updateComposerLockAndDisabled: vi.fn(),
    ensureFallbackPolling: vi.fn(),
    openProject: vi.fn(async () => {}),
    refreshSessionData: vi.fn(async () => {}),
    openCreditsModal: vi.fn(),
    openAiGateModal: vi.fn(),
    handleActiveProjectLimitError: vi.fn(),
    recordFailedMessage: vi.fn(),
    showToast: vi.fn(),
    v5Stream: {
      c3Composer,
      clearStoppedLatch: vi.fn(),
      markStoppedLatch: vi.fn(),
      syncFromState: vi.fn(),
      showBlockedSlashWhisper: vi.fn(),
    },
    ...extraCtx,
  }
  const ctrl = createComposerController(ctx)
  return { ctrl, ctx, input, c3Composer }
}

const origDocument = globalThis.document
afterEach(() => {
  vi.unstubAllGlobals()
  ;(globalThis as Record<string, unknown>).document = origDocument
  state.queuedMessages = []
  state.failedMessages = []
  state.activeQuote = null
  state.awaitingFrontdesk = false
  state.coordinatorReceiptState = null
  state.studioStatus = { state: 'idle' }
})

describe('Composer Controller Hardening & Modular Decomposition', () => {
  it('1. stores unwrapped body in Q3 queue and never double-wraps quotes on steer, drain, or legacy pre-quoted entries', async () => {
    const { ctrl } = seedStateAndCtx()
    const postedBodies: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body || '{}')) as { body?: string }
      postedBodies.push(String(parsed.body || ''))
      return {
        ok: true, status: 201, headers: { get: () => 'application/json' },
        json: async () => ({ event: { seq: postedBodies.length, actor: { role: 'customer' }, payload: { kind: 'text', body: parsed.body } } }),
      }
    }))

    const quote = { fileId: 'f1', filename: '总预算.md', selectedText: '第一年预算 500 万元', sectionTitle: '投资估算' }
    state.studioStatus = { state: 'running' }
    state.activeQuote = quote

    const qRes = await ctrl.handleSendTextMessage('请下调至 480 万元')
    expect(qRes).toMatchObject({ queued: true })
    expect(state.queuedMessages).toHaveLength(1)
    expect(state.queuedMessages[0].body).toBe('请下调至 480 万元')
    expect(state.queuedMessages[0].body).not.toContain('【引用修订】')

    await ctrl.steerQueuedMessage(state.queuedMessages[0].id)
    expect(postedBodies).toHaveLength(1)
    expect(postedBodies[0]!.match(/【引用修订】/g)).toHaveLength(1)
    expect(postedBodies[0]).toContain('请下调至 480 万元')

    // Legacy pre-quoted localStorage queue entry must ALSO wrap only once on drain
    const legacyPreQuoted = '> 【引用修订】文件：总预算.md｜章节：投资估算\n> 原文片段：“第一年预算 500 万元”\n\n用户修改意见：同步更新汇总表'
    enqueueQueuedMessage({ projectId: 'prj_hard', body: legacyPreQuoted, quote }, undefined, state)
    state.studioStatus = { state: 'idle' }
    state.awaitingFrontdesk = false
    await ctrl.drainNextQueuedMessage()
    expect(postedBodies).toHaveLength(2)
    expect(postedBodies[1]!.match(/【引用修订】/g)).toHaveLength(1)
    expect(postedBodies[1]).toContain('同步更新汇总表')
  })

  it('2. restores BOTH #chat-input and V5 c3Composer draft + quote across all 5 recoverable gate errors', async () => {
    const cases = [
      { status: 400, payload: { error: { code: 'slash_command_not_allowed', message: '不支持该指令', details: { command: '/bad' } } } },
      { status: 403, payload: { error: { code: 'entitlement_required', message: '请升级套餐', details: { requiredPlanId: 'pro' } } } },
      { status: 409, payload: { error: { code: 'active_project_limit_reached', message: '活跃工程数达上限' } } },
      { status: 402, payload: { error: { code: 'insufficient_credits', message: '当前额度已用完' } } },
      { status: 403, payload: { error: { code: 'AI_ACCESS_REQUIRES_INVITE', message: '需要体验码' } } },
    ]
    const quote = { fileId: 'f2', filename: '方案.md', selectedText: '交付周期 30 天' }

    for (const tc of cases) {
      const { ctrl, ctx, input, c3Composer } = seedStateAndCtx()
      vi.stubGlobal('fetch', vi.fn(async () => ({
        ok: false, status: tc.status, headers: { get: () => 'application/json' },
        json: async () => tc.payload,
      })))
      // Simulate stream-submit-controller clearing c3Composer before handing off to composer-controller
      c3Composer.value = ''
      input.value = ''
      state.activeQuote = quote
      const draft = tc.status === 400 ? '/review 校验全部金额' : '把交付周期压缩为 21 天'

      await ctrl.handleSendTextMessage(draft)
      expect(input.value, `chat-input restored for ${tc.payload.error.code}`).toBe(draft)
      expect(c3Composer.setValue, `c3Composer restored for ${tc.payload.error.code}`).toHaveBeenCalledWith(draft)
      expect(c3Composer.value).toBe(draft)
      expect(ctx.setComposerQuote).toHaveBeenCalledWith(expect.objectContaining({ fileId: 'f2' }))
      expect(ctx.recordFailedMessage).not.toHaveBeenCalled()
    }
  })

  it('3. voice send forwards active collaborationMode, shows optimistic waiting receipt, and resets on error', async () => {
    const { ctrl, ctx } = seedStateAndCtx({
      teamBoardKit: { getCollaborationMode: () => 'autonomous' },
    })
    let releaseUpload!: () => void
    const uploadGate = new Promise<void>((resolve) => { releaseUpload = resolve })
    const postedPayloads: Array<Record<string, unknown>> = []

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/voice')) {
        await uploadGate
        return {
          ok: true, status: 201, headers: { get: () => 'application/json' },
          json: async () => ({ file: { id: 'vf1', filename: 'voice.webm', mimeType: 'audio/webm', bytes: 128 } }),
        }
      }
      postedPayloads.push(JSON.parse(String(init?.body || '{}')) as Record<string, unknown>)
      return {
        ok: true, status: 201, headers: { get: () => 'application/json' },
        json: async () => ({ event: { seq: 1, actor: { role: 'customer' }, payload: { kind: 'text', body: '[语音消息 3"]' } } }),
      }
    }))

    const sendPromise = ctrl.handleSendVoice({ blob: new Blob(['abc'], { type: 'audio/webm' }), mimeType: 'audio/webm', durationMs: 3200 })
    await vi.waitFor(() => expect(state.awaitingFrontdesk).toBe(true))
    expect(state.coordinatorReceiptState).toMatchObject({ stage: 'received', active: true, inFlight: true })
    expect(ctx.syncL1InlineStatusInPlace).toHaveBeenCalled()

    releaseUpload()
    await sendPromise
    expect(postedPayloads).toHaveLength(1)
    expect(postedPayloads[0]!.collaborationMode).toBe('autonomous')

    // Error path resets awaitingFrontdesk & coordinatorReceiptState cleanly
    const errSetup = seedStateAndCtx({ teamBoardKit: { getCollaborationMode: () => 'swarm' } })
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network down') }))
    await errSetup.ctrl.handleSendVoice({ blob: new Blob(['x']), mimeType: 'audio/webm', durationMs: 2000 })
    expect(state.awaitingFrontdesk).toBe(false)
    expect(state.coordinatorReceiptState).toBeNull()
    expect(errSetup.ctx.recordFailedMessage).toHaveBeenCalledWith(expect.objectContaining({ collaborationMode: 'swarm', isVoice: true }))
  })

  it('4. threads AbortSignal through text POST & voice upload and exits cleanly on stopCurrentGeneration without false errors', async () => {
    const { ctrl, ctx } = seedStateAndCtx()
    let capturedSignal: AbortSignal | undefined
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined
      return await new Promise((_resolve, reject) => {
        capturedSignal?.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })))
      })
    }))

    const textPromise = ctrl.handleSendTextMessage('请起草项目投标总览')
    await vi.waitFor(() => expect(capturedSignal).toBeDefined())
    expect(capturedSignal!.aborted).toBe(false)
    ctrl.stopCurrentGeneration()
    expect(capturedSignal!.aborted).toBe(true)
    await textPromise

    expect(ctx.recordFailedMessage).not.toHaveBeenCalled()
    expect(ctx.showToast).not.toHaveBeenCalled()
    expect(ctx.sendingMessage).toBe(false)
    expect(state.awaitingFrontdesk).toBe(false)

    // Voice upload abort also receives signal and skips false failedMessages/toast
    const vSetup = seedStateAndCtx()
    let voiceSignal: AbortSignal | undefined
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      voiceSignal = init?.signal ?? undefined
      return await new Promise((_resolve, reject) => {
        voiceSignal?.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })))
      })
    }))
    const voicePromise = vSetup.ctrl.handleSendVoice({ blob: new Blob(['v']), mimeType: 'audio/webm', durationMs: 1500 })
    await vi.waitFor(() => expect(voiceSignal).toBeDefined())
    vSetup.ctrl.stopCurrentGeneration()
    expect(voiceSignal!.aborted).toBe(true)
    await voicePromise
    expect(vSetup.ctx.recordFailedMessage).not.toHaveBeenCalled()
    expect(vSetup.ctx.showToast).not.toHaveBeenCalled()
  })

  it('5. preserves all 8 exported methods, <260L orchestrator, <350L submodules, and zero unsafe sinks', async () => {
    const { ctrl } = seedStateAndCtx()
    for (const fn of [
      'retryFailedMessage', 'handleSendTextMessage', 'handleSendVoice', 'initVoiceRecorder',
      'stopCurrentGeneration', 'steerQueuedMessage', 'drainNextQueuedMessage', 'retryLastInterruptedTurn',
    ]) {
      expect(typeof ctrl[fn]).toBe('function')
    }
    const orchSrc = await readFile(path.join(VIEWS_DIR, 'composer-controller.js'), 'utf8')
    expect(orchSrc.split(/\r?\n/).length).toBeLessThan(260)
    for (const sub of ['send-payload.js', 'error-recovery.js', 'queue-and-retry.js', 'text-send.js', 'voice-send.js']) {
      const src = await readFile(path.join(VIEWS_DIR, 'composer', sub), 'utf8')
      expect(src.split(/\r?\n/).length, `${sub} must stay < 350L`).toBeLessThan(350)
      expect(src).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|backdrop-filter|window\.(confirm|alert|prompt)/)
    }
  })
})
