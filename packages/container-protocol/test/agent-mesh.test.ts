import { describe, expect, it } from 'vitest'
import {
  CANONICAL_MESH_TOPICS,
  CreateMeshPeerLinkRequestSchema,
  EndpointUriSchema,
  MESH_ENVELOPE_MAX_BYTES,
  MESH_MAX_HOPS_HARD_CAP,
  MESH_MAX_TRACE_MESSAGES,
  MeshSendRequestSchema,
  PlatformSignalSchema,
  PlatformSignalTopicSchema,
  formatEndpointUri,
  parseEndpointUri,
  parseMeshPeerLinkUri,
  tryParseEndpointUri,
  uriMatchesPeerLinkPattern,
} from '../src/index.ts'

describe('container-protocol agent-mesh URI grammar & schemas', () => {
  it('round-trips all 5 canonical Endpoint URI schemes deterministically', () => {
    const cases = [
      {
        uri: 'agent://project/prj_9a1b2c3d/frontdesk',
        expected: {
          scheme: 'agent',
          kind: 'project_agent',
          projectId: 'prj_9a1b2c3d',
          role: 'frontdesk',
        },
      },
      {
        uri: 'agent://project/prj_9a1b2c3d/specialist_1',
        expected: {
          scheme: 'agent',
          kind: 'project_agent',
          projectId: 'prj_9a1b2c3d',
          role: 'specialist_1',
        },
      },
      {
        uri: 'agent://platform/coordinator',
        expected: {
          scheme: 'agent',
          kind: 'platform_agent',
          agentId: 'coordinator',
        },
      },
      {
        uri: 'source://local%3Aalice/wechat_ilink/eep_a1b2c3d4e5f6',
        expected: {
          scheme: 'source',
          kind: 'external_source',
          tenantSubject: 'local:alice',
          sourceKind: 'wechat_ilink',
          endpointId: 'eep_a1b2c3d4e5f6',
        },
      },
      {
        uri: 'source://usr%40corp.com/url_ingest/eep_builtin',
        expected: {
          scheme: 'source',
          kind: 'external_source',
          tenantSubject: 'usr@corp.com',
          sourceKind: 'url_ingest',
          endpointId: 'eep_builtin',
        },
      },
      {
        uri: 'human://local%3Abob/web',
        expected: {
          scheme: 'human',
          kind: 'human',
          tenantSubject: 'local:bob',
          channel: 'web',
        },
      },
      {
        uri: 'system://ingest_batcher',
        expected: {
          scheme: 'system',
          kind: 'system',
          subsystem: 'ingest_batcher',
        },
      },
    ] as const

    for (const c of cases) {
      const parsed = parseEndpointUri(c.uri)
      expect(parsed).toMatchObject(c.expected)
      expect(formatEndpointUri(parsed)).toBe(c.uri)
      expect(EndpointUriSchema.parse(c.uri)).toBe(c.uri)
    }
  })

  it('rejects malformed, traversal, control-char, wildcard, and spoofed URIs', () => {
    const invalid = [
      '',
      'http://example.com',
      'agent://project/prj_1/frontdesk/',
      'agent://project/prj_1/*',
      'agent://project/prj_1/FrontDesk',
      'agent://project/../frontdesk',
      'agent://project/prj_1/frontdesk?x=1',
      'agent://project/prj_1/frontdesk#frag',
      'agent://project/prj_1/front desk',
      'agent://project/prj_1/front\ndesk',
      'agent://platform/ops/extra',
      'source://alice%2fbob/url_ingest/eep_1',
      'source://alice%5cbob/url_ingest/eep_1',
      'source://alice%00bob/url_ingest/eep_1',
      'source://../url_ingest/eep_1',
      'source://alice/unknown_kind/eep_1',
      'source://alice/url_ingest/',
      'human://alice/telegram',
      'system://ingest/batcher',
      'system://UPPER',
      `agent://project/${'a'.repeat(260)}/frontdesk`,
    ]

    for (const bad of invalid) {
      expect(() => parseEndpointUri(bad)).toThrow()
      expect(tryParseEndpointUri(bad)).toBeNull()
      expect(EndpointUriSchema.safeParse(bad).success).toBe(false)
    }
  })

  it('validates peer-link patterns including project role wildcards', () => {
    expect(parseMeshPeerLinkUri('agent://project/prj_a/*')).toEqual({
      kind: 'project_pattern',
      projectId: 'prj_a',
      role: '*',
      uri: 'agent://project/prj_a/*',
    })
    expect(
      uriMatchesPeerLinkPattern('agent://project/prj_a/frontdesk', 'agent://project/prj_a/*'),
    ).toBe(true)
    expect(
      uriMatchesPeerLinkPattern('agent://project/prj_b/frontdesk', 'agent://project/prj_a/*'),
    ).toBe(false)
    expect(
      uriMatchesPeerLinkPattern('agent://project/prj_a/specialist', 'agent://project/prj_a/frontdesk'),
    ).toBe(false)
    expect(() => parseMeshPeerLinkUri('source://alice/url_ingest/eep_1')).toThrow()
  })

  it('validates canonical mesh topics, hard caps, and backward-compatible PlatformSignal fields', () => {
    expect(MESH_ENVELOPE_MAX_BYTES).toBe(16_384)
    expect(MESH_MAX_HOPS_HARD_CAP).toBe(3)
    expect(MESH_MAX_TRACE_MESSAGES).toBe(12)

    for (const topic of CANONICAL_MESH_TOPICS) {
      expect(PlatformSignalTopicSchema.parse(topic)).toBe(topic)
    }

    const req = MeshSendRequestSchema.parse({
      fromUri: 'agent://project/prj_a/frontdesk',
      toUri: 'agent://project/prj_b/frontdesk',
      title: 'Cross-project handoff',
      summary: 'Budget sheet ready for review',
    })
    expect(req.topic).toBe('agent.mesh_message')
    expect(req.expectReply).toBe(false)
    expect(req.maxHops).toBe(3)
    expect(req.wakeupPolicy).toBe('when_idle')

    // Rejects maxHops > 3
    expect(
      MeshSendRequestSchema.safeParse({
        fromUri: 'agent://project/prj_a/frontdesk',
        toUri: 'agent://project/prj_b/frontdesk',
        title: 'Loop test',
        summary: 'Too many hops',
        maxHops: 4,
      }).success,
    ).toBe(false)

    // Validates CreateMeshPeerLinkRequest defaults & rejects wildcard/privileged topics (P0-2)
    const linkReq = CreateMeshPeerLinkRequestSchema.parse({
      sourceProjectId: 'prj_a',
      targetProjectId: 'prj_b',
    })
    expect(linkReq.bidirectional).toBe(true)
    expect(linkReq.maxWakeupPolicy).toBe('when_idle')
    expect(
      CreateMeshPeerLinkRequestSchema.safeParse({
        sourceProjectId: 'prj_a',
        targetProjectId: 'prj_b',
        allowedTopics: ['*'],
      }).success,
    ).toBe(false)
    expect(
      CreateMeshPeerLinkRequestSchema.safeParse({
        sourceProjectId: 'prj_a',
        targetProjectId: 'prj_b',
        allowedTopics: ['platform.agent_reply'],
      }).success,
    ).toBe(false)

    // Backward-compatible PlatformSignal parsing (both legacy without mesh cols and enriched with mesh cols)
    const now = '2026-12-27T04:00:00.000Z'
    const enriched = PlatformSignalSchema.parse({
      seq: 7,
      id: 'sig_0123456789ab',
      topic: 'agent.mesh_message',
      severity: 'medium',
      status: 'pending',
      source: 'agent_mcp',
      actorRole: 'agent',
      title: 'Peer ping',
      summary: 'Check section 2',
      untrustedTelemetry: true,
      fromUri: 'agent://project/prj_a/frontdesk',
      toUri: 'agent://project/prj_b/frontdesk',
      traceId: 'trc_0123456789abcdef',
      hopCount: 1,
      maxHops: 3,
      wakeupPolicy: 'when_idle',
      trustLevel: 'trusted_project',
      createdAt: now,
      updatedAt: now,
    })
    expect(enriched.fromUri).toBe('agent://project/prj_a/frontdesk')
    expect(enriched.hopCount).toBe(1)
    expect(enriched.trustLevel).toBe('trusted_project')
  })
})
