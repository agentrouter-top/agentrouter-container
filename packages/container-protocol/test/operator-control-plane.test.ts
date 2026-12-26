import { describe, expect, it } from 'vitest'
import {
  BridgeExecutorHeartbeatRequestSchema,
  BridgeExecutorHeartbeatResponseSchema,
  OPERATOR_CONTROL_PLANE_SCHEMA_VERSION,
  OperatorAuditEntrySchema,
  OperatorGrantCreditsRequestSchema,
  OperatorIdempotencyKeySchema,
  OperatorLaneQuotaOverrideInputSchema,
  OperatorPatchProjectControlRequestSchema,
  OperatorPatchUserOverridesRequestSchema,
  OperatorReasonSchema,
} from '../src/index.ts'

describe('Operator Control Plane v1 Protocol DTOs', () => {
  it('enforces schemaVersion v1 and validates reason & idempotencyKey boundaries', () => {
    expect(OPERATOR_CONTROL_PLANE_SCHEMA_VERSION).toBe('v1')
    expect(OperatorReasonSchema.parse('  Enterprise pilot grant  ')).toBe('Enterprise pilot grant')
    expect(() => OperatorReasonSchema.parse('')).toThrow()
    expect(() => OperatorReasonSchema.parse('   ')).toThrow()
    expect(() => OperatorReasonSchema.parse('ok')).toThrow()
    expect(() => OperatorReasonSchema.parse('x'.repeat(501))).toThrow()

    expect(OperatorIdempotencyKeySchema.parse('onboard:alice/2026-12-26@v1')).toBe(
      'onboard:alice/2026-12-26@v1',
    )
    expect(() => OperatorIdempotencyKeySchema.parse('')).toThrow()
    expect(() => OperatorIdempotencyKeySchema.parse('has space')).toThrow()
    expect(() => OperatorIdempotencyKeySchema.parse('bad;key')).toThrow()
    expect(() => OperatorIdempotencyKeySchema.parse('k'.repeat(129))).toThrow()
  })

  it('rejects unknown keys strictly on mutating request schemas', () => {
    expect(() =>
      OperatorGrantCreditsRequestSchema.parse({
        amountCredits: 500,
        reason: 'Pilot top-up',
        isAdmin: true,
      }),
    ).toThrow()

    expect(() =>
      OperatorPatchUserOverridesRequestSchema.parse({
        maxActiveProjects: 10,
        reason: 'Raise project limit',
        extraField: 'boom',
      }),
    ).toThrow()

    expect(() =>
      OperatorPatchProjectControlRequestSchema.parse({
        releaseStaleLease: true,
        reason: 'Executor rebooted',
        unknownFlag: 1,
      }),
    ).toThrow()
  })

  it('requires at least one mutation field on overrides & project control requests', () => {
    expect(() =>
      OperatorPatchUserOverridesRequestSchema.parse({
        reason: 'No-op patch should fail',
      }),
    ).toThrow(/At least one override field/)

    expect(() =>
      OperatorPatchProjectControlRequestSchema.parse({
        reason: 'No-op control should fail',
      }),
    ).toThrow(/At least one control action/)

    expect(
      OperatorPatchUserOverridesRequestSchema.parse({
        maxActiveProjects: null,
        reason: 'Clear override back to default',
      }).maxActiveProjects,
    ).toBeNull()

    expect(
      OperatorPatchProjectControlRequestSchema.parse({
        status: 'archived',
        deliveryReleaseMode: 'manual_release',
        releaseStaleLease: true,
        reason: 'Archive stuck project and clear lease',
      }),
    ).toMatchObject({
      status: 'archived',
      deliveryReleaseMode: 'manual_release',
      releaseStaleLease: true,
    })
  })

  it('validates laneQuotaOverride cross-field constraints strictly', () => {
    expect(
      OperatorLaneQuotaOverrideInputSchema.parse({
        reserveMode: 'percent_clamped',
        reservePercentBps: 1500,
        reserveMinCredits: 300,
        reserveMaxCredits: 1200,
        protectedLanes: ['frontdesk'],
        gatedLanes: ['worker', 'researcher'],
      }),
    ).toMatchObject({ reserveMinCredits: 300, reserveMaxCredits: 1200 })

    expect(() =>
      OperatorLaneQuotaOverrideInputSchema.parse({
        reserveMinCredits: 1000,
        reserveMaxCredits: 500,
      }),
    ).toThrow(/reserveMaxCredits must be >= reserveMinCredits/)

    expect(() =>
      OperatorLaneQuotaOverrideInputSchema.parse({
        protectedLanes: ['frontdesk'],
        gatedLanes: ['frontdesk', 'worker'],
      }),
    ).toThrow(/both protectedLanes and gatedLanes/)

    expect(() =>
      OperatorLaneQuotaOverrideInputSchema.parse({
        reserveCredits: 500,
        rogueField: 123,
      }),
    ).toThrow()
  })

  it('parses additive executor heartbeat metadata backward-compatibly', () => {
    const legacy = BridgeExecutorHeartbeatRequestSchema.parse({
      executorId: 'watch-node-1',
      activeRuns: 1,
      maxConcurrent: 3,
    })
    expect(legacy.pid).toBeUndefined()
    expect(legacy.runner).toBeUndefined()
    expect(legacy.bridgeVersion).toBeUndefined()

    const extended = BridgeExecutorHeartbeatRequestSchema.parse({
      executorId: 'watch-node-1',
      activeRuns: 2,
      maxConcurrent: 4,
      status: 'online',
      pid: 4242,
      runner: 'agy',
      bridgeVersion: '0.1.0',
    })
    expect(extended.pid).toBe(4242)
    expect(extended.runner).toBe('agy')

    const parsedResp = BridgeExecutorHeartbeatResponseSchema.parse({
      executorId: 'watch-node-1',
      status: 'online',
      activeRuns: 2,
      maxConcurrent: 4,
      pid: 4242,
      runner: 'agy',
      bridgeVersion: '0.1.0',
      lastSeenAt: new Date().toISOString(),
    })
    expect(parsedResp.pid).toBe(4242)

    const audit = OperatorAuditEntrySchema.parse({
      seq: 1,
      id: 'aud_0123456789ab',
      actor: 'token:ops-cli',
      actorKind: 'operator_token',
      action: 'credits.grant',
      targetType: 'user',
      targetId: 'usr_alice',
      beforeJson: { balanceCredits: 0 },
      afterJson: { balanceCredits: 500 },
      reason: 'Onboarding pilot grant',
      idempotencyKey: 'k-1',
      createdAt: new Date().toISOString(),
    })
    expect(audit.id).toBe('aud_0123456789ab')
  })
})
