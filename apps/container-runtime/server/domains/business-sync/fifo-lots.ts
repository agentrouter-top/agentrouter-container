// Deterministic FIFO lot tracker splitting paid customer credits vs promotional/simulated grants.
import { isSimulatedLedgerKey } from '../../access-gate.ts'
import {
  toNonNegInt,
  type DbRow,
  type FifoBalanceSplit,
  type FifoDeltaResult,
  type FifoLedgerRow,
} from './types.ts'

/**
 * Deterministic FIFO lot tracker splitting paid customer credits vs promotional/simulated grants.
 * Guarantees `paidCreditsBalance + grantCreditsBalance === currentBalance` (clamped non-negative).
 */
export function computeFifoLotBalances(
  ledgerRows: readonly FifoLedgerRow[],
  currentBalance: number,
): {
  split: FifoBalanceSplit
  deltasByIndex: FifoDeltaResult[]
} {
  interface Lot {
    kind: 'paid' | 'grant'
    remaining: number
  }
  const lots: Lot[] = []
  const deltasByIndex: FifoDeltaResult[] = []

  const consumeFifo = (amount: number): FifoDeltaResult => {
    let rem = Math.max(0, Math.trunc(amount))
    let paidUsed = 0
    let grantUsed = 0
    for (const lot of lots) {
      if (rem <= 0) break
      if (lot.remaining <= 0) continue
      const take = Math.min(lot.remaining, rem)
      lot.remaining -= take
      rem -= take
      if (lot.kind === 'paid') paidUsed += take
      else grantUsed += take
    }
    return {
      paidCreditsDelta: -paidUsed,
      grantCreditsDelta: -grantUsed,
    }
  }

  for (const row of ledgerRows) {
    const amt = Math.max(0, Math.trunc(row.amountCredits))
    if (row.type === 'topup') {
      const simulated = isSimulatedLedgerKey(row.idempotencyKey, row.metadata)
      if (simulated) {
        lots.push({ kind: 'grant', remaining: amt })
        deltasByIndex.push({ paidCreditsDelta: 0, grantCreditsDelta: amt })
      } else {
        lots.push({ kind: 'paid', remaining: amt })
        deltasByIndex.push({ paidCreditsDelta: amt, grantCreditsDelta: 0 })
      }
    } else if (row.type === 'grant') {
      lots.push({ kind: 'grant', remaining: amt })
      deltasByIndex.push({ paidCreditsDelta: 0, grantCreditsDelta: amt })
    } else if (row.type === 'charge' || row.type === 'subscription' || row.type === 'hold') {
      deltasByIndex.push(consumeFifo(amt))
    } else if (row.type === 'release') {
      lots.push({ kind: 'paid', remaining: amt })
      deltasByIndex.push({ paidCreditsDelta: amt, grantCreditsDelta: 0 })
    } else {
      // settle consumes already-held funds; no wallet balance delta
      deltasByIndex.push({ paidCreditsDelta: 0, grantCreditsDelta: 0 })
    }
  }

  let rawPaid = 0
  let rawGrant = 0
  for (const lot of lots) {
    if (lot.remaining <= 0) continue
    if (lot.kind === 'paid') rawPaid += lot.remaining
    else rawGrant += lot.remaining
  }

  const targetTotal = Math.max(0, Math.trunc(currentBalance))
  let paidCreditsBalance = Math.min(targetTotal, rawPaid)
  let grantCreditsBalance = Math.max(0, targetTotal - paidCreditsBalance)
  if (rawPaid + rawGrant === targetTotal) {
    paidCreditsBalance = rawPaid
    grantCreditsBalance = rawGrant
  }

  return {
    split: { paidCreditsBalance, grantCreditsBalance },
    deltasByIndex,
  }
}

export function computeFifoBySubject(
  creditAccountBySubject: ReadonlyMap<string, { balanceCredits: number }>,
  ledgerRows: readonly DbRow[],
): Map<string, { split: FifoBalanceSplit; deltasById: Map<string, FifoDeltaResult> }> {
  const ledgerBySubject = new Map<string, DbRow[]>()
  for (const row of ledgerRows) {
    const subj = String(row.subject)
    const list = ledgerBySubject.get(subj) ?? []
    list.push(row)
    ledgerBySubject.set(subj, list)
  }

  const fifoBySubject = new Map<
    string,
    { split: FifoBalanceSplit; deltasById: Map<string, FifoDeltaResult> }
  >()
  const allWalletSubjects = new Set<string>([
    ...creditAccountBySubject.keys(),
    ...ledgerBySubject.keys(),
  ])
  for (const subj of allWalletSubjects) {
    const rows = ledgerBySubject.get(subj) ?? []
    const currentBalance = creditAccountBySubject.get(subj)?.balanceCredits ?? 0
    const computed = computeFifoLotBalances(
      rows.map((r) => ({
        type: String(r.type),
        amountCredits: toNonNegInt(r.amount_credits),
        idempotencyKey: String(r.idempotency_key ?? ''),
        metadata:
          r.metadata && typeof r.metadata === 'object'
            ? (r.metadata as Record<string, unknown>)
            : null,
      })),
      currentBalance,
    )
    const deltasById = new Map<string, FifoDeltaResult>()
    rows.forEach((r, idx) => {
      deltasById.set(
        String(r.id),
        computed.deltasByIndex[idx] ?? { paidCreditsDelta: 0, grantCreditsDelta: 0 },
      )
    })
    fifoBySubject.set(subj, { split: computed.split, deltasById })
  }

  return fifoBySubject
}
