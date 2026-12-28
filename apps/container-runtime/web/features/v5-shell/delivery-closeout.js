// Calm Porcelain Delivery Close-Out Sheet (`交付终稿`, `supp-06-delivery-closeout.png`).
// Computes real pre-delivery checklist & real export/download links from active Engineering Repo state.
// Fires `CustomEvent('xuzhang:trigger-inline-rating', { detail: { trigger: 'delivery_closeout' } })`
// so FE-4's R1 inline 1-5 rating prompt appears cleanly above C3 without polluting S2-D!

import * as api from '../../modules/api.js'
import {
  formatBytes,
  getPreviewAnnotations,
  getPreviewFiles,
  getPreviewProject,
  setInlineRatingState,
  state,
} from '../../modules/state.js'
import { clearEl, h, resolveDoc, resolveWin } from './dom-utils.js'
import { computeLatestDeliverableState, downloadLatestDeliverablesBundle } from './latest-bundle-helper.js'

function deriveChecklistItems(project, files, annotations, readme) {
  const deliverables = files.filter((f) => f && f.area === 'deliverables')
  const inputs = files.filter((f) => f && f.area === 'inputs')
  const openAnns = annotations.filter(
    (a) => a && a.status !== 'resolved' && a.status !== 'dismissed',
  )
  const versionLabel =
    (readme?.projectId === project?.id && readme?.version) ||
    project?.latestVersion ||
    'v0.1'

  const items = [
    {
      ok: deliverables.length > 0 || Boolean(state.previewMasterDoc?.available),
      label:
        deliverables.length > 0
          ? '工程交付成稿已就绪并同步至仓库'
          : state.previewMasterDoc?.available
            ? '主文档合稿已就绪，支持一键导出 Word'
            : '当前尚无正式成稿，可先导出简报或继续生成',
      meta:
        deliverables.length > 0
          ? `${deliverables.length} 份成稿`
          : state.previewMasterDoc?.available
            ? '主文档就绪'
            : '待生成成稿',
    },
    {
      ok: true,
      label:
        inputs.length > 0
          ? '仓库参考原件已归档索引，支持溯源核对'
          : '零参考件起草模式，随时可自个人空间补充佐证',
      meta: inputs.length > 0 ? `${inputs.length} 份原件` : '零参考件起草',
    },
    {
      ok: true,
      label: '项目简报 README.md 与版本演进快照已留痕',
      meta: `${versionLabel} · 已归档`,
    },
    {
      ok: openAnns.length === 0,
      label:
        openAnns.length === 0
          ? '全部审校批注与待核事项已闭环确认'
          : `尚余 ${openAnns.length} 项批注待确认`,
      meta: openAnns.length === 0 ? '零待核项' : '已标待补 · 可先出审校版',
    },
  ]

  const greenCount = items.filter((it) => it.ok).length
  const warnCount = items.length - greenCount
  return { items, greenCount, warnCount, versionLabel }
}

function findPendingDeliveryCardId(events = []) {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const evt = events[i]
    if (
      evt?.payload?.kind === 'card' &&
      evt.payload.cardType === 'deliverable_bundle' &&
      evt.payload.cardId &&
      evt.payload.status !== 'resolved'
    ) {
      return evt.payload.cardId
    }
  }
  return null
}

