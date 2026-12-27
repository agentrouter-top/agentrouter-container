// Dual PG 15+ & PGlite Additive Schema for `AgentPulse` v1.0.
// Single lean `agent_pulses` table covering all 3 sources (`platform`, `preset_pack`, `agent_self`)
// and 2 trigger modalities (`time_schedule`, `event_cue`), plus O(log N) partial cooldown index on
// existing `platform_signals` and additive `pulse_override_json` column on `tenant_operator_overrides`.
import type { Pool } from 'pg'

export const AGENT_PULSE_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS agent_pulses (
    id TEXT PRIMARY KEY,
    owner_subject TEXT NOT NULL,
    project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
    target_role TEXT NOT NULL DEFAULT 'frontdesk',
    source TEXT NOT NULL
      CHECK (source IN ('platform', 'preset_pack', 'agent_self')),
    trigger_kind TEXT NOT NULL DEFAULT 'time_schedule'
      CHECK (trigger_kind IN ('time_schedule', 'event_cue')),
    cue_kind TEXT NOT NULL,
    pack_id TEXT,
    rule_id TEXT,
    schedule_kind TEXT NOT NULL DEFAULT 'once'
      CHECK (schedule_kind IN ('once', 'daily', 'weekly', 'cron_5field', 'calendar_date', 'event_driven')),
    cron_expr TEXT,
    timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
    next_fire_at TIMESTAMPTZ,
    original_fire_at TIMESTAMPTZ,
    wakeup_policy TEXT NOT NULL DEFAULT 'when_idle'
      CHECK (wakeup_policy IN ('when_idle', 'passive_index')),
    override_quiet_hours BOOLEAN NOT NULL DEFAULT FALSE,
    note TEXT NOT NULL DEFAULT '',
    facts_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    status TEXT NOT NULL DEFAULT 'active'
      CHECK (status IN ('active', 'deferred_quiet', 'deferred_quota', 'fired', 'cancelled', 'paused')),
    idempotency_key TEXT,
    fire_count INTEGER NOT NULL DEFAULT 0 CHECK (fire_count >= 0),
    max_fires INTEGER CHECK (max_fires IS NULL OR max_fires >= 1),
    last_fired_at TIMESTAMPTZ,
    last_signal_id TEXT,
    last_effective_wakeup TEXT
      CHECK (last_effective_wakeup IS NULL OR last_effective_wakeup IN ('when_idle', 'passive_index')),
    last_defer_reason TEXT,
    locked_by TEXT,
    locked_at TIMESTAMPTZ,
    created_by TEXT NOT NULL DEFAULT 'system',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    cancelled_at TIMESTAMPTZ
  )`,

  `CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_pulses_project_idem
     ON agent_pulses (project_id, idempotency_key)
     WHERE project_id IS NOT NULL AND idempotency_key IS NOT NULL`,

  `CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_pulses_subject_idem
     ON agent_pulses (owner_subject, idempotency_key)
     WHERE project_id IS NULL AND idempotency_key IS NOT NULL`,

  `CREATE INDEX IF NOT EXISTS idx_agent_pulses_due_queue
     ON agent_pulses (next_fire_at ASC, id ASC)
     WHERE status IN ('active', 'deferred_quiet', 'deferred_quota') AND next_fire_at IS NOT NULL`,

  `CREATE INDEX IF NOT EXISTS idx_agent_pulses_project_status_next
     ON agent_pulses (project_id, status, next_fire_at ASC)
     WHERE project_id IS NOT NULL`,

  `CREATE INDEX IF NOT EXISTS idx_agent_pulses_owner_source_status
     ON agent_pulses (owner_subject, source, status, updated_at DESC)`,

  `CREATE INDEX IF NOT EXISTS idx_platform_signals_pulse_proactive_24h
     ON platform_signals (subject, created_at DESC)
     WHERE topic = 'agent.pulse.fired' AND wakeup_policy = 'when_idle'`,

  `ALTER TABLE tenant_operator_overrides
     ADD COLUMN IF NOT EXISTS pulse_override_json JSONB`,
]

const ensuredPools = new WeakMap<Pool, Promise<void>>()

export function ensureAgentPulseSchema(pool: Pool): Promise<void> {
  let promise = ensuredPools.get(pool)
  if (!promise) {
    promise = (async () => {
      for (const sql of AGENT_PULSE_SCHEMA_STATEMENTS) {
        await pool.query(sql)
      }
    })().catch((err) => {
      ensuredPools.delete(pool)
      throw err
    })
    ensuredPools.set(pool, promise)
  }
  return promise
}
