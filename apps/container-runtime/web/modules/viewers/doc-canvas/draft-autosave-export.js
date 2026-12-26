// Draft auto-save (1.5s debounce), version diff toggle, Word (.docx) export flush,
// print/PDF & original file download toolbar controls for Rich Document Canvas.

import { showPreExportGuardDialog } from '../../workspace-canvas.js'
import {
  makeToolbarBtn,
  makeToolbarLink,
  triggerCleanDocumentPrint,
} from './dom-toolbar-helpers.js'
import {
  PLACEHOLDER_REGEX,
  isRealPlaceholderToken,
  serializeEditorHtmlToGfm,
} from './markdown-helpers.js'
import { renderVersionDiffSurface } from './version-diff.js'

const AUTO_SAVE_DEBOUNCE_MS = 1500

export function createDraftAndToolbarController({
  ctx,
  bundle,
  editor,
  editorHost,
  paper,
  diffHost,
  actionsEl,
  tocBtn,
  isReadOnly,
  isSharedReadOnly,
  initialRawText,
  initialFileSha256,
  updatePaperMeta,
  rebuildToc,
  syncTocVisibility,
  getPopoverCtrl,
  getStatusCardCtrl,
  stripDiffBoilerplateComments,
  cleanDiffRaw,
  onSyncExportLinks,
}) {
  const { diffLines, diffWords } = bundle
  let rawText = initialRawText
  let currentFileSha256 = initialFileSha256 || ''
  let baselineMarkdown = serializeEditorHtmlToGfm(editor.getHTML(), bundle)
  let hasUnsavedChanges = false
  let savingDraft = false
  let autoSaveTimer = null
  let saveInFlightPromise = null
  let destroyed = false

  // Draft Save bar (status pill shown ONLY when dirty or saving; button enabled when dirty)
  let draftStatusBadge = null
  let saveDraftBtn = null
  let diffMode = false
  let diffBtn = null

  function syncDraftSaveUi() {
    if (!draftStatusBadge || !saveDraftBtn) return
    if (savingDraft) {
      draftStatusBadge.textContent = '保存中…'
      draftStatusBadge.className = 'canvas-draft-status is-saving'
      draftStatusBadge.classList.remove('hidden')
      saveDraftBtn.disabled = true
    } else if (hasUnsavedChanges) {
      draftStatusBadge.textContent = '未保存修改'
      draftStatusBadge.className = 'canvas-draft-status is-dirty'
      draftStatusBadge.classList.remove('hidden')
      saveDraftBtn.disabled = false
      saveDraftBtn.classList.add('is-dirty')
    } else {
      draftStatusBadge.textContent = ''
      draftStatusBadge.className = 'canvas-draft-status is-saved hidden'
      saveDraftBtn.disabled = true
      saveDraftBtn.classList.remove('is-dirty')
    }
  }

  function getCompareInfo() {
    const compareTarget = ctx.previousVersionFile || ctx.nextVersionFile || null
    const compareIsOlder = Boolean(ctx.previousVersionFile)
    const compareLabel = ctx.previousVersionLabel || ctx.nextVersionLabel || '另一版本'
    return { compareTarget, compareIsOlder, compareLabel }
  }

  async function setDiffMode(nextMode) {
    const { compareTarget, compareIsOlder, compareLabel } = getCompareInfo()
    if (!compareTarget) return
    diffMode = Boolean(nextMode)
    if (diffBtn) {
      diffBtn.classList.toggle('is-active', diffMode)
      const spanEl = diffBtn.querySelector('span')
      if (spanEl) spanEl.textContent = diffMode ? '退出对比' : `对比 ${compareLabel}`
    }
    ctx.onDiffModeChange?.(diffMode)
    getPopoverCtrl?.()?.hide()
    getStatusCardCtrl?.()?.hide()

    if (!diffMode) {
      diffHost.classList.add('hidden')
      paper.classList.remove('hidden')
      syncTocVisibility()
      return
    }

    paper.classList.add('hidden')
    diffHost.classList.remove('hidden')
    diffHost.innerHTML =
      '<div class="canvas-loading-state"><span class="canvas-spinner"></span><span>正在计算版本差异…</span></div>'
    syncTocVisibility()

    try {
      const currentDocText = isSharedReadOnly
        ? rawText
        : serializeEditorHtmlToGfm(editor.getHTML(), bundle)
      const otherText = await ctx.fetchFileText(compareTarget.id)
      const olderText = compareIsOlder ? otherText : currentDocText
      const newerText = compareIsOlder ? currentDocText : otherText
      const olderLbl = compareIsOlder ? compareLabel : (ctx.currentVersionLabel || '当前版本')
      const newerLbl = compareIsOlder ? (ctx.currentVersionLabel || '当前版本') : compareLabel

      const diffNode = renderVersionDiffSurface({
        olderText,
        newerText,
        olderLabel: olderLbl,
        newerLabel: newerLbl,
        diffLines,
        diffWords,
        onExitDiff: () => void setDiffMode(false),
        stripDiffBoilerplateComments,
        cleanDiffRaw,
      })
      diffHost.replaceChildren(diffNode)
    } catch (err) {
      const errCard = document.createElement('div')
      errCard.className = 'canvas-fallback-card is-error'
      const errMeta = document.createElement('p')
      errMeta.className = 'canvas-fallback-meta'
      errMeta.textContent = `无法加载对比版本：${err?.message || '请求失败'}`
      const backBtn = document.createElement('button')
      backBtn.type = 'button'
      backBtn.className = 'btn btn-secondary btn-touch canvas-diff-back-btn'
      backBtn.textContent = '退出对比'
      backBtn.addEventListener('click', () => void setDiffMode(false))
      errCard.append(errMeta, backBtn)
      diffHost.replaceChildren(errCard)
    }
  }

  function ensureDiffButton() {
    const { compareTarget, compareIsOlder, compareLabel } = getCompareInfo()
    if (!compareTarget || diffBtn) return
    diffBtn = makeToolbarBtn({
      id: 'btn-canvas-diff',
      label: compareIsOlder ? `对比 ${compareLabel}` : `对比 ${compareLabel}`,
      iconPath: 'M6 4.5v11M3.5 7L6 4.5 8.5 7M14 15.5v-11M11.5 13L14 15.5 16.5 13',
      title: `对比 ${compareLabel} 与当前版本改动`,
    })
    diffBtn.addEventListener('click', () => void setDiffMode(!diffMode))
    if (saveDraftBtn && saveDraftBtn.nextSibling) {
      actionsEl.insertBefore(diffBtn, saveDraftBtn.nextSibling)
    } else if (tocBtn.nextSibling) {
      actionsEl.insertBefore(diffBtn, tocBtn.nextSibling)
    } else {
      actionsEl.appendChild(diffBtn)
    }
  }

  async function handleSaveDraft({ silent = false } = {}) {
    if (isReadOnly || typeof ctx.saveDraftFile !== 'function') {
      return { ok: true, skipped: true }
    }
    if (autoSaveTimer) {
      clearTimeout(autoSaveTimer)
      autoSaveTimer = null
    }
    if (saveInFlightPromise) {
      return saveInFlightPromise
    }
    const serializedMd = serializeEditorHtmlToGfm(editor.getHTML(), bundle)
    if (serializedMd === baselineMarkdown || serializedMd === rawText) {
      hasUnsavedChanges = false
      syncDraftSaveUi()
      return { ok: true, skipped: true }
    }
    savingDraft = true
    syncDraftSaveUi()
    const runSave = (async () => {
      try {
        const res = await ctx.saveDraftFile({
          fileId: ctx.file.id,
          content: serializedMd,
          expectedSha256: currentFileSha256 || undefined,
        })
        rawText = serializedMd
        baselineMarkdown = serializedMd
        currentFileSha256 = res.file.sha256 || ''
        const latestMd = destroyed ? serializedMd : serializeEditorHtmlToGfm(editor.getHTML(), bundle)
        hasUnsavedChanges = latestMd !== baselineMarkdown
        updatePaperMeta(latestMd)
        onSyncExportLinks?.({ exportWordLink, downloadLink })
        ensureDiffButton()
        if (diffBtn && ctx.previousVersionLabel) {
          diffBtn.querySelector('span').textContent = diffMode
            ? '退出对比'
            : `对比 ${ctx.previousVersionLabel}`
        }
        if (!silent && !res?.unchanged) {
          ctx.showToast?.(
            res.forkedFromArea ? '已保存为工作草稿（保留原版本用于对比）' : '草稿已保存',
          )
        }
        return { ok: true, file: res.file, ...(res?.unchanged ? { unchanged: true } : {}) }
      } catch (err) {
        ctx.showToast?.(err?.message || '保存草稿失败，请重试', 'warn')
        return { ok: false, error: err }
      } finally {
        savingDraft = false
        saveInFlightPromise = null
        syncDraftSaveUi()
        if (!destroyed && hasUnsavedChanges && !autoSaveTimer) {
          autoSaveTimer = setTimeout(() => {
            autoSaveTimer = null
            if (!destroyed && hasUnsavedChanges) {
              void handleSaveDraft({ silent: true })
            }
          }, AUTO_SAVE_DEBOUNCE_MS)
        }
      }
    })()
    saveInFlightPromise = runSave
    return runSave
  }

  async function flushPendingDraft() {
    if (isReadOnly || typeof ctx.saveDraftFile !== 'function') return true
    if (autoSaveTimer) {
      clearTimeout(autoSaveTimer)
      autoSaveTimer = null
    }
    if (saveInFlightPromise) {
      const first = await saveInFlightPromise
      if (!first?.ok) return false
    }
    const liveMd = destroyed ? rawText : serializeEditorHtmlToGfm(editor.getHTML(), bundle)
    hasUnsavedChanges = liveMd !== baselineMarkdown && liveMd !== rawText
    if (!hasUnsavedChanges) {
      syncDraftSaveUi()
      return true
    }
    const res = await handleSaveDraft({ silent: true })
    if (!res?.ok) return false
    if (hasUnsavedChanges && !destroyed) {
      const second = await handleSaveDraft({ silent: true })
      return Boolean(second?.ok)
    }
    return true
  }

  if (!isReadOnly && typeof ctx.saveDraftFile === 'function') {
    draftStatusBadge = document.createElement('span')
    draftStatusBadge.id = 'canvas-draft-status'
    draftStatusBadge.className = 'canvas-draft-status is-saved'

    saveDraftBtn = makeToolbarBtn({
      id: 'btn-canvas-save-draft',
      label: '保存草稿',
      iconPath: 'M5 3.5h8.5L16.5 6.5v10h-13v-13zM7 3.5v4h5.5v-4M7 13h6',
      title: '保存为项目工作草稿 (Ctrl/Cmd + S)',
      className: 'canvas-tool-btn canvas-save-draft-btn',
    })
    saveDraftBtn.addEventListener('click', () => void handleSaveDraft())
    actionsEl.append(draftStatusBadge, saveDraftBtn)
    syncDraftSaveUi()
  }

  editor.on('update', ({ transaction } = {}) => {
    rebuildToc()
    if (!isReadOnly) {
      if (transaction && transaction.docChanged === false) return
      const nextMd = serializeEditorHtmlToGfm(editor.getHTML(), bundle)
      hasUnsavedChanges = nextMd !== baselineMarkdown && nextMd !== rawText
      updatePaperMeta(nextMd)
      syncDraftSaveUi()
      if (!hasUnsavedChanges) {
        if (autoSaveTimer) {
          clearTimeout(autoSaveTimer)
          autoSaveTimer = null
        }
        return
      }
      if (typeof ctx.saveDraftFile === 'function') {
        if (autoSaveTimer) clearTimeout(autoSaveTimer)
        autoSaveTimer = setTimeout(() => {
          autoSaveTimer = null
          if (!destroyed && hasUnsavedChanges) {
            void handleSaveDraft({ silent: true })
          }
        }, AUTO_SAVE_DEBOUNCE_MS)
      }
    }
  })

  ensureDiffButton()

  // Export Word (.docx)
  const exportWordLink = makeToolbarLink({
    id: 'btn-canvas-export-docx',
    label: '导出 Word',
    href: ctx.getDocxExportUrl(ctx.file.id),
    iconPath: 'M5 3h6.5L15 6.5V17H5zM11.5 3v3.5H15M7.5 11l1.2 3.2L10 11.4l1.3 2.8L12.5 11',
    title: '导出标准排版 Microsoft Word (.docx)',
    className: 'canvas-tool-btn is-primary-tool',
    download: true,
  })
  exportWordLink.addEventListener('click', (e) => {
    getPopoverCtrl?.()?.hide()
    getStatusCardCtrl?.()?.hide()
    const liveMd = isReadOnly ? rawText : serializeEditorHtmlToGfm(editor.getHTML(), bundle)
    const livePlaceholders = (liveMd.match(PLACEHOLDER_REGEX) || []).filter(isRealPlaceholderToken).length
    const needsFlush = !isReadOnly && (hasUnsavedChanges || savingDraft)
    if (!needsFlush && livePlaceholders === 0) {
      return
    }
    e.preventDefault()
    const triggerExportDownload = async () => {
      if (!isReadOnly && (hasUnsavedChanges || savingDraft)) {
        const ok = await flushPendingDraft()
        if (!ok) {
          ctx.showToast?.('保存最新修改失败，暂未导出 Word，请重试', 'warn')
          return
        }
      }
      const nextUrl = ctx.getDocxExportUrl(ctx.file.id)
      exportWordLink.href = nextUrl
      const a = document.createElement('a')
      a.href = nextUrl
      a.download = ''
      a.style.display = 'none'
      document.body.appendChild(a)
      a.click()
      a.remove()
    }
    if (livePlaceholders > 0) {
      showPreExportGuardDialog({
        placeholderCount: livePlaceholders,
        filename: ctx.file.filename,
        onConfirm: () => {
          void triggerExportDownload()
        },
      })
    } else {
      void triggerExportDownload()
    }
  })
  actionsEl.appendChild(exportWordLink)

  // Print / PDF
  const printBtn = makeToolbarBtn({
    id: 'btn-canvas-print',
    label: '打印 / PDF',
    iconPath: 'M6 7V3.5h8V7M5 13H3.5V8.5h13V13H15M6 11.5h8v5H6z',
    title: '打印或另存为 A4 PDF',
  })
  printBtn.addEventListener('click', () => {
    getPopoverCtrl?.()?.hide()
    getStatusCardCtrl?.()?.hide()
    triggerCleanDocumentPrint({
      title: ctx.file.filename.replace(/\.[^.]+$/, ''),
      versionLabel: ctx.currentVersionLabel,
      contentEl: diffMode ? diffHost : editorHost,
    })
  })
  actionsEl.appendChild(printBtn)

  // Download original
  const downloadLink = makeToolbarLink({
    id: 'btn-canvas-download',
    label: '下载原文件',
    href: ctx.getDownloadUrl(ctx.file.id),
    iconPath: 'M10 4v8.5M6.5 9.5L10 13l3.5-3.5M4.5 15.5h11',
    title: '下载原始文件',
    download: true,
  })
  downloadLink.addEventListener('click', (e) => {
    getPopoverCtrl?.()?.hide()
    getStatusCardCtrl?.()?.hide()
    if (!isReadOnly && (hasUnsavedChanges || savingDraft)) {
      e.preventDefault()
      void (async () => {
        const ok = await flushPendingDraft()
        if (!ok) {
          ctx.showToast?.('保存最新修改失败，暂未下载，请重试', 'warn')
          return
        }
        const nextUrl = ctx.getDownloadUrl(ctx.file.id)
        downloadLink.href = nextUrl
        const a = document.createElement('a')
        a.href = nextUrl
        a.download = ''
        a.style.display = 'none'
        document.body.appendChild(a)
        a.click()
        a.remove()
      })()
    }
  })
  actionsEl.appendChild(downloadLink)

  return {
    isDiffMode: () => diffMode,
    setDiffMode,
    handleSaveDraft,
    flushPendingDraft,
    hasUnsavedChanges: () => hasUnsavedChanges || savingDraft,
    destroy() {
      destroyed = true
      if (autoSaveTimer) {
        clearTimeout(autoSaveTimer)
        autoSaveTimer = null
      }
    },
  }
}
