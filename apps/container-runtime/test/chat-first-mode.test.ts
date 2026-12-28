// Full-Stack Tests for Chat-First (95% Alignment Mode):
// 1. Server persistence, Zod validation, tenant isolation & bridge snapshots
// 2. XuZhang Studio Chat Composer segmented toggle, calm alignment banner, one-click confirm & safe DOM
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BID_DELIVERY_RECIPE_V1 } from '@agentrouter-top/container-protocol/recipes'
import { startContainerRuntime } from '../server/index.ts'
import { WEB_DIR } from './helpers/read-web-css.ts'
// @ts-expect-error Untyped browser ESM module tested in Node
import { state } from '../web/modules/state.js'
import {
  AUTONOMOUS_MODE_LABEL,
  CHAT_FIRST_BANNER_TEXT,
  CHAT_FIRST_COMPOSER_PLACEHOLDER,
  CHAT_FIRST_CONFIRM_CUE,
  CHAT_FIRST_CONFIRM_LABEL,
  CHAT_FIRST_MODE_LABEL,
  CHAT_FIRST_MODE_TOOLTIP,
  createChatModeControl,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/features/v5-stream/chat-mode-control.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { DEFAULT_C3_PLACEHOLDER } from '../web/features/v5-stream/c3-composer.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createV5StreamDock } from '../web/features/v5-stream/index.js'

async function createPgliteUrl(): Promise<{ databaseUrl: string; close: () => Promise<void> }> {
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const rawConn = socketServer.getServerConn()
  const portMatch = rawConn.match(/:(\d+)$/)
  if (!portMatch) throw new Error(`Unexpected PGLiteSocketServer conn: ${rawConn}`)
  return {
    databaseUrl: `postgres://postgres@127.0.0.1:${portMatch[1]}/postgres`,
    close: async () => {
      await socketServer.stop()
      await pglite.close()
    },
  }
}

async function loginDevUser(baseUrl: string, subject: string, name: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/container/v1/auth/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ subject, name }),
  })
  expect(res.status).toBe(200)
  const setCookie = res.headers.get('set-cookie')
  expect(setCookie).toBeTruthy()
  return setCookie!.split(';')[0]!
}

// ---- Minimal DOM test harness (matches v5-slash-and-tones.test.ts conventions) ---------------------------

class MiniTextNode {
  nodeType = 3
  textContent: string
  parentNode: MiniElement | null = null
  constructor(text: string) {
    this.textContent = String(text)
  }
}

class MiniClassList {
  private set = new Set<string>()
  syncFromString(str: string) {
    this.set = new Set(String(str || '').split(/\s+/).filter(Boolean))
  }
  add(...tokens: string[]) {
    for (const t of tokens) if (t) this.set.add(t)
  }
  remove(...tokens: string[]) {
    for (const t of tokens) this.set.delete(t)
  }
  toggle(token: string, force?: boolean) {
    if (force === undefined) {
      if (this.set.has(token)) {
        this.set.delete(token)
        return false
      }
      this.set.add(token)
      return true
    }
    if (force) this.set.add(token)
    else this.set.delete(token)
    return Boolean(force)
  }
  contains(token: string) {
    return this.set.has(token)
  }
  toString() {
    return Array.from(this.set).join(' ')
  }
}

class MiniElement {
  nodeType = 1
  tagName: string
  id = ''
  type = ''
  value = ''
  placeholder = ''
  title = ''
  rows = 1
  disabled = false
  hidden = false
  scrollTop = 0
  scrollHeight = 120
  clientHeight = 120
  style: Record<string, string> = {}
  dataset: Record<string, string> = {}
  attrs = new Map<string, string>()
  children: Array<MiniElement | MiniTextNode> = []
  parentNode: MiniElement | null = null
  listeners = new Map<string, Array<(evt: unknown) => void>>()
  classList = new MiniClassList()

