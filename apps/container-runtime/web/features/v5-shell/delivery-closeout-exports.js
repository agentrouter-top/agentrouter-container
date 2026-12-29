// Export/download actions & file-pack / footer DOM builders for XuZhang V5 Delivery Close-Out Sheet.
// Pure createElement + textContent via `h()` — ZERO `.innerHTML` / XSS sinks.

import * as api from '../../modules/api.js'
import { formatBytes } from '../../modules/state.js'
import { h } from './dom-utils.js'

export async function triggerCompileMasterDoc(projectId, { doc, onShowToast } = {}) {
  try {
    const compiled = await api.compileProjectMasterDoc(projectId)
    const blobUrl = URL.createObjectURL(compiled.blob)
    const a = h('a', { href: blobUrl, download: compiled.filename || 'master-doc.docx' }, [], doc)
    doc?.body?.appendChild?.(a)
    a?.click?.()
    a?.remove?.()
    setTimeout(() => URL.revokeObjectURL(blobUrl), 2500)
    onShowToast?.(`开始下载 ${compiled.filename}`, 'ok', 2800)
  } catch (err) {
    onShowToast?.(err?.message || '导出 Word 失败，请重试', 'warn', 3600)
  }
}

export function triggerReadmeDownload(project, readme, { doc } = {}) {
  const md = readme?.markdown
  if (!md) return
  const filename = `${String(project?.title || '项目简报').replace(/[/\\:*?"<>|]+/g, '_')}_README.md`
  const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' })
  const blobUrl = URL.createObjectURL(blob)
  const a = h('a', { href: blobUrl, download: filename }, [], doc)
  doc?.body?.appendChild?.(a)
  a?.click?.()
  a?.remove?.()
  setTimeout(() => URL.revokeObjectURL(blobUrl), 2500)
}

export function buildDeliveryExportRows({
  doc,
  project,
  deliverableFiles,
  latestState,
  readme,
  versionLabel,
  previewMasterDocAvailable,
  onCompileMasterDoc,
  onDownloadReadme,
}) {
  const exportRows = []

  if (previewMasterDocAvailable) {
    exportRows.push(
      h('div', { class: 'v5-del-file-row' }, [
        h('div', { class: 'v5-del-file-l' }, [
          h('span', { class: 'v5-del-file-name', text: `${project.title || '主文档'}_${versionLabel}.docx` }, [], doc),
          h('span', { class: 'v5-del-file-meta', text: 'Word 可编辑定稿 · 实时合稿导出' }, [], doc),
        ], doc),
        h('button', {
          id: 'v5-del-dl-master-docx',
          type: 'button',
          class: 'v5-del-dl-btn',
          text: '导出 .docx ↓',
          on: { click: () => void onCompileMasterDoc?.(project.id) },
        }, [], doc),
      ], doc),
    )
  }

  for (const file of deliverableFiles) {
    const fname = file.filename || file.path || file.id
    const isMd = /\.md$/i.test(fname)
    const isLatestOfficial = latestState.latestFileIds.has(file.id)
    const isSuperseded = !isLatestOfficial && latestState.supersededFileIds.has(file.id)
    const dlHref = api.buildFileDownloadUrl(project.id, file.id)
    const docxHref = isMd ? api.buildFileExportUrl(project.id, file.id, 'docx') : null

    const actionLinks = []
    if (docxHref) {
      actionLinks.push(
        h('a', {
          class: 'v5-del-dl-btn',
          href: docxHref,
          download: fname.replace(/\.md$/i, '.docx'),
          text: '下载 .docx ↓',
        }, [], doc),
      )
    }
    actionLinks.push(
      h('a', {
        class: 'v5-del-dl-btn',
        href: dlHref,
        download: fname,
        text: isMd ? '下载 .md ↓' : '下载文件 ↓',
      }, [], doc),
    )

    exportRows.push(
      h('div', {
        class: `v5-del-file-row${isSuperseded ? ' is-superseded-history' : ''}`,
        dataset: { fileId: file.id },
      }, [
        h('div', { class: 'v5-del-file-l' }, [
          h('div', { class: 'v5-del-file-title-row' }, [
            h('span', { class: 'v5-del-file-name', text: fname }, [], doc),
            isLatestOfficial ? h('span', { class: 'v5-tree-latest-pill', text: '最新定稿' }, [], doc) : null,
            isSuperseded ? h('span', { class: 'v5-tree-old-pill', text: '旧版' }, [], doc) : null,
          ], doc),
          h('span', {
            class: 'v5-del-file-meta',
            text: [
              file.version ? `版本 ${file.version}` : '交付成稿',
              file.bytes ? formatBytes(file.bytes) : '',
            ].filter(Boolean).join(' · '),
          }, [], doc),
        ], doc),
        h('div', { class: 'v5-del-file-actions' }, actionLinks, doc),
      ], doc),
    )
  }

  if (readme?.markdown) {
    exportRows.push(
      h('div', { class: 'v5-del-file-row' }, [
        h('div', { class: 'v5-del-file-l' }, [
          h('span', { class: 'v5-del-file-name', text: 'README.md' }, [], doc),
          h('span', { class: 'v5-del-file-meta', text: `项目简报与版本说明 · ${versionLabel}` }, [], doc),
        ], doc),
        h('button', {
          type: 'button',
          class: 'v5-del-dl-btn',
          text: '下载 .md ↓',
          on: { click: () => onDownloadReadme?.(project, readme) },
        }, [], doc),
      ], doc),
    )
  }

  if (exportRows.length === 0) {
    exportRows.push(
      h('div', {
        class: 'v5-del-empty-files',
        text: '当前工程尚未产出交付件，可在右侧主对话指示 Agent 生成正式成稿后再导出。',
      }, [], doc),
    )
  }

  return exportRows
}

