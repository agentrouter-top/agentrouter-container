// AES-256-GCM + HKDF-SHA256 Credential Envelope Vault for External Information Source Endpoints.
// - Tenant/endpoint/kind AAD binding (`${endpointId}\0${ownerSubject}\0${kind}\0v1`) prevents cross-tenant swap.
// - Production / OIDC hard guard: fails closed with HTTP 503 (`credential_vault_unconfigured`) when
//   `EXTERNAL_ENDPOINT_MASTER_KEY` is unset (ZERO silent fallback to weak keys!).
// - True zero-downtime key rotation via fingerprinted `kid` (`k_<sha256_8>`) + `EXTERNAL_ENDPOINT_PREVIOUS_MASTER_KEYS`.
// - NEVER logs or includes plaintext secrets, master keys, or ciphertext in errors or DTOs.
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto'
import type { ExternalEndpointKind } from '../../../../../packages/container-protocol/src/external-ingest.ts'
import { HttpError } from '../../errors.ts'

const HKDF_SALT = Buffer.from('xuzhang:vault-salt:v1', 'utf8')
const HKDF_INFO_PRIMARY = Buffer.from('xuzhang:external-endpoint-creds:v1', 'utf8')
const HKDF_INFO_DEV_FALLBACK = Buffer.from('xuzhang:dev-fallback:external-vault:v1', 'utf8')
const IV_BYTES = 12
const AUTH_TAG_BYTES = 16
const ENVELOPE_VERSION = 1
const ENVELOPE_ALG = 'aes-256-gcm'
const HEX_64_RE = /^[a-f0-9]{64}$/i

export type DevopsTargetVaultKind =
  | 'devops_git_repo'
  | 'devops_ssh_host'
  | 'devops_agentdeploy_app'

export type CredentialVaultKind = ExternalEndpointKind | DevopsTargetVaultKind

export interface CredentialVaultAadContext {
  endpointId: string
  ownerSubject: string
  kind: CredentialVaultKind
}

export interface EncryptedCredentialEnvelope {
  v: 1
  alg: 'aes-256-gcm'
  kid: string
  iv: string
  tag: string
  ct: string
}

export interface CredentialVaultOptions {
  masterKey?: string | null
  masterKeyId?: string | null
  previousMasterKeys?: string | null
  sessionSecret?: string | null
  authMode?: 'dev_header' | 'local_account' | 'oidc'
  isProduction?: boolean
  onWarn?: (message: string) => void
}

function parseRawKeyMaterial(raw: string): Buffer {
  const trimmed = raw.trim()
  if (HEX_64_RE.test(trimmed)) {
    return Buffer.from(trimmed, 'hex')
  }
  const b64Candidate = Buffer.from(trimmed, 'base64')
  if (
    b64Candidate.byteLength === 32 &&
    b64Candidate.toString('base64').replace(/=+$/, '') === trimmed.replace(/=+$/, '')
  ) {
    return b64Candidate
  }
  return Buffer.from(trimmed, 'utf8')
}

function deriveAes256Key(rawKey: string, info: Buffer): Buffer {
  const ikm = parseRawKeyMaterial(rawKey)
  const derived = hkdfSync('sha256', ikm, HKDF_SALT, info, 32)
  return Buffer.from(derived)
}

function computeKeyFingerprintKid(derivedKey: Buffer): string {
  const fp = createHash('sha256')
    .update('xuzhang:vault-kid:v1:')
    .update(derivedKey)
    .digest('hex')
    .slice(0, 12)
  return `k_${fp}`
}

function buildAadBuffer(ctx: CredentialVaultAadContext): Buffer {
  const endpointId = String(ctx.endpointId ?? '').trim()
  const ownerSubject = String(ctx.ownerSubject ?? '').trim()
  const kind = String(ctx.kind ?? '').trim()
  if (
    !endpointId ||
    !ownerSubject ||
    !kind ||
    endpointId.includes('\0') ||
    ownerSubject.includes('\0') ||
    kind.includes('\0')
  ) {
    throw new HttpError(400, 'invalid_credential_aad', 'Invalid credential AAD context')
  }
  return Buffer.from(`${endpointId}\0${ownerSubject}\0${kind}\0v1`, 'utf8')
}