  constructor(tag: string) {
    this.tagName = tag.toUpperCase()
  }
  get className() {
    return this.classList.toString()
  }
  set className(v: string) {
    this.classList.syncFromString(v)
  }
  get firstChild(): MiniElement | MiniTextNode | null {
    return this.children[0] ?? null
  }
  get textContent(): string {
    return this.children.map((c) => c.textContent).join('')
  }
  set textContent(v: string) {
    this.children = []
    if (v !== '' && v !== null && v !== undefined) {
      this.appendChild(new MiniTextNode(String(v)))
    }
  }
  appendChild<T extends MiniElement | MiniTextNode>(node: T): T {
    if (node.parentNode) node.parentNode.removeChild(node)
    node.parentNode = this
    this.children.push(node)
    return node
  }
  append(...nodes: Array<MiniElement | MiniTextNode | string>) {
    for (const n of nodes) {
      this.appendChild(typeof n === 'string' ? new MiniTextNode(n) : n)
    }
  }
  prepend(...nodes: Array<MiniElement | MiniTextNode | string>) {
    for (let i = nodes.length - 1; i >= 0; i -= 1) {
      const n = nodes[i]!
      const child = typeof n === 'string' ? new MiniTextNode(n) : n
      if (child.parentNode) child.parentNode.removeChild(child)
      child.parentNode = this
      this.children.unshift(child)
    }
  }
  insertBefore<T extends MiniElement | MiniTextNode>(node: T, ref: MiniElement | MiniTextNode | null): T {
    if (!ref) return this.appendChild(node)
    const idx = this.children.indexOf(ref)
    if (idx < 0) return this.appendChild(node)
    if (node.parentNode) node.parentNode.removeChild(node)
    node.parentNode = this
    this.children.splice(idx, 0, node)
    return node
  }
  removeChild<T extends MiniElement | MiniTextNode>(node: T): T {
    const idx = this.children.indexOf(node)
    if (idx >= 0) {
      this.children.splice(idx, 1)
      node.parentNode = null
    }
    return node
  }
  replaceChildren(...nodes: Array<MiniElement | MiniTextNode | string>) {
    for (const c of this.children) c.parentNode = null
    this.children = []
    this.append(...nodes)
  }
  setAttribute(name: string, val: string) {
    this.attrs.set(name, String(val))
    if (name === 'id') this.id = String(val)
    if (name === 'class') this.className = String(val)
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null
  }
  addEventListener(type: string, fn: (evt: unknown) => void) {
    const arr = this.listeners.get(type) ?? []
    arr.push(fn)
    this.listeners.set(type, arr)
  }
  removeEventListener(type: string, fn: (evt: unknown) => void) {
    const arr = this.listeners.get(type)
    if (!arr) return
    this.listeners.set(
      type,
      arr.filter((f) => f !== fn),
    )
  }
  dispatchEvent(evt: Record<string, unknown>) {
    const e = { target: this, preventDefault() {}, stopPropagation() {}, ...evt }
    for (const fn of this.listeners.get(String(evt.type)) ?? []) {
      fn(e)
    }
    return true
  }
  click() {
    if (this.disabled) return
    this.dispatchEvent({ type: 'click' })
  }
  focus() {}
  querySelectorAll(sel: string): MiniElement[] {
    const out: MiniElement[] = []
    const walk = (el: MiniElement) => {
      for (const c of el.children) {
        if (c instanceof MiniElement) {
          if (sel.startsWith('.') && c.classList.contains(sel.slice(1))) out.push(c)
          walk(c)
        }
      }
    }
    walk(this)
    return out
  }
  querySelector(sel: string): MiniElement | null {
    return this.querySelectorAll(sel)[0] ?? null
  }
}

function createMiniDomEnv() {
  const root = new MiniElement('div')
  root.id = 'v5-stream-root'
  const sseMount = new MiniElement('div')
  sseMount.id = 'v5-sse-whisper-mount'
  const streamMount = new MiniElement('div')
  streamMount.id = 'v5-s2d-stream-mount'
  const layer2Mount = new MiniElement('div')
  layer2Mount.id = 'v5-dock-layer2-mount'
  const composerMount = new MiniElement('div')
  composerMount.id = 'v5-c3-composer-mount'
  const consoleMount = new MiniElement('div')
  consoleMount.id = 'v5-a3-console-mount'
  root.append(sseMount, streamMount, layer2Mount, composerMount, consoleMount)

  const byId = new Map<string, MiniElement>([
    [root.id, root],
    [sseMount.id, sseMount],
    [streamMount.id, streamMount],
    [layer2Mount.id, layer2Mount],
    [composerMount.id, composerMount],
    [consoleMount.id, consoleMount],
  ])

  const doc = {
    body: root,
    createElement: (tag: string) => new MiniElement(tag),
    createElementNS: (_ns: string, tag: string) => new MiniElement(tag),
    createTextNode: (txt: string) => new MiniTextNode(txt),
    getElementById: (id: string) => byId.get(id) ?? null,
    addEventListener: () => {},
    removeEventListener: () => {},
  }

  const winListeners = new Map<string, Array<(evt: unknown) => void>>()
  const win = {
    innerWidth: 1440,
    addEventListener: (t: string, fn: (evt: unknown) => void) => {
      const list = winListeners.get(t) ?? []
      list.push(fn)
      winListeners.set(t, list)
    },
    removeEventListener: (t: string, fn: (evt: unknown) => void) => {
      const list = winListeners.get(t)
      if (list) winListeners.set(t, list.filter((f) => f !== fn))
    },
    dispatchEvent: (evt: { type: string }) => {
      for (const fn of winListeners.get(evt.type) ?? []) fn(evt)
      return true
    },
  }

  return { root, sseMount, streamMount, layer2Mount, composerMount, consoleMount, doc, win }
}

