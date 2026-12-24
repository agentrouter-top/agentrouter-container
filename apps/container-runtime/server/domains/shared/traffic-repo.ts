import type { Pool } from 'pg'
import type {
  ProjectTrafficDailyItem,
  TrafficSummaryResponse,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { toIso } from './mappers.ts'

export class TrafficDomain {
  private readonly pool: Pool
  private readonly pendingTrafficWrites = new Set<Promise<void>>()
  private readonly pendingDeferredTrafficFlushes = new Set<() => void>()

  constructor(pool: Pool) {
    this.pool = pool
  }

  recordProjectTraffic(
    projectId: string,
    delta: {
      bridgeEventsBytesIn?: number
      bridgeEventsBytesOut?: number
      fileBytesIn?: number
      fileBytesOut?: number
    },
  ): void {
    const writePromise = this.recordProjectTrafficAsync(projectId, delta).finally(() => {
      this.pendingTrafficWrites.delete(writePromise)
    })
    this.pendingTrafficWrites.add(writePromise)
  }

  async recordProjectTrafficAsync(
    projectId: string,
    delta: {
      bridgeEventsBytesIn?: number
      bridgeEventsBytesOut?: number
      fileBytesIn?: number
      fileBytesOut?: number
    },
  ): Promise<void> {
    const bridgeEventsBytesIn = Math.max(0, Math.trunc(delta.bridgeEventsBytesIn ?? 0))
    const bridgeEventsBytesOut = Math.max(0, Math.trunc(delta.bridgeEventsBytesOut ?? 0))
    const fileBytesIn = Math.max(0, Math.trunc(delta.fileBytesIn ?? 0))
    const fileBytesOut = Math.max(0, Math.trunc(delta.fileBytesOut ?? 0))
    const trafficBytesIn = bridgeEventsBytesIn + fileBytesIn
    const trafficBytesOut = bridgeEventsBytesOut + fileBytesOut
    if (trafficBytesIn === 0 && trafficBytesOut === 0) return

    try {
      await this.persistProjectTrafficDelta(projectId, {
        bridgeEventsBytesIn,
        bridgeEventsBytesOut,
        fileBytesIn,
        fileBytesOut,
        trafficBytesIn,
        trafficBytesOut,
      })
    } catch {
      // Fail-open: traffic metering must never disrupt requests or shutdown
    }
  }

  private async persistProjectTrafficDelta(
    projectId: string,
    delta: {
      bridgeEventsBytesIn: number
      bridgeEventsBytesOut: number
      fileBytesIn: number
      fileBytesOut: number
      trafficBytesIn: number
      trafficBytesOut: number
    },
  ): Promise<void> {
    const dayUtc = new Date().toISOString().slice(0, 10)
    await withTransaction(this.pool, async (client) => {
      // Canonical lock order: ALWAYS lock/update `projects` BEFORE `project_traffic_daily`,
      // and NEVER mutate `projects.updated_at` on traffic ticks.
      const projRes = await client.query(
        `UPDATE projects
         SET traffic_bytes_in = traffic_bytes_in + $2,
             traffic_bytes_out = traffic_bytes_out + $3
         WHERE id = $1
         RETURNING subject, billing_account_id`,
        [projectId, delta.trafficBytesIn, delta.trafficBytesOut],
      )
      const projRow = projRes.rows[0]
      if (!projRow) return

      await client.query(
        `INSERT INTO project_traffic_daily (
           project_id, day_utc, subject, billing_account_id,
           bridge_events_bytes_in, bridge_events_bytes_out,
           file_bytes_in, file_bytes_out,
           traffic_bytes_in, traffic_bytes_out,
           subagent_runs_count, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 0, NOW())
         ON CONFLICT (project_id, day_utc) DO UPDATE SET
           subject = EXCLUDED.subject,
           billing_account_id = COALESCE(EXCLUDED.billing_account_id, project_traffic_daily.billing_account_id),
           bridge_events_bytes_in = project_traffic_daily.bridge_events_bytes_in + EXCLUDED.bridge_events_bytes_in,
           bridge_events_bytes_out = project_traffic_daily.bridge_events_bytes_out + EXCLUDED.bridge_events_bytes_out,
           file_bytes_in = project_traffic_daily.file_bytes_in + EXCLUDED.file_bytes_in,
           file_bytes_out = project_traffic_daily.file_bytes_out + EXCLUDED.file_bytes_out,
           traffic_bytes_in = project_traffic_daily.traffic_bytes_in + EXCLUDED.traffic_bytes_in,
           traffic_bytes_out = project_traffic_daily.traffic_bytes_out + EXCLUDED.traffic_bytes_out,
           updated_at = NOW()`,
        [
          projectId,
          dayUtc,
          String(projRow.subject),
          projRow.billing_account_id ? String(projRow.billing_account_id) : null,
          delta.bridgeEventsBytesIn,
          delta.bridgeEventsBytesOut,
          delta.fileBytesIn,
          delta.fileBytesOut,
          delta.trafficBytesIn,
          delta.trafficBytesOut,
        ],
      )
    })
  }

  registerDeferredTrafficFlush(fn: () => void): () => void {
    this.pendingDeferredTrafficFlushes.add(fn)
    return () => {
      this.pendingDeferredTrafficFlushes.delete(fn)
    }
  }

  async flushTrafficWrites(): Promise<void> {
    for (const flushFn of [...this.pendingDeferredTrafficFlushes]) {
      try {
        flushFn()
      } catch {
        // fail-open
      }
    }
    while (this.pendingTrafficWrites.size > 0) {
      await Promise.allSettled([...this.pendingTrafficWrites])
    }
  }

  async getProjectTrafficSummary(
    options: { projectId?: string; days?: number } = {},
  ): Promise<TrafficSummaryResponse> {
    await this.flushTrafficWrites()
    const days = Math.max(1, Math.min(365, Math.trunc(options.days ?? 30)))
    const projectId = options.projectId?.trim() || null
    const cutoffDayUtc = new Date(Date.now() - (days - 1) * 86_400_000).toISOString().slice(0, 10)

    const { rows } = projectId
      ? await this.pool.query(
          `SELECT project_id, day_utc, subject, billing_account_id,
                  bridge_events_bytes_in, bridge_events_bytes_out,
                  file_bytes_in, file_bytes_out,
                  traffic_bytes_in, traffic_bytes_out,
                  subagent_runs_count, updated_at
           FROM project_traffic_daily
           WHERE day_utc >= $1 AND project_id = $2
           ORDER BY day_utc DESC, project_id ASC`,
          [cutoffDayUtc, projectId],
        )
      : await this.pool.query(
          `SELECT project_id, day_utc, subject, billing_account_id,
                  bridge_events_bytes_in, bridge_events_bytes_out,
                  file_bytes_in, file_bytes_out,
                  traffic_bytes_in, traffic_bytes_out,
                  subagent_runs_count, updated_at
           FROM project_traffic_daily
           WHERE day_utc >= $1
           ORDER BY day_utc DESC, project_id ASC`,
          [cutoffDayUtc],
        )

    const totals = {
      trafficBytesIn: 0,
      trafficBytesOut: 0,
      bridgeEventsBytesIn: 0,
      bridgeEventsBytesOut: 0,
      fileBytesIn: 0,
      fileBytesOut: 0,
      subagentRunsCount: 0,
    }

    const items: ProjectTrafficDailyItem[] = rows.map((row) => {
      const item: ProjectTrafficDailyItem = {
        projectId: String(row.project_id),
        dayUtc: String(row.day_utc),
        subject: String(row.subject),
        ...(row.billing_account_id ? { billingAccountId: String(row.billing_account_id) } : {}),
        bridgeEventsBytesIn: Number(row.bridge_events_bytes_in ?? 0),
        bridgeEventsBytesOut: Number(row.bridge_events_bytes_out ?? 0),
        fileBytesIn: Number(row.file_bytes_in ?? 0),
        fileBytesOut: Number(row.file_bytes_out ?? 0),
        trafficBytesIn: Number(row.traffic_bytes_in ?? 0),
        trafficBytesOut: Number(row.traffic_bytes_out ?? 0),
        subagentRunsCount: Number(row.subagent_runs_count ?? 0),
        updatedAt: toIso(row.updated_at),
      }
      totals.trafficBytesIn += item.trafficBytesIn
      totals.trafficBytesOut += item.trafficBytesOut
      totals.bridgeEventsBytesIn += item.bridgeEventsBytesIn
      totals.bridgeEventsBytesOut += item.bridgeEventsBytesOut
      totals.fileBytesIn += item.fileBytesIn
      totals.fileBytesOut += item.fileBytesOut
      totals.subagentRunsCount += item.subagentRunsCount
      return item
    })

    return {
      days,
      projectId,
      totals,
      items,
    }
  }
}
