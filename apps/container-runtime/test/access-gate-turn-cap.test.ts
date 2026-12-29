import { describe, expect, it } from 'vitest'
import type { Pool } from 'pg'
import { BID_DELIVERY_RECIPE_V1 } from '@agentrouter-top/container-protocol'
import { AiAccessGateService } from '../server/access-gate.ts'
import type { AuthService } from '../server/auth.ts'
import { loadRuntimeConfig, type AiAccessGateConfig, type RuntimeConfig } from '../server/config.ts'
import { HttpError } from '../server/errors.ts'
import { createContainerRuntimeServer } from '../server/http.ts'
import type { ContainerStore } from '../server/store.ts'

interface MockGateDbState {
  projectTurns: number
  accountTokens: number
  hasCreditBalance: boolean
  hasActiveSubscription: boolean
  dailyTokenCapExempt: boolean
  usernameBySubject: Record<string, string>
  projectBillingAccountId?: string | null
}

function createMockGatePool(state: MockGateDbState): Pool {
  return {
    query: async (sql: string, params: unknown[] = []) => {
      if (sql.includes('FROM tenant_operator_overrides')) {
        return { rows: [{ daily_token_cap_exempt: state.dailyTokenCapExempt }] }
      }
      if (sql.includes('FROM customer_accounts')) {
        const subj = String(params[0] ?? '')
        return state.usernameBySubject[subj] ? { rows: [{ username: state.usernameBySubject[subj] }] } : { rows: [] }
      }
      if (sql.includes('AS has_credit_balance')) {
        return {
          rows: [
            {
              has_credit_balance: state.hasCreditBalance,
              has_active_subscription: state.hasActiveSubscription,
            },
          ],
        }
      }
      if (sql.includes('FROM project_usage_reports')) {
        return { rows: [{ used: state.accountTokens }] }
      }
      if (sql.includes('FROM project_events')) {
        return { rows: [{ turns: state.projectTurns }] }
      }
      if (sql.includes('SELECT billing_account_id FROM projects')) {
        return state.projectBillingAccountId
          ? { rows: [{ billing_account_id: state.projectBillingAccountId }] }
          : { rows: [] }
      }
      return { rows: [] }
    },
  } as unknown as Pool
}

function makeGateService(
  pool: Pool,
  overrides: Partial<AiAccessGateConfig> = {},
): AiAccessGateService {
  const cfg: AiAccessGateConfig = {
    mode: 'open',
    allowlistAccounts: [],
    inviteCodes: [],
    rateLimitTurnsPerMinute: 0,
    rateLimitIpTurnsPerMinute: 0,
    concurrentTurnLockEnabled: false,
    inFlightTurnTtlSeconds: 180,
    dailyAccountTokenCap: 0,
    paidDailyAccountTokenCap: 0,
    dailyProjectTurnCap: 60,
    paidDailyProjectTurnCap: 0,
    globalDailyTokenCap: 0,
    ...overrides,
  }
  return new AiAccessGateService(
    pool,
    cfg,
    {
      container: BID_DELIVERY_RECIPE_V1,
      executionMode: 'local_bridge',
      containerAppId: 'xuzhang',
    },
    { enablePruneTimer: false },
  )
}

