// Title-banner, multi-row `<thead>` detection, and collision-free section merge mapping.

const MAX_MULTIROW_HEADER_SPAN = 4

function countRowNonEmpty(row, colCount) {
  if (!Array.isArray(row)) return 0
  let count = 0
  const lim = Math.min(row.length, colCount)
  for (let c = 0; c < lim; c += 1) {
    if (String(row[c] ?? '').trim() !== '') count += 1
  }
  return count
}

function countRowEffectiveFilled(rows, merges, rowIdx, colCount) {
  const row = rows[rowIdx]
  if (!Array.isArray(row) && merges.length === 0) return 0
  const filled = new Set()
  if (Array.isArray(row)) {
    const lim = Math.min(row.length, colCount)
    for (let c = 0; c < lim; c += 1) {
      if (String(row[c] ?? '').trim() !== '') filled.add(c)
    }
  }
  for (const m of merges) {
    if (m.s.r <= rowIdx && m.e.r >= rowIdx && m.s.c < colCount) {
      const masterVal = String(rows[m.s.r]?.[m.s.c] ?? '').trim()
      if (masterVal !== '') {
        const endC = Math.min(m.e.c, colCount - 1)
        for (let c = m.s.c; c <= endC; c += 1) filled.add(c)
      }
    }
  }
  return filled.size
}

function findWideHorizontalMerge(merges, rowIdx, colCount) {
  if (colCount < 2) return null
  const threshold = Math.max(2, Math.ceil(colCount * 0.5))
  for (const m of merges) {
    if (m.s.r <= rowIdx && m.e.r >= rowIdx && m.s.c < colCount) {
      const span = Math.min(m.e.c, colCount - 1) - m.s.c + 1
      if (span >= threshold) return m
    }
  }
  return null
}

function getMaxVerticalMergeSpanAt(merges, rowIdx) {
  let maxSpan = 1
  for (const m of merges) {
    if (m.s.r === rowIdx) {
      const span = m.e.r - m.s.r + 1
      if (span > maxSpan) maxSpan = span
    }
  }
  return maxSpan
}

function isBannerCandidateRow(rows, merges, rowIdx, colCount) {
  const nonEmpty = countRowNonEmpty(rows[rowIdx], colCount)
  if (nonEmpty === 0) return { ok: false, wideMerge: null }
  const wideMerge = findWideHorizontalMerge(merges, rowIdx, colCount)
  if (wideMerge) return { ok: true, wideMerge }
  if (colCount >= 3 && (colCount - nonEmpty) / colCount >= 0.5) {
    return { ok: true, wideMerge: null }
  }
  return { ok: false, wideMerge: null }
}

function hasDenseHeaderBelow(rows, merges, startRow, colCount, bannerNonEmpty) {
  const minDense = Math.max(2, Math.ceil(colCount * 0.35))
  for (let offset = 0; offset <= 1; offset += 1) {
    const r = startRow + offset
    if (r >= rows.length) break
    const eff = countRowEffectiveFilled(rows, merges, r, colCount)
    if (eff >= minDense && eff > bannerNonEmpty) return true
  }
  return false
}

/**
 * Detect optional title banner row(s) on Row 0..1, promoted multi-row header range in `<thead>`,
 * and starting index of body data rows. Keeps giant grouped-body vertical merges intact in `<tbody>`.
 */
