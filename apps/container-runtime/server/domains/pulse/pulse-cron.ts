// Zero-Dependency IANA Timezone, POSIX 5-Field Cron, Empirical >=60m Interval Guard,
// and Quiet Hours Deferral Math for `AgentPulse` v1.0 (Node 24 native `Intl.DateTimeFormat`).
import { createHash } from 'node:crypto'
import {
  AGENT_PULSE_DEFAULTS,
  AGENT_PULSE_TIME_OF_DAY_RE,
} from '@agentrouter-top/container-protocol'
import { HttpError } from '../../errors.ts'

const MAX_CRON_ITERATIONS = 400
const MIN_AGENT_SELF_INTERVAL_MS = AGENT_PULSE_DEFAULTS.MIN_AGENT_SELF_INTERVAL_MINUTES * 60_000
const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
}

const formatterCache = new Map<string, Intl.DateTimeFormat>()

function getZonedFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timeZone)
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
    if (formatterCache.size < 128) formatterCache.set(timeZone, fmt)
  }
  return fmt
}

export function isValidIanaTimezone(timeZone: string): boolean {
  const trimmed = timeZone.trim()
  if (!trimmed || trimmed.length > 64 || /[\s\u0000-\u001f]/.test(trimmed)) return false
  try {
    getZonedFormatter(trimmed)
    return true
  } catch {
    return false
  }
}

export function assertValidIanaTimezone(timeZone: string): string {
  const trimmed = String(timeZone ?? '').trim()
  if (!isValidIanaTimezone(trimmed)) {
    throw new HttpError(400, 'invalid_timezone', `Invalid IANA timezone: ${trimmed || '(empty)'}`)
  }
  return trimmed
}

export interface ZonedDateParts {
  year: number
  month: number // 1..12
  day: number // 1..31
  hour: number // 0..23
  minute: number // 0..59
  second: number // 0..59
  dayOfWeek: number // 0 (Sun)..6 (Sat)
}

export function getZonedParts(date: Date, timeZone: string): ZonedDateParts {
  const parts = getZonedFormatter(timeZone).formatToParts(date)
  let year = 1970
  let month = 1
  let day = 1
  let hour = 0
  let minute = 0
  let second = 0
  let dayOfWeek = 0
  for (const p of parts) {
    if (p.type === 'year') year = Number(p.value)
    else if (p.type === 'month') month = Number(p.value)
    else if (p.type === 'day') day = Number(p.value)
    else if (p.type === 'hour') hour = Number(p.value) % 24
    else if (p.type === 'minute') minute = Number(p.value)
    else if (p.type === 'second') second = Number(p.value)
    else if (p.type === 'weekday') dayOfWeek = WEEKDAY_MAP[p.value] ?? 0
  }
  return { year, month, day, hour, minute, second, dayOfWeek }
}

const pad2 = (n: number): string => String(Math.floor(n)).padStart(2, '0')
const pad4 = (n: number): string => String(Math.floor(n)).padStart(4, '0')

export function formatLocalTimeIso(date: Date, timeZone: string): string {
  const p = getZonedParts(date, timeZone)
  const localUtcMs = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second)
  const actualSecMs = Math.floor(date.getTime() / 1000) * 1000
  const offsetMin = Math.round((localUtcMs - actualSecMs) / 60_000)
  const sign = offsetMin >= 0 ? '+' : '-'
  const absMin = Math.abs(offsetMin)
  const offH = pad2(Math.floor(absMin / 60))
  const offM = pad2(absMin % 60)
  return `${pad4(p.year)}-${pad2(p.month)}-${pad2(p.day)}T${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}${sign}${offH}:${offM}`
}

/** Converts wall-clock date/time in `timeZone` to UTC Date using 2-pass offset convergence. */
export function zonedLocalToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  timeZone: string,
): Date {
  const targetMs = Date.UTC(year, month - 1, day, hour, minute, second)
  let guessMs = targetMs
  for (let pass = 0; pass < 3; pass += 1) {
    const p = getZonedParts(new Date(guessMs), timeZone)
    const renderedMs = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second)
    const diffMs = renderedMs - targetMs
    if (diffMs === 0) break
    guessMs -= diffMs
  }
  return new Date(guessMs)
}

export interface ParsedCron5Field {
  expr: string
  minutes: number[]
  hours: number[]
  doms: number[]
  months: number[]
  dows: number[]
  domWildcard: boolean
  dowWildcard: boolean
}