export function buildDeliveryFooter({
  doc,
  project,
  versionLabel,
  confirmed,
  busy,
  deliverableFiles,
  previewMasterDocAvailable,
  onBackToBrief,
  onConfirmDelivery,
  onRecheck,
  onCompileMasterDoc,
}) {
  const primaryDownload = deliverableFiles[0] || null
  if (confirmed) {
    return h('div', { class: 'v5-del-foot' }, [
      h('div', { class: 'v5-del-status-ok' }, [
        h('span', { text: `✓ 已归档终稿 ${versionLabel}` }, [], doc),
        h('span', { class: 'v5-del-status-sub', text: '· 右侧已唤醒体验评分' }, [], doc),
      ], doc),
      h('div', { class: 'v5-del-foot-actions' }, [
        h('button', {
          id: 'v5-del-recheck',
          type: 'button',
          class: 'v5-del-whisper-btn',
          text: '重新核检',
          on: { click: () => onRecheck?.(project.id) },
        }, [], doc),
        primaryDownload
          ? h('a', {
              class: 'v5-del-confirm-btn v5-del-confirm-link',
              href: api.buildFileDownloadUrl(project.id, primaryDownload.id),
              download: primaryDownload.filename || 'deliverable',
              text: '下载主交付件',
            }, [], doc)
          : previewMasterDocAvailable
            ? h('button', {
                type: 'button',
                class: 'v5-del-confirm-btn',
                text: '导出 Word 定稿',
                on: { click: () => void onCompileMasterDoc?.(project.id) },
              }, [], doc)
            : null,
      ], doc),
    ], doc)
  }

  return h('div', { class: 'v5-del-foot' }, [
    h('button', {
      id: 'v5-del-cancel',
      type: 'button',
      class: 'v5-del-whisper-btn',
      text: '暂不结项，继续修改',
      on: { click: () => onBackToBrief?.() },
    }, [], doc),
    h('button', {
      id: 'v5-del-confirm-btn',
      type: 'button',
      class: 'v5-del-confirm-btn',
      disabled: busy,
      text: busy ? '正在归档…' : '确认交付并归档',
      on: { click: () => void onConfirmDelivery?.(project, versionLabel) },
    }, [], doc),
  ], doc)
}
