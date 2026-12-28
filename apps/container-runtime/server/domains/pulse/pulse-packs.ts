// Declarative Preset Packs & Event Cue Rule Engine for `AgentPulse` v1.0.
// Deterministic 3-layer merge (zero vertical code forks, zero canned chat prose):
//   1. Built-in `platform-core-v1` (public holidays + 6 canonical situational cue rules)
//   2. Recipe `ContainerDefinition.metadata.agentPulse.presetPacks`
//   3. Hot-tunable `AGENT_PULSE_PRESET_PACKS_JSON` / `AGENT_PULSE_CALENDAR_FEED_JSON` overlays
import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import {
  ContainerAgentPulseMetadataSchema,
  isForbiddenAgentPulseFactKey,
  type AgentPulseCalendarEntry,
  type AgentPulseCueRule,
  type AgentPulseFacts,
  type AgentPulsePresetPack,
  type AgentPulseScheduledRule,
  type ContainerDefinition,
} from '@agentrouter-top/container-protocol'
import type { AgentPulseConfig } from './pulse-config.ts'
import { getZonedParts, zonedLocalToUtc } from './pulse-cron.ts'
import { scrubPulseFacts, scrubPulseNote } from './pulse-repo.ts'

export const BUILTIN_CN_CALENDAR_FEED: readonly AgentPulseCalendarEntry[] = [
  { date: '01-01', cueKind: 'world.calendar.cue', note: 'Calendar date: New Year Day (元旦)', timeOfDay: '08:45', timezone: 'Asia/Shanghai', facts: { holidaySlug: 'new_year', calendarRegion: 'CN' } },
  { date: '2026-02-17', cueKind: 'world.calendar.cue', note: 'Calendar date: Spring Festival (春节)', timeOfDay: '08:45', timezone: 'Asia/Shanghai', facts: { holidaySlug: 'spring_festival', calendarRegion: 'CN' } },
  { date: '2026-04-05', cueKind: 'world.calendar.cue', note: 'Calendar date: Qingming Festival (清明节)', timeOfDay: '08:45', timezone: 'Asia/Shanghai', facts: { holidaySlug: 'qingming', calendarRegion: 'CN' } },
  { date: '05-01', cueKind: 'world.calendar.cue', note: 'Calendar date: Labor Day (劳动节)', timeOfDay: '08:45', timezone: 'Asia/Shanghai', facts: { holidaySlug: 'labor_day', calendarRegion: 'CN' } },
  { date: '2026-06-19', cueKind: 'world.calendar.cue', note: 'Calendar date: Dragon Boat Festival (端午节)', timeOfDay: '08:45', timezone: 'Asia/Shanghai', facts: { holidaySlug: 'dragon_boat', calendarRegion: 'CN' } },
  { date: '2026-09-25', cueKind: 'world.calendar.cue', note: 'Calendar date: Mid-Autumn Festival (中秋节)', timeOfDay: '08:45', timezone: 'Asia/Shanghai', facts: { holidaySlug: 'mid_autumn', calendarRegion: 'CN' } },
  { date: '10-01', cueKind: 'world.calendar.cue', note: 'Calendar date: National Day (国庆节)', timeOfDay: '08:45', timezone: 'Asia/Shanghai', facts: { holidaySlug: 'national_day', calendarRegion: 'CN' } },
  { date: '2027-02-06', cueKind: 'world.calendar.cue', note: 'Calendar date: Spring Festival (春节)', timeOfDay: '08:45', timezone: 'Asia/Shanghai', facts: { holidaySlug: 'spring_festival', calendarRegion: 'CN' } },
  { date: '2027-04-05', cueKind: 'world.calendar.cue', note: 'Calendar date: Qingming Festival (清明节)', timeOfDay: '08:45', timezone: 'Asia/Shanghai', facts: { holidaySlug: 'qingming', calendarRegion: 'CN' } },
  { date: '2027-06-09', cueKind: 'world.calendar.cue', note: 'Calendar date: Dragon Boat Festival (端午节)', timeOfDay: '08:45', timezone: 'Asia/Shanghai', facts: { holidaySlug: 'dragon_boat', calendarRegion: 'CN' } },
  { date: '2027-09-15', cueKind: 'world.calendar.cue', note: 'Calendar date: Mid-Autumn Festival (中秋节)', timeOfDay: '08:45', timezone: 'Asia/Shanghai', facts: { holidaySlug: 'mid_autumn', calendarRegion: 'CN' } },
]

