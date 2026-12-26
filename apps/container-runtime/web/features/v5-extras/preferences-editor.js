// #3 Personal Long-Term Preferences Doc (`偏好与规范.md`, Addendum D · memshare-01).
// - Pinned top editorial entry in `个人空间` rail (`偏好与规范.md` + `常驻` badge + `新建项目自动遵循`)
// - Minimalist porcelain Markdown Preview / Source editor wired 100% to GET/PUT /api/personal-space/preferences
// - Real debounced save + `● 已保存` status + 3 starter template chips + `UTF-8 MARKDOWN · X KB / 100 KB` counter.
// Pure DOM builders only; zero native dialogs, zero blur filters, zero bloated Settings forms.

import {
  PREFERENCES_MAX_BYTES,
  getPersonalPreferences,
  savePersonalPreferences,
} from './api-extras.js'
import {
  clearEl,
  computeUtf8Bytes,
  createBookmarkSvg,
  formatKbReadout,
  h,
  renderSafeMarkdownInto,
  resolveDoc,
} from './dom-utils.js'

export const PREFERENCES_STARTER_TEMPLATES = Object.freeze([
  {
    id: 'style',
    label: '文风与排版规范',
    snippet: [
      '## 文风与排版规范',
      '- 正文默认采用**严谨、克制、结论先行**的专业政务与技术文书语境，避免空泛营销形容词。',
      '- 金额统一保留两位小数并标注单位；响应时限采用「≤ 30 分钟」标准符号。',
      '- 涉及口径变更或引用原件处，在页边批注中标明依据出处与页码。',
    ].join('\n'),
  },
  {
    id: 'company',
    label: '公司通用介绍',
    snippet: [
      '## 公司通用介绍',
      '- 抬头全称：**（填写公司正式全称与核心资质等级）**',
      '- 常驻交付与服务网络：覆盖重点省市，具备 7×24 本地化响应能力。',
    ].join('\n'),
  },
  {
    id: 'compliance',
    label: '合规与审批红线',
    snippet: [
      '## 合规与审批红线',
      '- 严禁编造未在「个人空间」或「工程仓库」找到原件佐证的业绩金额与人员证书编号。',
      '- 临期不足 6 个月的资质或人员证书，须在《项目简报》与页边批注中标出待确认项。',
    ].join('\n'),
  },
])

/**
 * Renders the pinned top editorial entry for `偏好与规范.md` inside the Personal Space left rail.
 */
export function renderPinnedPreferencesEntry(
  hostEl,
  { active = false, doc = null, onOpen = null } = {},
) {
  const d = resolveDoc(doc)
  if (!d || !hostEl) return null
  const existing = hostEl.querySelector?.('#v5x-rail-pinned-prefs') || null
  if (existing && existing.__v5xOnOpen === onOpen) {
    existing.classList?.toggle?.('is-active', Boolean(active))
    existing.setAttribute?.('aria-current', active ? 'page' : 'false')
    return existing
  }
  clearEl(hostEl)

  const btn = h('button', {
    id: 'v5x-rail-pinned-prefs',
    type: 'button',
    class: `v5x-rail-pinned-prefs${active ? ' is-active' : ''}`,
    'aria-current': active ? 'page' : 'false',
    on: { click: () => onOpen?.() },
  }, [
    h('div', { class: 'v5x-rpp-top' }, [
      h('span', { class: 'v5x-rpp-name-w' }, [
        createBookmarkSvg('v5x-rpp-ico', d),
        h('span', { class: 'v5x-rpp-name', text: '偏好与规范.md' }, [], d),
      ], d),
      h('span', { class: 'v5x-rpp-badge', text: '常驻' }, [], d),
    ], d),
    h('span', { class: 'v5x-rpp-sub', text: '新建项目自动遵循' }, [], d),
  ], d)
  btn.__v5xOnOpen = onOpen

  const sep = h('div', { class: 'v5x-rail-sep-rule', 'aria-hidden': 'true' }, [], d)
  hostEl.appendChild(btn)
  hostEl.appendChild(sep)
  return btn
}

