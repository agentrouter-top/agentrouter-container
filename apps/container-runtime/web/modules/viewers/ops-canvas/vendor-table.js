// Candidate vendor empirical comparison table (`#ops-vendor-table`) with search, filters, and sorting.

import { filterAndSortVendors, formatPct, formatPrice, makeEl } from './probes-and-vendors.js'

const COLUMNS = [
  { key: 'vendorName', label: '商家 / 渠道', numeric: false },
  { key: 'inputPrice', label: '进价', numeric: true },
  { key: 'peakMarginPct', label: '高峰毛利', numeric: true },
  { key: 'offPeakMarginPct', label: '闲时毛利', numeric: true },
  { key: 'realCacheHitPct', label: '2轮实测真缓存%', numeric: true },
  { key: 'ttftMs', label: '首字/吐字', numeric: true },
  { key: 'promptIntegrityOk', label: '提示词完整性', numeric: false },
  { key: 'stopFrameOk', label: '尾帧兼容性', numeric: false },
]

const MOBILE_SORT_KEYS = [
  { key: 'realCacheHitPct', label: '2轮实测真缓存%' },
  { key: 'inputPrice', label: '进价' },
  { key: 'peakMarginPct', label: '高峰毛利' },
  { key: 'offPeakMarginPct', label: '闲时毛利' },
  { key: 'ttftMs', label: '首字/吐字' },
  { key: 'promptIntegrityOk', label: '提示词完整性' },
  { key: 'stopFrameOk', label: '尾帧兼容性' },
]

function toggleSort(viewState, key, onSortChange) {
  if (viewState.sortKey === key) {
    viewState.sortDir = viewState.sortDir === 'desc' ? 'asc' : 'desc'
  } else {
    viewState.sortKey = key
    viewState.sortDir = key === 'inputPrice' || key === 'ttftMs' ? 'asc' : 'desc'
  }
  onSortChange()
}

function buildVendorRow(v) {
  const tr = makeEl('tr', `ops-vendor-row${v.recommended ? ' is-recommended' : ''}`)
  tr.dataset.vendorId = v.id

  const tdName = makeEl('td', 'ops-td-vendor')
  tdName.setAttribute('data-label', '商家 / 渠道')
  tdName.appendChild(makeEl('div', 'ops-vendor-name', v.vendorName))
  const subLine = makeEl('div', 'ops-vendor-sub')
  const cleanChanLabel = v.recommended
    ? v.channelLabel.replace(/\s*[·|]\s*主力推荐/g, '').trim()
    : v.channelLabel
  if (cleanChanLabel) subLine.appendChild(makeEl('span', '', cleanChanLabel))
  if (v.recommended) subLine.appendChild(makeEl('span', 'ops-rec-pill', '推荐'))
  subLine.appendChild(
    makeEl(
      'span',
      v.passedAllProbes ? 'ops-pass-pill' : 'ops-fail-pill',
      v.passedAllProbes ? '全探针通过' : '探针未通过',
    ),
  )
  tdName.appendChild(subLine)

  const tdPrice = makeEl('td', 'ops-num', formatPrice(v.inputPrice))
  tdPrice.setAttribute('data-label', '进价')
  const tdPeak = makeEl('td', 'ops-num', formatPct(v.peakMarginPct))
  tdPeak.setAttribute('data-label', '高峰毛利')
  const tdOffPeak = makeEl('td', 'ops-num', formatPct(v.offPeakMarginPct))
  tdOffPeak.setAttribute('data-label', '闲时毛利')

  const cacheToneClass =
    v.realCacheHitPct === null
      ? ''
      : v.realCacheHitPct >= 60
        ? 'is-good'
        : v.realCacheHitPct < 30
          ? 'is-bad'
          : 'is-warn'
  const tdCache = makeEl('td', `ops-num ${cacheToneClass}`, formatPct(v.realCacheHitPct))
  tdCache.setAttribute('data-label', '2轮实测真缓存%')

  const latencyText =
    v.ttftMs !== null || v.tps !== null
      ? `${v.ttftMs !== null ? `${v.ttftMs}ms` : '—'} / ${v.tps !== null ? `${v.tps} t/s` : '—'}`
      : '—'
  const tdLatency = makeEl('td', 'ops-num', latencyText)
  tdLatency.setAttribute('data-label', '首字/吐字')

  const tdPrompt = makeEl('td')
  tdPrompt.setAttribute('data-label', '提示词完整性')
  tdPrompt.appendChild(
    makeEl('span', `ops-bool-pill ${v.promptIntegrityOk ? 'is-ok' : 'is-bad'}`, v.promptIntegrity),
  )

  const tdStop = makeEl('td')
  tdStop.setAttribute('data-label', '尾帧兼容性')
  tdStop.appendChild(
    makeEl(
      'span',
      `ops-bool-pill ${v.stopFrameOk ? 'is-ok' : 'is-bad'}`,
      v.tailFrameCompatibility,
    ),
  )

  tr.append(tdName, tdPrice, tdPeak, tdOffPeak, tdCache, tdLatency, tdPrompt, tdStop)
  return tr
}