export const PLATFORM_CORE_PACK_V1: AgentPulsePresetPack = {
  packId: 'platform-core-v1',
  version: '1.0.0',
  enabled: true,
  description: 'Platform core calendar and lifecycle situational cues',
  cueRules: [
    {
      ruleId: 'quota_reserve_entered',
      enabled: true,
      matchTopic: 'quota.reserve_entered',
      cueKind: 'quota.reserve_entered',
      note: 'Account entered frontdesk reserve protection (worker pool gated; frontdesk continuity active).',
      wakeupPolicy: 'passive_index',
      respectQuietHours: true,
      delayMinutes: 0,
      onQuotaGate: 'downgrade_passive',
      factAllowlist: ['totalBalanceCredits', 'protectedFloorCredits', 'workerSpendableCredits', 'planLabel'],
      targetSelector: 'event_project',
      skipIfProjectTerminal: true,
    },
    {
      ruleId: 'quota_window_5h_hit',
      enabled: true,
      matchTopic: 'quota.window_5h_hit',
      cueKind: 'quota.window_5h_hit',
      note: '5-hour rolling quota window limit reached.',
      wakeupPolicy: 'passive_index',
      respectQuietHours: true,
      delayMinutes: 0,
      onQuotaGate: 'downgrade_passive',
      factAllowlist: ['windowHours', 'nextResetAt', 'softSpillActive', 'remainingPoints'],
      targetSelector: 'event_project',
      skipIfProjectTerminal: true,
    },
    {
      ruleId: 'quota_pace_5h_advisory',
      enabled: true,
      matchTopic: 'quota.pace_5h_advisory',
      cueKind: 'quota.pace_5h_advisory',
      note: 'Soft 5h pace advisory (non-blocking): ~{{burnPercentOfWeeklyPool}}% of weekly pool used in the last {{windowHours}}h ({{rolling5hPointsBurned}}/{{weeklyPoolTotalPoints}} pts; {{weeklyPoolRemainingPoints}} pts remaining). Consider pacing heavy multi-agent bursts smoothly.',
      wakeupPolicy: 'passive_index',
      respectQuietHours: true,
      delayMinutes: 0,
      onQuotaGate: 'downgrade_passive',
      factAllowlist: [
        'windowHours',
        'rolling5hPointsBurned',
        'weeklyPoolTotalPoints',
        'weeklyPoolRemainingPoints',
        'burnPercentOfWeeklyPool',
        'warnThresholdPercent',
        'nextWeeklyResetAt',
        'hardBlocked',
      ],
      targetSelector: 'event_project',
      skipIfProjectTerminal: true,
    },
    {
      ruleId: 'quota_weekly_reset',
      enabled: true,
      matchTopic: 'quota.weekly_reset',
      cueKind: 'quota.weekly_reset',
      note: 'Weekly rolling subscription pool has refreshed.',
      wakeupPolicy: 'when_idle',
      respectQuietHours: true,
      delayMinutes: 0,
      onQuotaGate: 'downgrade_passive',
      factAllowlist: ['planLabel', 'refreshedPoints', 'nextResetAt'],
      targetSelector: 'most_recent_active_project',
      skipIfProjectTerminal: true,
    },
    {
      ruleId: 'wechat_first_bind',
      enabled: true,
      matchTopic: 'channel.wechat.bound',
      when: { firstTimeBind: true },
      cueKind: 'channel.wechat.bound',
      note: 'WeChat channel bound for the first time via QR scan.',
      wakeupPolicy: 'when_idle',
      respectQuietHours: false,
      delayMinutes: 0,
      onQuotaGate: 'downgrade_passive',
      factAllowlist: [
        'endpointId',
        'channelKind',
        'firstTimeBind',
        'isRebind',
        'senderUri',
        'conversationId',
        'canReplyInWechat',
      ],
      targetSelector: 'most_recent_active_project',
      skipIfProjectTerminal: true,
    },
    {
      ruleId: 'wechat_rebind',
      enabled: true,
      matchTopic: 'channel.wechat.bound',
      when: { isRebind: true },
      cueKind: 'channel.wechat.bound',
      note: 'Existing WeChat channel re-authorized via QR scan.',
      wakeupPolicy: 'passive_index',
      respectQuietHours: true,
      delayMinutes: 0,
      onQuotaGate: 'downgrade_passive',
      factAllowlist: ['endpointId', 'channelKind', 'firstTimeBind', 'isRebind', 'canReplyInWechat'],
      targetSelector: 'most_recent_active_project',
      skipIfProjectTerminal: true,
    },
    {
      ruleId: 'milestone_delivered',
      enabled: true,
      matchTopic: 'project.milestone.delivered',
      cueKind: 'project.milestone.delivered',
      note: 'Project deliverable {{version}} published (revision {{revisionNumber}}, {{fileCount}} files).',
      wakeupPolicy: 'passive_index',
      respectQuietHours: true,
      delayMinutes: 0,
      onQuotaGate: 'downgrade_passive',
      factAllowlist: ['version', 'revisionNumber', 'fileCount'],
      targetSelector: 'event_project',
      skipIfProjectTerminal: true,
    },
  ],
  scheduledRules: [
    {
      ruleId: 'world_calendar_cue',
      enabled: true,
      kind: 'calendar_holidays',
      cueKind: 'world.calendar.cue',
      note: 'Public calendar date cue.',
      timeOfDay: '08:45',
      timezone: 'Asia/Shanghai',
      wakeupPolicy: 'when_idle',
      respectQuietHours: true,
      onQuotaGate: 'downgrade_passive',
      targetSelector: 'most_recent_active_project',
    },
  ],
}

