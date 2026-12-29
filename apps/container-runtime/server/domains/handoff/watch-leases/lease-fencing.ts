import { HttpError } from '../../../errors.ts'
import type { StoreDomainContext } from '../../shared/types.ts'
import { getProjectLease } from './lease-lifecycle.ts'
import { assertValidLeaseEpoch } from './types-and-mappers.ts'

/**
 * Enforce `X-Lease-Epoch` fencing validation on bridge project mutations:
 * - If `providedLeaseEpoch` is present: validate finite non-negative integer and ALWAYS reject
 *   with `409 stale_lease_epoch` if `providedLeaseEpoch < project_watch_leases.lease_epoch`.
 * - If `providedLeaseEpoch` is absent:
 *   - When `AR_STRICT_LEASE_FENCING=true` AND project has an active non-expired lease (`lease_epoch > 0`),
 *     reject with `409 stale_lease_epoch`.
 *   - When `AR_STRICT_LEASE_FENCING=false` (default), allow for 100% single-PC / legacy compatibility.
 */
export async function assertLeaseEpochForMutation(
  ctx: StoreDomainContext,
  projectId: string,
  providedLeaseEpoch: number | undefined,
  options?: { strictOverride?: boolean },
): Promise<void> {
  const validProvidedEpoch =
    providedLeaseEpoch !== undefined
      ? assertValidLeaseEpoch(providedLeaseEpoch, projectId)
      : undefined
  const strict = options?.strictOverride ?? Boolean(ctx.strictLeaseFencing)
  if (validProvidedEpoch === undefined && !strict) {
    return
  }

  const lease = await getProjectLease(ctx.pool, projectId)
  if (!lease || lease.leaseEpoch <= 0) {
    return
  }

  const leaseActive =
    (lease.status === 'active' || lease.status === 'draining') &&
    Boolean(lease.leaseExpiresAt) &&
    Date.parse(lease.leaseExpiresAt!) > Date.now()

  if (validProvidedEpoch === undefined) {
    if (strict && leaseActive) {
      throw new HttpError(
        409,
        'stale_lease_epoch',
        `Missing X-Lease-Epoch header for active leased project ${projectId} (current epoch: ${lease.leaseEpoch})`,
        {
          currentLeaseEpoch: lease.leaseEpoch,
          providedLeaseEpoch: null,
          holderWorkerId: lease.holderWorkerId,
        },
      )
    }
    return
  }

  if (validProvidedEpoch < lease.leaseEpoch) {
    throw new HttpError(
      409,
      'stale_lease_epoch',
      `Stale lease epoch ${validProvidedEpoch} rejected for project ${projectId} (current epoch: ${lease.leaseEpoch})`,
      {
        currentLeaseEpoch: lease.leaseEpoch,
        providedLeaseEpoch: validProvidedEpoch,
        holderWorkerId: lease.holderWorkerId,
      },
    )
  }
}