function parsePreviousKeyRing(rawList: string | null | undefined): {
  byKid: Map<string, Buffer>
  orderedKeys: Buffer[]
} {
  const byKid = new Map<string, Buffer>()
  const orderedKeys: Buffer[] = []
  if (!rawList || !rawList.trim()) return { byKid, orderedKeys }
  for (const rawEntry of rawList.split(',')) {
    const entry = rawEntry.trim()
    if (!entry) continue
    const sepIdx = entry.indexOf(':')
    let kid: string | null = null
    let keyVal: string
    if (sepIdx > 0 && sepIdx < entry.length - 1) {
      kid = entry.slice(0, sepIdx).trim()
      keyVal = entry.slice(sepIdx + 1).trim()
    } else {
      keyVal = entry
    }
    if (!keyVal) continue
    const derived = deriveAes256Key(keyVal, HKDF_INFO_PRIMARY)
    const fpKid = computeKeyFingerprintKid(derived)
    byKid.set(fpKid, derived)
    if (kid && kid.length <= 64) {
      byKid.set(kid, derived)
    }
    orderedKeys.push(derived)
  }
  return { byKid, orderedKeys }
}

/**
 * Safely inspects an encrypted envelope JSON string to extract public metadata ONLY.
 * Never returns ciphertext, IV, auth tag, or decrypted contents.
 */
export function inspectEncryptedCredentialMeta(rawJson: string | null | undefined): {
  hasCredentials: boolean
  credentialKid: string | null
} {
  if (!rawJson || !rawJson.trim()) {
    return { hasCredentials: false, credentialKid: null }
  }
  try {
    const parsed = JSON.parse(rawJson) as Partial<EncryptedCredentialEnvelope>
    if (
      parsed &&
      parsed.v === ENVELOPE_VERSION &&
      parsed.alg === ENVELOPE_ALG &&
      typeof parsed.kid === 'string' &&
      parsed.kid.length > 0 &&
      typeof parsed.ct === 'string' &&
      parsed.ct.length > 0
    ) {
      return { hasCredentials: true, credentialKid: parsed.kid }
    }
  } catch {
    // treat malformed envelope as present-but-unknown kid without leaking data
  }
  return { hasCredentials: true, credentialKid: null }
}

