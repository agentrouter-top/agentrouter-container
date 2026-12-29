// Auth, session, invite gate, credits, billing plans, organizations & payment API helpers.

import { apiFetch, generateIdempotencyKey } from './http-core.js'

export async function getDefinition() {
  return apiFetch('/api/container/v1/definition')
}

export async function getMe() {
  return apiFetch('/api/container/v1/me')
}

export async function ensureGuestSession() {
  return apiFetch('/api/container/v1/auth/guest', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  })
}

export async function loginLocalAccount(username, password) {
  return apiFetch('/api/container/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
}

export async function registerLocalAccount({ username, password, name, bindGuest = true }) {
  return apiFetch('/api/container/v1/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username,
      password,
      name: name || undefined,
      bindGuest,
    }),
  })
}

export async function createDevSession(subject, name) {
  return apiFetch('/api/container/v1/auth/session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ subject, name: name || undefined }),
  })
}

export async function logout() {
  return apiFetch('/api/container/v1/auth/logout', { method: 'POST' })
}

export async function redeemInviteCode(code) {
  return apiFetch('/api/auth/redeem-invite', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: String(code || '').trim() }),
  })
}

export async function getCredits() {
  return apiFetch('/api/container/v1/credits')
}

export async function getBillingSummary() {
  return apiFetch('/api/container/v1/billing/summary')
}

export async function subscribeMonthlyPlan({
  planId,
  billingAccountId,
  simulated = false,
  idempotencyKey,
}) {
  return apiFetch('/api/container/v1/billing/subscriptions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      planId,
      ...(billingAccountId ? { billingAccountId } : {}),
      simulated: Boolean(simulated),
      idempotencyKey: idempotencyKey || generateIdempotencyKey('sub'),
    }),
  })
}

export async function createBillingOrganization({ name, switchContext = true }) {
  return apiFetch('/api/container/v1/billing/organizations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, switchContext }),
  })
}

export async function switchBillingContext(billingAccountId) {
  return apiFetch('/api/container/v1/billing/context', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ billingAccountId }),
  })
}

export async function listOrganizationMembers(orgId) {
  return apiFetch(`/api/container/v1/billing/organizations/${encodeURIComponent(orgId)}/members`)
}

export async function addOrganizationMember(
  orgId,
  { subject, displayName, role = 'member', monthlyTokenLimit = null },
) {
  return apiFetch(`/api/container/v1/billing/organizations/${encodeURIComponent(orgId)}/members`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      subject,
      ...(displayName ? { displayName } : {}),
      role,
      monthlyTokenLimit,
    }),
  })
}

export async function updateOrganizationMember(orgId, memberSubject, patch) {
  return apiFetch(
    `/api/container/v1/billing/organizations/${encodeURIComponent(orgId)}/members/${encodeURIComponent(memberSubject)}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    },
  )
}

export async function getOrganizationUsage(orgId, period) {
  const qs = period ? `?period=${encodeURIComponent(period)}` : ''
  return apiFetch(`/api/container/v1/billing/organizations/${encodeURIComponent(orgId)}/usage${qs}`)
}

export async function topUpOrganization(
  orgId,
  { amountCredits, reason, simulated = true, idempotencyKey },
) {
  return apiFetch(`/api/container/v1/billing/organizations/${encodeURIComponent(orgId)}/topup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      amountCredits,
      ...(reason ? { reason } : {}),
      simulated,
      idempotencyKey: idempotencyKey || generateIdempotencyKey('org_topup'),
    }),
  })
}

export async function simulatedWalletTopUp({ amountCredits, billingAccountId, reason, idempotencyKey }) {
  return apiFetch('/api/container/v1/billing/topup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      amountCredits,
      ...(billingAccountId ? { billingAccountId } : {}),
      ...(reason ? { reason } : {}),
      idempotencyKey: idempotencyKey || generateIdempotencyKey('sim_topup'),
    }),
  })
}

export async function createTopUpOrder({ amountYuan, paymentType, idempotencyKey }) {
  return apiFetch('/api/container/v1/credits/topup-orders', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      amountYuan,
      paymentType,
      idempotencyKey: idempotencyKey || generateIdempotencyKey('epay_order'),
    }),
  })
}

export async function getTopUpOrder(orderId) {
  return apiFetch(`/api/container/v1/credits/topup-orders/${encodeURIComponent(orderId)}`)
}

export async function devSelfTopUp({ amountCredits, reason, idempotencyKey }) {
  return apiFetch('/api/container/v1/credits/topup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      amountCredits,
      reason: reason || 'Dev instant self top-up',
      idempotencyKey: idempotencyKey || generateIdempotencyKey('dev_topup'),
    }),
  })
}

export async function devSimulatedCheckout({ projectId, cardId, paymentMethod, idempotencyKey }) {
  return apiFetch('/api/container/v1/payments/dev-simulated/checkout', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      projectId,
      cardId,
      paymentMethod: paymentMethod || 'wxpay',
      idempotencyKey: idempotencyKey || generateIdempotencyKey('devsim'),
    }),
  })
}