export function detectSheetStructure(rows, merges = [], colCount = 1) {
  const total = Array.isArray(rows) ? rows.length : 0
  if (total === 0) {
    return { bannerEntries: [], headerStart: -1, headerEnd: -1, bodyStart: 0 }
  }

  let cursor = 0
  while (cursor < Math.min(2, total - 1) && countRowEffectiveFilled(rows, merges, cursor, colCount) === 0) {
    cursor += 1
  }

  const bannerEntries = []
  const firstCheck = isBannerCandidateRow(rows, merges, cursor, colCount)
  const firstNonEmpty = countRowNonEmpty(rows[cursor], colCount)
  const firstIsBanner =
    firstCheck.ok &&
    cursor + 1 < total &&
    (firstCheck.wideMerge !== null || hasDenseHeaderBelow(rows, merges, cursor + 1, colCount, firstNonEmpty))

  if (firstIsBanner) {
    const bannerEnd = firstCheck.wideMerge && firstCheck.wideMerge.e.r <= cursor + 2
      ? firstCheck.wideMerge.e.r
      : cursor
    bannerEntries.push({ startRow: cursor, endRow: bannerEnd })
    cursor = bannerEnd + 1

    if (cursor < total - 1) {
      if (countRowEffectiveFilled(rows, merges, cursor, colCount) === 0) {
        if (countRowEffectiveFilled(rows, merges, cursor + 1, colCount) >= 2) cursor += 1
      } else {
        const subCheck = isBannerCandidateRow(rows, merges, cursor, colCount)
        const subNonEmpty = countRowNonEmpty(rows[cursor], colCount)
        if (
          subCheck.ok &&
          (subCheck.wideMerge !== null || hasDenseHeaderBelow(rows, merges, cursor + 1, colCount, subNonEmpty)) &&
          countRowEffectiveFilled(rows, merges, cursor + 1, colCount) > subNonEmpty
        ) {
          const subEnd = subCheck.wideMerge && subCheck.wideMerge.e.r <= cursor + 1
            ? subCheck.wideMerge.e.r
            : cursor
          bannerEntries.push({ startRow: cursor, endRow: subEnd })
          cursor = subEnd + 1
        }
      }
    }
  }

  if (cursor >= total) {
    return { bannerEntries, headerStart: -1, headerEnd: -1, bodyStart: total }
  }
  if (bannerEntries.length > 0 && getMaxVerticalMergeSpanAt(merges, cursor) > MAX_MULTIROW_HEADER_SPAN) {
    return { bannerEntries, headerStart: -1, headerEnd: -1, bodyStart: cursor }
  }

  const headerStart = cursor
  let headerEnd = cursor
  const maxHeaderRow = Math.min(headerStart + MAX_MULTIROW_HEADER_SPAN - 1, total - 1)

  let expanded = true
  while (expanded) {
    expanded = false
    for (const m of merges) {
      if (m.s.r >= headerStart && m.s.r <= headerEnd && m.e.r > headerEnd && m.e.r <= maxHeaderRow) {
        headerEnd = m.e.r
        expanded = true
      }
    }
  }

  return { bannerEntries, headerStart, headerEnd, bodyStart: headerEnd + 1 }
}

/**
 * Build a collision-free merge lookup clamped strictly to a table section (`minRow..maxRow`, `0..colCount-1`).
 */
export function buildSectionMergeMap(merges, minRow, maxRow, colCount) {
  const masters = new Map()
  const covered = new Set()
  if (!Array.isArray(merges) || minRow > maxRow || colCount <= 0) {
    return { masters, covered }
  }

  for (const m of merges) {
    if (!m?.s || !m?.e) continue
    if (m.e.r < minRow || m.s.r > maxRow || m.s.c >= colCount) continue
    const sr = Math.max(m.s.r, minRow)
    const er = Math.min(m.e.r, maxRow)
    const sc = Math.max(m.s.c, 0)
    const ec = Math.min(m.e.c, colCount - 1)
    if (sr === er && sc === ec) continue

    let overlaps = false
    for (let r = sr; r <= er && !overlaps; r += 1) {
      for (let c = sc; c <= ec; c += 1) {
        const key = `${r},${c}`
        if (masters.has(key) || covered.has(key)) {
          overlaps = true
          break
        }
      }
    }
    if (overlaps) continue

    masters.set(`${sr},${sc}`, {
      rowspan: er - sr + 1,
      colspan: ec - sc + 1,
      origStartRow: m.s.r,
      origStartCol: m.s.c,
    })
    for (let r = sr; r <= er; r += 1) {
      for (let c = sc; c <= ec; c += 1) {
        if (r === sr && c === sc) continue
        covered.add(`${r},${c}`)
      }
    }
  }
  return { masters, covered }
}