const TOPIC_ALIASES: Record<string, string> = {
  'billing.weekly_reset': 'quota.weekly_reset',
}

export function normalizePulseCueTopic(topic: string): string {
  const clean = String(topic ?? '').trim()
  return TOPIC_ALIASES[clean] ?? clean
}

function mergeByRuleId<T extends { ruleId: string }>(base: readonly T[], overlay: readonly T[]): T[] {
  const map = new Map<string, T>()
  for (const item of base) map.set(item.ruleId, item)
  for (const item of overlay) map.set(item.ruleId, item)
  return [...map.values()]
}

function mergePackLayer(
  acc: Map<string, AgentPulsePresetPack>,
  incoming: readonly AgentPulsePresetPack[],
): void {
  for (const pack of incoming) {
    const prev = acc.get(pack.packId)
    if (!prev) {
      acc.set(pack.packId, {
        ...pack,
        cueRules: [...pack.cueRules],
        scheduledRules: [...pack.scheduledRules],
      })
      continue
    }
    acc.set(pack.packId, {
      ...prev,
      ...pack,
      cueRules: mergeByRuleId(prev.cueRules, pack.cueRules),
      scheduledRules: mergeByRuleId(prev.scheduledRules, pack.scheduledRules),
    })
  }
}

export function resolveActivePulsePacks(
  container: Pick<ContainerDefinition, 'metadata'> | null | undefined,
  config: Pick<AgentPulseConfig, 'presetPacksOverlay'>,
): AgentPulsePresetPack[] {
  const packMap = new Map<string, AgentPulsePresetPack>()
  mergePackLayer(packMap, [PLATFORM_CORE_PACK_V1])

  const rawMeta = container?.metadata?.agentPulse
  if (rawMeta !== undefined) {
    const parsed = ContainerAgentPulseMetadataSchema.safeParse(rawMeta)
    if (parsed.success) {
      if (parsed.data.enabled === false) {
        return []
      }
      mergePackLayer(packMap, parsed.data.presetPacks)
    }
  }

  if (config.presetPacksOverlay.length > 0) {
    mergePackLayer(packMap, config.presetPacksOverlay)
  }

  return [...packMap.values()]
    .filter((p) => p.enabled)
    .map((p) => ({
      ...p,
      cueRules: p.cueRules.filter((r) => r.enabled),
      scheduledRules: p.scheduledRules.filter((r) => r.enabled),
    }))
}

export function resolveActiveCalendarFeed(
  config: Pick<AgentPulseConfig, 'calendarFeedOverride'>,
): readonly AgentPulseCalendarEntry[] {
  return config.calendarFeedOverride ?? BUILTIN_CN_CALENDAR_FEED
}

export interface MatchedCueRule {
  packId: string
  source: 'platform' | 'preset_pack'
  rule: AgentPulseCueRule
}

export function matchCueRules(
  packs: readonly AgentPulsePresetPack[],
  rawTopic: string,
  facts: Record<string, unknown>,
): MatchedCueRule[] {
  const topic = normalizePulseCueTopic(rawTopic)
  const matches: MatchedCueRule[] = []
  for (const pack of packs) {
    if (!pack.enabled) continue
    const source: 'platform' | 'preset_pack' =
      pack.packId === PLATFORM_CORE_PACK_V1.packId ? 'platform' : 'preset_pack'
    for (const rule of pack.cueRules) {
      if (!rule.enabled) continue
      if (normalizePulseCueTopic(rule.matchTopic) !== topic) continue
      if (rule.when) {
        let allMatch = true
        for (const [k, expected] of Object.entries(rule.when)) {
          if (facts[k] !== expected) {
            allMatch = false
            break
          }
        }
        if (!allMatch) continue
      }
      matches.push({ packId: pack.packId, source, rule })
    }
  }
  return matches
}

