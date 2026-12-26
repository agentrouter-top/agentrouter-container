// #4B & #4C Standalone Public Read-Only Share Viewer (`/share/:token`, Addendum D · memshare-03 & memshare-04).
// Renders ONLY when `location.pathname.startsWith('/share/')` — 100% standalone:
//   ZERO login modal, ZERO right 40% chat column, ZERO left file tree!
// - 404 / 410 -> serene expired/revoked porcelain notice
// - requiresPasscode && !unlocked -> centered 392px porcelain Passcode Unlock Card (POST /api/shares/:token/unlock)
// - unlocked -> minimal 50px `序章` header (`只读分享 · 有效至 …` + `隐藏边注` + `下载`) over
//   Gotenberg PDF-first viewer (for `.docx`/Office/PDF) OR multi-section auto-height fallback / rigid A4 sheets + Margin Notes.
// Zero blur filters, zero native dialogs, pure DOM builders only.

import { hasPdfMagicBytes } from '../v5-canvas/dom-utils.js'
import { mountV5PdfViewer } from '../v5-canvas/pdf-image-viewers.js'
import { getPublicArtifactShare } from '../v5-artifacts/api-artifacts.js'
import { createArtifactGuestShareViewController } from '../v5-artifacts/share-guest-artifact-view.js'
import {
  buildPublicShareContentUrl,
  buildPublicShareExportDocxUrl,
  fetchPublicShareContentBuffer,
  fetchPublicShareContentText,
  getPublicShare,
  unlockPublicShare,
} from './api-extras.js'
import {
  clearEl,
  createBrandMarkSvg,
  createDownloadSvg,
  createEyeSvg,
  createPasscodeLockSvg,
  formatExpiryDateShort,
  formatExpiryRemainingZh,
  formatFileSizeShort,
  h,
  renderSafeMarkdownInto,
  resolveDoc,
  resolveWin,
} from './dom-utils.js'

export const GUEST_A4_WIDTH = 794
export const GUEST_A4_HEIGHT = 1123

const SHARE_OFFICE_PDF_EXT_RE = /\.(?:docx|doc|docm|rtf|odt|wps|ppt|pptx|pptm|odp|dps|xls|ods|et)$/i
const SHARE_OFFICE_PDF_MIMES = new Set([
  'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-powerpoint', 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/rtf', 'text/rtf', 'application/kswps', 'application/vnd.oasis.opendocument.text',
  'application/vnd.ms-excel', 'application/vnd.oasis.opendocument.spreadsheet',
])

