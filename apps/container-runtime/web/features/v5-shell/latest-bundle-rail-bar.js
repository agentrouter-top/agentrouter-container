// Left-rail latest-deliverables bundle bar (collapsible/hideable + safe localStorage persistence)
// and 1-click latest-bundle.zip download helpers. Pure DOM, zero forbidden sinks.

export const RAIL_LATEST_BUNDLE_COLLAPSED_KEY = 'xuzhang:rail-latest-bundle-collapsed:v1'

export function readRailLatestBundleCollapsed(win = typeof window !== 'undefined' ? window : null) {
  try {
    return win?.localStorage?.getItem?.(RAIL_LATEST_BUNDLE_COLLAPSED_KEY) === '1'
  } catch {
    return false
  }
}

export function writeRailLatestBundleCollapsed(
  collapsed,
  win = typeof window !== 'undefined' ? window : null,
) {
  try {
    if (collapsed) win?.localStorage?.setItem?.(RAIL_LATEST_BUNDLE_COLLAPSED_KEY, '1')
    else win?.localStorage?.removeItem?.(RAIL_LATEST_BUNDLE_COLLAPSED_KEY)
  } catch {
    // ignore restricted storage / SSR environments
  }
}

export function buildLatestBundleZipUrl(projectId) {
  return `/api/container/v1/projects/${encodeURIComponent(String(projectId || ''))}/deliverables/latest-bundle.zip`
}