export function filterFactsByAllowlist(
  rawFacts: Record<string, unknown> | null | undefined,
  allowlist?: readonly string[],
): AgentPulseFacts {
  if (!rawFacts || typeof rawFacts !== 'object' || Array.isArray(rawFacts)) return {}
  const allowSet = allowlist && allowlist.length > 0 ? new Set(allowlist) : null
  const out: AgentPulseFacts = {}
  for (const [k, v] of Object.entries(rawFacts)) {
    if (!k || k.length > 64) continue
    if (isForbiddenAgentPulseFactKey(k)) continue
    if (allowSet && !allowSet.has(k)) continue
    if (v === null || typeof v === 'boolean') {
      out[k] = v
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      out[k] = v
    } else if (typeof v === 'string') {
      out[k] = v.slice(0, 500)
    }
  }
  return out
}

export function renderFactualTemplate(
  template: string,
  facts: Record<string, unknown>,
): string {
  return template.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (_m, key: string) => {
    const val = facts[key]
    if (val === undefined || val === null) return ''
    return String(val).slice(0, 120)
  })
}

export function getEnabledScheduledRules(
  packs: readonly AgentPulsePresetPack[],
): Array<{ packId: string; source: 'platform' | 'preset_pack'; rule: AgentPulseScheduledRule }> {
  const out: Array<{ packId: string; source: 'platform' | 'preset_pack'; rule: AgentPulseScheduledRule }> = []
  for (const pack of packs) {
    if (!pack.enabled) continue
    const source: 'platform' | 'preset_pack' =
      pack.packId === PLATFORM_CORE_PACK_V1.packId ? 'platform' : 'preset_pack'
    for (const rule of pack.scheduledRules) {
      if (rule.enabled) out.push({ packId: pack.packId, source, rule })
    }
  }
  return out
}