export function createDeliveryCloseoutController({
  viewportMountEl = null,
  doc = null,
  win = null,
  onBackToBrief = null,
  onConfirmRespondCard = null,
  onShowToast = null,
  onStateChange = null,
} = {}) {
  const confirmedByProject = new Map()
  let busy = false
  let packingBundle = false

  function getDoc() {
    return resolveDoc(doc)
  }

  function getWin() {
    return resolveWin(win)
  }

  function dispatchInlineRatingTrigger({ projectId, version, confirmed }) {
    const w = getWin()
    if (state.studioStatus?.state !== 'running') {
      setInlineRatingState('ask', { trigger: 'delivery_closeout' })
    }
    const detail = {
      trigger: 'delivery_closeout',
      projectId: projectId || null,
      version: version || 'v0.1',
      confirmed: Boolean(confirmed),
    }
    if (w && typeof w.dispatchEvent === 'function') {
      const evt =
        typeof CustomEvent === 'function'
          ? new CustomEvent('xuzhang:trigger-inline-rating', { detail })
          : { type: 'xuzhang:trigger-inline-rating', detail }
      w.dispatchEvent(evt)
    }
    return detail
  }

  function isProjectConfirmed(project) {
    if (!project?.id) return false
    if (confirmedByProject.has(project.id)) {
      return Boolean(confirmedByProject.get(project.id))
    }
    return project.status === 'completed' || project.status === 'delivered'
  }

  async function triggerCompileMasterDoc(projectId) {
    try {
      const compiled = await api.compileProjectMasterDoc(projectId)
      const blobUrl = URL.createObjectURL(compiled.blob)
      const d = getDoc()
      const a = h('a', { href: blobUrl, download: compiled.filename || 'master-doc.docx' }, [], d)
      d?.body?.appendChild?.(a)
      a?.click?.()
      a?.remove?.()
      setTimeout(() => URL.revokeObjectURL(blobUrl), 2500)
      onShowToast?.(`开始下载 ${compiled.filename}`, 'ok', 2800)
    } catch (err) {
      onShowToast?.(err?.message || '导出 Word 失败，请重试', 'warn', 3600)
    }
  }

  function triggerReadmeDownload(project, readme) {
    const md = readme?.markdown
    if (!md) return
    const filename = `${String(project?.title || '项目简报').replace(/[/\\:*?"<>|]+/g, '_')}_README.md`
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' })
    const blobUrl = URL.createObjectURL(blob)
    const d = getDoc()
    const a = h('a', { href: blobUrl, download: filename }, [], d)
    d?.body?.appendChild?.(a)
    a?.click?.()
    a?.remove?.()
    setTimeout(() => URL.revokeObjectURL(blobUrl), 2500)
  }

  async function confirmDelivery(project, versionLabel) {
    if (!project?.id || busy) return
    busy = true
    render()
    try {
      const cardId = findPendingDeliveryCardId(state.events)
      if (cardId && typeof onConfirmRespondCard === 'function') {
        try {
          await onConfirmRespondCard(cardId, { action: 'approve' })
        } catch {
          // Non-fatal if card already resolved or project is in direct mode
        }
      }
      confirmedByProject.set(project.id, true)
      dispatchInlineRatingTrigger({ projectId: project.id, version: versionLabel, confirmed: true })
      onShowToast?.('终稿交付已完成，可在右侧直接输入 1–5 评分反馈体验', 'ok', 3400)
      onStateChange?.()
    } finally {
      busy = false
      render()
    }
  }

  function render(targetEl = viewportMountEl) {
    const d = getDoc()
    if (!d || !targetEl) return
    clearEl(targetEl)

    const project = getPreviewProject() || state.activeProject
    if (!project?.id) return

    const files = getPreviewFiles()
    const annotations = getPreviewAnnotations()
    const readme = state.activeReadme
    const { items, greenCount, warnCount, versionLabel } = deriveChecklistItems(
      project,
      files,
      annotations,
      readme,
    )
    const confirmed = isProjectConfirmed(project)

    const deliverableFiles = files.filter((f) => f && f.area === 'deliverables')
    const latestState = computeLatestDeliverableState(files, state.previewArtifacts)
    const exportRows = []

    if (state.previewMasterDoc?.available) {
      exportRows.push(
        h(
          'div',
          { class: 'v5-del-file-row' },
          [
            h(
              'div',
              { class: 'v5-del-file-l' },
              [
                h(
                  'span',
                  {
                    class: 'v5-del-file-name',
                    text: `${project.title || '主文档'}_${versionLabel}.docx`,
                  },
                  [],
                  d,
                ),
                h(
                  'span',
                  { class: 'v5-del-file-meta', text: 'Word 可编辑定稿 · 实时合稿导出' },
                  [],
                  d,
                ),
              ],
              d,
            ),
            h(
              'button',
              {
                id: 'v5-del-dl-master-docx',
                type: 'button',
                class: 'v5-del-dl-btn',
                text: '导出 .docx ↓',
                on: { click: () => void triggerCompileMasterDoc(project.id) },
              },
              [],
              d,
            ),
          ],
          d,
        ),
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
          h(
            'a',
            {
              class: 'v5-del-dl-btn',
              href: docxHref,
              download: fname.replace(/\.md$/i, '.docx'),
              text: '下载 .docx ↓',
            },
            [],
            d,
          ),
        )
      }
      actionLinks.push(
        h(
          'a',
          {
            class: 'v5-del-dl-btn',
            href: dlHref,
            download: fname,
            text: isMd ? '下载 .md ↓' : '下载文件 ↓',
          },
          [],
          d,
        ),
      )

      exportRows.push(
        h(
          'div',
          { class: `v5-del-file-row${isSuperseded ? ' is-superseded-history' : ''}`, dataset: { fileId: file.id } },
          [
            h(
              'div',
              { class: 'v5-del-file-l' },
              [
                h('div', { class: 'v5-del-file-title-row' }, [
                  h('span', { class: 'v5-del-file-name', text: fname }, [], d),
                  isLatestOfficial ? h('span', { class: 'v5-tree-latest-pill', text: '最新定稿' }, [], d) : null,
                  isSuperseded ? h('span', { class: 'v5-tree-old-pill', text: '旧版' }, [], d) : null,
                ], d),
                h(
                  'span',
                  {
                    class: 'v5-del-file-meta',
                    text: [
                      file.version ? `版本 ${file.version}` : '交付成稿',
                      file.bytes ? formatBytes(file.bytes) : '',
                    ]
                      .filter(Boolean)
                      .join(' · '),
                  },
                  [],
                  d,
                ),
              ],
              d,
            ),
            h('div', { class: 'v5-del-file-actions' }, actionLinks, d),
          ],
          d,
        ),
      )
    }

    if (readme?.markdown) {
      exportRows.push(
        h(
          'div',
          { class: 'v5-del-file-row' },
          [
            h(
              'div',
              { class: 'v5-del-file-l' },
              [
                h('span', { class: 'v5-del-file-name', text: 'README.md' }, [], d),
                h('span', { class: 'v5-del-file-meta', text: `项目简报与版本说明 · ${versionLabel}` }, [], d),
              ],
              d,
            ),
            h(
              'button',
              {
                type: 'button',
                class: 'v5-del-dl-btn',
                text: '下载 .md ↓',
                on: { click: () => triggerReadmeDownload(project, readme) },
              },
              [],
              d,
            ),
          ],
          d,
        ),
      )
    }

    if (exportRows.length === 0) {
      exportRows.push(
        h(
          'div',
          { class: 'v5-del-empty-files', text: '当前工程尚未产出交付件，可在右侧主对话指示 Agent 生成正式成稿后再导出。' },
          [],
          d,
        ),
      )
    }

    const checklistRows = items.map((item) =>
      h(
        'div',
        { class: 'v5-del-chk-row' },
        [
          h(
            'span',
            { class: 'v5-del-chk-l' },
            [
              item.ok
                ? h('span', { class: 'v5-chk-ok', 'aria-hidden': 'true', text: '✓' }, [], d)
                : h('span', { class: 'v5-chk-warn', 'aria-hidden': 'true' }, [], d),
              h('span', { text: item.label }, [], d),
            ],
            d,
          ),
          h(
            'span',
            { class: `v5-del-chk-r${item.ok ? '' : ' is-warn'}`, text: item.meta },
            [],
            d,
          ),
        ],
        d,
      ),
    )

    const primaryDownload = deliverableFiles[0] || null
    const footEl = confirmed
      ? h(
          'div',
          { class: 'v5-del-foot' },
          [
            h(
              'div',
              { class: 'v5-del-status-ok' },
              [
                h('span', { text: `✓ 已归档终稿 ${versionLabel}` }, [], d),
                h('span', { class: 'v5-del-status-sub', text: '· 右侧已唤醒体验评分' }, [], d),
              ],
              d,
            ),
            h(
              'div',
              { class: 'v5-del-foot-actions' },
              [
                h(
                  'button',
                  {
                    id: 'v5-del-recheck',
                    type: 'button',
                    class: 'v5-del-whisper-btn',
                    text: '重新核检',
                    on: {
                      click: () => {
                        confirmedByProject.set(project.id, false)
                        render()
                      },
                    },
                  },
                  [],
                  d,
                ),
                primaryDownload
                  ? h(
                      'a',
                      {
                        class: 'v5-del-confirm-btn v5-del-confirm-link',
                        href: api.buildFileDownloadUrl(project.id, primaryDownload.id),
                        download: primaryDownload.filename || 'deliverable',
                        text: '下载主交付件',
                      },
                      [],
                      d,
                    )
                  : state.previewMasterDoc?.available
                    ? h(
                        'button',
                        {
                          type: 'button',
                          class: 'v5-del-confirm-btn',
                          text: '导出 Word 定稿',
                          on: { click: () => void triggerCompileMasterDoc(project.id) },
                        },
                        [],
                        d,
                      )
                    : null,
              ],
              d,
            ),
          ],
          d,
        )
      : h(
          'div',
          { class: 'v5-del-foot' },
          [
            h(
              'button',
              {
                id: 'v5-del-cancel',
                type: 'button',
                class: 'v5-del-whisper-btn',
                text: '暂不结项，继续修改',
                on: { click: () => onBackToBrief?.() },
              },
              [],
              d,
            ),
            h(
              'button',
              {
                id: 'v5-del-confirm-btn',
                type: 'button',
                class: 'v5-del-confirm-btn',
                disabled: busy,
                text: busy ? '正在归档…' : '确认交付并归档',
                on: { click: () => void confirmDelivery(project, versionLabel) },
              },
              [],
              d,
            ),
          ],
          d,
        )

    const sheet = h(
      'article',
      { id: 'v5-delivery-closeout-sheet', class: 'v5-delivery-sheet' },
      [
        h(
          'div',
          { class: 'v5-del-head-top' },
          [
            h(
              'span',
              { class: 'v5-del-head-kicker' },
              [
                h('span', { class: 'v5-del-k-dot', 'aria-hidden': 'true' }, [], d),
                h('span', { text: `DELIVERY CLOSE-OUT · ${versionLabel}` }, [], d),
              ],
              d,
            ),
            h(
              'button',
              {
                id: 'v5-del-back-link',
                type: 'button',
                class: 'v5-del-back-link',
                text: '← 返回项目简报',
                on: { click: () => onBackToBrief?.() },
              },
              [],
              d,
            ),
          ],
          d,
        ),
        h('h1', { class: 'v5-del-title', text: '终稿交付确认单' }, [], d),
        h(
          'p',
          {
            class: 'v5-del-sub',
            text: `${project.title || '当前工程'} — 核验交付清单并导出可归档的定版成稿文件。`,
          },
          [],
          d,
        ),
        h(
          'div',
          { class: 'v5-del-sec-head' },
          [
            h('span', { text: '交付核检清单' }, [], d),
            h(
              'span',
              {
                class: 'v5-del-sec-meta',
                text:
                  warnCount > 0
                    ? `${greenCount} / ${items.length} 就绪 · ${warnCount} 项温和提示`
                    : `${greenCount} / ${items.length} 全部就绪`,
              },
              [],
              d,
            ),
          ],
          d,
        ),
        h('div', { class: 'v5-del-checklist' }, checklistRows, d),
        h(
          'div',
          { class: 'v5-del-sec-head' },
          [
            h('span', { text: '交付文件包' }, [], d),
            latestState.latestFiles.length > 0
              ? h(
                  'button',
                  {
                    id: 'v5-del-latest-bundle-btn',
                    type: 'button',
                    class: 'v5-del-bundle-zip-btn',
                    disabled: packingBundle,
                    dataset: { action: 'download-latest-bundle' },
                    text: packingBundle
                      ? '正在打包最新送审包…'
                      : `一键打包下载最新送审包 (${latestState.latestFiles.length})`,
                    on: {
                      click: () => {
                        if (packingBundle) return
                        packingBundle = true
                        render(targetEl)
                        void downloadLatestDeliverablesBundle(project.id, {
                          doc: d,
                          win: getWin(),
                          onShowToast,
                          fallbackFilename: `${project.title || '项目交付'}-最新正式送审包.zip`,
                        })
                          .catch(() => {})
                          .finally(() => {
                            packingBundle = false
                            render(targetEl)
                          })
                      },
                    },
                  },
                  [],
                  d,
                )
              : h('span', { class: 'v5-del-sec-meta', text: '点击单文件即刻下载' }, [], d),
          ],
          d,
        ),
        h('div', { class: 'v5-del-files' }, exportRows, d),
        footEl,
      ],
      d,
    )

    targetEl.appendChild(h('div', { class: 'v5-editorial-desk' }, [sheet], d))
  }

  function open() {
    const project = getPreviewProject() || state.activeProject
    const versionLabel =
      (state.activeReadme?.projectId === project?.id && state.activeReadme?.version) ||
      project?.latestVersion ||
      'v0.1'
    render()
    dispatchInlineRatingTrigger({
      projectId: project?.id || null,
      version: versionLabel,
      confirmed: isProjectConfirmed(project),
    })
  }

  return {
    open,
    render,
    confirmDelivery,
    isProjectConfirmed,
  }
}
