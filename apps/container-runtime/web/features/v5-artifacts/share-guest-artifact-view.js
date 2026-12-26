// Standalone Public `/share/:token` Artifact & Pack Guest View (`web/features/v5-artifacts/share-guest-artifact-view.js`).
// Implements SPEC.md Pillar 5 & Pillar 6/7 Blue-4:
//   - Consumes `/api/public/v1/shares/:token*` ONLY (ZERO customer auth, ZERO tenant fields)
//   - Supports BOTH `scope === 'single_artifact'` AND `scope === 'pack'` (list + live preview + 1-click ZIP)
//   - HTML drafts render via `mountHtmlDraftViewer(..., { readOnly: true, allowSelectionBridge: false })`
//     (strict `<iframe sandbox="allow-scripts">` with choice bridge COMPLETELY DISABLED!)
//   - Strictly enforces `allowDownload`: hides all download & ZIP buttons when `allowDownload === false`
//   - Crisp Misty-Alabaster passcode unlock (429 retry-after notice) + 404/410 expired/revoked notices
//   - Pure DOM builders only — zero raw HTML strings, zero native blocking dialogs, solid porcelain only.

import { hasPdfMagicBytes } from '../v5-canvas/dom-utils.js'
import { mountHtmlDraftViewer } from '../v5-canvas/html-draft-viewer.js'
import { mountV5PdfViewer } from '../v5-canvas/pdf-image-viewers.js'
import { mountV5SpreadsheetViewer } from '../v5-canvas/sheet-code-viewers.js'
import {
  clearEl, createBrandMarkSvg, createDownloadSvg, createEyeSvg, createPasscodeLockSvg,
  formatExpiryDateShort, formatExpiryRemainingZh, formatFileSizeShort, h,
  renderSafeMarkdownInto, resolveDoc, resolveWin,
} from '../v5-extras/dom-utils.js'
import { deriveArtifactMonogram } from './a3-popover.js'
import {
  buildPublicArtifactContentUrl, buildPublicArtifactHtmlPreviewUrl,
  buildPublicArtifactPackZipUrl, buildPublicArtifactPreviewPdfUrl,
  fetchPublicArtifactBuffer, fetchPublicArtifactText,
  getPublicArtifactShare, unlockPublicArtifactShare,
} from './api-artifacts.js'

function appendQueryParam(rawUrl, key, val) {
  const url = String(rawUrl || '').trim()
  const v = String(val || '').trim()
  if (!url || !v || url.includes(`${key}=`)) return url
  return `${url}${url.includes('?') ? '&' : '?'}${encodeURIComponent(key)}=${encodeURIComponent(v)}`
}

