// 3-pass cross-sheet bank-vs-invoice ledger matching engine.

import { daysBetweenIsoDates, normalizeCounterpartyKey } from './parse-and-format.js'

export function matchBankAndInvoiceLedgers(bankRows = [], invoiceRows = []) {
  const bankMatched = new Set()
  const invoiceMatched = new Set()
  const pairs = [] // { bank, invoice }

  // rowId -> list: rowIds are only unique per source file, so never let one overwrite another.
  const indexById = (rows) => {
    const map = new Map()
    for (const r of rows) {
      const list = map.get(r.rowId)
      if (list) list.push(r)
      else map.set(r.rowId, [r])
    }
    return map
  }
  const bankById = indexById(bankRows)
  const invoiceById = indexById(invoiceRows)
  // Only money leaving the account can be vouched by an invoice; inflows (refunds) never match.
  const isOutflowBank = (bank) => bank.direction === 'outflow'

  // Pass 1: Explicit matchedRef
  for (const inv of invoiceRows) {
    if (invoiceMatched.has(inv.rowKey) || !inv.matchedRef) continue
    const bank = (bankById.get(inv.matchedRef) ?? []).find(
      (b) => !bankMatched.has(b.rowKey) && isOutflowBank(b),
    )
    if (bank) {
      bankMatched.add(bank.rowKey)
      invoiceMatched.add(inv.rowKey)
      pairs.push({ bank, invoice: inv })
    }
  }
  for (const bank of bankRows) {
    if (bankMatched.has(bank.rowKey) || !bank.matchedRef || !isOutflowBank(bank)) continue
    const inv = (invoiceById.get(bank.matchedRef) ?? []).find((i) => !invoiceMatched.has(i.rowKey))
    if (inv) {
      bankMatched.add(bank.rowKey)
      invoiceMatched.add(inv.rowKey)
      pairs.push({ bank, invoice: inv })
    }
  }

  // Index invoices by normalized counterparty once (passes 2/3 are O(bank x same-counterparty invoices)).
  const invoicesByCp = new Map()
  invoiceRows.forEach((inv, ii) => {
    const key = normalizeCounterpartyKey(inv.counterparty)
    if (!key) return
    const list = invoicesByCp.get(key)
    if (list) list.push({ inv, ii })
    else invoicesByCp.set(key, [{ inv, ii }])
  })

  // Pass 2: Exact counterparty + exact amountFen + date within +-5 days (globally ranked by date distance)
  const pass2Candidates = []
  for (let bi = 0; bi < bankRows.length; bi++) {
    const bank = bankRows[bi]
    if (bankMatched.has(bank.rowKey) || !isOutflowBank(bank)) continue
    const bankCp = normalizeCounterpartyKey(bank.counterparty)
    if (!bankCp) continue
    for (const { inv, ii } of invoicesByCp.get(bankCp) ?? []) {
      if (invoiceMatched.has(inv.rowKey)) continue
      if (inv.amountFen !== bank.amountFen) continue
      const diffDays = daysBetweenIsoDates(bank.date, inv.date)
      if (diffDays !== null && diffDays > 5) continue
      pass2Candidates.push({
        bank,
        inv,
        scoreDays: diffDays ?? 999,
        bankIdx: bi,
        invIdx: ii,
      })
    }
  }
  pass2Candidates.sort(
    (a, b) =>
      a.scoreDays - b.scoreDays ||
      a.bankIdx - b.bankIdx ||
      a.invIdx - b.invIdx,
  )
  for (const cand of pass2Candidates) {
    if (bankMatched.has(cand.bank.rowKey) || invoiceMatched.has(cand.inv.rowKey)) continue
    bankMatched.add(cand.bank.rowKey)
    invoiceMatched.add(cand.inv.rowKey)
    pairs.push({ bank: cand.bank, invoice: cand.inv })
  }

  // Pass 3: Counterparty + date within +-5 days (globally ranked by amount diff then date distance)
  const pass3Candidates = []
  for (let bi = 0; bi < bankRows.length; bi++) {
    const bank = bankRows[bi]
    if (bankMatched.has(bank.rowKey) || !isOutflowBank(bank)) continue
    const bankCp = normalizeCounterpartyKey(bank.counterparty)
    if (!bankCp) continue
    for (const { inv, ii } of invoicesByCp.get(bankCp) ?? []) {
      if (invoiceMatched.has(inv.rowKey)) continue
      const diffDays = daysBetweenIsoDates(bank.date, inv.date)
      if (diffDays !== null && diffDays > 5) continue
      pass3Candidates.push({
        bank,
        inv,
        amountDiff: Math.abs(bank.amountFen - inv.amountFen),
        scoreDays: diffDays ?? 999,
        bankIdx: bi,
        invIdx: ii,
      })
    }
  }
  pass3Candidates.sort(
    (a, b) =>
      a.amountDiff - b.amountDiff ||
      a.scoreDays - b.scoreDays ||
      a.bankIdx - b.bankIdx ||
      a.invIdx - b.invIdx,
  )
  for (const cand of pass3Candidates) {
    if (bankMatched.has(cand.bank.rowKey) || invoiceMatched.has(cand.inv.rowKey)) continue
    bankMatched.add(cand.bank.rowKey)
    invoiceMatched.add(cand.inv.rowKey)
    pairs.push({ bank: cand.bank, invoice: cand.inv })
  }

  return { bankMatched, invoiceMatched, pairs }
}
