// Strict Store business-sync manifest / pricingPolicySnapshot builder and append-only financialEntries mapper.
import { isSimulatedLedgerKey } from '../../access-gate.ts'
import type { RuntimeConfig } from '../../config.ts'
import {
  deriveVerticalKind,
  mapPlanBillingMode,
  toIso,
  toNonNegInt,
  type DbRow,
  type FifoBalanceSplit,
  type FifoDeltaResult,
} from './types.ts'

export function buildBusinessSyncManifest(
  config: RuntimeConfig,
  params: {
    nowIso: string
    currency: string
    effectiveFenPerCredit: number
    billingEnabled: boolean
  },
): Record<string, unknown> {
  const { nowIso, currency, effectiveFenPerCredit, billingEnabled } = params
  const monthlyPlans = config.container.pricingPolicy?.monthlyPlans ?? []
  const usageQuota = config.container.pricingPolicy?.usageQuota
  const overageFenPerMillionTokens =
    usageQuota && usageQuota.overageUnitTokens > 0 && usageQuota.overageCreditsPerUnit > 0
      ? Math.round(
          (1_000_000 / usageQuota.overageUnitTokens) *
            usageQuota.overageCreditsPerUnit *
            effectiveFenPerCredit,
        )
      : undefined

  const policyRules: Record<string, unknown> = {
    aiAccessGateMode: config.aiAccessGate.mode,
    allowlistCount: config.aiAccessGate.allowlistAccounts.length,
    inviteCodesConfigured: config.aiAccessGate.inviteCodes.length,
    rateLimitTurnsPerMinute: config.aiAccessGate.rateLimitTurnsPerMinute,
    rateLimitIpTurnsPerMinute: config.aiAccessGate.rateLimitIpTurnsPerMinute,
    concurrentTurnLockEnabled: config.aiAccessGate.concurrentTurnLockEnabled,
    inFlightTurnTtlSeconds: config.aiAccessGate.inFlightTurnTtlSeconds,
    dailyAccountTokenCap: config.aiAccessGate.dailyAccountTokenCap,
    dailyProjectTurnCap: config.aiAccessGate.dailyProjectTurnCap,
    globalDailyTokenCap: config.aiAccessGate.globalDailyTokenCap,
    allowDevSimulatedPayment: config.allowDevSimulatedPayment,
    allowDevSelfTopup: config.allowDevSelfTopup,
    executionMode: config.executionMode,
  }

  const pricingPolicySnapshot: Record<string, unknown> = {
    policyVersion: config.container.version || config.container.id,
    effectiveAt: nowIso,
    activeBillingMode: config.container.pricingPolicy?.billingMode ?? 'outcome_hybrid',
    currency,
    unitPriceFenPerCredit: effectiveFenPerCredit,
    starterGrantCredits: toNonNegInt(config.container.pricingPolicy?.starterGrantCredits ?? 0),
    quotaBlockThresholdCredits: toNonNegInt(usageQuota?.minCreditsToContinue ?? 0),
    ...(overageFenPerMillionTokens !== undefined ? { overageFenPerMillionTokens } : {}),
    plans: monthlyPlans.map((p) => ({
      planCode: p.id,
      planName: p.label,
      billingMode: mapPlanBillingMode(
        p.id,
        p.id.toLowerCase().includes('team') ? 'organization' : 'personal',
      ),
      priceFen: Math.round(p.priceCredits * effectiveFenPerCredit),
      quotaUnit: 'billable_tokens',
      quotaTotal: toNonNegInt(p.monthlyTokens),
      billingCycleDays: 30,
    })),
    rules: policyRules,
  }

  const billingModels = Array.from(
    new Set(
      [
        billingEnabled ? 'prepaid_credits' : null,
        monthlyPlans.length > 0 ? 'monthly_pass' : null,
        config.container.pricingPolicy?.allowOrganizationBilling ? 'team_monthly' : null,
        config.container.pricingPolicy?.billingMode ?? null,
      ].filter((v): v is string => Boolean(v)),
    ),
  )

  return {
    recipe: config.container.id,
    verticalKind: deriveVerticalKind(config.container.id),
    revenueType: billingEnabled ? 'external_cash' : 'none',
    billingModels,
    typedMeters: [
      {
        meterKey: 'billable_tokens',
        label: 'Billable Tokens',
        unit: 'billable_tokens',
      },
    ],
    pricingPolicySnapshot,
    sourceUpdatedAt: nowIso,
  }
}