describe('Access Gate Tier 2b (DAILY_PROJECT_TURN_CAP & PAID_DAILY_PROJECT_TURN_CAP)', () => {
  it('1. parses PAID_DAILY_PROJECT_TURN_CAP defaults & explicit override and exposes it in buildPolicySnapshotRules', () => {
    const defCfg = loadRuntimeConfig({
      DATABASE_URL: 'postgres://localhost/test',
      BRIDGE_TOKEN: 'brg_turn_cap_def',
      DAILY_PROJECT_TURN_CAP: '60',
    })
    expect(defCfg.aiAccessGate.dailyProjectTurnCap).toBe(60)
    expect(defCfg.aiAccessGate.paidDailyProjectTurnCap).toBe(0)

    const customCfg = loadRuntimeConfig({
      DATABASE_URL: 'postgres://localhost/test',
      BRIDGE_TOKEN: 'brg_turn_cap_custom',
      DAILY_PROJECT_TURN_CAP: '60',
      PAID_DAILY_PROJECT_TURN_CAP: '250',
    })
    expect(customCfg.aiAccessGate.paidDailyProjectTurnCap).toBe(250)

    const gate = makeGateService(createMockGatePool({
      projectTurns: 0, accountTokens: 0, hasCreditBalance: false,
      hasActiveSubscription: false, dailyTokenCapExempt: false, usernameBySubject: {},
    }), customCfg.aiAccessGate)
    expect(gate.buildPolicySnapshotRules()).toMatchObject({
      dailyProjectTurnCap: 60,
      paidDailyProjectTurnCap: 250,
    })
  })

  it('2. blocks unfunded free-trial accounts at dailyProjectTurnCap with 429 DAILY_QUOTA_EXCEEDED', async () => {
    const pool = createMockGatePool({
      projectTurns: 60,
      accountTokens: 0,
      hasCreditBalance: false,
      hasActiveSubscription: false,
      dailyTokenCapExempt: false,
      usernameBySubject: {},
    })
    const gate = makeGateService(pool, { dailyProjectTurnCap: 60, paidDailyProjectTurnCap: 0 })

    await expect(
      gate.assertAiTurnAllowed({
        projectId: 'prj_free_1',
        subject: 'usr_free_1',
        clientIp: '127.0.0.1',
        isGuest: false,
        isOperator: false,
      }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(HttpError)
      const httpErr = err as HttpError
      expect(httpErr.status).toBe(429)
      expect(httpErr.code).toBe('DAILY_QUOTA_EXCEEDED')
      expect(httpErr.details).toMatchObject({
        scope: 'project_turns',
        tier: 'free_trial',
        used: 60,
        cap: 60,
      })
      return true
    })
  })

  it('3. exempts funded (credit balance > 0) and subscribed accounts when paidDailyProjectTurnCap === 0, and enforces explicit paidDailyProjectTurnCap > 0', async () => {
    const fundedPool = createMockGatePool({
      projectTurns: 120,
      accountTokens: 0,
      hasCreditBalance: true,
      hasActiveSubscription: false,
      dailyTokenCapExempt: false,
      usernameBySubject: {},
    })
    await expect(
      makeGateService(fundedPool, { dailyProjectTurnCap: 60, paidDailyProjectTurnCap: 0 }).assertAiTurnAllowed({
        projectId: 'prj_paid_1',
        subject: 'usr_funded_1',
        clientIp: '127.0.0.1',
        isGuest: false,
        isOperator: false,
      }),
    ).resolves.toMatchObject({ allowed: true })

    const subPool = createMockGatePool({
      projectTurns: 120,
      accountTokens: 0,
      hasCreditBalance: false,
      hasActiveSubscription: true,
      dailyTokenCapExempt: false,
      usernameBySubject: {},
    })
    await expect(
      makeGateService(subPool, { dailyProjectTurnCap: 60, paidDailyProjectTurnCap: 0 }).assertAiTurnAllowed({
        projectId: 'prj_sub_1',
        subject: 'usr_sub_1',
        clientIp: '127.0.0.1',
        isGuest: false,
        isOperator: false,
      }),
    ).resolves.toMatchObject({ allowed: true })

    await expect(
      makeGateService(subPool, { dailyProjectTurnCap: 60, paidDailyProjectTurnCap: 120 }).assertAiTurnAllowed({
        projectId: 'prj_sub_1',
        subject: 'usr_sub_1',
        clientIp: '127.0.0.1',
        isGuest: false,
        isOperator: false,
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const httpErr = err as HttpError
      expect(httpErr.status).toBe(429)
      expect(httpErr.code).toBe('DAILY_QUOTA_EXCEEDED')
      expect(httpErr.details).toMatchObject({
        scope: 'project_turns',
        tier: 'paid',
        used: 120,
        cap: 120,
      })
      return true
    })
  })

  it('4. honors Store platform_shared active monthly pass / active pool via createContainerRuntimeServer wiring (0 local credits/subscriptions)', async () => {
    const dbState: MockGateDbState = {
      projectTurns: 85,
      accountTokens: 10_000_000,
      hasCreditBalance: false,
      hasActiveSubscription: false,
      dailyTokenCapExempt: false,
      usernameBySubject: {},
      projectBillingAccountId: 'bac_p_monthly',
    }
    const pool = createMockGatePool(dbState)
    const gate = makeGateService(pool, {
      dailyAccountTokenCap: 5_000_000,
      paidDailyAccountTokenCap: 0,
      dailyProjectTurnCap: 60,
      paidDailyProjectTurnCap: 0,
    })

    let activeStoreSnap: Record<string, unknown> = {
      activePlan: { planId: 'month-2', planLabel: '巡航月卡' },
      pools: [{ poolId: 'pol_1', planKind: 'monthly_pool', remainingAmount: 1200, expiresAt: null }],
      wallet: { effectiveTotalBalancePoints: 0 },
    }
    const mockStore = {
      pool,
      eventsBus: { on: () => {}, off: () => {}, emit: () => {} },
      billingAuthority: {
        mode: 'platform_shared',
        getBillingSnapshot: async () => activeStoreSnap,
      },
    } as unknown as ContainerStore

    createContainerRuntimeServer({
      config: {
        port: 0, host: '127.0.0.1', webDir: '/tmp', authMode: 'dev_header',
        operatorSubjects: [], executionMode: 'local_bridge', containerAppId: 'xuzhang',
        aiAccessGate: { mode: 'open' }, container: BID_DELIVERY_RECIPE_V1,
      } as unknown as RuntimeConfig,
      store: mockStore,
      auth: { authMode: 'dev_header' } as unknown as AuthService,
      accessGate: gate,
    })

    await expect(
      gate.assertAiTurnAllowed({
        projectId: 'prj_store_1',
        subject: 'usr_monthly_1',
        clientIp: '127.0.0.1',
        isGuest: false,
        isOperator: false,
      }),
    ).resolves.toMatchObject({ allowed: true })

    // Expired pool & 0 balance -> Tier 2b blocks with scope='project_turns', tier='free_trial'
    dbState.accountTokens = 0
    activeStoreSnap = {
      activePlan: null,
      pools: [{ poolId: 'pol_exp', planKind: 'trial_welcome', remainingAmount: 200, expiresAt: '2020-01-01T00:00:00.000Z' }],
      wallet: { effectiveTotalBalancePoints: 0 },
    }
    await expect(
      gate.assertAiTurnAllowed({
        projectId: 'prj_store_1',
        subject: 'usr_exhausted_1',
        clientIp: '127.0.0.1',
        isGuest: false,
        isOperator: false,
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const httpErr = err as HttpError
      expect(httpErr.status).toBe(429)
      expect(httpErr.code).toBe('DAILY_QUOTA_EXCEEDED')
      expect(httpErr.details).toMatchObject({ scope: 'project_turns', tier: 'free_trial', used: 85, cap: 60 })
      return true
    })
  })

  it('5. exempts operators, allowlisted accounts (subject & username), and daily_token_cap_exempt overrides from both free & paid turn caps', async () => {
    const baseState: MockGateDbState = {
      projectTurns: 999,
      accountTokens: 0,
      hasCreditBalance: false,
      hasActiveSubscription: false,
      dailyTokenCapExempt: false,
      usernameBySubject: { usr_vip_1: 'vip_founder' },
    }

    await expect(
      makeGateService(createMockGatePool(baseState), {
        dailyProjectTurnCap: 60,
        paidDailyProjectTurnCap: 100,
      }).assertAiTurnAllowed({
        projectId: 'prj_op_1',
        subject: 'usr_op_1',
        clientIp: '127.0.0.1',
        isGuest: false,
        isOperator: true,
      }),
    ).resolves.toMatchObject({ allowed: true })

    await expect(
      makeGateService(createMockGatePool(baseState), {
        allowlistAccounts: ['vip_founder'],
        dailyProjectTurnCap: 60,
        paidDailyProjectTurnCap: 100,
      }).assertAiTurnAllowed({
        projectId: 'prj_vip_1',
        subject: 'usr_vip_1',
        clientIp: '127.0.0.1',
        isGuest: false,
        isOperator: false,
      }),
    ).resolves.toMatchObject({ allowed: true })

    await expect(
      makeGateService(createMockGatePool({ ...baseState, dailyTokenCapExempt: true }), {
        dailyProjectTurnCap: 60,
        paidDailyProjectTurnCap: 100,
      }).assertAiTurnAllowed({
        projectId: 'prj_ov_1',
        subject: 'usr_ov_1',
        clientIp: '127.0.0.1',
        isGuest: false,
        isOperator: false,
      }),
    ).resolves.toMatchObject({ allowed: true })
  })
})