export function createPreferencesEditorController({
  doc = null,
  fetchImpl = null,
  debounceMs = 650,
  onSaved = null,
  onError = null,
} = {}) {
  let hostEl = null
  let mode = 'preview' // 'preview' | 'edit'
  let markdown = ''
  let savedMarkdown = ''
  let exists = false
  let updatedAt = null
  let saveState = 'idle' // 'loading' | 'saved' | 'dirty' | 'saving' | 'error' | 'oversize'
  let errorMessage = ''
  let debounceTimer = null
  let saveSeq = 0
  let destroyed = false

  // Live sub-node references for flicker-free typing updates
  let statusPillEl = null
  let byteFootEl = null
  let previewBoxEl = null
  let textareaEl = null

  const getDoc = () => resolveDoc(doc)

  function clearDebounce() {
    if (debounceTimer) {
      clearTimeout(debounceTimer)
      debounceTimer = null
    }
  }

  function formatSavedLabel() {
    if (saveState === 'loading') return '加载中…'
    if (saveState === 'saving') return '正在保存…'
    if (saveState === 'dirty') return '待保存…'
    if (saveState === 'oversize') return '超出 100 KB 上限'
    if (saveState === 'error') return errorMessage || '保存失败'
    if (!exists && !markdown.trim()) return '尚未填写'
    if (updatedAt) {
      const ts = Date.parse(updatedAt)
      if (Number.isFinite(ts) && Date.now() - ts < 90_000) return '已保存 · 刚刚'
      const dt = new Date(ts)
      if (!Number.isNaN(dt.getTime())) {
        const hh = String(dt.getHours()).padStart(2, '0')
        const mm = String(dt.getMinutes()).padStart(2, '0')
        return `已保存 · ${hh}:${mm}`
      }
    }
    return '已保存'
  }

  function syncInlineStatus() {
    const d = getDoc()
    if (!d) return
    if (statusPillEl) {
      clearEl(statusPillEl)
      statusPillEl.className = `v5x-prefs-saved-pill is-${saveState}`
      statusPillEl.appendChild(h('span', { class: 'v5x-prefs-saved-dot', 'aria-hidden': 'true' }, [], d))
      statusPillEl.appendChild(h('span', { text: formatSavedLabel() }, [], d))
      if (saveState === 'error') {
        statusPillEl.appendChild(
          h('button', {
            type: 'button',
            class: 'v5x-prefs-retry-btn',
            text: '重试',
            on: { click: () => void persistNow() },
          }, [], d),
        )
      }
    }
    if (byteFootEl) {
      const bytes = computeUtf8Bytes(markdown)
      const over = bytes > PREFERENCES_MAX_BYTES
      byteFootEl.textContent = `UTF-8 MARKDOWN · ${formatKbReadout(bytes)} / 100 KB`
      byteFootEl.classList?.toggle?.('is-over', over)
    }
  }

  function refreshPreviewCanvas() {
    const d = getDoc()
    if (!d || !previewBoxEl) return
    if (!markdown.trim()) {
      clearEl(previewBoxEl)
      previewBoxEl.appendChild(
        h('div', { class: 'v5x-prefs-empty-hint' }, [
          h('p', { class: 'v5x-prefs-empty-title', text: '尚未配置个人偏好与规范' }, [], d),
          h('p', {
            class: 'v5x-prefs-empty-desc',
            text: '点击上方快捷模板一键插入，或切换至「源码编辑」写下你的文风要求、公司抬头与合规红线。保存后，每次新建工程仓库都将自动遵循。',
          }, [], d),
        ], d),
      )
      return
    }
    renderSafeMarkdownInto(previewBoxEl, markdown, { doc: d, style: 'prefs' })
  }

  async function persistNow() {
    clearDebounce()
    const bytes = computeUtf8Bytes(markdown)
    if (bytes > PREFERENCES_MAX_BYTES) {
      saveState = 'oversize'
      errorMessage = '超出 100 KB 限制，请精简后再保存'
      syncInlineStatus()
      return null
    }
    const seq = ++saveSeq
    saveState = 'saving'
    errorMessage = ''
    syncInlineStatus()
    try {
      const saved = await savePersonalPreferences(markdown, { fetchImpl })
      if (destroyed || seq !== saveSeq) return saved
      exists = true
      savedMarkdown = saved.markdown
      updatedAt = saved.updatedAt
      saveState = 'saved'
      syncInlineStatus()
      onSaved?.(saved)
      return saved
    } catch (err) {
      if (destroyed || seq !== saveSeq) return null
      saveState = 'error'
      errorMessage = err?.message || '保存失败'
      syncInlineStatus()
      onError?.(err)
      return null
    }
  }

  function scheduleSave() {
    clearDebounce()
    const bytes = computeUtf8Bytes(markdown)
    if (bytes > PREFERENCES_MAX_BYTES) {
      saveState = 'oversize'
      syncInlineStatus()
      return
    }
    saveState = 'dirty'
    syncInlineStatus()
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      void persistNow()
    }, debounceMs)
  }

  function insertStarterTemplate(templateId) {
    const tpl = PREFERENCES_STARTER_TEMPLATES.find((t) => t.id === templateId)
    if (!tpl) return
    const sep = markdown.trim().length > 0 ? '\n\n' : ''
    markdown = `${markdown.trimEnd()}${sep}${tpl.snippet}`
    if (textareaEl) {
      textareaEl.value = markdown
    }
    mode = 'edit'
    if (hostEl) render(hostEl)
    textareaEl?.focus?.()
    scheduleSave()
  }

  function setMode(nextMode) {
    mode = nextMode === 'edit' ? 'edit' : 'preview'
    if (hostEl) render(hostEl)
    if (mode === 'edit') {
      textareaEl?.focus?.()
    }
  }

  async function load() {
    saveState = 'loading'
    errorMessage = ''
    syncInlineStatus()
    try {
      const data = await getPersonalPreferences({ fetchImpl })
      if (destroyed) return data
      exists = Boolean(data.exists)
      markdown = data.markdown || ''
      savedMarkdown = markdown
      updatedAt = data.updatedAt || null
      saveState = exists ? 'saved' : 'idle'
      if (hostEl) render(hostEl)
      return data
    } catch (err) {
      if (destroyed) return null
      saveState = 'error'
      errorMessage = err?.message || '加载失败'
      syncInlineStatus()
      onError?.(err)
      return null
    }
  }

  function render(targetEl = hostEl) {
    const d = getDoc()
    if (!d || !targetEl) return null
    hostEl = targetEl
    clearEl(targetEl)

    const isEdit = mode === 'edit'
    statusPillEl = h('span', {
      id: 'v5x-prefs-saved-pill',
      class: `v5x-prefs-saved-pill is-${saveState}`,
      role: 'status',
      'aria-live': 'polite',
    }, [], d)

    const crumbBar = h('div', { class: 'v5x-prefs-crumb-bar' }, [
      h('div', { class: 'v5x-prefs-crumb-l' }, [
        h('span', { class: 'v5x-prefs-path' }, [
          '个人空间 / ',
          h('strong', { text: '偏好与规范.md' }, [], d),
        ], d),
        statusPillEl,
      ], d),
      h('div', { class: 'v5x-prefs-crumb-r' }, [
        h('div', { class: 'v5x-mini-seg', role: 'tablist', 'aria-label': '编辑与预览切换' }, [
          h('button', {
            id: 'v5x-btn-prefs-preview',
            type: 'button',
            role: 'tab',
            'aria-selected': String(!isEdit),
            class: `v5x-mini-seg-btn${!isEdit ? ' is-active' : ''}`,
            text: '排版预览',
            on: { click: () => setMode('preview') },
          }, [], d),
          h('button', {
            id: 'v5x-btn-prefs-edit',
            type: 'button',
            role: 'tab',
            'aria-selected': String(isEdit),
            class: `v5x-mini-seg-btn${isEdit ? ' is-active' : ''}`,
            text: '源码编辑',
            on: { click: () => setMode('edit') },
          }, [], d),
        ], d),
      ], d),
    ], d)

    const headEl = h('div', { class: 'v5x-prefs-head' }, [
      h('h1', { class: 'v5x-prefs-h1', text: '个人偏好与规范' }, [], d),
      h('p', {
        class: 'v5x-prefs-sub',
        text: 'Agent 每次建仓自动遵循 · 抬头、措辞、数值格式与合规红线均在此处以纯 Markdown 维护。',
      }, [], d),
    ], d)

    const tplStrip = h('div', { class: 'v5x-tpl-strip', 'aria-label': '快捷模板插入' }, [
      h('span', { class: 'v5x-tpl-label', text: '快捷模板：' }, [], d),
      ...PREFERENCES_STARTER_TEMPLATES.map((tpl) =>
        h('button', {
          type: 'button',
          class: 'v5x-tpl-chip',
          dataset: { tplId: tpl.id },
          on: { click: () => insertStarterTemplate(tpl.id) },
        }, [
          h('span', { class: 'v5x-tpl-plus', text: '+' }, [], d),
          h('span', { text: tpl.label }, [], d),
        ], d),
      ),
    ], d)

    previewBoxEl = h('div', {
      id: 'v5x-prefs-preview-box',
      class: `v5x-md-preview-render${isEdit ? ' is-hidden' : ''}`,
    }, [], d)

    textareaEl = h('textarea', {
      id: 'v5x-prefs-editor-ta',
      class: `v5x-md-editor-area${isEdit ? '' : ' is-hidden'}`,
      spellcheck: 'false',
      placeholder: '在此编写你的文风要求、公司简介或合规红线（支持标准 Markdown 语法）…',
      'aria-label': '偏好与规范 Markdown 源码',
      value: markdown,
      on: {
        input: (e) => {
          markdown = String(e.target?.value ?? '')
          scheduleSave()
        },
        keydown: (e) => {
          if ((e.metaKey || e.ctrlKey) && String(e.key || '').toLowerCase() === 's') {
            e.preventDefault?.()
            void persistNow()
          }
        },
        blur: () => {
          if (markdown !== savedMarkdown && saveState === 'dirty') {
            void persistNow()
          }
        },
      },
    }, [], d)

    const canvasWrap = h('div', { class: 'v5x-prefs-md-canvas' }, [previewBoxEl, textareaEl], d)

    byteFootEl = h('span', { id: 'v5x-prefs-byte-counter' }, [], d)
    const footEl = h('div', { class: 'v5x-prefs-foot' }, [
      byteFootEl,
      h('span', { text: '新建工程仓库时自动写入 README.md 关联说明' }, [], d),
    ], d)

    const sheet = h('article', {
      id: 'v5x-prefs-sheet',
      class: 'v5x-prefs-sheet',
      'aria-label': '个人偏好与规范编辑器',
    }, [crumbBar, headEl, tplStrip, canvasWrap, footEl], d)

    const desk = h('div', { class: 'v5x-editorial-desk' }, [sheet], d)
    targetEl.appendChild(desk)

    refreshPreviewCanvas()
    syncInlineStatus()
    return desk
  }

  return {
    render,
    load,
    persistNow,
    insertStarterTemplate,
    setMode,
    getMode: () => mode,
    getMarkdown: () => markdown,
    getSaveState: () => saveState,
    setMarkdown: (next, { save = true } = {}) => {
      markdown = String(next ?? '')
      if (textareaEl) textareaEl.value = markdown
      refreshPreviewCanvas()
      if (save) scheduleSave()
      else syncInlineStatus()
    },
    destroy: () => {
      destroyed = true
      clearDebounce()
    },
  }
}