const STRICT_UINT_RE = /^\d+$/

function parseStrictCronInt(raw: string, label: string): number {
  if (!STRICT_UINT_RE.test(raw)) {
    throw new HttpError(400, 'invalid_cron', `Invalid ${label}: "${raw}"`)
  }
  return Number(raw)
}

function parseCronField(raw: string, min: number, max: number, allowSevenAsZero = false): number[] {
  const field = raw.trim()
  if (!field || /[LW#?@a-z]/i.test(field)) {
    throw new HttpError(400, 'invalid_cron', `Unsupported cron syntax in field: "${field}"`)
  }
  const set = new Set<number>()
  for (const segment of field.split(',')) {
    if (!segment) throw new HttpError(400, 'invalid_cron', `Empty cron segment in "${field}"`)
    const slashParts = segment.split('/')
    if (slashParts.length > 2) {
      throw new HttpError(400, 'invalid_cron', `Invalid step expression: "${segment}"`)
    }
    const base = slashParts[0]!
    const step = slashParts.length === 2 ? parseStrictCronInt(slashParts[1]!, 'cron step') : 1
    if (!Number.isInteger(step) || step < 1 || step > max - min + 1) {
      throw new HttpError(400, 'invalid_cron', `Invalid cron step in "${segment}"`)
    }
    let start: number
    let end: number
    if (base === '*') {
      start = min
      end = max
    } else if (base.includes('-')) {
      const rangeParts = base.split('-')
      if (rangeParts.length !== 2) {
        throw new HttpError(400, 'invalid_cron', `Invalid cron range: "${segment}"`)
      }
      start = parseStrictCronInt(rangeParts[0]!, 'cron range start')
      end = parseStrictCronInt(rangeParts[1]!, 'cron range end')
      if (start > end) {
        throw new HttpError(400, 'invalid_cron', `Invalid cron range bounds: "${segment}"`)
      }
    } else {
      start = parseStrictCronInt(base, 'cron integer')
      end = slashParts.length === 2 ? max : start
    }
    const maxBound = allowSevenAsZero ? 7 : max
    if (start < min || end > maxBound) {
      throw new HttpError(400, 'invalid_cron', `Cron value out of range (${min}..${max}): "${segment}"`)
    }
    for (let v = start; v <= end; v += step) {
      set.add(allowSevenAsZero && v === 7 ? 0 : v)
    }
  }
  const sorted = [...set].sort((a, b) => a - b)
  if (sorted.length === 0) {
    throw new HttpError(400, 'invalid_cron', `Cron field resolved to empty set: "${field}"`)
  }
  return sorted
}

export function parseCron5Field(rawExpr: string): ParsedCron5Field {
  const expr = String(rawExpr ?? '').trim()
  if (!expr || expr.length > AGENT_PULSE_DEFAULTS.MAX_CRON_LENGTH) {
    throw new HttpError(400, 'invalid_cron', `Cron expression must be 1..${AGENT_PULSE_DEFAULTS.MAX_CRON_LENGTH} chars`)
  }
  if (expr.startsWith('@')) {
    throw new HttpError(400, 'invalid_cron', 'Cron macros (@reboot/@daily/etc.) are not allowed; use 5-field POSIX cron')
  }
  const fields = expr.split(/\s+/)
  if (fields.length !== 5) {
    throw new HttpError(400, 'invalid_cron', `Expected strict 5-field POSIX cron (got ${fields.length} fields)`)
  }
  return {
    expr: fields.join(' '),
    minutes: parseCronField(fields[0]!, 0, 59),
    hours: parseCronField(fields[1]!, 0, 23),
    doms: parseCronField(fields[2]!, 1, 31),
    months: parseCronField(fields[3]!, 1, 12),
    dows: parseCronField(fields[4]!, 0, 6, true),
    domWildcard: fields[2] === '*',
    dowWildcard: fields[4] === '*',
  }
}

export function normalizeScheduleToCron(input: {
  scheduleKind: 'daily' | 'weekly' | 'cron_5field'
  timeOfDay?: string
  dayOfWeek?: number
  cron?: string
}): string {
  if (input.scheduleKind === 'cron_5field') {
    return parseCron5Field(input.cron ?? '').expr
  }
  const tod = String(input.timeOfDay ?? '').trim()
  if (!AGENT_PULSE_TIME_OF_DAY_RE.test(tod)) {
    throw new HttpError(400, 'invalid_schedule', `Invalid timeOfDay: "${tod}"`)
  }
  const [hStr, mStr] = tod.split(':')
  const h = Number(hStr)
  const m = Number(mStr)
  if (input.scheduleKind === 'daily') {
    return `${m} ${h} * * *`
  }
  const dow = input.dayOfWeek
  if (dow === undefined || !Number.isInteger(dow) || dow < 0 || dow > 6) {
    throw new HttpError(400, 'invalid_schedule', 'weekly schedule requires dayOfWeek 0..6')
  }
  return `${m} ${h} * * ${dow}`
}

const daysInMonth = (year: number, month: number): number =>
  new Date(Date.UTC(year, month, 0)).getUTCDate()

const dayOfWeekUtcCalendar = (year: number, month: number, day: number): number =>
  new Date(Date.UTC(year, month - 1, day)).getUTCDay()

function cronMatchesDay(cron: ParsedCron5Field, year: number, month: number, day: number): boolean {
  const domMatch = cron.doms.includes(day)
  const dowMatch = cron.dows.includes(dayOfWeekUtcCalendar(year, month, day))
  if (cron.domWildcard && cron.dowWildcard) return true
  if (cron.domWildcard) return dowMatch
  if (cron.dowWildcard) return domMatch
  return domMatch || dowMatch
}

/** Bounded field-by-field next-fire calculator (`<= 400` iterations, <0.2ms worst case). */
export function computeNextCronFire(
  cronInput: ParsedCron5Field | string,
  afterDate: Date,
  timeZone: string,
): Date | null {
  const cron = typeof cronInput === 'string' ? parseCron5Field(cronInput) : cronInput
  const tz = assertValidIanaTimezone(timeZone)
  const minEpoch = Math.floor(afterDate.getTime() / 60_000) * 60_000 + 60_000
  const start = getZonedParts(new Date(minEpoch), tz)
  let { year, month, day, hour, minute } = start
  const maxYear = start.year + 8

  for (let iter = 0; iter < MAX_CRON_ITERATIONS && year <= maxYear; iter += 1) {
    const nextMonth = cron.months.find((m) => m >= month)
    if (nextMonth === undefined) {
      year += 1
      month = cron.months[0]!
      day = 1
      hour = cron.hours[0]!
      minute = cron.minutes[0]!
      continue
    }
    if (nextMonth > month) {
      month = nextMonth
      day = 1
      hour = cron.hours[0]!
      minute = cron.minutes[0]!
      continue
    }

    const dim = daysInMonth(year, month)
    if (day > dim) {
      month += 1
      if (month > 12) {
        year += 1
        month = 1
      }
      day = 1
      hour = cron.hours[0]!
      minute = cron.minutes[0]!
      continue
    }

    if (!cronMatchesDay(cron, year, month, day)) {
      let foundDay: number | null = null
      for (let d = day + 1; d <= dim; d += 1) {
        if (cronMatchesDay(cron, year, month, d)) {
          foundDay = d
          break
        }
      }
      if (foundDay !== null) {
        day = foundDay
        hour = cron.hours[0]!
        minute = cron.minutes[0]!
      } else {
        month += 1
        if (month > 12) {
          year += 1
          month = 1
        }
        day = 1
        hour = cron.hours[0]!
        minute = cron.minutes[0]!
      }
      continue
    }

    const nextHour = cron.hours.find((h) => h >= hour)
    if (nextHour === undefined) {
      day += 1
      hour = cron.hours[0]!
      minute = cron.minutes[0]!
      continue
    }
    if (nextHour > hour) {
      hour = nextHour
      minute = cron.minutes[0]!
      continue
    }

    const nextMinute = cron.minutes.find((m) => m >= minute)
    if (nextMinute === undefined) {
      hour += 1
      minute = cron.minutes[0]!
      continue
    }
    minute = nextMinute

    const candidate = zonedLocalToUtc(year, month, day, hour, minute, 0, tz)
    const rendered = getZonedParts(candidate, tz)
    // Skip non-existent DST spring-forward wall-clock minutes and ensure strictly after `afterDate`
    if (
      candidate.getTime() > afterDate.getTime() &&
      rendered.hour === hour &&
      rendered.minute === minute &&
      rendered.day === day
    ) {
      return candidate
    }
    minute += 1
    if (minute >= 60) {
      hour += 1
      minute = 0
    }
  }
  return null
}

/** Empirical 5-run recurring interval guard (`>= 60 min` by default) defeating all cron tricks. */
export function assertMinRecurringInterval(
  cronExpr: string,
  timeZone: string,
  minIntervalMs: number = MIN_AGENT_SELF_INTERVAL_MS,
  now: Date = new Date(),
): Date[] {
  const cron = parseCron5Field(cronExpr)
  const tz = assertValidIanaTimezone(timeZone)
  const occurrences: Date[] = []
  let cursor = now
  for (let i = 0; i < 5; i += 1) {
    const next = computeNextCronFire(cron, cursor, tz)
    if (!next) break
    occurrences.push(next)
    cursor = next
  }
  if (occurrences.length === 0) {
    throw new HttpError(400, 'invalid_cron', `Cron expression "${cron.expr}" has no upcoming fire time`)
  }
  for (let i = 0; i < occurrences.length - 1; i += 1) {
    const gapMs = occurrences[i + 1]!.getTime() - occurrences[i]!.getTime()
    if (gapMs < minIntervalMs) {
      const gapMinutes = Math.round(gapMs / 60_000)
      const minMinutes = Math.ceil(minIntervalMs / 60_000)
      throw new HttpError(
        400,
        'pulse_interval_too_short',
        `Recurring pulse interval (${gapMinutes}m) is below the minimum ${minMinutes}m cap`,
        { gapMinutes, minIntervalMinutes: minMinutes },
      )
    }
  }
  return occurrences
}

function parseMinutesOfDay(hhmm: string): number {
  const [hStr, mStr] = hhmm.split(':')
  return Number(hStr) * 60 + Number(mStr)
}

export function isInQuietHours(
  date: Date,
  quiet: { enabled: boolean; start: string; end: string; timezone: string },
): boolean {
  if (!quiet.enabled) return false
  const p = getZonedParts(date, quiet.timezone)
  const curMin = p.hour * 60 + p.minute
  const startMin = parseMinutesOfDay(quiet.start)
  const endMin = parseMinutesOfDay(quiet.end)
  if (startMin === endMin) return false
  if (startMin > endMin) {
    return curMin >= startMin || curMin < endMin
  }
  return curMin >= startMin && curMin < endMin
}

/** Deterministic 0..180s per-subject morning jitter to prevent fleet thundering herd at 08:30. */
export function computeQuietExitJitterSeconds(subject: string | null | undefined): number {
  const key = subject?.trim()
  if (!key) return 0
  const digest = createHash('sha256').update(`agent_pulse_quiet_jitter\0${key}`).digest()
  return digest.readUInt32BE(0) % (AGENT_PULSE_DEFAULTS.QUIET_EXIT_MAX_JITTER_SECONDS + 1)
}

export function computeNextQuietExit(
  date: Date,
  quiet: { start: string; end: string; timezone: string },
  subjectForJitter?: string,
): Date {
  const tz = assertValidIanaTimezone(quiet.timezone)
  const p = getZonedParts(date, tz)
  const [endHStr, endMStr] = quiet.end.split(':')
  const endH = Number(endHStr)
  const endM = Number(endMStr)
  const curMin = p.hour * 60 + p.minute
  const endMin = endH * 60 + endM

  let targetYear = p.year
  let targetMonth = p.month
  let targetDay = p.day
  if (curMin >= endMin) {
    const nextCal = new Date(Date.UTC(p.year, p.month - 1, p.day + 1))
    targetYear = nextCal.getUTCFullYear()
    targetMonth = nextCal.getUTCMonth() + 1
    targetDay = nextCal.getUTCDate()
  }

  const exitBase = zonedLocalToUtc(targetYear, targetMonth, targetDay, endH, endM, 0, tz)
  const rawJitterSec = computeQuietExitJitterSeconds(subjectForJitter)
  const startMin = parseMinutesOfDay(quiet.start)
  const awakeMinutes =
    startMin === endMin
      ? 1440
      : startMin > endMin
        ? startMin - endMin
        : 1440 - (endMin - startMin)
  const maxSafeJitterSec = Math.max(0, Math.min(AGENT_PULSE_DEFAULTS.QUIET_EXIT_MAX_JITTER_SECONDS, awakeMinutes * 60 - 60))
  const jitterSec = Math.min(rawJitterSec, maxSafeJitterSec)
  return new Date(exitBase.getTime() + jitterSec * 1000)
}