export function isShareRoute(pathname = '') { return /^\/share\/[^/?#]+/.test(String(pathname || '')) }

export function extractShareTokenFromLocation(pathname = '') {
  const match = String(pathname || '').match(/^\/share\/([^/?#]+)/)
  if (!match?.[1]) return ''
  try { return decodeURIComponent(match[1]).trim() } catch { return match[1].trim() }
}

export function buildPublicSharePreviewPdfUrl(token, { accessToken = '' } = {}) {
  const base = `/api/shares/${encodeURIComponent(token)}/preview-pdf`
  return accessToken && String(accessToken).trim() ? `${base}?accessToken=${encodeURIComponent(String(accessToken).trim())}` : base
}

export function isShareOfficePdfConvertible(docMeta) {
  if (!docMeta || typeof docMeta !== 'object') return false
  if (SHARE_OFFICE_PDF_EXT_RE.test(String(docMeta.filename || '').trim().toLowerCase())) return true
  const mime = String(docMeta.mimeType || '').split(';')[0]?.trim().toLowerCase() || ''
  return Boolean(mime && SHARE_OFFICE_PDF_MIMES.has(mime))
}

function isStandaloneHeadingBlock(block) {
  const trimmed = String(block || '').trim()
  if (!trimmed || trimmed.includes('\n')) return false
  return /^#{1,4}\s+\S/.test(trimmed)
}

function estimateA4BlockWeight(block) {
  const raw = String(block || '').trim()
  if (!raw) return 0
  const lines = raw.split('\n')
  if (isStandaloneHeadingBlock(raw)) return raw.length + 120
  if (lines.length >= 2 && lines.filter((l) => l.includes('|')).length >= 2) {
    return Math.round(lines.length * 95 + raw.length * 0.5)
  }
  const listLines = lines.filter((l) => /^\s*(?:[-*+]|\d+[.)])\s+/.test(l)).length
  if (listLines > 0) return Math.round(listLines * 65 + raw.length * 0.75)
  return raw.length + 55
}

export function paginateTextForA4(rawText, charsPerPage = 1150) {
  const text = String(rawText || '').replace(/\r\n/g, '\n').trim()
  if (!text) return ['']
  const blocks = text.split(/\n{2,}/).filter((b) => b.trim().length > 0)
  const pages = []
  let current = []
  let currentWeight = 0

  for (const block of blocks) {
    const bWeight = estimateA4BlockWeight(block)
    if (current.length > 0 && currentWeight + bWeight > charsPerPage) {
      if (current.length >= 2 && isStandaloneHeadingBlock(current[current.length - 1])) {
        const orphanHeading = current.pop()
        pages.push(current.join('\n\n'))
        current = [orphanHeading, block]
        currentWeight = estimateA4BlockWeight(orphanHeading) + bWeight
      } else {
        pages.push(current.join('\n\n'))
        current = [block]
        currentWeight = bWeight
      }
    } else {
      current.push(block)
      currentWeight += bWeight
    }
  }
  if (current.length > 0) pages.push(current.join('\n\n'))
  return pages.length > 0 ? pages : ['']
}

function distributeNotesAcrossPages(marginNotes, pageCount) {
  const buckets = Array.from({ length: Math.max(1, pageCount) }, () => [])
  if (!Array.isArray(marginNotes) || marginNotes.length === 0) return buckets
  for (const note of marginNotes) {
    const rawPage = Number(note?.anchor?.page || note?.anchor?.pageNumber || note?.anchor?.locator?.page || 1)
    const idx = Number.isFinite(rawPage)
      ? Math.max(0, Math.min(buckets.length - 1, Math.floor(rawPage) - 1))
      : 0
    buckets[idx].push(note)
  }
  return buckets
}

function resolveDownloadButtonLabel(shareData) {
  if (shareData?.scope === 'readme') return '下载 README.md'
  const fname = String(shareData?.document?.filename || '')
  const extMatch = fname.match(/(\.[a-z0-9]{1,8})$/i)
  return extMatch ? `下载 ${extMatch[1].toLowerCase()}` : '下载文档'
}

function isTextLikeMime(mimeType, filename) {
  const m = String(mimeType || '').toLowerCase()
  const f = String(filename || '').toLowerCase()
  return (
    m.startsWith('text/') ||
    m.includes('markdown') ||
    m.includes('json') ||
    /\.(md|markdown|txt|csv|tsv|json|yml|yaml|log)$/i.test(f)
  )
}

export function createShareGuestViewController({
  token = '',
  hostEl = null,
  doc = null,
  win = null,
  fetchImpl = null,
  loadDocxPreview = null,
  loadPdfJs = null,
} = {}) {
  let mountEl = hostEl
  let viewState = 'loading' // 'loading' | 'expired' | 'not_found' | 'error' | 'passcode' | 'unlocked'
  let shareData = null
  let docTextContent = ''
  let docPdfBuffer = null
  let docPdfLoading = false
  let docBinaryBuffer = null
  let docContentError = ''
  let accessToken = ''
  let passcodeInput = ''
  let passcodeVisible = false
  let passcodeError = ''
  let unlocking = false
  let notesVisible = true
  let zoomMode = 'fit'
  let zoomScale = 0.66
  let hiddenAppNodes = []
  let resizeBound = false
  let guestPdfHandle = null
  let artifactGuestController = null
  let destroyed = false

  const getDoc = () => resolveDoc(doc)
  const getWin = () => resolveWin(win)
  const resolveToken = () => token || extractShareTokenFromLocation(getWin()?.location?.pathname || '')

  function destroyGuestPdf() {
    try { guestPdfHandle?.destroy?.() } catch { /* ignore */ }
    guestPdfHandle = null
  }

  function hideWorkroomShellsForStandalone() {
    const d = getDoc()
    if (!d) return
    hiddenAppNodes = []
    for (const id of ['layer-storefront', 'app']) {
      const node = d.getElementById?.(id)
      if (node && !node.classList?.contains?.('v5x-standalone-suppressed')) {
        node.classList?.add?.('v5x-standalone-suppressed')
        node.setAttribute?.('aria-hidden', 'true')
        hiddenAppNodes.push(node)
      }
    }
    d.body?.classList?.add?.('v5x-guest-standalone-body')
  }

  function restoreWorkroomShells() {
    for (const node of hiddenAppNodes) {
      node.classList?.remove?.('v5x-standalone-suppressed')
      node.removeAttribute?.('aria-hidden')
    }
    hiddenAppNodes = []
    getDoc()?.body?.classList?.remove?.('v5x-guest-standalone-body')
  }

  function resolveDownloadHref() {
    const tok = resolveToken()
    if (!tok) return '#'
    if (shareData?.document?.exportDocxUrl && /\.md$/i.test(String(shareData?.document?.filename || ''))) {
      return buildPublicShareExportDocxUrl(tok, { accessToken })
    }
    if (shareData?.downloadUrl && !accessToken) return shareData.downloadUrl
    return buildPublicShareContentUrl(tok, { download: true, accessToken })
  }

  function triggerDownload() {
    const d = getDoc()
    const href = resolveDownloadHref()
    if (!d || !href || href === '#') return
    const a = h('a', { href, download: shareData?.document?.filename || (shareData?.scope === 'readme' ? 'README.md' : 'document'), rel: 'noopener noreferrer' }, [], d)
    d.body?.appendChild?.(a); a.click?.(); a.remove?.()
  }

  function applyGuestA4Scale() {
    if (!mountEl) return
    const desk = mountEl.querySelector?.('#v5x-guest-a4-desk')
    if (!desk) return
    const hasNotes = Array.isArray(shareData?.marginNotes) && shareData.marginNotes.length > 0
    if (zoomMode === 'fit') {
      const maxStage = Math.min(Math.max(480, (desk.clientWidth || 1200) - 64), 960)
      zoomScale = Math.min(0.66, Math.max(0.52, (maxStage - (hasNotes && notesVisible ? 198 : 0)) / GUEST_A4_WIDTH))
    }
    for (const box of mountEl.querySelectorAll?.('.v5x-a4-scale-box') || []) {
      const logicalW = Math.max(GUEST_A4_WIDTH, Number(box.dataset?.logicalWidth) || GUEST_A4_WIDTH)
      const logicalH = Math.max(GUEST_A4_HEIGHT, Number(box.dataset?.logicalHeight) || GUEST_A4_HEIGHT)
      const effectiveScale = (GUEST_A4_WIDTH / logicalW) * zoomScale
      box.style.width = `${Math.round(logicalW * effectiveScale)}px`
      box.style.height = `${Math.round(logicalH * effectiveScale)}px`
      const page = box.querySelector?.('.v5x-a4-page')
      if (page) {
        page.style.width = `${logicalW}px`; page.style.height = `${logicalH}px`
        page.style.transformOrigin = 'top left'; page.style.transform = `scale(${effectiveScale})`
      }
    }
    const pctEl = mountEl.querySelector?.('#v5x-g-zoom-pct')
    if (pctEl) pctEl.textContent = `${Math.round(zoomScale * 100)}%`
  }

  function handleResize() { if (viewState === 'unlocked' && shareData?.scope === 'doc' && !guestPdfHandle) applyGuestA4Scale() }

  async function fetchPublicSharePreviewPdfBuffer(tok) {
    const fn = fetchImpl || (typeof fetch === 'function' ? fetch : null)
    if (!fn) return null
    const headers = accessToken && String(accessToken).trim() ? { 'X-Share-Access-Token': String(accessToken).trim() } : {}
    try {
      const res = await fn(buildPublicSharePreviewPdfUrl(tok), { method: 'GET', credentials: 'same-origin', headers })
      if (!res?.ok) return null
      const buf = await res.arrayBuffer()
      return hasPdfMagicBytes(buf) ? buf : null
    } catch { return null }
  }

  async function mountGuestDocxMultiSectionFallback() {
    const d = getDoc()
    const stackEl = d && mountEl && docBinaryBuffer ? mountEl.querySelector?.('.v5x-a4-stack') : null
    if (!stackEl) return
    const loader = typeof loadDocxPreview === 'function' ? loadDocxPreview : () => import('../../vendor/docx-preview-bundle.min.js')
    try {
      const mod = await loader()
      const renderAsync = mod?.renderAsync || mod?.default?.renderAsync
      if (typeof renderAsync !== 'function' || destroyed) return
      const stagingHost = h('div', { class: 'v5x-docx-staging' }, [], d)
      const styleHost = h('div', { class: 'v5x-docx-styles' }, [], d)
      await renderAsync(docBinaryBuffer, stagingHost, styleHost, {
        className: 'ar-docx', inWrapper: true, ignoreWidth: false, ignoreHeight: false, breakPages: true, useBase64URL: true,
      })
      if (destroyed) return
      let sections = Array.from(stagingHost.querySelectorAll?.('section.ar-docx') || [])
      if (sections.length === 0) {
        sections = Array.from(stagingHost.children || stagingHost.childNodes || []).filter((n) => n?.nodeType === 1)
        if (sections.length === 0) return
      }
      const notes = Array.isArray(shareData?.marginNotes) ? shareData.marginNotes : []
      const hasNotes = notes.length > 0
      const noteBuckets = distributeNotesAcrossPages(notes, sections.length)
      clearEl(stackEl)
      stackEl.appendChild(styleHost)
      sections.forEach((secEl, idx) => {
        const naturalW = Math.max(GUEST_A4_WIDTH, Math.ceil(Number(secEl.scrollWidth || secEl.offsetWidth) || GUEST_A4_WIDTH))
        const naturalH = Math.max(GUEST_A4_HEIGHT, Math.ceil(Number(secEl.scrollHeight || secEl.offsetHeight) || GUEST_A4_HEIGHT))
        secEl.classList?.add?.('v5-docx-section-inner')
        const pageArticle = h('article', {
          class: 'v5x-a4-page is-docx-page', dataset: { pageNumber: String(idx + 1) },
          style: { padding: '0', height: `${naturalH}px`, minHeight: `${GUEST_A4_HEIGHT}px`, width: `${naturalW}px` },
        }, [secEl], d)
        const scaleBox = h('div', {
          class: 'v5x-a4-scale-box', dataset: { logicalWidth: String(naturalW), logicalHeight: String(naturalH) },
        }, [pageArticle], d)
        stackEl.appendChild(h('div', { class: 'v5x-a4-row' }, hasNotes ? [scaleBox, renderMarginColumn(d, noteBuckets[idx], idx)] : [scaleBox], d))
      })
      const pageInd = mountEl.querySelector?.('.v5x-a4-page-ind')
      if (pageInd) pageInd.textContent = `第 1 / ${sections.length} 页`
      applyGuestA4Scale()
    } catch { /* Keep clean porcelain A4 metadata + download fallback */ }
  }

  async function hydrateUnlockedDocumentContent() {
    const tok = resolveToken()
    if (!tok || !shareData || shareData.scope !== 'doc') return
    const docMeta = shareData.document || {}
    const kind = docMeta.previewKind || 'a4_doc'
    const isDocx = /\.docx$/i.test(String(docMeta.filename || ''))

    if (kind === 'markdown' || kind === 'code' || isTextLikeMime(docMeta.mimeType, docMeta.filename)) {
      try {
        const res = await fetchPublicShareContentText(tok, { accessToken, fetchImpl })
        docTextContent = res.text || ''; docPdfBuffer = null; docBinaryBuffer = null; docContentError = ''
      } catch (err) {
        docContentError = err?.message || '文档预览加载失败，可直接点击右上角下载原件'
      }
      render()
      return
    }

    if (isShareOfficePdfConvertible(docMeta) || kind === 'pdf') {
      docPdfLoading = true; docPdfBuffer = null; docBinaryBuffer = null; render()
      let pdfBuf = null
      if (kind === 'pdf') {
        try {
          const res = await fetchPublicShareContentBuffer(tok, { accessToken, fetchImpl })
          if (hasPdfMagicBytes(res?.buffer)) pdfBuf = res.buffer
        } catch { pdfBuf = null }
      } else {
        pdfBuf = await fetchPublicSharePreviewPdfBuffer(tok)
      }
      if (destroyed) return

      if (pdfBuf) {
        docPdfLoading = false; docPdfBuffer = pdfBuf; docContentError = ''; render()
        const pdfHost = mountEl?.querySelector?.('#v5x-guest-pdf-host')
        if (pdfHost) {
          const pdfHandle = await mountV5PdfViewer(pdfHost, {
            file: docMeta, fetchBuffer: async () => docPdfBuffer, downloadUrl: resolveDownloadHref(),
            ...(typeof loadPdfJs === 'function' ? { loadPdfJs } : {}),
            metaLabel: '只读分享 · 精准版式预览', loadingLabel: '正在生成精准版式预览…',
            annotations: Array.isArray(shareData?.marginNotes) ? shareData.marginNotes : [],
            notesVisible, showDownloadButton: false,
          })
          if (destroyed) { pdfHandle?.destroy?.(); return }
          if (pdfHandle && pdfHandle.getPageCount() > 0 && !pdfHandle.isFallback?.()) { guestPdfHandle = pdfHandle; return }
          pdfHandle?.destroy?.(); docPdfBuffer = null
        }
      }

      docPdfLoading = false
      if (isDocx) {
        try {
          const res = await fetchPublicShareContentBuffer(tok, { accessToken, fetchImpl })
          docBinaryBuffer = res.buffer || null; docContentError = ''
        } catch { docBinaryBuffer = null }
        if (destroyed) return
        render()
        if (docBinaryBuffer) await mountGuestDocxMultiSectionFallback()
      } else {
        render()
      }
    }
  }

  async function loadShare() {
    const tok = resolveToken()
    if (!tok) { viewState = 'not_found'; render(); return null }
    viewState = 'loading'; render()
    let legacyPrefetched = null
    try {
      const artData = await getPublicArtifactShare(tok, { accessToken, fetchImpl })
      if (destroyed) return null
      if (artData && (artData.shareKind === 'artifact' || artData.scope === 'single_artifact' || artData.scope === 'pack' || Array.isArray(artData.artifacts))) {
        artifactGuestController?.destroy?.()
        artifactGuestController = createArtifactGuestShareViewController({ token: tok, hostEl: mountEl, initialData: artData, doc, win, fetchImpl, loadPdfJs })
        await artifactGuestController.mount(mountEl)
        return artData
      }
      legacyPrefetched = artData
    } catch (artErr) {
      if (destroyed) return null
      if (artErr?.status === 410) {
        artifactGuestController?.destroy?.()
        artifactGuestController = createArtifactGuestShareViewController({ token: tok, hostEl: mountEl, initialError: artErr, doc, win, fetchImpl, loadPdfJs })
        await artifactGuestController.mount(mountEl)
        return null
      }
      if (artErr?.status !== 404) { viewState = 'error'; docContentError = artErr?.message || '加载只读分享失败'; render(); return null }
    }
    try {
      const data = legacyPrefetched || (await getPublicShare(tok, { accessToken, fetchImpl }))
      shareData = data
      if (data?.requiresPasscode && !data?.unlocked) { viewState = 'passcode'; render(); return data }
      viewState = 'unlocked'; docTextContent = ''; docPdfBuffer = null; docPdfLoading = false; docBinaryBuffer = null; docContentError = ''
      render()
      if (data?.scope === 'doc') await hydrateUnlockedDocumentContent()
      return data
    } catch (err) {
      viewState = err?.status === 410 ? 'expired' : err?.status === 404 ? 'not_found' : 'error'
      docContentError = err?.message || '加载只读分享失败'; render(); return null
    }
  }

  async function submitPasscode(e) {
    e?.preventDefault?.()
    if (unlocking) return
    const trimmed = passcodeInput.trim()
    if (!trimmed) {
      passcodeError = '请输入访问密码'
      render()
      return
    }
    unlocking = true
    passcodeError = ''
    render()
    try {
      const res = await unlockPublicShare(resolveToken(), trimmed, { fetchImpl })
      accessToken = String(res?.shareAccessToken || '')
      unlocking = false
      await loadShare()
    } catch (err) {
      unlocking = false
      if (err?.status === 403) passcodeError = '密码不正确，请核对后重试。'
      else if (err?.status === 429) passcodeError = '验证尝试过于频繁，请稍后再试。'
      else if (err?.status === 410) viewState = 'expired'
      else if (err?.status === 404) viewState = 'not_found'
      else passcodeError = err?.message || '验证失败，请重试。'
      render()
    }
  }

  function renderTopbar(d) {
    const isUnlocked = viewState === 'unlocked' && shareData
    const isPasscode = viewState === 'passcode' && shareData
    const titleText = isUnlocked
      ? shareData.document?.filename || shareData.title || '只读文档'
      : isPasscode ? '受保护的只读文档' : '只读分享'
    const versionText = isUnlocked ? shareData.document?.version || shareData.readme?.version || '' : ''
    let badgeText = ''
    if (isUnlocked) {
      const shortDate = formatExpiryDateShort(shareData.expiresAt)
      badgeText = shortDate ? `只读分享 · 有效至 ${shortDate}` : `只读分享 · ${formatExpiryRemainingZh(shareData.expiresAt)}`
    } else if (isPasscode) badgeText = '只读分享 · 需密码验证'
    else if (viewState === 'expired') badgeText = '只读分享 · 已过期'
    else if (viewState === 'not_found') badgeText = '只读分享 · 已失效'

    const leftChildren = [
      h('span', { class: 'v5x-guest-brand' }, [
        createBrandMarkSvg('v5x-brand-mark', d),
        h('span', { class: 'v5x-brand-name', text: '序章' }, [], d),
      ], d),
      h('span', { class: 'v5x-top-sep', 'aria-hidden': 'true' }, [], d),
      h('span', { class: 'v5x-top-context' }, [
        h('span', { id: 'v5x-guest-top-title', class: `v5x-top-context-name${isUnlocked ? '' : ' is-quiet'}`, text: titleText }, [], d),
        versionText ? h('span', { class: 'v5x-top-context-ver', text: versionText }, [], d) : null,
      ], d),
    ]
    if (badgeText) {
      leftChildren.push(
        h('span', { id: 'v5x-guest-share-badge', class: 'v5x-share-badge-pill' }, [
          h('span', { class: 'v5x-share-badge-dot', 'aria-hidden': 'true' }, [], d),
          h('span', { id: 'v5x-guest-share-badge-txt', text: badgeText }, [], d),
        ], d),
      )
    }

    const rightChildren = []
    if (isUnlocked) {
      if (shareData.scope === 'doc' && Array.isArray(shareData.marginNotes) && shareData.marginNotes.length > 0) {
        rightChildren.push(
          h('button', {
            id: 'v5x-btn-guest-notes', type: 'button', class: 'v5x-hairline-btn',
            text: notesVisible ? '隐藏边注' : '显示边注',
            on: {
              click: (e) => {
                notesVisible = !notesVisible
                if (guestPdfHandle) {
                  guestPdfHandle.setNotesVisible?.(notesVisible)
                  if (e?.currentTarget) e.currentTarget.textContent = notesVisible ? '隐藏边注' : '显示边注'
                } else {
                  render()
                }
              },
            },
          }, [], d),
        )
      }
      rightChildren.push(
        h('button', { id: 'v5x-btn-guest-download', type: 'button', class: 'v5x-primary-pill', on: { click: triggerDownload } }, [
          createDownloadSvg('v5x-ico-dl', d),
          h('span', { text: resolveDownloadButtonLabel(shareData) }, [], d),
        ], d),
      )
    }
    return h('header', { class: 'v5x-guest-topbar', role: 'banner' }, [
      h('div', { class: 'v5x-guest-top-left' }, leftChildren, d),
      h('div', { class: 'v5x-guest-top-right' }, rightChildren, d),
    ], d)
  }

  function renderNoticeStage(d, { kicker, title, desc }) {
    return h('section', { id: 'v5x-guest-notice-view', class: 'v5x-passcode-stage', 'aria-label': title }, [
      h('div', { class: 'v5x-passcode-card' }, [
        h('div', { class: 'v5x-pc-emblem is-muted', 'aria-hidden': 'true' }, [createPasscodeLockSvg(d)], d),
        h('p', { class: 'v5x-pc-kicker', text: kicker }, [], d),
        h('h1', { class: 'v5x-pc-title', text: title }, [], d),
        h('p', { class: 'v5x-pc-foot', text: desc }, [], d),
      ], d),
    ], d)
  }

  function renderPasscodeStage(d) {
    const metaText = `${shareData?.scope === 'readme' ? '项目简报' : '只读成稿'} · ${formatExpiryRemainingZh(shareData?.expiresAt)}`
    return h('section', { id: 'v5x-guest-passcode-view', class: 'v5x-passcode-stage', 'aria-label': '只读分享密码验证' }, [
      h('div', { class: 'v5x-passcode-card' }, [
        h('div', { class: 'v5x-pc-emblem', 'aria-hidden': 'true' }, [createPasscodeLockSvg(d)], d),
        h('p', { class: 'v5x-pc-kicker', text: 'READ-ONLY SHARE · PASSCODE' }, [], d),
        h('h1', { class: 'v5x-pc-title', text: shareData?.title || '受保护的只读文档' }, [], d),
        h('p', { class: 'v5x-pc-meta', text: metaText }, [], d),
        h('div', { class: 'v5x-pc-rule', 'aria-hidden': 'true' }, [], d),
        h('form', { id: 'v5x-pc-form', class: 'v5x-pc-form', on: { submit: (e) => void submitPasscode(e) } }, [
          h('div', { class: 'v5x-pc-label-row' }, [
            h('label', { class: 'v5x-pc-label', for: 'v5x-pc-input', text: '访问密码' }, [], d),
            h('span', { class: 'v5x-pc-hint', text: '由文档分享人提供（4–8 位）' }, [], d),
          ], d),
          h('div', { class: 'v5x-pc-input-wrap' }, [
            h('input', {
              id: 'v5x-pc-input', class: 'v5x-pc-input', type: passcodeVisible ? 'text' : 'password',
              maxlength: '8', value: passcodeInput, placeholder: '输入访问密码', autocomplete: 'one-time-code',
              on: { input: (e) => { passcodeInput = String(e.target?.value ?? '') } },
            }, [], d),
            h('button', {
              id: 'v5x-btn-pc-eye', type: 'button', class: 'v5x-pc-eye',
              'aria-label': passcodeVisible ? '隐藏密码' : '显示密码',
              on: { click: () => { passcodeVisible = !passcodeVisible; render() } },
            }, [createEyeSvg(passcodeVisible, d)], d),
          ], d),
          passcodeError ? h('p', { id: 'v5x-pc-error', class: 'v5x-pc-error', role: 'alert', text: passcodeError }, [], d) : null,
          h('button', { id: 'v5x-pc-submit', type: 'submit', class: 'v5x-pc-submit', disabled: unlocking, text: unlocking ? '正在验证…' : '验证并查看文档' }, [], d),
        ], d),
        h('p', { class: 'v5x-pc-foot', text: '此链接仅开放文档只读预览与下载，无需注册或登录账号。' }, [], d),
      ], d),
    ], d)
  }

  function renderReadmeGuestView(d) {
    const readme = shareData?.readme || {}
    const mdContainer = h('div', { class: 'v5x-guest-readme-body' }, [], d)
    renderSafeMarkdownInto(mdContainer, readme.markdown || '# 项目简报\n\n暂无内容。', { doc: d, style: 'doc' })
    return h('section', { id: 'v5x-guest-readme-view', class: 'v5x-guest-readme-desk' }, [
      h('article', { id: 'v5x-guest-readme-sheet', class: 'v5x-guest-readme-sheet', 'aria-label': '只读项目简报' }, [
        h('div', { class: 'v5x-guest-readme-head' }, [
          h('span', { class: 'v5x-mono', text: `README.md · ${readme.version || 'v0.1'}` }, [], d),
          h('span', { class: 'v5x-mono', text: '只读项目简报 · 免登录预览' }, [], d),
        ], d),
        mdContainer,
      ], d),
    ], d)
  }

  function renderMarginColumn(d, pageNotes, pageIdx) {
    if (!Array.isArray(pageNotes) || pageNotes.length === 0) {
      return h('aside', { class: `v5x-a4-margin-col is-wide${notesVisible ? '' : ' is-hidden'}`, 'aria-hidden': 'true' }, [], d)
    }
    const cards = [
      h('div', { class: 'v5x-a4-mkicker', text: pageIdx === 0 ? 'MARGIN NOTES' : `PAGE ${pageIdx + 1} NOTE` }, [], d),
      ...pageNotes.map((note) => {
        const toneClass = note.intent === 'risk' || note.status === 'open' ? ' is-amber' : note.intent === 'citation' ? ' is-sla' : ''
        const bodyText = note.comment || note.resolutionNote || note.anchor?.quote || '溯源核验批注'
        const srcText = note.anchor?.sectionTitle ? `← ${note.anchor.sectionTitle}` : note.status === 'resolved' ? '已核验同步' : '只读批注'
        return h('div', { class: `v5x-mn-card${toneClass}` }, [
          h('div', { class: 'v5x-mn-tag', text: note.presetLabel || '审阅批注' }, [], d),
          h('p', { class: 'v5x-mn-body', text: bodyText }, [], d),
          h('div', { class: 'v5x-mn-src', text: srcText }, [], d),
        ], d)
      }),
    ]
    return h('aside', { class: `v5x-a4-margin-col is-wide${notesVisible ? '' : ' is-hidden'}`, 'aria-label': '只读页边溯源批注' }, cards, d)
  }

  function buildRigidA4Pages(d) {
    const docMeta = shareData?.document || {}
    const filename = docMeta.filename || shareData?.title || '只读成稿'
    const projectTitle = shareData?.title || filename
    const notes = Array.isArray(shareData?.marginNotes) ? shareData.marginNotes : []
    const hasNotes = notes.length > 0

    let pageBodies = []
    if (docTextContent) {
      pageBodies = paginateTextForA4(docTextContent).map((chunk) => {
        const bodyEl = h('div', { class: 'v5x-a4-content' }, [], d)
        renderSafeMarkdownInto(bodyEl, chunk, { doc: d, style: 'doc' })
        return bodyEl
      })
    } else if (docMeta.previewKind === 'image') {
      const imgSrc = buildPublicShareContentUrl(resolveToken(), { download: false, accessToken })
      pageBodies = [
        h('div', { class: 'v5x-a4-content v5x-a4-img-wrap' }, [
          h('img', { class: 'v5x-a4-img', src: imgSrc, alt: filename }, [], d),
        ], d),
      ]
    } else {
      const inlineUrl = buildPublicShareContentUrl(resolveToken(), { download: false, accessToken })
      const summaryLines = [
        `文件名称：${filename}`,
        docMeta.bytes ? `文件大小：${formatFileSizeShort(docMeta.bytes)}` : '',
        docMeta.version ? `文档版本：${docMeta.version}` : '',
        docContentError || '该只读交付文件支持固定 A4 纸面展示与原件下载；如需本地批阅或打印，请点击右上角「下载」按钮获取完整原件。',
      ].filter(Boolean)
      const contentChildren = [
        h('p', { class: 'v5x-a4-kicker', text: 'READ-ONLY DELIVERABLE · A4 SHEET' }, [], d),
        h('h1', { class: 'v5x-a4-h1', text: filename }, [], d),
        ...summaryLines.map((ln) => h('p', { class: 'v5x-a4-p', text: ln }, [], d)),
      ]
      if (docMeta.previewKind === 'pdf') {
        contentChildren.push(h('iframe', { class: 'v5x-a4-pdf-frame', src: inlineUrl, title: filename }, [], d))
      }
      pageBodies = [
        h('div', { id: docBinaryBuffer ? 'v5x-guest-docx-host' : undefined, class: 'v5x-a4-content' }, contentChildren, d),
      ]
    }

    const totalPages = pageBodies.length
    const noteBuckets = distributeNotesAcrossPages(notes, totalPages)
    return pageBodies.map((contentEl, idx) => {
      const pageArticle = h('article', { class: 'v5x-a4-page', dataset: { pageNumber: String(idx + 1) } }, [
        h('div', { class: 'v5x-a4-running-head' }, [
          h('span', { text: projectTitle }, [], d),
          h('span', { class: 'v5x-mono', text: docMeta.version || '只读成稿' }, [], d),
        ], d),
        contentEl,
        h('div', { class: 'v5x-a4-running-foot' }, [
          h('span', { text: filename }, [], d),
          h('span', { text: `第 ${idx + 1} 页 · 共 ${totalPages} 页` }, [], d),
        ], d),
      ], d)
      pageArticle.style.transform = `scale(${zoomScale})`

      const scaleBox = h('div', {
        class: 'v5x-a4-scale-box',
        dataset: { logicalWidth: String(GUEST_A4_WIDTH), logicalHeight: String(GUEST_A4_HEIGHT) },
        style: { width: `${Math.round(GUEST_A4_WIDTH * zoomScale)}px`, height: `${Math.round(GUEST_A4_HEIGHT * zoomScale)}px` },
      }, [pageArticle], d)

      return h('div', { class: 'v5x-a4-row' }, hasNotes ? [scaleBox, renderMarginColumn(d, noteBuckets[idx], idx)] : [scaleBox], d)
    })
  }

  function renderDocGuestView(d) {
    if (docPdfLoading) {
      return renderNoticeStage(d, {
        kicker: 'READ-ONLY SHARE · LAYOUT ENGINE',
        title: '正在生成精准版式预览…',
        desc: '正在为您生成高清固定分页预览，请稍候片刻。',
      })
    }
    if (docPdfBuffer) {
      return h('section', { id: 'v5x-guest-pdf-host', class: 'v5x-guest-shell', 'aria-label': '公开只读精准版式分享页' }, [], d)
    }

    const filename = shareData?.document?.filename || shareData?.title || '只读文档'
    const pageRows = buildRigidA4Pages(d)
    const zoomBar = h('div', { class: 'v5x-a4-zoom-bar' }, [
      h('div', { class: 'v5x-guest-zoom-inner' }, [
        h('div', { class: 'v5x-a4-zb-l' }, [
          h('span', { class: 'v5x-a4-zb-file', text: filename }, [], d),
          h('span', { class: 'v5x-a4-zb-tag', text: '· A4 固定版式' }, [], d),
        ], d),
        h('div', { class: 'v5x-a4-zb-r' }, [
          h('span', { class: 'v5x-a4-page-ind', text: `第 1 / ${pageRows.length} 页` }, [], d),
          h('div', { class: 'v5x-a4-zoom-ctrl' }, [
            h('button', { id: 'v5x-g-zoom-out', type: 'button', class: 'v5x-z-btn', text: '−', on: { click: () => { zoomMode = 'manual'; zoomScale = Math.max(0.5, Math.round((zoomScale - 0.08) * 100) / 100); applyGuestA4Scale() } } }, [], d),
            h('span', { id: 'v5x-g-zoom-pct', class: 'v5x-z-pct', text: `${Math.round(zoomScale * 100)}%` }, [], d),
            h('button', { id: 'v5x-g-zoom-in', type: 'button', class: 'v5x-z-btn', text: '+', on: { click: () => { zoomMode = 'manual'; zoomScale = Math.min(1.25, Math.round((zoomScale + 0.08) * 100) / 100); applyGuestA4Scale() } } }, [], d),
            h('span', { class: 'v5x-z-sep', 'aria-hidden': 'true' }, [], d),
            h('button', { id: 'v5x-g-zoom-fit', type: 'button', class: `v5x-z-btn${zoomMode === 'fit' ? ' is-active' : ''}`, text: '适配宽度', on: { click: () => { zoomMode = 'fit'; render() } } }, [], d),
            h('button', { id: 'v5x-g-zoom-100', type: 'button', class: `v5x-z-btn${zoomMode === 'manual' && Math.abs(zoomScale - 1) < 0.01 ? ' is-active' : ''}`, text: '100%', on: { click: () => { zoomMode = 'manual'; zoomScale = 1.0; render() } } }, [], d),
          ], d),
        ], d),
      ], d),
    ], d)

    return h('section', { id: 'v5x-guest-a4-view', class: 'v5x-guest-shell', 'aria-label': '公开只读文档分享页' }, [
      zoomBar,
      h('div', { id: 'v5x-guest-a4-desk', class: 'v5x-a4-desk' }, [h('div', { class: 'v5x-a4-stack' }, pageRows, d)], d),
    ], d)
  }

  function render() {
    const d = getDoc()
    if (!d || !mountEl) return null
    destroyGuestPdf()
    clearEl(mountEl)
    const topbar = renderTopbar(d)
    let bodySection
    if (viewState === 'loading') {
      bodySection = renderNoticeStage(d, { kicker: 'READ-ONLY SHARE', title: '正在加载只读文档…', desc: '正在安全校验链接有效期与只读内容，请稍候。' })
    } else if (viewState === 'expired') {
      bodySection = renderNoticeStage(d, { kicker: 'READ-ONLY SHARE · EXPIRED', title: '分享链接已过期', desc: '此只读分享链接已超过设定的有效期限，请联系文档分享人重新生成链接。' })
    } else if (viewState === 'not_found') {
      bodySection = renderNoticeStage(d, { kicker: 'READ-ONLY SHARE · UNAVAILABLE', title: '分享链接不存在或已撤销', desc: '该只读分享链接已被分享人撤销或地址有误，请联系分享人确认。' })
    } else if (viewState === 'error') {
      bodySection = renderNoticeStage(d, { kicker: 'READ-ONLY SHARE · ERROR', title: '暂时无法打开文档', desc: docContentError || '网络波动导致读取失败，请刷新页面重试。' })
    } else if (viewState === 'passcode') {
      bodySection = renderPasscodeStage(d)
    } else if (shareData?.scope === 'readme') {
      bodySection = renderReadmeGuestView(d)
    } else {
      bodySection = renderDocGuestView(d)
    }
    const appShell = h('div', { id: 'v5x-guest-app', class: 'v5x-guest-app' }, [topbar, bodySection], d)
    mountEl.appendChild(appShell)
    if (viewState === 'unlocked' && shareData?.scope === 'doc' && !docPdfBuffer && !docPdfLoading) applyGuestA4Scale()
    return appShell
  }

  async function mount(targetEl = null) {
    const d = getDoc()
    const w = getWin()
    if (!d) return null
    hideWorkroomShellsForStandalone()
    if (targetEl) mountEl = targetEl
    else if (!mountEl) {
      mountEl = d.getElementById?.('v5x-share-guest-root')
      if (!mountEl) {
        mountEl = h('div', { id: 'v5x-share-guest-root', class: 'v5x-share-guest-root' }, [], d)
        d.body?.appendChild?.(mountEl)
      }
    }
    if (!resizeBound && w?.addEventListener) {
      w.addEventListener('resize', handleResize)
      resizeBound = true
    }
    await loadShare()
    return mountEl
  }

  function destroy() {
    destroyed = true
    artifactGuestController?.destroy?.()
    artifactGuestController = null
    destroyGuestPdf()
    const w = getWin()
    if (resizeBound && w?.removeEventListener) {
      w.removeEventListener('resize', handleResize)
      resizeBound = false
    }
    if (mountEl) {
      clearEl(mountEl)
      if (mountEl.id === 'v5x-share-guest-root') mountEl.remove?.()
    }
    restoreWorkroomShells()
  }

  return {
    mount,
    destroy,
    render,
    loadShare,
    getViewState: () => (artifactGuestController ? artifactGuestController.getViewState() : viewState),
    getShareData: () => (artifactGuestController ? artifactGuestController.getShareData() : shareData),
    getArtifactGuestController: () => artifactGuestController,
    getZoomScale: () => zoomScale,
    getPdfHandle: () => guestPdfHandle,
    isNotesVisible: () => notesVisible,
  }
}
