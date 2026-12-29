// PostgreSQL invite code seeding, redemption status check, and transactional redemption
// for the Public AI Access Gate.
import type { Pool } from 'pg'
import type { AiInviteCodeSeed } from '../config.ts'
import { withTransaction } from '../db.ts'
import { HttpError } from '../errors.ts'
import type { RedeemInviteResult } from './types.ts'

export async function syncConfiguredInviteCodes(
  pool: Pool,
  inviteCodes: AiInviteCodeSeed[],
): Promise<void> {
  if (inviteCodes.length === 0) return
  for (const seed of inviteCodes) {
    const normalized = seed.code.trim().toUpperCase()
    if (!normalized) continue
    await pool.query(
      `INSERT INTO ai_invite_codes (code, max_uses, label, active, updated_at)
       VALUES ($1, $2, 'env-configured', TRUE, NOW())
       ON CONFLICT (code) DO UPDATE
         SET max_uses = GREATEST(ai_invite_codes.max_uses, EXCLUDED.max_uses),
             active = TRUE,
             updated_at = NOW()`,
      [normalized, seed.maxUses],
    )
  }
}

export async function hasRedeemedInvite(pool: Pool, subject: string): Promise<boolean> {
  const res = await pool.query(
    `SELECT code FROM ai_invite_redemptions WHERE subject = $1`,
    [subject],
  )
  return Boolean(res.rows[0])
}

export async function redeemInviteCode(
  pool: Pool,
  subject: string,
  rawCode: string,
): Promise<RedeemInviteResult> {
  const code = rawCode.trim().toUpperCase()
  if (!code || code.length > 64) {
    throw new HttpError(400, 'INVALID_INVITE_CODE', '请输入有效的邀请码')
  }

  return withTransaction(pool, async (client) => {
    const existingRedemption = await client.query(
      `SELECT code FROM ai_invite_redemptions WHERE subject = $1`,
      [subject],
    )
    if (existingRedemption.rows[0]) {
      const prevCode = String(existingRedemption.rows[0].code)
      const codeRow = await client.query(
        `SELECT max_uses, used_count FROM ai_invite_codes WHERE code = $1`,
        [prevCode],
      )
      const remainingUses = codeRow.rows[0]
        ? Math.max(0, Number(codeRow.rows[0].max_uses) - Number(codeRow.rows[0].used_count))
        : 0
      return {
        redeemed: true,
        alreadyRedeemed: true,
        code: prevCode,
        subject,
        remainingUses,
      }
    }

    const codeRes = await client.query(
      `SELECT * FROM ai_invite_codes WHERE code = $1 FOR UPDATE`,
      [code],
    )
    const row = codeRes.rows[0]
    if (!row || row.active !== true) {
      throw new HttpError(400, 'INVALID_INVITE_CODE', '邀请码无效或已停用，请检查后重试')
    }
    if (row.expires_at && Date.parse(String(row.expires_at)) <= Date.now()) {
      throw new HttpError(400, 'INVITE_CODE_EXPIRED', '该邀请码已过期')
    }
    const maxUses = Number(row.max_uses)
    const usedCount = Number(row.used_count)
    if (usedCount >= maxUses) {
      throw new HttpError(409, 'INVITE_CODE_EXHAUSTED', '该邀请码名额已用完')
    }

    await client.query(
      `UPDATE ai_invite_codes
       SET used_count = used_count + 1, updated_at = NOW()
       WHERE code = $1`,
      [code],
    )
    await client.query(
      `INSERT INTO ai_invite_redemptions (subject, code, redeemed_at)
       VALUES ($1, $2, NOW())`,
      [subject, code],
    )

    return {
      redeemed: true,
      alreadyRedeemed: false,
      code,
      subject,
      remainingUses: Math.max(0, maxUses - (usedCount + 1)),
    }
  })
}