function tryGcmDecryptWithKey(
  key: Buffer,
  iv: Buffer,
  tag: Buffer,
  ct: Buffer,
  aad: Buffer,
): Record<string, unknown> | null {
  try {
    const decipher = createDecipheriv(ENVELOPE_ALG, key, iv, {
      authTagLength: AUTH_TAG_BYTES,
    })
    decipher.setAAD(aad)
    decipher.setAuthTag(tag)
    const plaintext = Buffer.concat([decipher.update(ct), decipher.final()])
    const parsed = JSON.parse(plaintext.toString('utf8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null
    }
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

export class ExternalCredentialVault {
  private readonly primaryKid: string | null
  private readonly primaryKey: Buffer | null
  private readonly decryptKeys: Map<string, Buffer>
  private readonly previousKeys: Buffer[]
  private readonly strictProductionMode: boolean

  constructor(options: CredentialVaultOptions = {}) {
    const warn =
      options.onWarn ??
      ((msg: string) => {
        process.stderr.write(`[external-ingest:vault] ${msg}\n`)
      })

    const isProd = options.isProduction ?? process.env.NODE_ENV === 'production'
    const isOidc = options.authMode === 'oidc'
    this.strictProductionMode = Boolean(isProd || isOidc)

    const { byKid, orderedKeys } = parsePreviousKeyRing(options.previousMasterKeys)
    const configuredMaster = options.masterKey?.trim() || ''

    if (configuredMaster) {
      if (!HEX_64_RE.test(configuredMaster) && configuredMaster.length < 32) {
        warn(
          'EXTERNAL_ENDPOINT_MASTER_KEY is shorter than 32 characters; rotate to a 32-byte random key.',
        )
      }
      const key = deriveAes256Key(configuredMaster, HKDF_INFO_PRIMARY)
      const fpKid = computeKeyFingerprintKid(key)
      const explicitKid = options.masterKeyId?.trim()
      const activeKid = explicitKid && explicitKid.length <= 64 ? explicitKid : fpKid
      this.primaryKid = activeKid
      this.primaryKey = key
      byKid.set(activeKid, key)
      byKid.set(fpKid, key)
    } else if (this.strictProductionMode) {
      this.primaryKid = null
      this.primaryKey = null
      warn(
        'WARNING: EXTERNAL_ENDPOINT_MASTER_KEY is not set in production/OIDC mode; encrypted external endpoint binding is disabled (fail-closed 503).',
      )
    } else {
      const devSeed = options.sessionSecret?.trim() || 'xuzhang-dev-ephemeral-session-seed'
      const devKey = deriveAes256Key(devSeed, HKDF_INFO_DEV_FALLBACK)
      this.primaryKid = 'dev-fallback'
      this.primaryKey = devKey
      byKid.set('dev-fallback', devKey)
      warn(
        'DEV-ONLY: EXTERNAL_ENDPOINT_MASTER_KEY unset; using HKDF dev-fallback key derived from sessionSecret. Set EXTERNAL_ENDPOINT_MASTER_KEY before production deployment.',
      )
    }

    this.decryptKeys = byKid
    this.previousKeys = orderedKeys
  }

  isConfigured(): boolean {
    return this.primaryKey !== null && this.primaryKid !== null
  }

  getActiveKid(): string | null {
    return this.primaryKid
  }

  encryptEndpointCredentials(
    credentials: Record<string, unknown>,
    aadCtx: CredentialVaultAadContext,
  ): string {
    if (!this.primaryKey || !this.primaryKid) {
      throw new HttpError(
        503,
        'credential_vault_unconfigured',
        'External endpoint credential vault is not configured (EXTERNAL_ENDPOINT_MASTER_KEY required)',
      )
    }

    const aad = buildAadBuffer(aadCtx)
    const iv = randomBytes(IV_BYTES)
    const plaintext = Buffer.from(JSON.stringify(credentials), 'utf8')

    const cipher = createCipheriv(ENVELOPE_ALG, this.primaryKey, iv, {
      authTagLength: AUTH_TAG_BYTES,
    })
    cipher.setAAD(aad)
    const ct = Buffer.concat([cipher.update(plaintext), cipher.final()])
    const tag = cipher.getAuthTag()

    const envelope: EncryptedCredentialEnvelope = {
      v: ENVELOPE_VERSION,
      alg: ENVELOPE_ALG,
      kid: this.primaryKid,
      iv: iv.toString('base64url'),
      tag: tag.toString('base64url'),
      ct: ct.toString('base64url'),
    }
    return JSON.stringify(envelope)
  }

  decryptEndpointCredentials(
    encryptedJson: string,
    aadCtx: CredentialVaultAadContext,
  ): Record<string, unknown> {
    if (!this.isConfigured() && this.decryptKeys.size === 0) {
      throw new HttpError(
        503,
        'credential_vault_unconfigured',
        'External endpoint credential vault is not configured (EXTERNAL_ENDPOINT_MASTER_KEY required)',
      )
    }

    let envelope: Partial<EncryptedCredentialEnvelope>
    try {
      envelope = JSON.parse(encryptedJson) as Partial<EncryptedCredentialEnvelope>
    } catch {
      throw new HttpError(400, 'credential_envelope_invalid', 'Stored credential envelope is malformed')
    }

    if (
      !envelope ||
      envelope.v !== ENVELOPE_VERSION ||
      envelope.alg !== ENVELOPE_ALG ||
      typeof envelope.kid !== 'string' ||
      typeof envelope.iv !== 'string' ||
      typeof envelope.tag !== 'string' ||
      typeof envelope.ct !== 'string'
    ) {
      throw new HttpError(400, 'credential_envelope_invalid', 'Stored credential envelope is malformed')
    }

    const aad = buildAadBuffer(aadCtx)
    const iv = Buffer.from(envelope.iv, 'base64url')
    const tag = Buffer.from(envelope.tag, 'base64url')
    const ct = Buffer.from(envelope.ct, 'base64url')
    if (iv.byteLength !== IV_BYTES || tag.byteLength !== AUTH_TAG_BYTES) {
      throw new HttpError(400, 'credential_envelope_invalid', 'Stored credential envelope has invalid nonce/tag')
    }

    // Build ordered deduplicated candidate key list:
    // 1. Exact kid match (covers fingerprinted `k_...` and named rotation kids)
    // 2. For legacy `kid === 'primary'` envelopes, try active primaryKey + all previousMasterKeys
    const candidates: Buffer[] = []
    const exact = this.decryptKeys.get(envelope.kid)
    if (exact) candidates.push(exact)
    if (envelope.kid === 'primary') {
      if (this.primaryKey && !candidates.includes(this.primaryKey)) {
        candidates.push(this.primaryKey)
      }
      for (const prev of this.previousKeys) {
        if (!candidates.includes(prev)) candidates.push(prev)
      }
    }

    if (candidates.length === 0) {
      throw new HttpError(
        503,
        'credential_vault_key_unavailable',
        `Credential encryption key "${envelope.kid}" is unavailable`,
      )
    }

    for (const candidateKey of candidates) {
      const decrypted = tryGcmDecryptWithKey(candidateKey, iv, tag, ct, aad)
      if (decrypted) return decrypted
    }

    // Strictly generic error — NEVER leaks plaintext, key, or crypto internals!
    throw new HttpError(
      403,
      'credential_aad_mismatch_or_corrupt',
      'Failed to authenticate stored endpoint credentials',
    )
  }
}