export function parseBundleZipFilename(headerValue, fallback = '最新正式送审包.zip') {
  const raw = String(headerValue || '').trim()
  if (!raw) return fallback
  const starMatch = raw.match(/filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)/i)
  if (starMatch?.[1]) {
    try {
      const decoded = decodeURIComponent(starMatch[1].trim().replace(/^["']|["']$/g, ''))
      const clean = decoded.replace(/[/\\:*?"<>|\r\n]+/g, '_').trim()
      if (clean) return clean
    } catch {
      // fall through
    }
  }
  const plainMatch = raw.match(/filename\s*=\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^;\r\n]+))/i)
  const candidate = (plainMatch?.[1] || plainMatch?.[2] || plainMatch?.[3] || '').trim()
  if (candidate) {
    const clean = candidate.replace(/[/\\:*?"<>|\r\n]+/g, '_').trim()
    if (clean) return clean
  }
  return fallback
}

export async function downloadLatestDeliverablesBundle(
  projectId,
  {
    fetchImpl = null,
    doc = typeof document !== 'undefined' ? document : null,
    win = typeof window !== 'undefined' ? window : null,
    onShowToast = null,
    fallbackFilename = '最新正式送审包.zip',
  } = {},
) {
  const pid = String(projectId || '').trim()
  if (!pid) {
    const err = new Error('当前暂无可打包的工程项目')
    onShowToast?.(err.message, 'warn')
    throw err
  }
  const fn = fetchImpl || (typeof fetch === 'function' ? fetch : null)
  if (!fn) {
    const err = new Error('当前环境暂不支持下载')
    onShowToast?.(err.message, 'warn')
    throw err
  }

  const url = buildLatestBundleZipUrl(pid)
  const res = await fn(url, { method: 'GET', credentials: 'same-origin', cache: 'no-store' })
  const ct = res.headers?.get?.('content-type') || ''
  if (!res.ok) {
    let msg = `打包下载失败 (${res.status})`
    if (ct.includes('application/json')) {
      const data = await res.json().catch(() => null)
      const m = data?.error?.message || data?.message
      if (typeof m === 'string' && m.trim()) msg = m.trim()
    }
    const err = new Error(msg)
    err.status = res.status
    onShowToast?.(msg, 'warn', 3600)
    throw err
  }

  const filename = parseBundleZipFilename(res.headers?.get?.('content-disposition'), fallbackFilename)
  const fileCount = Number(res.headers?.get?.('x-pack-file-count') || 0) || 0
  const blob =
    typeof res.blob === 'function'
      ? await res.blob()
      : new Blob([await res.arrayBuffer()], { type: 'application/zip' })

  const urlApi = win?.URL || (typeof URL !== 'undefined' ? URL : null)
  if (doc && urlApi && typeof urlApi.createObjectURL === 'function') {
    const objectUrl = urlApi.createObjectURL(blob)
    const link = doc.createElement('a')
    link.href = objectUrl
    link.download = filename
    link.rel = 'noopener noreferrer'
    link.style.display = 'none'
    doc.body?.appendChild?.(link)
    link.click?.()
    link.remove?.()
    setTimeout(() => {
      try {
        urlApi.revokeObjectURL?.(objectUrl)
      } catch {
        // ignore
      }
    }, 1500)
  }

  const countText = fileCount > 0 ? `${fileCount} 份最新定稿` : '最新正式送审包'
  onShowToast?.(`已打包下载 ${countText}（${filename}）`, 'ok', 3200)
  return { blob, filename, fileCount, url }
}

/**
 * Builds the collapsible latest-deliverables bundle bar above repo deliverables in the left rail.
 * Expanded (default on fresh storage) preserves `#v5-rail-latest-bundle-btn` with a calm 「收起」 toggle.
 * Collapsed reclaims vertical file-tree height via a single-line neutral whisper strip.
 */
export function createRailLatestBundleBar({
  doc,
  h,
  repoId,
  repoTitle,
  latestCount,
  isBusy = false,
  collapsed = false,
  onSetBusy = null,
  onToggleCollapsed = null,
  fetchImpl = null,
  win = null,
  onShowToast = null,
}) {
  const handleDownload = (e) => {
    e?.stopPropagation?.()
    if (isBusy) return
    onSetBusy?.(true)
    void downloadLatestDeliverablesBundle(repoId, {
      fetchImpl,
      doc,
      win,
      onShowToast,
      fallbackFilename: `${repoTitle || '项目'}-最新正式送审包.zip`,
    })
      .catch(() => {})
      .finally(() => onSetBusy?.(false))
  }

  if (collapsed) {
    return h(
      'div',
      {
        class: 'v5-rail-latest-bundle-bar is-collapsed',
        dataset: { testid: 'rail-latest-bundle-bar', collapsed: 'true' },
      },
      [
        h(
          'button',
          {
            type: 'button',
            class: 'v5-rail-latest-bundle-compact-dl',
            disabled: isBusy,
            dataset: {
              testid: 'btn-rail-latest-bundle-compact-dl',
              action: 'download-latest-bundle',
              projectId: repoId,
            },
            title: `一键打包下载 ${latestCount} 份最新定稿送审包`,
            text: isBusy ? '正在打包…' : `定稿打包 (${latestCount}) ↓`,
            on: { click: handleDownload },
          },
          [],
          doc,
        ),
        h(
          'button',
          {
            type: 'button',
            class: 'v5-rail-latest-bundle-toggle',
            'aria-expanded': 'false',
            'aria-label': '展开送审包卡片',
            title: '展开最新定稿送审包卡片',
            dataset: {
              testid: 'btn-rail-latest-bundle-expand',
              action: 'toggle-latest-bundle-bar',
            },
            text: '展开',
            on: {
              click: (e) => {
                e?.stopPropagation?.()
                onToggleCollapsed?.(false)
              },
            },
          },
          [],
          doc,
        ),
      ],
      doc,
    )
  }

  return h(
    'div',
    {
      class: 'v5-rail-latest-bundle-bar',
      dataset: { testid: 'rail-latest-bundle-bar', collapsed: 'false' },
    },
    [
      h(
        'div',
        { class: 'v5-rail-latest-bundle-meta' },
        [
          h(
            'div',
            { class: 'v5-rail-latest-bundle-meta-lead' },
            [
              h('span', { class: 'v5-tree-latest-pill', text: '最新定稿' }, [], doc),
              h('span', { class: 'v5-rail-latest-bundle-cnt', text: `${latestCount} 份送审就绪` }, [], doc),
            ],
            doc,
          ),
          h(
            'button',
            {
              type: 'button',
              class: 'v5-rail-latest-bundle-toggle',
              'aria-expanded': 'true',
              'aria-label': '收起送审包卡片',
              title: '收起以释放目录树空间',
              dataset: {
                testid: 'btn-rail-latest-bundle-collapse',
                action: 'toggle-latest-bundle-bar',
              },
              text: '收起',
              on: {
                click: (e) => {
                  e?.stopPropagation?.()
                  onToggleCollapsed?.(true)
                },
              },
            },
            [],
            doc,
          ),
        ],
        doc,
      ),
      h(
        'button',
        {
          id: 'v5-rail-latest-bundle-btn',
          type: 'button',
          class: 'v5-rail-latest-bundle-btn',
          disabled: isBusy,
          dataset: { action: 'download-latest-bundle', projectId: repoId },
          text: isBusy ? '正在打包…' : '一键打包下载最新送审包',
          on: { click: handleDownload },
        },
        [],
        doc,
      ),
    ],
    doc,
  )
}