describe('Server API: PATCH /api/container/v1/projects/:projectId/collaboration-mode & persistence', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('persists collaborationMode across customer GET, PATCH, Zod validation, tenant isolation & bridge snapshots', async () => {
    const db = await createPgliteUrl()
    cleanups.push(() => db.close())
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-chatfirst-srv-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

    const runtime = await startContainerRuntime({
      PORT: '0',
      HOST: '127.0.0.1',
      DATABASE_URL: db.databaseUrl,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: 'br_chatfirst_secret_01',
      SESSION_SECRET: 'sess_chatfirst_secret_01',
      AUTH_MODE: 'dev_header',
      AI_GATE_ENABLED: 'false',
      CONTAINER_DEFINITION_JSON: JSON.stringify(BID_DELIVERY_RECIPE_V1),
    })
    cleanups.push(() => runtime.close())

    const baseUrl = runtime.baseUrl
    const aliceCookie = await loginDevUser(baseUrl, 'usr_alice_cf', 'Alice')
    const bobCookie = await loginDevUser(baseUrl, 'usr_bob_cf', 'Bob')

    // 1. Create project -> defaults to `autonomous`
    const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({ title: '默认自主推进项目', workflowMode: 'direct' }),
    })
    expect(createRes.status).toBe(201)
    const { project: created } = (await createRes.json()) as { project: { id: string; collaborationMode: string } }
    expect(created.collaborationMode).toBe('autonomous')

    // 2. GET /api/container/v1/projects/:projectId exposes `collaborationMode`
    const getDefault = await fetch(`${baseUrl}/api/container/v1/projects/${created.id}`, {
      headers: { Cookie: aliceCookie },
    })
    expect(getDefault.status).toBe(200)
    const defaultPayload = (await getDefault.json()) as {
      project: { collaborationMode: string }
      collaborationMode: string
    }
    expect(defaultPayload.project.collaborationMode).toBe('autonomous')
    expect(defaultPayload.collaborationMode).toBe('autonomous')

    // 3. PATCH -> `chat_first` persists to DB & appears on Customer GET + Bridge list/claim snapshots!
    const patchChatFirst = await fetch(
      `${baseUrl}/api/container/v1/projects/${created.id}/collaboration-mode`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
        body: JSON.stringify({ mode: 'chat_first' }),
      },
    )
    expect(patchChatFirst.status).toBe(200)
    const patchBody = (await patchChatFirst.json()) as {
      project: { collaborationMode: string }
      collaborationMode: string
    }
    expect(patchBody.collaborationMode).toBe('chat_first')
    expect(patchBody.project.collaborationMode).toBe('chat_first')

    const getAfterPatch = await fetch(`${baseUrl}/api/container/v1/projects/${created.id}`, {
      headers: { Cookie: aliceCookie },
    })
    expect(getAfterPatch.status).toBe(200)
    const afterPatchPayload = (await getAfterPatch.json()) as {
      project: { collaborationMode: string }
      collaborationMode: string
    }
    expect(afterPatchPayload.project.collaborationMode).toBe('chat_first')
    expect(afterPatchPayload.collaborationMode).toBe('chat_first')

    // Bridge snapshot (`GET /api/bridge/v1/projects` + `POST /api/bridge/v1/projects/:id/claim`) reads `chat_first` deterministically
    const bridgeListRes = await fetch(`${baseUrl}/api/bridge/v1/projects?limit=50`, {
      headers: { Authorization: 'Bearer br_chatfirst_secret_01' },
    })
    expect(bridgeListRes.status).toBe(200)
    const bridgeList = (await bridgeListRes.json()) as {
      projects: Array<{ id: string; collaborationMode?: string }>
    }
    const bridgeProj = bridgeList.projects.find((p) => p.id === created.id)
    expect(bridgeProj?.collaborationMode).toBe('chat_first')

    const bridgeClaimRes = await fetch(`${baseUrl}/api/bridge/v1/projects/${created.id}/claim`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer br_chatfirst_secret_01',
      },
      body: JSON.stringify({ agentId: 'watch_test_agent', leaseTtlSeconds: 120 }),
    })
    expect(bridgeClaimRes.status).toBe(200)
    const bridgeClaim = (await bridgeClaimRes.json()) as { project: { collaborationMode?: string } }
    expect(bridgeClaim.project.collaborationMode).toBe('chat_first')

    // 4. Tenant isolation: Bob MUST get 403 when attempting to toggle Alice's project
    const bobAttempt = await fetch(
      `${baseUrl}/api/container/v1/projects/${created.id}/collaboration-mode`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: bobCookie },
        body: JSON.stringify({ mode: 'autonomous' }),
      },
    )
    expect(bobAttempt.status).toBe(403)

    // 5. Zod validation rejects invalid mode values with 400
    for (const invalidBody of [{ mode: 'swarm' }, { mode: '' }, {}]) {
      const badRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${created.id}/collaboration-mode`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
          body: JSON.stringify(invalidBody),
        },
      )
      expect(badRes.status).toBe(400)
    }

    // 6. Switch back to `autonomous` cleanly
    const patchAuto = await fetch(
      `${baseUrl}/api/container/v1/projects/${created.id}/collaboration-mode`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
        body: JSON.stringify({ mode: 'autonomous' }),
      },
    )
    expect(patchAuto.status).toBe(200)
    const autoBody = (await patchAuto.json()) as {
      project: { collaborationMode: string }
      collaborationMode: string
    }
    expect(autoBody.collaborationMode).toBe('autonomous')
    expect(autoBody.project.collaborationMode).toBe('autonomous')
  })
})

describe('XuZhang Studio Web UI: Chat-First Composer Toggle, Banner & Safe DOM', () => {
  afterEach(() => {
    state.activeProject = null
    state.activeProjectId = null
    state.chatProjectId = null
    state.projects = []
    state.events = []
    state.queuedMessages = []
    state.awaitingFrontdesk = false
  })

  it('renders segmented pill toggle (`自主推进` vs `先聊清楚`), calm alignment banner, and one-click confirm-and-execute', async () => {
    const env = createMiniDomEnv()
    state.activeProject = {
      id: 'prj_ui_cf_01',
      title: '演示项目',
      status: 'in_progress',
      workflowMode: 'direct',
      collaborationMode: 'autonomous',
    }
    state.activeProjectId = 'prj_ui_cf_01'
    state.chatProjectId = 'prj_ui_cf_01'
    state.projects = [state.activeProject]
    state.events = []

    const callOrder: string[] = []
    const updateCollaborationMode = vi.fn(async (projectId: string, mode: string) => {
      callOrder.push(`patch:${mode}`)
      return {
        project: { ...state.activeProject, id: projectId, collaborationMode: mode },
        collaborationMode: mode,
      }
    })
    const onSendMessage = vi.fn(async (body: string) => {
      callOrder.push(`send:${body}`)
    })
    const onShowToast = vi.fn()

    const dock = createV5StreamDock({
      rootEl: env.root,
      sseMountEl: env.sseMount,
      streamMountEl: env.streamMount,
      layer2MountEl: env.layer2Mount,
      composerMountEl: env.composerMount,
      consoleMountEl: env.consoleMount,
      doc: env.doc,
      win: env.win,
      storageOverride: null,
      updateCollaborationMode,
      onSendMessage,
      onShowToast,
    })!

    const ctrl = dock.chatModeControl!
    expect(ctrl).toBeTruthy()
    expect(ctrl.autonomousBtnEl.textContent).toBe(AUTONOMOUS_MODE_LABEL)
    expect(ctrl.chatFirstBtnEl.textContent).toBe(CHAT_FIRST_MODE_LABEL)
    expect(ctrl.chatFirstBtnEl.title).toBe(CHAT_FIRST_MODE_TOOLTIP)
    expect(ctrl.bannerEl.classList.contains('hidden')).toBe(true)
    expect(ctrl.autonomousBtnEl.classList.contains('is-active')).toBe(true)
    expect(ctrl.chatFirstBtnEl.classList.contains('is-active')).toBe(false)
    expect(dock.c3Composer.inputEl.placeholder).toBe(DEFAULT_C3_PLACEHOLDER)

    // 1. Toggle to `先聊清楚`
    ctrl.chatFirstBtnEl.click()
    await new Promise((r) => setTimeout(r, 0))

    expect(updateCollaborationMode).toHaveBeenCalledWith('prj_ui_cf_01', 'chat_first')
    expect(state.activeProject.collaborationMode).toBe('chat_first')
    expect(ctrl.bannerEl.classList.contains('hidden')).toBe(false)
    expect(ctrl.bannerTextEl.textContent).toBe(CHAT_FIRST_BANNER_TEXT)
    expect(ctrl.confirmBtnEl.textContent).toBe(CHAT_FIRST_CONFIRM_LABEL)
    expect(ctrl.chatFirstBtnEl.classList.contains('is-active')).toBe(true)
    expect(ctrl.chatFirstBtnEl.getAttribute('aria-checked')).toBe('true')
    expect(dock.c3Composer.el.dataset.collaborationMode).toBe('chat_first')
    expect(dock.c3Composer.inputEl.placeholder).toBe(CHAT_FIRST_COMPOSER_PLACEHOLDER)

    // 2. Non-project tone (e.g. feedback) hides chat-mode banner & toggle cleanly; restoring project tone shows them again
    dock.c3Composer.setTone('feedback', { bannerText: '反馈模式', exitLabel: 'Esc 退出' })
    expect(ctrl.bannerEl.classList.contains('hidden')).toBe(true)
    expect(ctrl.barEl.classList.contains('hidden')).toBe(true)
    dock.c3Composer.setTone('project')
    expect(ctrl.bannerEl.classList.contains('hidden')).toBe(false)
    expect(ctrl.barEl.classList.contains('hidden')).toBe(false)

    // 3. One-click `确认对齐，开始执行`: persists `autonomous` FIRST, then sends confirmation cue & hides banner!
    callOrder.length = 0
    ctrl.confirmBtnEl.click()
    await new Promise((r) => setTimeout(r, 0))

    expect(updateCollaborationMode).toHaveBeenLastCalledWith('prj_ui_cf_01', 'autonomous')
    expect(onSendMessage).toHaveBeenCalledWith(CHAT_FIRST_CONFIRM_CUE, { quote: null })
    expect(callOrder).toEqual(['patch:autonomous', `send:${CHAT_FIRST_CONFIRM_CUE}`])
    expect(state.activeProject.collaborationMode).toBe('autonomous')
    expect(ctrl.bannerEl.classList.contains('hidden')).toBe(true)
    expect(ctrl.autonomousBtnEl.classList.contains('is-active')).toBe(true)
    expect(dock.c3Composer.inputEl.placeholder).toBe(DEFAULT_C3_PLACEHOLDER)

    dock.destroy()
  })

  it('rolls back optimistic toggle cleanly when PATCH fails & enforces zero innerHTML / zero backdrop-filter', async () => {
    const env = createMiniDomEnv()
    state.activeProject = {
      id: 'prj_ui_cf_err',
      title: '回滚测试',
      status: 'in_progress',
      workflowMode: 'direct',
      collaborationMode: 'autonomous',
    }
    state.activeProjectId = 'prj_ui_cf_err'
    state.chatProjectId = 'prj_ui_cf_err'

    const onShowToast = vi.fn()
    const dock = createV5StreamDock({
      rootEl: env.root,
      composerMountEl: env.composerMount,
      doc: env.doc,
      win: env.win,
      storageOverride: null,
      updateCollaborationMode: async () => {
        throw new Error('网络繁忙')
      },
      onShowToast,
    })!

    dock.chatModeControl.chatFirstBtnEl.click()
    await new Promise((r) => setTimeout(r, 0))

    expect(state.activeProject.collaborationMode).toBe('autonomous')
    expect(dock.chatModeControl.bannerEl.classList.contains('hidden')).toBe(true)
    expect(onShowToast).toHaveBeenCalledWith('网络繁忙', 'error', 3600)
    dock.destroy()

    // Static DOM & CSS safety checks
    const controlSrc = await readFile(
      path.join(WEB_DIR, 'features', 'v5-stream', 'chat-mode-control.js'),
      'utf8',
    )
    expect(controlSrc).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML/)

    const cssSrc = await readFile(
      path.join(WEB_DIR, 'styles', 'features', 'v5-stream', 'chat-mode.css'),
      'utf8',
    )
    expect(cssSrc.toLowerCase()).not.toContain('backdrop-filter')

    // Standalone control unit smoke
    const bMount = new MiniElement('div')
    const tMount = new MiniElement('div')
    const standalone = createChatModeControl({
      bannerMountEl: bMount,
      toggleMountEl: tMount,
      doc: env.doc,
      mode: 'chat_first',
    })!
    expect(standalone.getMode()).toBe('chat_first')
    expect(standalone.bannerEl.classList.contains('hidden')).toBe(false)
    standalone.destroy()
  })
})
