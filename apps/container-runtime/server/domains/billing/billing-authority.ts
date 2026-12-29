// Three-Mode BillingAuthority (`standalone` | `platform_shared` | `hybrid`) facade & factory:
// - `StandaloneBillingAuthority`: 100% local PG/PGlite ledger (ZERO network calls — default!).
// - `PlatformSharedBillingAuthority`: Store Non-NewAPI Metered Provider + 15s cache + SPEC §1.3 resilience + durable outbox.
// - `HybridBillingAuthority`: Local app pools & wallet burn FIRST, seamless overflow to Store universal plans & wallet via outbox.
import type { Pool } from 'pg'
import type { WaterfallDeductionResult } from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { parseBillingAuthorityMode } from './plan-catalog-repo.ts'
import { HybridBillingAuthority } from './authority/hybrid-authority.ts'
import { PlatformSharedBillingAuthority } from './authority/platform-shared-authority.ts'
import { StandaloneBillingAuthority } from './authority/standalone-authority.ts'
import type { BillingAuthority, StandaloneBillingAuthorityOptions } from './authority/types.ts'

export {
  advanceLocalResetIfDue,
  buildObjectiveMetersFromUsage,
  computeCachedWorkerBufferPoints,
  computeInitialNextResetAt,
  mapSubscriptionRowToQuotaPool,
  normalizeStoreQuotaPool,
  type PrepareRemoteUsageDebitInput,
  type PrepareRemoteUsageDebitResult,
} from './billing-authority-helpers.ts'
export {
  DEFAULT_HYDRATE_SNAPSHOTS_CONCURRENCY,
  runWithBoundedConcurrency,
  type BillingAuthority,
  type BillingAuthorityContext,
  type BillingResilienceDecision,
  type EvaluateUsageDeductionInput,
  type RemoteSnapshotWithFreshness,
  type StandaloneBillingAuthorityOptions,
} from './authority/types.ts'
export { StandaloneBillingAuthority, PlatformSharedBillingAuthority, HybridBillingAuthority }

export function createBillingAuthority(options: StandaloneBillingAuthorityOptions): BillingAuthority {
  const mode = options.mode ?? parseBillingAuthorityMode(options.env)
  if (mode === 'platform_shared') return new PlatformSharedBillingAuthority({ ...options, mode })
  if (mode === 'hybrid') return new HybridBillingAuthority({ ...options, mode })
  return new StandaloneBillingAuthority({ ...options, mode: 'standalone' })
}

export async function runStandaloneUsageDeduction(
  pool: Pool,
  authority: BillingAuthority,
  input: Parameters<BillingAuthority['applyUsageDeductionTx']>[1],
): Promise<WaterfallDeductionResult> {
  return withTransaction(pool, (client) => authority.applyUsageDeductionTx(client, input))
}
