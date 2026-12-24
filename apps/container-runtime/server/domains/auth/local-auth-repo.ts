import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { hashPassword, verifyPassword } from '../../auth.ts'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import type { StoreDomainContext } from '../shared/types.ts'

const RegisterLocalAccountSchema = z.object({
  username: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9._-]{2,64}$/, 'username must be 2-64 characters of [a-zA-Z0-9._-]'),
  password: z.string().min(6).max(128),
  name: z.string().trim().min(1).max(128).optional(),
  bindGuest: z.boolean().optional(),
})

const LoginLocalAccountSchema = z.object({
  username: z.string().trim().min(1).max(64),
  password: z.string().min(1).max(128),
})

export class LocalAuthDomain {
  private readonly ctx: StoreDomainContext

  constructor(ctx: StoreDomainContext) {
    this.ctx = ctx
  }

  async hasCustomerAccount(subject: string): Promise<boolean> {
    const { rows } = await this.ctx.pool.query(
      `SELECT 1 FROM customer_accounts WHERE subject = $1 LIMIT 1`,
      [subject],
    )
    return rows.length > 0
  }

  async registerLocalAccount(
    rawBody: unknown,
    guestSubject?: string | null,
  ): Promise<{
    subject: string
    username: string
    name: string
  }> {
    const body = RegisterLocalAccountSchema.parse(rawBody)
    const shouldBindGuest = Boolean(
      guestSubject && guestSubject.startsWith('gst_') && body.bindGuest !== false,
    )
    if (shouldBindGuest && (await this.hasCustomerAccount(guestSubject!))) {
      throw new HttpError(
        409,
        'guest_already_bound',
        'Guest session is already bound to an account',
      )
    }

    const subject = shouldBindGuest ? guestSubject! : `loc_${body.username}`
    const displayName = body.name ?? body.username
    const passwordHash = await hashPassword(body.password)

    try {
      await this.ctx.pool.query(
        `INSERT INTO customer_accounts (subject, username, display_name, password_hash, created_at)
         VALUES ($1, $2, $3, $4, NOW())`,
        [subject, body.username, displayName, passwordHash],
      )
    } catch (err) {
      if ((err as { code?: string })?.code === '23505') {
        if (shouldBindGuest && (await this.hasCustomerAccount(guestSubject!))) {
          throw new HttpError(
            409,
            'guest_already_bound',
            'Guest session is already bound to an account',
          )
        }
        throw new HttpError(409, 'username_taken', `Username "${body.username}" is already taken`)
      }
      throw err
    }

    return { subject, username: body.username, name: displayName }
  }

  async loginLocalAccount(rawBody: unknown): Promise<{
    subject: string
    username: string
    name: string
  }> {
    const body = LoginLocalAccountSchema.parse(rawBody)
    const { rows } = await this.ctx.pool.query(
      `SELECT subject, username, display_name, password_hash
       FROM customer_accounts
       WHERE username = $1`,
      [body.username],
    )
    const row = rows[0]
    if (!row) {
      throw new HttpError(401, 'invalid_credentials', 'Invalid username or password')
    }
    const ok = await verifyPassword(body.password, String(row.password_hash))
    if (!ok) {
      throw new HttpError(401, 'invalid_credentials', 'Invalid username or password')
    }
    return {
      subject: String(row.subject),
      username: String(row.username),
      name: String(row.display_name),
    }
  }

}