export function createArtifactGuestShareViewController({
  token = '', hostEl = null, initialData = null, initialError = null,
  doc = null, win = null, fetchImpl = null, loadPdfJs = null, loadDocxPreview = null,
} = {}) {
  const getDoc = () => resolveDoc(doc)
  const getWin = () => resolveWin(win)

  let mountEl = hostEl
  let viewState = 'loading' // 'loading' | 'not_found' | 'expired' | 'revoked' | 'error' | 'passcode' | 'unlocked'
  let shareData = null
  let selectedArtifactId = ''
  let accessToken = ''
  let passcodeInput = ''
  let passcodeVisible = false
  let passcodeError = ''
  let unlocking = false
  let errorDetail = ''
  let activeViewerHandle = null
  let previewLoadSeq = 0
  let destroyed = false

  function destroyActiveViewer() {
    try { activeViewerHandle?.destroy?.() } catch { /* ignore */ }
    activeViewerHandle = null
  }

  const resolveArtifactsList = () => (Array.isArray(shareData?.artifacts) ? shareData.artifacts.filter(Boolean) : [])
  const resolveSelectedArtifact = () => {
    const list = resolveArtifactsList()
    return list.find((a) => a.artifactId === selectedArtifactId) || list[0] || null
  }

  const resolveArtifactContentUrl = (art, { download = false } = {}) => {
    if (!art) return ''
    const base = art.contentUrl || buildPublicArtifactContentUrl(token, art.artifactId, { download, accessToken })
    const withTok = appendQueryParam(base, 'accessToken', accessToken)
    return download ? appendQueryParam(withTok, 'download', '1') : withTok
  }
  const resolveArtifactPreviewPdfUrl = (art) => {
    if (!art) return ''
    if (Object.prototype.hasOwnProperty.call(art, 'previewPdfUrl') && !art.previewPdfUrl) return ''
    return appendQueryParam(art.previewPdfUrl || buildPublicArtifactPreviewPdfUrl(token, art.artifactId, { accessToken }), 'accessToken', accessToken)
  }
  const resolveArtifactHtmlPreviewUrl = (art) =>
    art ? appendQueryParam(art.htmlPreviewUrl || buildPublicArtifactHtmlPreviewUrl(token, art.artifactId, { accessToken }), 'accessToken', accessToken) : ''
  const resolvePackZipUrl = () =>
    appendQueryParam(shareData?.packDownloadUrl || buildPublicArtifactPackZipUrl(token, { accessToken }), 'accessToken', accessToken)

  function triggerSafeDownload(href, filename) {
    const d = getDoc()
    if (!d || !href || !shareData?.allowDownload) return
    const a = h('a', { href, download: filename || 'artifact', rel: 'noopener noreferrer', class: 'hidden' }, [], d)
    d.body?.appendChild?.(a); a.click?.(); a.remove?.()
  }

  function applyErrorState(err) {
    const status = Number(err?.status || 0)
    const code = String(err?.code || '').toLowerCase()
    viewState = status === 410 ? (code === 'share_revoked' ? 'revoked' : 'expired') : status === 404 ? 'not_found' : 'error'
    errorDetail = err?.message || ''
  }

  function applyLoadedShare(data) {
    shareData = data
    if (data?.requiresPasscode && !data?.unlocked) { viewState = 'passcode'; render(); return }
    const list = resolveArtifactsList()
    if (list.length === 0) {
      viewState = 'not_found'; errorDetail = '分享内容已下线或暂不可访问'; render(); return
    }
    if (!selectedArtifactId || !list.some((a) => a.artifactId === selectedArtifactId)) {
      selectedArtifactId = list[0].artifactId
    }
    viewState = 'unlocked'
    render()
    void hydrateSelectedArtifactPreview()
  }

  async function loadShare() {
    if (!token) { viewState = 'not_found'; render(); return null }
    viewState = 'loading'; render()
    try {
      const data = await getPublicArtifactShare(token, { accessToken, fetchImpl })
      if (destroyed) return null
      applyLoadedShare(data)
      return data
    } catch (err) {
      if (destroyed) return null
      applyErrorState(err); render(); return null
    }
  }

  async function submitPasscode(e) {
    e?.preventDefault?.()
    if (unlocking) return
    const trimmed = passcodeInput.trim()
    if (!trimmed) { passcodeError = '请输入访问密码'; render(); return }
    unlocking = true; passcodeError = ''; render()
    try {
      const res = await unlockPublicArtifactShare(token, trimmed, { fetchImpl })
      if (destroyed) return
      accessToken = String(res?.shareAccessToken || '')
      unlocking = false
      await loadShare()
    } catch (err) {
      if (destroyed) return
      unlocking = false
      if (err?.status === 403) passcodeError = '访问密码不正确，请核对后重试。'
      else if (err?.status === 429) {
        const sec = Number(err?.retryAfterSeconds || 0)
        passcodeError = sec > 0 ? `验证尝试过于频繁，请约 ${sec} 秒后再试。` : '验证尝试过于频繁，请稍后再试。'
      } else if (err?.status === 410 || err?.status === 404) applyErrorState(err)
      else passcodeError = err?.message || '验证失败，请重试。'
      render()
    }
  }

  async function renderGuestDocxFallback(d, stageHost, art, seq) {
    const GUEST_A4_WIDTH = 794
    const GUEST_A4_HEIGHT = 1123
    try {
      const contentUrl = resolveArtifactContentUrl(art, { download: false })
      const res = await fetchPublicArtifactBuffer(contentUrl, { accessToken, fetchImpl })
      if (destroyed || seq !== previewLoadSeq || !res?.buffer) return false
      const loader =
        typeof loadDocxPreview === 'function'
          ? loadDocxPreview
          : () => import('../../vendor/docx-preview-bundle.min.js')
      const mod = await loader()
      const renderAsync = mod?.renderAsync || mod?.default?.renderAsync
      if (typeof renderAsync !== 'function' || destroyed || seq !== previewLoadSeq) return false

      const stagingHost = h('div', { class: 'v5x-docx-staging' }, [], d)
      const styleHost = h('div', { class: 'v5x-docx-styles' }, [], d)
      await renderAsync(res.buffer, stagingHost, styleHost, {
        className: 'ar-docx', inWrapper: true, ignoreWidth: false, ignoreHeight: false, breakPages: true, useBase64URL: true,
      })
      if (destroyed || seq !== previewLoadSeq) return false

      let sections = Array.from(stagingHost.querySelectorAll?.('section.ar-docx') || [])
      if (sections.length === 0) {
        sections = Array.from(stagingHost.children || stagingHost.childNodes || []).filter((n) => n?.nodeType === 1)
      }
      if (sections.length === 0) return false

      const stackEl = h('div', { class: 'v5x-a4-stack' }, [styleHost], d)
      const deskEl = h('div', { id: 'v5x-guest-a4-desk', class: 'v5x-guest-a4-desk' }, [stackEl], d)
      const availW = Math.max(480, (stageHost.clientWidth || 1000) - 64)
      const zoomScale = Math.min(0.82, Math.max(0.54, availW / GUEST_A4_WIDTH))

      sections.forEach((secEl, idx) => {
        const naturalW = Math.max(GUEST_A4_WIDTH, Math.ceil(Number(secEl.scrollWidth || secEl.offsetWidth) || GUEST_A4_WIDTH))
        const naturalH = Math.max(GUEST_A4_HEIGHT, Math.ceil(Number(secEl.scrollHeight || secEl.offsetHeight) || GUEST_A4_HEIGHT))
        const effScale = (GUEST_A4_WIDTH / naturalW) * zoomScale
        secEl.classList?.add?.('v5-docx-section-inner')
        const pageArticle = h('article', {
          class: 'v5x-a4-page is-docx-page',
          dataset: { pageNumber: String(idx + 1) },
          style: {
            padding: '0',
            width: `${naturalW}px`,
            height: `${naturalH}px`,
            minHeight: `${GUEST_A4_HEIGHT}px`,
            transformOrigin: 'top left',
            transform: `scale(${effScale})`,
          },
        }, [secEl], d)
        const scaleBox = h('div', {
          class: 'v5x-a4-scale-box',
          dataset: { logicalWidth: String(naturalW), logicalHeight: String(naturalH) },
          style: { width: `${Math.round(naturalW * effScale)}px`, height: `${Math.round(naturalH * effScale)}px` },
        }, [pageArticle], d)
        stackEl.appendChild(h('div', { class: 'v5x-a4-row' }, [scaleBox], d))
      })

      clearEl(stageHost)
      stageHost.appendChild(deskEl)
      activeViewerHandle = { destroy() { clearEl(stageHost) } }
      return true
    } catch {
      return false
    }
  }

  function renderFallbackCard(d, art, message) {
    const canDownload = Boolean(shareData?.allowDownload)
    const meta = [art.versionLabel, art.bytes ? formatFileSizeShort(art.bytes) : '', art.kindLabel].filter(Boolean).join(' · ')
    return h('div', { class: 'v5-art-guest-fallback-stage' }, [
      h('div', { class: 'v5-art-guest-fallback-card' }, [
        h('p', { class: 'v5x-pc-kicker', text: 'READ-ONLY ARTIFACT' }, [], d),
        h('h2', { class: 'v5-art-guest-fb-title', text: art.title || art.filename || '只读制品' }, [], d),
        h('p', { class: 'v5-art-guest-fb-meta', text: meta }, [], d),
        h('p', { class: 'v5-art-guest-fb-desc', text: message }, [], d),
        canDownload
          ? h('button', {
              type: 'button', class: 'v5x-primary-pill',
              on: { click: () => triggerSafeDownload(resolveArtifactContentUrl(art, { download: true }), art.filename) },
            }, [createDownloadSvg('v5x-ico-dl', d), h('span', { text: `下载 ${art.filename || '原件'}` }, [], d)], d)
          : h('span', { class: 'v5-art-guest-ro-pill', text: '分享人已设为仅在线只读浏览' }, [], d),
      ], d),
    ], d)
  }

  async function hydrateSelectedArtifactPreview() {
    const d = getDoc()
    const art = resolveSelectedArtifact()
    const stageHost = mountEl?.querySelector?.('#v5-art-guest-preview-host')
    if (!d || !art || !stageHost || destroyed) return

    destroyActiveViewer()
    const seq = ++previewLoadSeq
    const kind = String(art.previewKind || '').toLowerCase()
    const canDownload = Boolean(shareData?.allowDownload)
    const downloadHref = canDownload ? resolveArtifactContentUrl(art, { download: true }) : ''

    if (kind === 'html_draft' || /\.html?$/i.test(String(art.filename || ''))) {
      activeViewerHandle = mountHtmlDraftViewer(stageHost, {
        artifact: art, artifactId: art.artifactId, previewUrl: resolveArtifactHtmlPreviewUrl(art),
        versionLabel: art.versionLabel || '', readOnly: true, allowSelectionBridge: false,
        showToolbar: shareData?.scope !== 'pack', doc: d, win: getWin(),
      })
      return
    }

    if (kind === 'image') {
      clearEl(stageHost)
      stageHost.appendChild(h('div', { class: 'v5-art-guest-img-stage' }, [
        h('img', { class: 'v5-art-guest-img', src: resolveArtifactContentUrl(art, { download: false }), alt: art.title || art.filename || '图像制品' }, [], d),
      ], d))
      return
    }

    if (kind === 'spreadsheet') {
      clearEl(stageHost)
      stageHost.appendChild(h('div', { class: 'v5-art-guest-loading', text: '正在载入表格预览…' }, [], d))
      const contentUrl = resolveArtifactContentUrl(art, { download: false })
      try {
        const handle = await mountV5SpreadsheetViewer(stageHost, {
          file: { id: art.artifactId, filename: art.filename, mimeType: art.mimeType, bytes: art.bytes },
          fetchBuffer: async () => (await fetchPublicArtifactBuffer(contentUrl, { accessToken, fetchImpl })).buffer,
          fetchText: async () => (await fetchPublicArtifactText(contentUrl, { accessToken, fetchImpl })).text,
          downloadUrl: downloadHref,
        })
        if (destroyed || seq !== previewLoadSeq) { handle?.destroy?.(); return }
        activeViewerHandle = handle
      } catch {
        if (destroyed || seq !== previewLoadSeq) return
        clearEl(stageHost)
        stageHost.appendChild(renderFallbackCard(d, art, '表格预览暂不可用，可通过原件方式查看。'))
      }
      return
    }

    if (kind === 'markdown' || kind === 'code') {
      clearEl(stageHost)
      stageHost.appendChild(h('div', { class: 'v5-art-guest-loading', text: '正在载入只读内容…' }, [], d))
      try {
        const res = await fetchPublicArtifactText(resolveArtifactContentUrl(art, { download: false }), { accessToken, fetchImpl })
        if (destroyed || seq !== previewLoadSeq) return
        clearEl(stageHost)
        const sheet = h('article', { class: 'v5x-guest-readme-sheet' }, [], d)
        if (kind === 'markdown') {
          const body = h('div', { class: 'v5x-guest-readme-body' }, [], d)
          renderSafeMarkdownInto(body, res.text || '', { doc: d, style: 'doc' })
          sheet.appendChild(body)
        } else {
          sheet.appendChild(h('pre', { class: 'v5-art-guest-code-pre', text: res.text || '' }, [], d))
        }
        stageHost.appendChild(h('div', { class: 'v5x-guest-readme-desk' }, [sheet], d))
      } catch {
        if (destroyed || seq !== previewLoadSeq) return
        clearEl(stageHost)
        stageHost.appendChild(renderFallbackCard(d, art, '文档内容加载失败，请刷新重试。'))
      }
      return
    }

    if (kind === 'pdf' || kind === 'a4_doc') {
      clearEl(stageHost)
      stageHost.appendChild(h('div', { class: 'v5-art-guest-loading', text: '正在生成精准版式预览…' }, [], d))
      const pdfUrl = kind === 'pdf' ? resolveArtifactContentUrl(art, { download: false }) : resolveArtifactPreviewPdfUrl(art)
      let pdfBuf = null
      if (pdfUrl) {
        try {
          const res = await fetchPublicArtifactBuffer(pdfUrl, { accessToken, fetchImpl })
          if (hasPdfMagicBytes(res?.buffer)) pdfBuf = res.buffer
        } catch { pdfBuf = null }
      }
      if (destroyed || seq !== previewLoadSeq) return
      if (pdfBuf) {
        const handle = await mountV5PdfViewer(stageHost, {
          file: { id: art.artifactId, filename: art.filename, mimeType: art.mimeType, bytes: art.bytes },
          fetchBuffer: async () => pdfBuf, downloadUrl: downloadHref,
          ...(typeof loadPdfJs === 'function' ? { loadPdfJs } : {}),
          metaLabel: '只读分享 · 精准版式预览', loadingLabel: '正在生成精准版式预览…', showDownloadButton: false,
        })
        if (destroyed || seq !== previewLoadSeq) { handle?.destroy?.(); return }
        if (handle && handle.getPageCount() > 0 && !handle.isFallback?.()) { activeViewerHandle = handle; return }
        handle?.destroy?.()
      }
      if (kind === 'a4_doc' && /\.docx$/i.test(String(art.filename || ''))) {
        const renderedDocx = await renderGuestDocxFallback(d, stageHost, art, seq)
        if (destroyed || seq !== previewLoadSeq) return
        if (renderedDocx) return
      }
      clearEl(stageHost)
      stageHost.appendChild(renderFallbackCard(d, art, canDownload ? '当前文档支持下载完整原件查看与打印。' : '当前文档在线版式转换暂未就绪，请联系分享人确认权限。'))
      return
    }

    clearEl(stageHost)
    stageHost.appendChild(renderFallbackCard(d, art, canDownload ? '该格式暂不支持在线预览，请点击下方按钮下载原件。' : '该格式暂不支持在线预览，且分享人未开启下载权限。'))
  }

  function renderTopbar(d) {
    const isUnlocked = viewState === 'unlocked' && shareData
    const isPasscode = viewState === 'passcode' && shareData
    const list = resolveArtifactsList()
    const singleArt = list[0] || null
    const isPack = shareData?.scope === 'pack'
    const canDownload = Boolean(shareData?.allowDownload)
    const titleText = isUnlocked ? shareData.title || singleArt?.title || '只读制品分享' : isPasscode ? shareData.title || '受保护的只读制品' : '只读分享'

    let badgeText = ''
    if (isUnlocked) {
      const modeText = shareData.versionMode === 'locked_snapshot' ? '锁定快照' : '永指 HEAD'
      const expText = shareData.expiresAt ? `有效至 ${formatExpiryDateShort(shareData.expiresAt) || formatExpiryRemainingZh(shareData.expiresAt)}` : '长期有效'
      badgeText = `只读分享 · ${modeText} · ${expText}`
    } else if (isPasscode) badgeText = '只读分享 · 需密码验证'
    else if (viewState === 'revoked') badgeText = '只读分享 · 已撤销'
    else if (viewState === 'expired') badgeText = '只读分享 · 已过期'
    else if (viewState === 'not_found') badgeText = '只读分享 · 已失效'

    const rightChildren = []
    if (isUnlocked) {
      if (isPack) {
        if (canDownload && shareData.packDownloadUrl) {
          rightChildren.push(h('button', {
            id: 'v5-art-guest-pack-zip-btn', type: 'button', class: 'v5x-primary-pill',
            on: { click: () => triggerSafeDownload(resolvePackZipUrl(), `${shareData.title || '正式正件'}.zip`) },
          }, [createDownloadSvg('v5x-ico-dl', d), h('span', { text: `一键打包下载 .zip (${list.length})` }, [], d)], d))
        } else if (!canDownload) {
          rightChildren.push(h('span', { class: 'v5-art-guest-ro-pill', text: '仅在线只读浏览' }, [], d))
        }
      } else if (singleArt) {
        if (canDownload) {
          rightChildren.push(h('button', {
            id: 'v5-art-guest-single-dl-btn', type: 'button', class: 'v5x-primary-pill',
            on: { click: () => triggerSafeDownload(resolveArtifactContentUrl(singleArt, { download: true }), singleArt.filename || singleArt.title) },
          }, [createDownloadSvg('v5x-ico-dl', d), h('span', { text: '下载原件' }, [], d)], d))
        } else {
          rightChildren.push(h('span', { class: 'v5-art-guest-ro-pill', text: '仅在线只读浏览' }, [], d))
        }
      }
    }

    return h('header', { class: 'v5x-guest-topbar', role: 'banner' }, [
      h('div', { class: 'v5x-guest-top-left' }, [
        h('span', { class: 'v5x-guest-brand' }, [createBrandMarkSvg('v5x-brand-mark', d), h('span', { class: 'v5x-brand-name', text: '序章' }, [], d)], d),
        h('span', { class: 'v5x-top-sep', 'aria-hidden': 'true' }, [], d),
        h('span', { class: 'v5x-top-context' }, [
          h('span', { id: 'v5-art-guest-title', class: `v5x-top-context-name${isUnlocked ? '' : ' is-quiet'}`, text: titleText }, [], d),
          !isPack && singleArt?.versionLabel ? h('span', { class: 'v5x-top-context-ver', text: singleArt.versionLabel }, [], d) : null,
        ], d),
        badgeText ? h('span', { id: 'v5-art-guest-badge', class: 'v5x-share-badge-pill' }, [
          h('span', { class: 'v5x-share-badge-dot', 'aria-hidden': 'true' }, [], d),
          h('span', { text: badgeText }, [], d),
        ], d) : null,
      ], d),
      h('div', { class: 'v5x-guest-top-right' }, rightChildren, d),
    ], d)
  }

  function renderNoticeStage(d, { kicker, title, desc }) {
    return h('section', { id: 'v5-art-guest-notice', class: 'v5x-passcode-stage', 'aria-label': title }, [
      h('div', { class: 'v5x-passcode-card' }, [
        h('div', { class: 'v5x-pc-emblem is-muted', 'aria-hidden': 'true' }, [createPasscodeLockSvg(d)], d),
        h('p', { class: 'v5x-pc-kicker', text: kicker }, [], d),
        h('h1', { class: 'v5x-pc-title', text: title }, [], d),
        h('p', { class: 'v5x-pc-foot', text: desc }, [], d),
      ], d),
    ], d)
  }

  function renderPasscodeStage(d) {
    const scopeText = shareData?.scope === 'pack' ? '成套制品展示' : '只读制品'
    const expText = shareData?.expiresAt ? formatExpiryRemainingZh(shareData.expiresAt) : '长期有效'
    return h('section', { id: 'v5-art-guest-passcode', class: 'v5x-passcode-stage', 'aria-label': '只读分享密码验证' }, [
      h('div', { class: 'v5x-passcode-card' }, [
        h('div', { class: 'v5x-pc-emblem', 'aria-hidden': 'true' }, [createPasscodeLockSvg(d)], d),
        h('p', { class: 'v5x-pc-kicker', text: 'READ-ONLY ARTIFACT SHARE · PASSCODE' }, [], d),
        h('h1', { class: 'v5x-pc-title', text: shareData?.title || '受保护的只读制品' }, [], d),
        h('p', { class: 'v5x-pc-meta', text: `${scopeText} · ${expText}` }, [], d),
        h('div', { class: 'v5x-pc-rule', 'aria-hidden': 'true' }, [], d),
        h('form', { id: 'v5-art-pc-form', class: 'v5x-pc-form', on: { submit: (e) => void submitPasscode(e) } }, [
          h('div', { class: 'v5x-pc-label-row' }, [
            h('label', { class: 'v5x-pc-label', for: 'v5-art-pc-input', text: '访问密码' }, [], d),
            h('span', { class: 'v5x-pc-hint', text: '由分享人提供（4–8 位）' }, [], d),
          ], d),
          h('div', { class: 'v5x-pc-input-wrap' }, [
            h('input', {
              id: 'v5-art-pc-input', class: 'v5x-pc-input', type: passcodeVisible ? 'text' : 'password',
              maxlength: '8', value: passcodeInput, placeholder: '输入访问密码', autocomplete: 'one-time-code',
              on: { input: (e) => { passcodeInput = String(e.target?.value ?? '') } },
            }, [], d),
            h('button', {
              type: 'button', class: 'v5x-pc-eye', 'aria-label': passcodeVisible ? '隐藏密码' : '显示密码',
              on: { click: () => { passcodeVisible = !passcodeVisible; render() } },
            }, [createEyeSvg(passcodeVisible, d)], d),
          ], d),
          passcodeError ? h('p', { id: 'v5-art-pc-error', class: 'v5x-pc-error', role: 'alert', text: passcodeError }, [], d) : null,
          h('button', { id: 'v5-art-pc-submit', type: 'submit', class: 'v5x-pc-submit', disabled: unlocking, text: unlocking ? '正在验证…' : '验证并查看内容' }, [], d),
        ], d),
        h('p', { class: 'v5x-pc-foot', text: '此链接仅开放指定只读制品浏览，无需注册或登录账号。' }, [], d),
      ], d),
    ], d)
  }

  function renderUnlockedStage(d) {
    const list = resolveArtifactsList()
    const selected = resolveSelectedArtifact()
    const canDownload = Boolean(shareData?.allowDownload)
    if (shareData?.scope !== 'pack') {
      return h('section', { id: 'v5-art-guest-single-view', class: 'v5-art-guest-single-stage', 'aria-label': '只读制品预览' }, [
        h('div', { id: 'v5-art-guest-preview-host', class: 'v5-art-guest-preview-host' }, [], d),
      ], d)
    }

    const railRows = list.map((art) => {
      const mono = deriveArtifactMonogram(art)
      const isAct = selected?.artifactId === art.artifactId
      const meta = [art.kindLabel, art.versionLabel, art.bytes ? formatFileSizeShort(art.bytes) : ''].filter(Boolean).join(' · ')
      return h('button', {
        type: 'button', class: `v5-art-guest-pack-item${isAct ? ' is-active' : ''}`, dataset: { artifactId: art.artifactId },
        on: { click: () => { if (selectedArtifactId !== art.artifactId) { selectedArtifactId = art.artifactId; render(); void hydrateSelectedArtifactPreview() } } },
      }, [
        h('span', { class: `v5-a3-mono ${mono.cls}`, text: mono.code }, [], d),
        h('div', { class: 'v5-art-guest-pack-info' }, [
          h('div', { class: 'v5-art-guest-pack-name', text: art.title || art.filename }, [], d),
          h('div', { class: 'v5-art-guest-pack-meta', text: meta }, [], d),
        ], d),
      ], d)
    })

    const itemSubbar = selected ? h('div', { class: 'v5-art-guest-item-bar' }, [
      h('div', { class: 'v5-art-guest-item-bar-l' }, [
        h('span', { class: 'v5-art-guest-item-title', text: selected.title || selected.filename }, [], d),
        selected.versionLabel ? h('span', { class: 'v5-a3-ver', text: selected.versionLabel }, [], d) : null,
        selected.summary ? h('span', { class: 'v5-art-guest-item-sum', text: selected.summary }, [], d) : null,
      ], d),
      canDownload ? h('button', {
        type: 'button', class: 'v5-a3-mini-btn', dataset: { action: 'download-pack-item', artifactId: selected.artifactId }, text: '下载此文件',
        on: { click: () => triggerSafeDownload(resolveArtifactContentUrl(selected, { download: true }), selected.filename || selected.title) },
      }, [], d) : null,
    ], d) : null

    return h('section', { id: 'v5-art-guest-pack-view', class: 'v5-art-guest-pack-layout', 'aria-label': '成套只读制品展示' }, [
      h('aside', { class: 'v5-art-guest-pack-rail', 'aria-label': '制品目录' }, [
        h('div', { class: 'v5-art-guest-pack-head' }, [
          h('span', { class: 'v5-art-guest-pack-kicker', text: '成套交付制品' }, [], d),
          h('span', { class: 'v5-a3-cat-cnt', text: `${list.length} 项` }, [], d),
        ], d),
        h('div', { class: 'v5-art-guest-pack-list' }, railRows, d),
      ], d),
      h('div', { class: 'v5-art-guest-pack-stage' }, [
        itemSubbar,
        h('div', { id: 'v5-art-guest-preview-host', class: 'v5-art-guest-preview-host' }, [], d),
      ], d),
    ], d)
  }

  function render() {
    const d = getDoc()
    if (!d || !mountEl) return null
    destroyActiveViewer(); clearEl(mountEl)
    const notices = {
      loading: { kicker: 'READ-ONLY ARTIFACT SHARE', title: '正在加载只读制品…', desc: '正在安全校验链接状态与只读内容，请稍候。' },
      revoked: { kicker: 'READ-ONLY SHARE · REVOKED', title: '分享链接已被分享人撤销', desc: '该只读分享链接已主动下线，请联系分享人确认或获取最新链接。' },
      expired: { kicker: 'READ-ONLY SHARE · EXPIRED', title: '分享链接已过期', desc: '此只读分享链接已超过设定的有效期限，请联系分享人重新生成链接。' },
      not_found: { kicker: 'READ-ONLY SHARE · UNAVAILABLE', title: '分享链接不存在或内容已下线', desc: errorDetail || '未找到对应的只读制品分享链接，请检查链接地址是否正确。' },
      error: { kicker: 'READ-ONLY SHARE · ERROR', title: '暂时无法打开只读制品', desc: errorDetail || '网络波动导致读取失败，请刷新页面重试。' },
    }
    const bodyEl = notices[viewState]
      ? renderNoticeStage(d, notices[viewState])
      : viewState === 'passcode' ? renderPasscodeStage(d) : renderUnlockedStage(d)
    const shell = h('div', { id: 'v5-art-guest-app', class: 'v5x-guest-app v5-art-guest-app' }, [renderTopbar(d), bodyEl], d)
    mountEl.appendChild(shell)
    return shell
  }

  async function mount(targetEl = null) {
    const d = getDoc()
    if (!d) return null
    if (targetEl) mountEl = targetEl
    else if (!mountEl) {
      mountEl = d.getElementById?.('v5x-share-guest-root')
      if (!mountEl) {
        mountEl = h('div', { id: 'v5x-share-guest-root', class: 'v5x-share-guest-root' }, [], d)
        d.body?.appendChild?.(mountEl)
      }
    }
    if (initialData) { applyLoadedShare(initialData); return mountEl }
    if (initialError) { applyErrorState(initialError); render(); return mountEl }
    await loadShare()
    return mountEl
  }

  function destroy() {
    destroyed = true; destroyActiveViewer()
    if (mountEl) clearEl(mountEl)
  }

  return {
    mount, destroy, render, loadShare,
    getViewState: () => viewState,
    getShareData: () => shareData,
    getSelectedArtifactId: () => selectedArtifactId,
    getActiveViewerHandle: () => activeViewerHandle,
  }
}