export function buildBusinessSyncFinancialEntries(params: {
  topupsRows: readonly DbRow[]
  ledgerRows: readonly DbRow[]
  fifoBySubject: ReadonlyMap<
    string,
    { split: FifoBalanceSplit; deltasById: ReadonlyMap<string, FifoDeltaResult> }
  >
  ensureCustomerForSubject: (subj: string, seenAt?: string) => string
  effectiveFenPerCredit: number
  currency: string
  allowDevSimulatedPayment: boolean
}): Array<Record<string, unknown>> {
  const {
    topupsRows,
    ledgerRows,
    fifoBySubject,
    ensureCustomerForSubject,
    effectiveFenPerCredit,
    currency,
    allowDevSimulatedPayment,
  } = params

  const financialEntries: Array<Record<string, unknown>> = []

  for (const t of topupsRows) {
    const subj = String(t.subject)
    const cRef = ensureCustomerForSubject(subj, toIso(t.created_at))
    const amountFen = toNonNegInt(t.amount_fen)
    const amountCredits = toNonNegInt(t.amount_credits)
    financialEntries.push({
      entryId: `topup_order:${String(t.id)}`,
      entryKind: 'topup_cash',
      fundingSource: 'external_cash',
      livemode: true,
      isSimulated: false,
      paymentChannel: 'epay',
      amountFen,
      creditsDelta: amountCredits,
      paidCreditsDelta: amountCredits,
      grantCreditsDelta: 0,
      currency,
      customerRef: cRef,
      description: '在线充值',
      occurredAt: toIso(t.paid_at ?? t.created_at),
    })
  }

  for (const l of ledgerRows) {
    const id = String(l.id)
    const subj = String(l.subject)
    const cRef = ensureCustomerForSubject(subj, toIso(l.created_at))
    const lType = String(l.type)
    const amt = toNonNegInt(l.amount_credits)
    const amtFen = Math.round(amt * effectiveFenPerCredit)
    const key = String(l.idempotency_key ?? '')
    const meta = (l.metadata && typeof l.metadata === 'object'
      ? (l.metadata as Record<string, unknown>)
      : null) as Record<string, unknown> | null
    const fifoDelta = fifoBySubject.get(subj)?.deltasById.get(id) ?? {
      paidCreditsDelta: 0,
      grantCreditsDelta: 0,
    }
    const occurredAt = toIso(l.created_at)
    const externalOrderId = l.project_id ? String(l.project_id) : null
    const planCode =
      typeof meta?.planId === 'string' && meta.planId.trim() ? meta.planId.trim() : null
    const actorMemberRef =
      typeof meta?.actorSubject === 'string' && meta.actorSubject.trim()
        ? meta.actorSubject.trim()
        : null
    const description = String(l.reason || '').slice(0, 300)

    if (lType === 'topup') {
      // Skip epay topup ledger rows already represented by topup_orders above (prevent double-counting!)
      if (key.startsWith('epay:')) continue
      const simulated = isSimulatedLedgerKey(key, meta) || allowDevSimulatedPayment
      financialEntries.push({
        entryId: `ledger:${id}`,
        entryKind: simulated ? 'topup_simulated' : 'topup_cash',
        fundingSource: simulated ? 'simulated' : 'external_cash',
        livemode: !simulated,
        isSimulated: simulated,
        paymentChannel: simulated ? 'simulated' : 'unknown',
        amountFen: amtFen,
        creditsDelta: amt,
        paidCreditsDelta: simulated ? 0 : amt,
        grantCreditsDelta: simulated ? amt : 0,
        currency,
        customerRef: cRef,
        ...(actorMemberRef ? { actorMemberRef } : {}),
        ...(externalOrderId ? { externalOrderId } : {}),
        description,
        occurredAt,
      })
    } else if (lType === 'grant') {
      financialEntries.push({
        entryId: `ledger:${id}`,
        entryKind: 'grant_credit',
        fundingSource: 'grant',
        livemode: true,
        isSimulated: false,
        paymentChannel: 'grant',
        amountFen: amtFen,
        creditsDelta: amt,
        paidCreditsDelta: 0,
        grantCreditsDelta: amt,
        currency,
        customerRef: cRef,
        description,
        occurredAt,
      })
    } else if (lType === 'subscription') {
      financialEntries.push({
        entryId: `ledger:${id}`,
        entryKind: 'plan_purchase',
        fundingSource: 'wallet_debit',
        livemode: true,
        isSimulated: false,
        paymentChannel: 'wallet',
        amountFen: amtFen,
        creditsDelta: -amt,
        paidCreditsDelta: fifoDelta.paidCreditsDelta,
        grantCreditsDelta: fifoDelta.grantCreditsDelta,
        currency,
        customerRef: cRef,
        ...(actorMemberRef ? { actorMemberRef } : {}),
        ...(planCode ? { planCode } : {}),
        description,
        occurredAt,
      })
    } else if (lType === 'charge') {
      const isOverage = key.startsWith('usage:') || Boolean(meta?.overageUnits)
      financialEntries.push({
        entryId: `ledger:${id}`,
        entryKind: isOverage ? 'overage_charge' : 'usage_charge',
        fundingSource: 'wallet_debit',
        livemode: true,
        isSimulated: false,
        paymentChannel: 'wallet',
        amountFen: amtFen,
        creditsDelta: -amt,
        paidCreditsDelta: fifoDelta.paidCreditsDelta,
        grantCreditsDelta: fifoDelta.grantCreditsDelta,
        currency,
        customerRef: cRef,
        ...(actorMemberRef ? { actorMemberRef } : {}),
        ...(externalOrderId ? { externalOrderId } : {}),
        description,
        occurredAt,
      })
    } else if (lType === 'settle') {
      financialEntries.push({
        entryId: `ledger:${id}`,
        entryKind: 'outcome_settled',
        fundingSource: 'wallet_debit',
        livemode: true,
        isSimulated: false,
        paymentChannel: 'wallet',
        amountFen: amtFen,
        creditsDelta: 0,
        paidCreditsDelta: 0,
        grantCreditsDelta: 0,
        currency,
        customerRef: cRef,
        ...(externalOrderId ? { externalOrderId } : {}),
        description,
        occurredAt,
      })
    } else if (lType === 'hold') {
      financialEntries.push({
        entryId: `ledger:${id}`,
        entryKind: 'hold',
        fundingSource: 'wallet_debit',
        livemode: true,
        isSimulated: false,
        paymentChannel: 'wallet',
        amountFen: amtFen,
        creditsDelta: -amt,
        paidCreditsDelta: fifoDelta.paidCreditsDelta,
        grantCreditsDelta: fifoDelta.grantCreditsDelta,
        currency,
        customerRef: cRef,
        ...(externalOrderId ? { externalOrderId } : {}),
        description,
        occurredAt,
      })
    } else if (lType === 'release') {
      financialEntries.push({
        entryId: `ledger:${id}`,
        entryKind: 'release',
        fundingSource: 'wallet_debit',
        livemode: true,
        isSimulated: false,
        paymentChannel: 'wallet',
        amountFen: amtFen,
        creditsDelta: amt,
        paidCreditsDelta: fifoDelta.paidCreditsDelta,
        grantCreditsDelta: fifoDelta.grantCreditsDelta,
        currency,
        customerRef: cRef,
        ...(externalOrderId ? { externalOrderId } : {}),
        description,
        occurredAt,
      })
    }
  }

  return financialEntries
}
