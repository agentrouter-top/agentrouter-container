// Zero-Trust Sandboxed HTML Interactive Design Draft Viewer (`web/features/v5-canvas/html-draft-viewer.js`).
// Implements SPEC.md Pillar 3:
//   - Strict `<iframe class="v5-html-draft-frame" sandbox="allow-scripts">` ONLY
//     (NO allow-same-origin, NO allow-top-navigation, NO allow-forms, NO allow-popups, NO allow-modals, NO allow-downloads!)
//   - Ephemeral 128-bit `bridgeNonce` handshake (`xuzhang:artifact-init` -> `xuzhang:artifact-choice`)
//   - Strict source/origin/nonce/key/size/rate-limit validation + plain-text control/bidi stripping
//   - Converts valid choice into `xuzhang:quote-to-chat` + non-destructive `#v5-c3-input` draft with ZERO auto-send!
//   - Read-only mode (`readOnly: true`, public guest `/share/:token`) completely disables the choice bridge.

import { el, svgEl } from './dom-utils.js'

export const HTML_DRAFT_SANDBOX_ATTR = 'allow-scripts'
export const HTML_DRAFT_ALLOW_POLICY =
  "camera 'none'; microphone 'none'; geolocation 'none'; payment 'none'; usb 'none'; clipboard-read 'none'; clipboard-write 'none'"
export const MAX_CHOICE_PAYLOAD_BYTES = 2048
export const CHOICE_RATE_LIMIT_MS = 300
const ALLOWED_CHOICE_KEYS = new Set(['type', 'nonce', 'optionId', 'label', 'summary'])
const CONTROL_AND_BIDI_RE = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g

export function generateBridgeNonce() {
  const bytes = new Uint8Array(16)
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256)
    }
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

export function sanitizeChoiceText(raw, maxLen = 120) {
  if (raw === undefined || raw === null) return ''
  const cleaned = String(raw).replace(CONTROL_AND_BIDI_RE, '').replace(/\s+/g, ' ').trim()
  if (!cleaned) return ''
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen).trim() : cleaned
}

function measureUtf8Bytes(str) {
  if (typeof TextEncoder === 'function') {
    return new TextEncoder().encode(str).byteLength
  }
  return unescape(encodeURIComponent(str)).length
}

/**
 * Pure validator for incoming `xuzhang:artifact-choice` postMessage events.
 * Returns normalized `{ optionId, label, summary }` or `null` if ANY security invariant fails.
 */
export function validateArtifactChoiceMessage(
  event,
  {
    expectedSource = null,
    expectedNonce = '',
    maxPayloadBytes = MAX_CHOICE_PAYLOAD_BYTES,
  } = {},
) {
  if (!event || !expectedSource || !expectedNonce) return null
  if (event.source !== expectedSource) return null
  if (event.origin !== 'null') return null

  const data = event.data
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  if (data.type !== 'xuzhang:artifact-choice') return null
  if (typeof data.nonce !== 'string' || data.nonce !== expectedNonce) return null

  for (const key of Object.keys(data)) {
    if (!ALLOWED_CHOICE_KEYS.has(key)) return null
  }

  let serialized = ''
  try {
    serialized = JSON.stringify(data)
  } catch {
    return null
  }
  if (!serialized || measureUtf8Bytes(serialized) > Math.max(256, Number(maxPayloadBytes) || MAX_CHOICE_PAYLOAD_BYTES)) {
    return null
  }

  const label = sanitizeChoiceText(data.label, 120)
  if (!label) return null
  const optionId = sanitizeChoiceText(data.optionId, 64)
  const summary = sanitizeChoiceText(data.summary, 400)
  return { optionId, label, summary }
}

function appendCacheBustParam(rawUrl, rev) {
  const url = String(rawUrl || '').trim()
  if (!url) return ''
  if (!rev) return url
  const sep = url.includes('?') ? '&' : '?'
  return `${url}${sep}_r=${encodeURIComponent(String(rev))}`
}

function createReloadSvg() {
  return svgEl(
    '0 0 24 24',
    [
      { tag: 'path', d: 'M21 12a9 9 0 1 1-2.64-6.36' },
      { tag: 'polyline', points: '21 3 21 9 15 9' },
    ],
    { width: 12, height: 12, strokeWidth: 2, className: 'v5-html-draft-reload-ico' },
  )
}

function dispatchWindowSafe(win, eventName, detail) {
  if (!win || typeof win.dispatchEvent !== 'function') return false
  try {
    const evt =
      typeof CustomEvent === 'function'
        ? new CustomEvent(eventName, { detail })
        : { type: eventName, detail }
    return win.dispatchEvent(evt)
  } catch {
    return false
  }
}

