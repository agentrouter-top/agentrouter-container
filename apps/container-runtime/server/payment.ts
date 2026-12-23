import { createHash, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'

export const CreateTopUpOrderBodySchema = z.object({
  amountYuan: z.number().finite().positive().max(100_000),
  paymentType: z.enum(['alipay', 'wxpay']).default('alipay'),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
})
export type CreateTopUpOrderBody = z.infer<typeof CreateTopUpOrderBodySchema>

export interface EpayConfig {
  url: string
  pid: string
  key: string
}

export class EpaySigningError extends Error {}

export function loadEpayConfig(
  env: Record<string, string | undefined> = process.env,
): EpayConfig | undefined {
  const url = env.EPAY_URL?.trim().replace(/\/+$/, '')
  const pid = env.EPAY_PID?.trim()
  const key = env.EPAY_KEY?.trim()
  if (!url || !pid || !key) {
    return undefined
  }
  return { url, pid, key }
}

export function signingString(params: Record<string, string | number | undefined | null>): string {
  const keys = Object.keys(params)
    .filter(
      (key) =>
        key !== 'sign' &&
        key !== 'sign_type' &&
        params[key] !== '' &&
        params[key] !== undefined &&
        params[key] !== null,
    )
    .sort()
  return keys
    .map((key) => {
      const value = String(params[key])
      if (key === '' || /[&=]/.test(key)) {
        throw new EpaySigningError(`parameter name ${JSON.stringify(key)} cannot be signed`)
      }
      if (value.includes('&')) {
        throw new EpaySigningError(`parameter ${key} contains '&' in its value`)
      }
      return `${key}=${value}`
    })
    .join('&')
}

export function epaySign(
  params: Record<string, string | number | undefined | null>,
  key: string,
): string {
  return createHash('md5').update(signingString(params) + key, 'utf8').digest('hex')
}

export function epayVerify(
  params: Record<string, string | number | undefined | null>,
  key: string,
): boolean {
  const received = typeof params.sign === 'string' ? params.sign.trim().toLowerCase() : ''
  if (!/^[0-9a-f]{32}$/.test(received)) return false
  let expectedHex: string
  try {
    expectedHex = epaySign(params, key)
  } catch {
    return false
  }
  const expected = Buffer.from(expectedHex, 'hex')
  const actual = Buffer.from(received, 'hex')
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}

export function epaySigned(
  params: Record<string, string | number | undefined | null>,
  key: string,
): Record<string, string> {
  const clean: Record<string, string> = {}
  for (const [k, value] of Object.entries(params)) {
    if (value !== '' && value !== undefined && value !== null) {
      clean[k] = String(value)
    }
  }
  return {
    ...clean,
    sign: epaySign(clean, key),
    sign_type: 'MD5',
  }
}

export function epayMoneyCents(value: string): number | null {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)(\.[0-9]{1,2})?$/.test(value)) {
    return null
  }
  const [yuan, fraction = ''] = value.split('.')
  const cents = Number(yuan) * 100 + Number(fraction.padEnd(2, '0') || '0')
  return Number.isSafeInteger(cents) && cents > 0 ? cents : null
}

export function formatYuan(amountCents: number): string {
  const cents = Math.round(Number(amountCents))
  return `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`
}

export function buildEpayCheckoutUrl(input: {
  epay: EpayConfig
  publicBaseUrl: string
  orderId: string
  outTradeNo: string
  paymentType: 'alipay' | 'wxpay'
  amountFen: number
  productName: string
}): string {
  const safeName = input.productName.replace(/&/g, ' ').trim() || 'Container Credits'
  const notifyUrl = `${input.publicBaseUrl}/api/container/v1/payments/epay/notify`
  const returnUrl = `${input.publicBaseUrl}/?topupOrder=${encodeURIComponent(input.orderId)}`
  const signed = epaySigned(
    {
      pid: input.epay.pid,
      type: input.paymentType,
      out_trade_no: input.outTradeNo,
      notify_url: notifyUrl,
      return_url: returnUrl,
      name: safeName,
      money: formatYuan(input.amountFen),
    },
    input.epay.key,
  )
  const qs = new URLSearchParams(signed).toString()
  return `${input.epay.url}/submit.php?${qs}`
}
