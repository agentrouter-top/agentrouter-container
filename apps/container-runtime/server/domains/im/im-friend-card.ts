// Stateless Anti-Enumeration Portable Friend Contact Card (`arcard_v1.<payload>.<hmac16>`).
// Signed via HKDF-SHA256 from `IM_FRIEND_CARD_SECRET` || `EXTERNAL_ENDPOINT_MASTER_KEY` || `SESSION_SECRET`.
// Zero extra DB tables; fails closed with `400 invalid_contact_card` on any tamper/expiry/malformed input,
// and blocks guest accounts (`isGuest`) with `403 guest_forbidden`.
import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto'
import {
  ImFriendCardPayloadSchema,
  ImFriendCardSchema,
  formatOwnerConciergeUri,
  parseEndpointUri,
  type ImFriendCard,
  type ImFriendCardPayload,
} from '@agentrouter-top/container-protocol'
import { HttpError } from '../../errors.ts'

export const FRIEND_CARD_PREFIX = 'arcard_v1'
export const DEFAULT_FRIEND_CARD_TTL_MS = 30 * 24 * 60 * 60 * 1000 // 30 days
const FRIEND_CARD_MAX_CHARS = 1024
const FRIEND_CARD_HMAC_BYTES = 16
const HKDF_SALT = Buffer.from('xuzhang:im:friend-card:salt:v1', 'utf8')
const HKDF_INFO = Buffer.from('xuzhang:im:friend-card:hmac:v1', 'utf8')

export interface FriendCardSecretOptions {
  friendCardSecret?: string | null
  externalEndpointMasterKey?: string | null
  sessionSecret?: string | null
  env?: Record<string, string | undefined>
}

export function resolveFriendCardMasterSecret(options: FriendCardSecretOptions = {}): string {
  const env = options.env ?? process.env
  const candidate =
    options.friendCardSecret?.trim() ||
    env.IM_FRIEND_CARD_SECRET?.trim() ||
    options.externalEndpointMasterKey?.trim() ||
    env.EXTERNAL_ENDPOINT_MASTER_KEY?.trim() ||
    options.sessionSecret?.trim() ||
    env.SESSION_SECRET?.trim() ||
    ''
  if (!candidate) {
    throw new HttpError(
      500,
      'friend_card_secret_missing',
      'Contact card signing secret is not configured on this server',
    )
  }
  return candidate
}

function deriveFriendCardHmacKey(masterSecret: string): Buffer {
  return Buffer.from(
    hkdfSync('sha256', Buffer.from(masterSecret, 'utf8'), HKDF_SALT, HKDF_INFO, 32),
  )
}

function computeFriendCardTag16(signingInput: string, key: Buffer): Buffer {
  return createHmac('sha256', key)
    .update(signingInput, 'utf8')
    .digest()
    .subarray(0, FRIEND_CARD_HMAC_BYTES)
}

export interface MintFriendContactCardInput {
  ownerSubject: string
  isGuest?: boolean
  appId: string
  displayName?: string | null
  ttlMs?: number
  nowMs?: number
}

export function mintFriendContactCard(
  input: MintFriendContactCardInput,
  secretOptions: FriendCardSecretOptions = {},
): ImFriendCard {
  const ownerSubject = input.ownerSubject.trim()
  if (!ownerSubject) {
    throw new HttpError(400, 'invalid_owner_subject', 'Owner subject is required to mint contact card')
  }
  if (input.isGuest === true || (input.isGuest === undefined && ownerSubject.startsWith('gst_'))) {
    throw new HttpError(
      403,
      'guest_forbidden',
      'Guest accounts cannot generate cross-user friend contact cards',
    )
  }

  const masterSecret = resolveFriendCardMasterSecret(secretOptions)
  const key = deriveFriendCardHmacKey(masterSecret)
  const nowMs = input.nowMs ?? Date.now()
  const ttlMs = Math.max(60_000, Math.floor(input.ttlMs ?? DEFAULT_FRIEND_CARD_TTL_MS))
  const expSec = Math.floor((nowMs + ttlMs) / 1000)
  const agentUri = formatOwnerConciergeUri(ownerSubject, 'concierge')
  const cleanName = input.displayName?.trim().replace(/[\r\n]+/g, ' ').slice(0, 80) || undefined
  const cleanApp = input.appId.trim().slice(0, 64) || 'default'

  const payload: ImFriendCardPayload = ImFriendCardPayloadSchema.parse({
    v: 1,
    uri: agentUri,
    sub: ownerSubject,
    app: cleanApp,
    ...(cleanName ? { name: cleanName } : {}),
    exp: expSec,
  })

  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const signingInput = `${FRIEND_CARD_PREFIX}.${payloadB64}`
  const tagB64 = computeFriendCardTag16(signingInput, key).toString('base64url')
  const contactCard = `${signingInput}.${tagB64}`

  return ImFriendCardSchema.parse({
    ok: true,
    contactCard,
    agentUri,
    displayName: cleanName ?? null,
    expiresAt: new Date(expSec * 1000).toISOString(),
  })
}

export function verifyFriendContactCard(
  rawCard: string,
  options: FriendCardSecretOptions & { nowMs?: number } = {},
): ImFriendCardPayload {
  const trimmed = String(rawCard ?? '').trim()
  if (!trimmed || trimmed.length > FRIEND_CARD_MAX_CHARS) {
    throw new HttpError(400, 'invalid_contact_card', 'Invalid or malformed contact card')
  }
  const parts = trimmed.split('.')
  if (parts.length !== 3 || parts[0] !== FRIEND_CARD_PREFIX || !parts[1] || !parts[2]) {
    throw new HttpError(400, 'invalid_contact_card', 'Invalid contact card format')
  }

  const masterSecret = resolveFriendCardMasterSecret(options)
  const key = deriveFriendCardHmacKey(masterSecret)
  const expectedTag = computeFriendCardTag16(`${parts[0]}.${parts[1]}`, key)

  let providedTag: Buffer
  try {
    providedTag = Buffer.from(parts[2], 'base64url')
  } catch {
    throw new HttpError(400, 'invalid_contact_card', 'Invalid contact card signature encoding')
  }
  if (
    providedTag.byteLength !== FRIEND_CARD_HMAC_BYTES ||
    !timingSafeEqual(providedTag, expectedTag)
  ) {
    throw new HttpError(400, 'invalid_contact_card', 'Contact card signature verification failed')
  }

  let parsedPayload: ImFriendCardPayload
  try {
    const rawJson = Buffer.from(parts[1], 'base64url').toString('utf8')
    parsedPayload = ImFriendCardPayloadSchema.parse(JSON.parse(rawJson))
  } catch {
    throw new HttpError(400, 'invalid_contact_card', 'Contact card payload is invalid')
  }

  const nowMs = options.nowMs ?? Date.now()
  if (parsedPayload.exp * 1000 <= nowMs) {
    throw new HttpError(400, 'invalid_contact_card', 'Contact card has expired')
  }

  const parsedUri = parseEndpointUri(parsedPayload.uri)
  if (parsedUri.kind === 'owner_agent') {
    if (parsedUri.tenantSubject !== parsedPayload.sub) {
      throw new HttpError(400, 'invalid_contact_card', 'Contact card URI subject mismatch')
    }
  } else if (parsedUri.kind !== 'project_agent') {
    throw new HttpError(400, 'invalid_contact_card', 'Contact card URI must target an agent endpoint')
  }

  return parsedPayload
}