export async function enqueueScheduledPackPulses(params: {
  pool: Pool
  activePacks: readonly AgentPulsePresetPack[]
  calendarFeed: readonly AgentPulseCalendarEntry[]
  pulseConfig: Pick<AgentPulseConfig, 'defaultTimezone'>
  resolveMostRecentActiveProjectId: (ownerSubject: string) => Promise<string | null>
  now: Date
}): Promise<number> {
  const { pool, activePacks, calendarFeed, pulseConfig, resolveMostRecentActiveProjectId, now } = params
  const rules = getEnabledScheduledRules(activePacks)
  let enqueued = 0

  for (const { packId, source, rule } of rules) {
    if (rule.kind === 'calendar_holidays') {
      const tz = rule.timezone ?? pulseConfig.defaultTimezone
      const local = getZonedParts(now, tz)
      const yyyyMmDd = `${local.year}-${String(local.month).padStart(2, '0')}-${String(local.day).padStart(2, '0')}`
      const mmDd = `${String(local.month).padStart(2, '0')}-${String(local.day).padStart(2, '0')}`
      const matchingEntries = calendarFeed.filter((e) => e.date === yyyyMmDd || e.date === mmDd)
      if (matchingEntries.length === 0) continue

      const subjRes = await pool.query(
        `SELECT DISTINCT subject FROM projects
         WHERE purged_at IS NULL AND archived_at IS NULL
           AND status NOT IN ('archived', 'completed', 'cancelled', 'accepted')
         LIMIT 200`,
      )
      for (const entry of matchingEntries) {
        const [hStr, mStr] = (entry.timeOfDay ?? rule.timeOfDay ?? '08:45').split(':')
        const entryTz = entry.timezone ?? tz
        const fireAt = zonedLocalToUtc(local.year, local.month, local.day, Number(hStr), Number(mStr), 0, entryTz)
        if (Math.abs(now.getTime() - fireAt.getTime()) > 12 * 3_600_000) continue
        for (const row of subjRes.rows) {
          const ownerSubject = String(row.subject)
          const targetProjectId = await resolveMostRecentActiveProjectId(ownerSubject)
          if (!targetProjectId) continue
          const idem = `cal:${packId}:${rule.ruleId}:${yyyyMmDd}:${ownerSubject}`
          const already = await pool.query(
            `SELECT 1 FROM agent_pulses WHERE owner_subject = $1 AND idempotency_key = $2 LIMIT 1`,
            [ownerSubject, idem],
          )
          if (already.rows.length > 0) continue
          const ins = await pool.query(
            `INSERT INTO agent_pulses (
               id, owner_subject, project_id, target_role, source, trigger_kind, cue_kind,
               pack_id, rule_id, schedule_kind, timezone, next_fire_at, wakeup_policy,
               override_quiet_hours, note, facts_json, status, idempotency_key, max_fires, created_by
             ) VALUES (
               $1, $2, $3, 'frontdesk', $4, 'time_schedule', $5,
               $6, $7, 'calendar_date', $8, $9::timestamptz, $10,
               $11, $12, $13::jsonb, 'active', $14, 1, 'preset_pack'
             ) ON CONFLICT DO NOTHING RETURNING id`,
            [
              `pls_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
              ownerSubject,
              targetProjectId,
              source,
              entry.cueKind || rule.cueKind,
              packId,
              rule.ruleId,
              entryTz,
              fireAt.toISOString(),
              rule.wakeupPolicy,
              !rule.respectQuietHours,
              scrubPulseNote(entry.note || rule.note),
              JSON.stringify(scrubPulseFacts({ date: yyyyMmDd, ...(entry.facts ?? {}) })),
              idem,
            ],
          )
          if (ins.rows.length > 0) enqueued += 1
        }
      }
    } else if (rule.kind === 'intake_deadline') {
      const fields = rule.intakeDateFields ?? ['bid_deadline', 'deadline', 'submissionDeadline']
      const leadHours = rule.leadHours ?? [48, 24]
      const projRes = await pool.query(
        `SELECT id, subject, intake_data FROM projects
         WHERE purged_at IS NULL AND archived_at IS NULL
           AND status NOT IN ('archived', 'completed', 'cancelled', 'accepted')
           AND intake_data IS NOT NULL
         LIMIT 200`,
      )
      for (const pRow of projRes.rows) {
        const intake =
          pRow.intake_data && typeof pRow.intake_data === 'object'
            ? (pRow.intake_data as Record<string, unknown>)
            : null
        if (!intake) continue
        const rawDeadline = fields.map((f) => intake[f]).find((v) => typeof v === 'string' && v.trim())
        if (typeof rawDeadline !== 'string') continue
        const dlMs = Date.parse(rawDeadline.trim())
        if (!Number.isFinite(dlMs)) continue
        const hoursRemaining = Math.ceil((dlMs - now.getTime()) / 3_600_000)
        if (hoursRemaining <= 0) continue
        const matchedBucket = leadHours.find((lh) => hoursRemaining <= lh && hoursRemaining > lh - 24)
        if (matchedBucket === undefined) continue
        const facts = scrubPulseFacts({ deadlineIso: new Date(dlMs).toISOString(), hoursRemaining })
        const idem = `dl:${packId}:${rule.ruleId}:${pRow.id}:${matchedBucket}h`
        const dlTz = rule.timezone ?? pulseConfig.defaultTimezone
        const [dlH, dlM] = (rule.timeOfDay ?? '09:00').split(':').map(Number)
        const nowLocal = getZonedParts(now, dlTz)
        const scheduledToday = zonedLocalToUtc(
          nowLocal.year,
          nowLocal.month,
          nowLocal.day,
          dlH ?? 9,
          dlM ?? 0,
          0,
          dlTz,
        )
        const effectiveFireAt =
          scheduledToday.getTime() >= now.getTime() && scheduledToday.getTime() < dlMs
            ? scheduledToday
            : now
        const ins = await pool.query(
          `INSERT INTO agent_pulses (
             id, owner_subject, project_id, target_role, source, trigger_kind, cue_kind,
             pack_id, rule_id, schedule_kind, timezone, next_fire_at, wakeup_policy,
             override_quiet_hours, note, facts_json, status, idempotency_key, max_fires, created_by
           ) VALUES (
             $1, $2, $3, 'frontdesk', $4, 'time_schedule', $5,
             $6, $7, 'calendar_date', $8, $9::timestamptz, $10,
             $11, $12, $13::jsonb, 'active', $14, 1, 'preset_pack'
           ) ON CONFLICT DO NOTHING RETURNING id`,
          [
            `pls_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
            String(pRow.subject),
            String(pRow.id),
            source,
            rule.cueKind,
            packId,
            rule.ruleId,
            dlTz,
            effectiveFireAt.toISOString(),
            rule.wakeupPolicy,
            !rule.respectQuietHours,
            scrubPulseNote(renderFactualTemplate(rule.note, facts)),
            JSON.stringify(facts),
            idem,
          ],
        )
        if (ins.rows.length > 0) enqueued += 1
      }
    }
  }
  return enqueued
}