export function mountHtmlDraftViewer(
  containerEl,
  {
    file = null,
    artifact = null,
    artifactId = '',
    projectId = '',
    previewUrl = '',
    resolvePreviewUrl = null,
    downloadUrl = '',
    versionLabel = '',
    readOnly = false,
    allowSelectionBridge = true,
    maxPayloadBytes = MAX_CHOICE_PAYLOAD_BYTES,
    showToolbar = true,
    doc = null,
    win = null,
    nowFn = () => Date.now(),
    onChoiceSelected = null,
    onShowToast = null,
  } = {},
) {
  const d = doc || (typeof document !== 'undefined' ? document : null)
  const w = win || (typeof window !== 'undefined' ? window : null)
  if (!containerEl || !d) return { el: null, destroy() {} }

  const resolvedArtifactId = String(artifactId || artifact?.id || file?.artifactId || '').trim()
  const resolvedFileId = String(file?.id || artifact?.fileId || '').trim()
  const resolvedTitle = String(
    artifact?.title || file?.filename || file?.path?.split?.('/').pop?.() || 'HTML 交互设计稿.html',
  )
  const resolvedVer = String(
    versionLabel ||
      artifact?.versionLabel ||
      (artifact?.effectiveVersionNum ? `v${artifact.effectiveVersionNum}` : '') ||
      (file?.versionNum ? `v${file.versionNum}` : file?.version || ''),
  ).trim()
  const bridgeEnabled = Boolean(!readOnly && allowSelectionBridge)

  let destroyed = false
  let reloadSeq = 0
  let bridgeNonce = bridgeEnabled ? generateBridgeNonce() : ''
  let lastChoiceAtMs = 0
  let iframeEl = null

  const statusSpan = el('span', { className: 'v5-vb-meta', text: previewUrl ? '安全隔离预览' : '未登记设计稿' })

  function sendInitHandshake() {
    if (destroyed || !bridgeEnabled || !iframeEl?.contentWindow) return
    try {
      iframeEl.contentWindow.postMessage(
        {
          type: 'xuzhang:artifact-init',
          nonce: bridgeNonce,
          artifactId: resolvedArtifactId,
          readOnly: false,
        },
        '*',
      )
    } catch {
      // Non-fatal in mock/detached iframe environments
    }
  }

  function applyChoiceToComposer({ optionId, label, summary }) {
    const selectedText = summary ? `${label}（${summary}）` : label
    const quotePayload = {
      fileId: resolvedFileId || resolvedArtifactId,
      filename: resolvedTitle,
      sectionTitle: `设计方案选择：${label}`,
      selectedText,
      spaceScope: 'project',
      ...(projectId ? { previewProjectId: String(projectId) } : {}),
    }

    dispatchWindowSafe(w, 'xuzhang:quote-to-chat', quotePayload)

    // Pre-fill `#v5-c3-input` ONLY when empty — NEVER overwrite customer typing, NEVER auto-send!
    const inputEl = d.getElementById?.('v5-c3-input') || d.getElementById?.('chat-input') || null
    if (inputEl && !inputEl.disabled) {
      const currentVal = String(inputEl.value ?? '').trim()
      if (!currentVal) {
        inputEl.value = `采用「${label}」，请按此方向推进后续成稿。`
        try {
          const inpEvt = typeof Event === 'function' ? new Event('input', { bubbles: true }) : { type: 'input' }
          inputEl.dispatchEvent?.(inpEvt)
        } catch {
          // ignore synthetic event errors in minimal harnesses
        }
      }
      inputEl.focus?.()
    }

    onChoiceSelected?.({ optionId, label, summary, quote: quotePayload })
    onShowToast?.(`已将「${label}」填入对话框，确认后即可发送`, 'ok')
  }

  function onWindowMessage(event) {
    if (destroyed || !bridgeEnabled || !iframeEl?.contentWindow) return
    const choice = validateArtifactChoiceMessage(event, {
      expectedSource: iframeEl.contentWindow,
      expectedNonce: bridgeNonce,
      maxPayloadBytes,
    })
    if (!choice) return

    const now = Number(nowFn())
    if (lastChoiceAtMs > 0 && now - lastChoiceAtMs < CHOICE_RATE_LIMIT_MS) return
    lastChoiceAtMs = now
    applyChoiceToComposer(choice)
  }

  function buildSandboxedIframe(srcUrl) {
    const frame = d.createElement('iframe')
    frame.className = 'v5-html-draft-frame'
    frame.title = `${resolvedTitle} · HTML 交互设计稿预览`
    // STRICT SECURITY INVARIANT: sandbox MUST be `allow-scripts` ONLY!
    frame.setAttribute('sandbox', HTML_DRAFT_SANDBOX_ATTR)
    frame.setAttribute('referrerpolicy', 'no-referrer')
    frame.setAttribute('allow', HTML_DRAFT_ALLOW_POLICY)
    frame.dataset.artifactId = resolvedArtifactId
    frame.dataset.readOnly = String(Boolean(readOnly))
    if (bridgeEnabled) {
      frame.addEventListener('load', () => {
        if (!destroyed) {
          statusSpan.textContent = '安全隔离预览 · 支持回传方案选择'
          sendInitHandshake()
        }
      })
    } else {
      frame.addEventListener('load', () => {
        if (!destroyed) statusSpan.textContent = '只读交互预览'
      })
    }
    frame.src = srcUrl
    return frame
  }

  function reloadDraft() {
    if (destroyed || !previewUrl || !stageEl) return
    reloadSeq += 1
    if (bridgeEnabled) {
      bridgeNonce = generateBridgeNonce()
      lastChoiceAtMs = 0
    }
    statusSpan.textContent = '正在重新加载设计稿…'
    const baseUrl = (typeof resolvePreviewUrl === 'function' ? resolvePreviewUrl() : '') || previewUrl
    const nextUrl = appendCacheBustParam(baseUrl, reloadSeq)
    const nextFrame = buildSandboxedIframe(nextUrl)
    if (iframeEl) {
      try {
        iframeEl.src = 'about:blank'
      } catch {
        // ignore
      }
    }
    iframeEl = nextFrame
    stageEl.replaceChildren(nextFrame)
  }

  const stageEl = el('div', { className: 'v5-html-draft-stage' })
  if (previewUrl) {
    iframeEl = buildSandboxedIframe(previewUrl)
    stageEl.appendChild(iframeEl)
  } else {
    stageEl.appendChild(
      el(
        'div',
        { className: 'v5-html-draft-empty' },
        el('p', { className: 'v5-html-draft-empty-title', text: '该 HTML 文件暂未登记为交互设计稿' }),
        el('p', {
          className: 'v5-html-draft-empty-sub',
          text: '为确保账号与工作台安全，仅已登记的交互设计稿可在安全隔离视图中在线运行；你仍可下载原件本地查看。',
        }),
        downloadUrl
          ? el('a', {
              className: 'v5-hairline-btn',
              href: downloadUrl,
              download: resolvedTitle,
              rel: 'noopener noreferrer',
              text: '下载原文件',
            })
          : null,
      ),
    )
  }

  const toolbarEl = showToolbar
    ? el(
        'div',
        { className: 'v5-viewer-bar v5-html-draft-bar' },
        el(
          'div',
          { className: 'v5-vb-left' },
          el('span', { className: 'v5-html-draft-pill', text: 'HTML 交互稿' }),
          el('span', { className: 'v5-vb-file', text: resolvedTitle, title: resolvedTitle }),
          resolvedVer ? el('span', { className: 'v5-html-draft-ver', text: resolvedVer }) : null,
          statusSpan,
        ),
        el(
          'div',
          { className: 'v5-vb-right' },
          previewUrl
            ? el(
                'button',
                {
                  type: 'button',
                  className: 'v5-canvas-action-btn v5-html-draft-reload-btn',
                  title: '重新加载设计稿',
                  dataset: { action: 'reload-html-draft' },
                  on: { click: reloadDraft },
                },
                createReloadSvg(),
                el('span', { text: '重新加载' }),
              )
            : null,
        ),
      )
    : null

  const shellEl = el(
    'div',
    {
      className: `v5-viewer-shell v5-html-draft-shell${readOnly ? ' is-readonly' : ''}`,
      dataset: { viewerKind: 'html_draft', artifactId: resolvedArtifactId },
    },
    toolbarEl,
    stageEl,
  )

  containerEl.replaceChildren(shellEl)

  if (bridgeEnabled && w && typeof w.addEventListener === 'function') {
    w.addEventListener('message', onWindowMessage)
  }

  return {
    el: shellEl,
    getIframe: () => iframeEl,
    getBridgeNonce: () => (bridgeEnabled ? bridgeNonce : ''),
    isBridgeEnabled: () => bridgeEnabled,
    reload: reloadDraft,
    triggerInitHandshake: sendInitHandshake,
    applyScale() {},
    setRailCollapsed() {},
    focusTarget() {},
    destroy() {
      if (destroyed) return
      destroyed = true
      if (bridgeEnabled && w && typeof w.removeEventListener === 'function') {
        w.removeEventListener('message', onWindowMessage)
      }
      if (iframeEl) {
        try {
          iframeEl.src = 'about:blank'
        } catch {
          // ignore
        }
      }
      iframeEl = null
      shellEl.remove?.()
    },
  }
}
