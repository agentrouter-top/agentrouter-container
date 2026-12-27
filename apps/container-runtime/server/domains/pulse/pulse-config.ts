// Standalone environment configuration parser for `AgentPulse` v1.0.
// Parsed directly from `env` in `server/index.ts` (zero edits required to `server/config.ts`).
import {
  AGENT_PULSE_DEFAULTS,
  AGENT_PULSE_TIME_OF_DAY_RE,
  AgentPulseCalendarEntrySchema,
  AgentPulsePresetPackSchema,
  type AgentPulseCalendarEntry,
  type AgentPulsePresetPack,
} from '@agentrouter-top/container-protocol'
import { isValidIanaTimezone } from './pulse-cron.ts'

export interface AgentPulseQuietHoursPolicy {
  enabled: boolean
  start: string
  end: string
  timezone: string
  forceQuietHours: boolean
}

export interface AgentPulseConfig {
  enabled: boolean
  pollIntervalMs: number
  batchLimit: number
  defaultTimezone: string
  quietHours: AgentPulseQuietHoursPolicy
  presetPacksOverlay: AgentPulsePresetPack[]
  calendarFeedOverride: AgentPulseCalendarEntry[] | null
  supersedeLegacyDualPool: boolean
}

function parseBooleanEnv(raw: string | undefined, defaultValue: boolean): boolean {
  const norm = raw?.trim().toLowerCase()
  if (!norm) return defaultValue
  if (norm === 'true' || norm === '1' || norm === 'yes' || norm === 'on') return true
  if (norm === 'false' || norm === '0' || norm === 'no' || norm === 'off') return false
  return defaultValue
}

function parseIntEnv(raw: string | undefined, defaultValue: number, min: number, max: number): number {
  const trimmed = raw?.trim()
  if (!trimmed) return defaultValue
  const num = Number(trimmed)
  if (!Number.isInteger(num)) return defaultValue
  return Math.max(min, Math.min(max, num))
}

function parseTimeOfDayEnv(raw: string | undefined, fallback: string): string {
  const trimmed = raw?.trim()
  if (!trimmed) return fallback
  return AGENT_PULSE_TIME_OF_DAY_RE.test(trimmed) ? trimmed : fallback
}

function parsePresetPacksJson(raw: string | undefined): AgentPulsePresetPack[] {
  const trimmed = raw?.trim()
  if (!trimmed) return []
  try {
    const parsed = JSON.parse(trimmed)
    const arr = Array.isArray(parsed) ? parsed : [parsed]
    const valid: AgentPulsePresetPack[] = []
    for (const item of arr.slice(0, 32)) {
      const res = AgentPulsePresetPackSchema.safeParse(item)
      if (res.success) valid.push(res.data)
    }
    return valid
  } catch {
    return []
  }
}

function parseCalendarFeedJson(raw: string | undefined): AgentPulseCalendarEntry[] | null {
  const trimmed = raw?.trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed)
    if (!Array.isArray(parsed)) return null
    const valid: AgentPulseCalendarEntry[] = []
    for (const item of parsed.slice(0, 128)) {
      const res = AgentPulseCalendarEntrySchema.safeParse(item)
      if (res.success) valid.push(res.data)
    }
    return valid
  } catch {
    return null
  }
}

export function loadAgentPulseConfig(
  env: Record<string, string | undefined> = process.env,
): AgentPulseConfig {
  const enabled = parseBooleanEnv(env.AGENT_PULSE_ENABLED, true)
  const rawPoll = env.AGENT_PULSE_WORKER_POLL_MS?.trim()
  const isVitestDefault = process.env.VITEST === 'true' && rawPoll === undefined
  const pollIntervalMs = isVitestDefault
    ? 0
    : parseIntEnv(rawPoll, 15_000, 0, 3_600_000)

  const batchLimit = parseIntEnv(env.AGENT_PULSE_WORKER_BATCH_LIMIT, 20, 1, 100)
  const rawTz = env.AGENT_PULSE_DEFAULT_TIMEZONE?.trim()
  const defaultTimezone =
    rawTz && isValidIanaTimezone(rawTz) ? rawTz : AGENT_PULSE_DEFAULTS.DEFAULT_TIMEZONE

  const quietStart = parseTimeOfDayEnv(
    env.AGENT_PULSE_QUIET_START,
    AGENT_PULSE_DEFAULTS.DEFAULT_QUIET_START,
  )
  const quietEnd = parseTimeOfDayEnv(
    env.AGENT_PULSE_QUIET_END,
    AGENT_PULSE_DEFAULTS.DEFAULT_QUIET_END,
  )

  return {
    enabled,
    pollIntervalMs,
    batchLimit,
    defaultTimezone,
    quietHours: {
      enabled: true,
      start: quietStart,
      end: quietEnd,
      timezone: defaultTimezone,
      forceQuietHours: false,
    },
    presetPacksOverlay: parsePresetPacksJson(env.AGENT_PULSE_PRESET_PACKS_JSON),
    calendarFeedOverride: parseCalendarFeedJson(env.AGENT_PULSE_CALENDAR_FEED_JSON),
    supersedeLegacyDualPool: parseBooleanEnv(env.AGENT_PULSE_SUPERSEDE_LEGACY_DUAL_POOL, false),
  }
}