export function renderVendorComparisonSection({ data, viewState, onSortChange }) {
  const vendorSection = makeEl('section', 'ops-panel ops-vendor-section')
  const vendorHead = makeEl('div', 'ops-panel-head is-wrap')
  vendorHead.appendChild(makeEl('h3', 'ops-panel-title', '候选商家实测对比表'))

  const tbody = document.createElement('tbody')

  function renderVendorTableBody(vendors) {
    tbody.replaceChildren()
    if (vendors.length === 0) {
      const emptyTr = document.createElement('tr')
      const td = document.createElement('td')
      td.setAttribute('colspan', String(COLUMNS.length))
      td.className = 'ops-table-empty'
      td.textContent = '等待商家探针验真员写入候选对比矩阵…'
      emptyTr.appendChild(td)
      tbody.appendChild(emptyTr)
      return
    }
    const rows = filterAndSortVendors(vendors, viewState)
    if (rows.length === 0) {
      const emptyTr = document.createElement('tr')
      const td = document.createElement('td')
      td.setAttribute('colspan', String(COLUMNS.length))
      td.className = 'ops-table-empty'
      td.textContent = '当前筛选条件下无匹配候选商家'
      emptyTr.appendChild(td)
      tbody.appendChild(emptyTr)
      return
    }
    for (const v of rows) {
      tbody.appendChild(buildVendorRow(v))
    }
  }

  const controls = makeEl('div', 'ops-table-controls')
  const searchInput = makeEl('input', 'ops-search-input')
  searchInput.id = 'ops-vendor-search'
  searchInput.type = 'text'
  searchInput.placeholder = '筛选商家或渠道…'
  searchInput.value = viewState.searchQuery
  searchInput.addEventListener('input', (e) => {
    viewState.searchQuery = e.target.value || ''
    renderVendorTableBody(data.vendors)
  })

  const passedLabel = makeEl('label', 'ops-toggle-chip')
  const passedCb = document.createElement('input')
  passedCb.type = 'checkbox'
  passedCb.id = 'ops-filter-passed'
  passedCb.checked = viewState.onlyPassed
  passedCb.addEventListener('change', (e) => {
    viewState.onlyPassed = Boolean(e.target.checked)
    renderVendorTableBody(data.vendors)
  })
  passedLabel.append(passedCb, makeEl('span', '', '仅看通过全部探针'))

  const recLabel = makeEl('label', 'ops-toggle-chip')
  const recCb = document.createElement('input')
  recCb.type = 'checkbox'
  recCb.id = 'ops-filter-recommended'
  recCb.checked = viewState.onlyRecommended
  recCb.addEventListener('change', (e) => {
    viewState.onlyRecommended = Boolean(e.target.checked)
    renderVendorTableBody(data.vendors)
  })
  recLabel.append(recCb, makeEl('span', '', '仅看推荐'))

  controls.append(searchInput, passedLabel, recLabel)
  vendorHead.appendChild(controls)
  vendorSection.appendChild(vendorHead)

  const mobileSortBar = makeEl('div', 'ops-mobile-sortbar')
  const mobileSortChips = makeEl('div', 'ops-mobile-sort-chips')
  for (const item of MOBILE_SORT_KEYS) {
    const isCurrent = viewState.sortKey === item.key
    const chipBtn = makeEl(
      'button',
      `ops-mobile-sort-chip${isCurrent ? ' is-active' : ''}`,
      `${item.label} ${isCurrent ? (viewState.sortDir === 'asc' ? '↑' : '↓') : '↕'}`,
    )
    chipBtn.type = 'button'
    chipBtn.dataset.sortKey = item.key
    chipBtn.addEventListener('click', () => toggleSort(viewState, item.key, onSortChange))
    mobileSortChips.appendChild(chipBtn)
  }
  mobileSortBar.appendChild(mobileSortChips)
  vendorSection.appendChild(mobileSortBar)

  const tableScroll = makeEl('div', 'ops-table-wrap ops-table-scroll')
  const table = makeEl('table', 'ops-vendor-table')
  table.id = 'ops-vendor-table'

  const thead = document.createElement('thead')
  const headTr = document.createElement('tr')
  for (const col of COLUMNS) {
    const th = makeEl(
      'th',
      `${col.numeric ? 'ops-num-col is-num' : ''}${col.key === 'realCacheHitPct' ? ' is-cache-col' : ''}`.trim(),
    )
    const sortBtn = makeEl('button', 'ops-sort-btn ops-th-btn')
    sortBtn.type = 'button'
    sortBtn.dataset.sortKey = col.key
    const isCurrent = viewState.sortKey === col.key
    sortBtn.classList.toggle('is-sorted', isCurrent)
    const labelSpan = makeEl('span', '', col.label)
    const arrowSpan = makeEl(
      'span',
      `ops-sort-icon${isCurrent ? ' is-active' : ''}`,
      isCurrent ? (viewState.sortDir === 'asc' ? '↑' : '↓') : '↕',
    )
    sortBtn.append(labelSpan, arrowSpan)
    sortBtn.addEventListener('click', () => toggleSort(viewState, col.key, onSortChange))
    th.appendChild(sortBtn)
    headTr.appendChild(th)
  }
  thead.appendChild(headTr)
  table.append(thead, tbody)

  renderVendorTableBody(data.vendors)
  tableScroll.appendChild(table)
  vendorSection.appendChild(tableScroll)
  return vendorSection
}
