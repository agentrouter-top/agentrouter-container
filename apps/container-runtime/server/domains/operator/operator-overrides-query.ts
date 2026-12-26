// Lightweight, cycle-free helpers for reading `tenant_operator_overrides.auto_release`
// from `mappers.ts` and `projects-repo.ts` without introducing circular domain imports.
import type { Pool, PoolClient } from 'pg'
import type { DeliveryReleaseMode } from '@agentrouter-top/container-protocol'
import { resolveEffectiveReleaseMode } from '../../config.ts'

export async function loadSubjectAutoReleaseOverride(
  queryable: Pool | PoolClient,
  subject: string,
): Promise<boolean | null> {
  try {
    const res = await queryable.query(
      `SELECT auto_release FROM tenant_operator_overrides WHERE subject = $1 LIMIT 1`,
      [subject],
    )
    const raw = res.rows[0]?.auto_release
    return raw !== null && raw !== undefined ? Boolean(raw) : null
  } catch {
    return null
  }
}

export async function mergeAutoReleaseSubjectsFromOverrides(
  queryable: Pool | PoolClient,
  subjects: readonly string[],
  baseAutoReleaseSubjects?: ReadonlySet<string>,
): Promise<ReadonlySet<string> | undefined> {
  if (subjects.length === 0) return baseAutoReleaseSubjects
  try {
    const res = await queryable.query(
      `SELECT subject, auto_release
       FROM tenant_operator_overrides
       WHERE subject = ANY($1::text[]) AND auto_release IS NOT NULL`,
      [[...new Set(subjects)]],
    )
    if (res.rows.length === 0) return baseAutoReleaseSubjects
    const next = new Set<string>(baseAutoReleaseSubjects ?? [])
    for (const row of res.rows) {
      const subj = String(row.subject)
      if (row.auto_release === true) next.add(subj)
      else if (row.auto_release === false) next.delete(subj)
    }
    return next
  } catch {
    return baseAutoReleaseSubjects
  }
}

export function resolveSubjectEffectiveReleaseModeWithOverride(params: {
  dbAutoRelease: boolean | null
  globalDeliveryReleaseMode: DeliveryReleaseMode
  autoReleaseSubjects: ReadonlySet<string>
  subject: string
}): DeliveryReleaseMode {
  if (params.dbAutoRelease === true) return 'auto'
  if (params.dbAutoRelease === false) return 'manual_release'
  return resolveEffectiveReleaseMode(
    {
      deliveryReleaseMode: params.globalDeliveryReleaseMode,
      autoReleaseSubjects: params.autoReleaseSubjects,
    },
    params.subject,
  )
}
