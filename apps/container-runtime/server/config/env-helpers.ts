import type { DeliveryReleaseMode } from '@agentrouter-top/container-protocol'
import type { EnvMap } from './types.ts'

export function parseOptionalEnvBoolean(env: EnvMap, key: string): boolean | undefined {
  const raw = env[key]?.trim()
  if (!raw) return undefined
  if (raw === 'true' || raw === '1') return true
  if (raw === 'false' || raw === '0') return false
  throw new Error(`Invalid boolean env ${key}="${raw}" (expected true/false/1/0)`)
}

export function parseOptionalEnvInt(env: EnvMap, key: string): number | undefined {
  const raw = env[key]?.trim()
  if (!raw) return undefined
  const num = Number(raw)
  if (!Number.isInteger(num)) {
    throw new Error(`Invalid integer env ${key}="${raw}"`)
  }
  return num
}

export function parseNonNegCap(env: EnvMap, key: string, fallback: number): number {
  const v = parseOptionalEnvInt(env, key)
  if (v === undefined) return fallback
  if (v < 0) {
    throw new Error(`Invalid ${key}="${v}" (must be >= 0)`)
  }
  return v
}

export function parseCsvList(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

export function parseOptionalHttpUrl(raw: string | null, envKey: string): string | null {
  if (!raw) return null
  let parsedUrl: URL
  try {
    parsedUrl = new URL(raw)
  } catch {
    throw new Error(`Invalid ${envKey}: "${raw}"`)
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error(
      `Invalid ${envKey} protocol "${parsedUrl.protocol}" (expected http: or https:)`,
    )
  }
  return raw
}

export function deriveContainerAppId(
  publicBaseUrl: string | undefined,
  containerId: string,
): string {
  if (publicBaseUrl) {
    try {
      const hostname = new URL(publicBaseUrl).hostname.trim()
      if (hostname) {
        const appMatch = hostname.match(/^(?:dev-)?app-([a-z0-9-]+)\./i)
        if (appMatch?.[1]) {
          return appMatch[1]
        }
        return hostname
      }
    } catch {
      // ignore invalid URL and fall back to containerId
    }
  }
  return containerId
}

export function resolveEffectiveReleaseMode(
  config: {
    deliveryReleaseMode: DeliveryReleaseMode
    autoReleaseSubjects: ReadonlySet<string>
  },
  projectOwnerSubject: string | null | undefined,
): DeliveryReleaseMode {
  if (config.deliveryReleaseMode !== 'manual_release') {
    return 'auto'
  }
  const owner = typeof projectOwnerSubject === 'string' ? projectOwnerSubject.trim() : ''
  if (owner && config.autoReleaseSubjects.has(owner)) {
    return 'auto'
  }
  return 'manual_release'
}

export function resolveProjectEffectiveReleaseMode(
  projectDeliveryReleaseMode: DeliveryReleaseMode | string | null | undefined,
  projectOwnerSubject: string | null | undefined,
  autoReleaseSubjects?: ReadonlySet<string> | null,
): DeliveryReleaseMode {
  const storedMode: DeliveryReleaseMode =
    projectDeliveryReleaseMode === 'manual_release' ? 'manual_release' : 'auto'
  if (storedMode !== 'manual_release') {
    return 'auto'
  }
  const owner = typeof projectOwnerSubject === 'string' ? projectOwnerSubject.trim() : ''
  if (owner && autoReleaseSubjects?.has(owner)) {
    return 'auto'
  }
  return 'manual_release'
}
