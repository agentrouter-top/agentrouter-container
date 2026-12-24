import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  ANNOTATION_INTENTS,
  ANNOTATION_LOCATOR_KINDS,
  ANNOTATION_STATUSES,
  AnnotationPresetSchema,
  ArtifactAnchorSchema,
  ArtifactLocatorSchema,
  BID_DELIVERY_RECIPE_V1,
  BridgeAgentProfileResponseSchema,
  ContainerDefinitionSchema,
  CreateAnnotationBatchRequestSchema,
  CreateAnnotationRequestSchema,
  DEFAULT_FALLBACK_ANNOTATION_PRESETS,
  EventPayloadSchema,
  ListAnnotationsQuerySchema,
  ListAnnotationsResponseSchema,
  PostAgentEventInputSchema,
  ProjectAnnotationSchema,
  ProjectEventSchema,
  ResolveAnnotationsRequestSchema,
  ResolveAnnotationsResponseSchema,
  SaveDraftFileRequestSchema,
  SaveDraftFileResponseSchema,
  TRIAGE_DECISIONS,
  UpdateAnnotationRequestSchema,
  validateContainerManifest,
} from '../src/index.ts'

describe('container-protocol annotations, presets, event payloads & bridge profile schemas', () => {
  it('validates domain-agnostic ArtifactLocatorSchema across all 6 locator kinds and defaults', () => {
    expect(ANNOTATION_LOCATOR_KINDS).toEqual([
      'text_quote',
      'block',
      'page_region',
      'cell_range',
      'time_range',
      'custom',
    ])
    expect(ANNOTATION_INTENTS).toEqual([
      'revise',
      'clarify',
      'verify',
      'flag_risk',
      'approve',
      'custom',
    ])
    expect(ANNOTATION_STATUSES).toEqual([
      'open',
      'triaged',
      'in_progress',
      'resolved',
      'dismissed',
    ])
    expect(TRIAGE_DECISIONS).toEqual([
      'clarify',
      'batch',
      'parallel_dispatch',
      'auto_ack',
    ])

    const textLoc = ArtifactLocatorSchema.parse({
      kind: 'text_quote',
      exact: '99.99% uptime SLA',
      prefix: 'commits to ',
      suffix: ' across zones.',
      sectionTitle: '3.2 Service Levels',
    })
    expect(textLoc.kind).toBe('text_quote')

    const pageLoc = ArtifactLocatorSchema.parse({
      kind: 'page_region',
      page: 4,
      rect: { x: 0.1, y: 0.2, w: 0.5, h: 0.15 },
      sectionTitle: 'Page 4',
    })
    expect(pageLoc.page).toBe(4)

    const cellLoc = ArtifactLocatorSchema.parse({
      kind: 'cell_range',
      cellRef: 'Sheet1!B4:D12',
    })
    expect(cellLoc.cellRef).toBe('Sheet1!B4:D12')

    const timeLoc = ArtifactLocatorSchema.parse({
      kind: 'time_range',
      startMs: 12_000,
      endMs: 45_500,
    })
    expect(timeLoc.endMs).toBe(45_500)

    const anchor = ArtifactAnchorSchema.parse({
      targetId: 'fil_123',
      locator: textLoc,
    })
    expect(anchor.targetKind).toBe('file')
  })

  it('defaults AnnotationPresetSchema requiresComment to false and validates ContainerDefinition.annotationPresets uniqueness', () => {
    const preset = AnnotationPresetSchema.parse({
      id: 'verify_fact',
      label: '数据待核',
    })
    expect(preset.requiresComment).toBe(false)
    expect(preset.intent).toBe('revise')
    expect(preset.tone).toBe('accent')

    expect(DEFAULT_FALLBACK_ANNOTATION_PRESETS.map(p => p.id)).toEqual([
      'revise',
      'verify',
      'flag_risk',
      'approve',
    ])
    expect(DEFAULT_FALLBACK_ANNOTATION_PRESETS.every(p => p.requiresComment === false)).toBe(true)

    expect(BID_DELIVERY_RECIPE_V1.annotationPresets.map(p => p.id)).toEqual([
      'rewrite',
      'verify_fact',
      'risk_flag',
      'need_evidence',
      'confirm_ok',
    ])
    expect(BID_DELIVERY_RECIPE_V1.annotationPresets.every(p => p.requiresComment === false)).toBe(true)
    expect(validateContainerManifest(BID_DELIVERY_RECIPE_V1).valid).toBe(true)

    const dupManifest = ContainerDefinitionSchema.parse({
      id: 'dup-presets-v1',
      version: '1.0.0',
      name: 'Dup Presets',
      description: 'Container with duplicate preset ids.',
      branding: { title: 'Dup' },
      primitives: [{ id: 'collab_channel', enabled: true, tier: 'standard', config: {} }],
      intake: { fields: [] },
      annotationPresets: [
        { id: 'flag_a', label: 'Flag A' },
        { id: 'flag_a', label: 'Flag A Duplicate' },
      ],
    })
    const res = validateContainerManifest(dupManifest)
    expect(res.valid).toBe(false)
    expect(res.errors).toEqual(
      expect.arrayContaining([expect.stringContaining('Duplicate annotation preset id: flag_a')]),
    )
  })

  it('validates ProjectAnnotationSchema, timeline annotation events, and restricts PostAgentEventInputSchema to text|milestone|card', () => {
    const now = new Date().toISOString()
    const anchor = ArtifactAnchorSchema.parse({
      targetKind: 'file',
      targetId: 'fil_doc_1',
      locator: { kind: 'text_quote', exact: 'delivery schedule', sectionTitle: 'Section 5' },
    })

    const annotation = ProjectAnnotationSchema.parse({
      id: 'ann_001',
      projectId: 'prj_001',
      targetKind: 'file',
      targetId: 'fil_doc_1',
      anchor,
      presetId: 'verify_fact',
      presetLabel: '数据待核',
      intent: 'verify',
      createdBy: { role: 'customer', id: 'sub_1' },
      eventSeq: 7,
      createdAt: now,
      updatedAt: now,
    })
    expect(annotation.status).toBe('open')
    expect(annotation.comment).toBeNull()
    expect(annotation.batchId).toBeNull()

    const annPayload = EventPayloadSchema.parse({
      kind: 'annotation',
      annotationId: 'ann_001',
      presetId: 'verify_fact',
      presetLabel: '数据待核',
      intent: 'verify',
      anchor,
    })
    expect(annPayload.kind).toBe('annotation')

    const batchPayload = EventPayloadSchema.parse({
      kind: 'annotation_batch',
      batchId: 'bat_001',
      annotationIds: ['ann_001', 'ann_002'],
      triageDecision: 'batch',
    })
    expect(batchPayload.kind).toBe('annotation_batch')

    const resolvePayload = EventPayloadSchema.parse({
      kind: 'annotation_resolution',
      annotationIds: ['ann_001'],
      status: 'resolved',
      triageDecision: 'parallel_dispatch',
      specialistRole: 'compliance_auditor',
      note: 'Verified and updated section 5.',
    })
    expect(resolvePayload.kind).toBe('annotation_resolution')

    const wrappedEvent = ProjectEventSchema.parse({
      seq: 8,
      id: 'evt_8',
      projectId: 'prj_001',
      actor: { role: 'agent', id: 'agent_1' },
      createdAt: now,
      payload: resolvePayload,
    })
    expect(wrappedEvent.payload.kind).toBe('annotation_resolution')

    // PostAgentEventInputSchema MUST reject annotation/annotation_batch/annotation_resolution/card_response
    expect(PostAgentEventInputSchema.safeParse({ payload: annPayload }).success).toBe(false)
    expect(PostAgentEventInputSchema.safeParse({ payload: batchPayload }).success).toBe(false)
    expect(PostAgentEventInputSchema.safeParse({ payload: resolvePayload }).success).toBe(false)
    expect(
      PostAgentEventInputSchema.safeParse({
        payload: {
          kind: 'card_response',
          cardId: 'crd_1',
          cardType: 'approval_gate',
          action: 'approve',
        },
      }).success,
    ).toBe(false)
  })

  it('validates bridge agent-profile, annotation CRUD/resolve, and draft save schemas', () => {
    const emptyProfile = BridgeAgentProfileResponseSchema.parse({})
    expect(emptyProfile.recipe).toBeNull()
    expect(emptyProfile.isolationProfileId).toBeNull()

    const fullProfile = BridgeAgentProfileResponseSchema.parse({
      recipe: 'bid-delivery-v1',
      executionMode: 'local_bridge',
      isolationProfileId: 'team-alpha',
      bundleRef: 'https://cdn.example.com/bundles/alpha.md',
      bundleVersion: '1.2.0',
      checksum: 'a'.repeat(64),
      defaultRunner: 'agy',
      frontdeskModel: 'Gemini Helium (Low)',
      workerModel: 'Gemini Neon (High)',
      maxConcurrentSpecialists: 3,
      instructionsMarkdown: '# Instructions',
      updatedAt: new Date().toISOString(),
    })
    expect(fullProfile.maxConcurrentSpecialists).toBe(3)

    expect(ListAnnotationsQuerySchema.parse({ status: 'open' }).status).toBe('open')
    expect(ListAnnotationsResponseSchema.parse({ projectId: 'prj_1', annotations: [] }).annotations).toEqual([])
    expect(
      CreateAnnotationRequestSchema.parse({
        anchor: { targetId: 'fil_1', locator: { kind: 'block', blockPath: 'h2#scope' } },
        presetId: 'revise',
      }).metadata,
    ).toEqual({})
    expect(
      CreateAnnotationBatchRequestSchema.parse({
        items: [
          {
            anchor: { targetId: 'fil_1', locator: { kind: 'text_quote', exact: 'Clause A' } },
            presetId: 'verify',
          },
        ],
      }).items,
    ).toHaveLength(1)
    expect(UpdateAnnotationRequestSchema.parse({ status: 'triaged', triageDecision: 'clarify' }).status).toBe('triaged')
    expect(
      ResolveAnnotationsRequestSchema.parse({
        annotationIds: ['ann_1'],
        status: 'resolved',
      }).annotationIds,
    ).toEqual(['ann_1'])
    expect(
      ResolveAnnotationsResponseSchema.parse({
        annotations: [],
        event: {
          seq: 1,
          id: 'evt_1',
          projectId: 'prj_1',
          actor: { role: 'agent', id: 'a1' },
          createdAt: new Date().toISOString(),
          payload: { kind: 'annotation_resolution', annotationIds: ['ann_1'], status: 'resolved' },
        },
      }).deduplicated,
    ).toBe(false)

    const saveDraft = SaveDraftFileRequestSchema.parse({
      content: '# Updated Draft',
      expectedSha256: 'b'.repeat(64),
    })
    expect(saveDraft.createWorkingCopy).toBe(true)
    expect(
      SaveDraftFileResponseSchema.parse({
        file: {
          id: 'fil_draft',
          projectId: 'prj_1',
          subject: 'sub_1',
          area: 'working',
          path: 'working-drafts/draft.md',
          filename: 'draft.md',
          mimeType: 'text/markdown',
          bytes: 15,
          sha256: 'c'.repeat(64),
          uploadedBy: 'customer',
          createdAt: new Date().toISOString(),
        },
        forkedFromArea: 'deliverables',
      }).forkedFromArea,
    ).toBe('deliverables')
  })

  it('keeps core protocol schemas 100% domain-agnostic (zero document/tender-specific strings)', async () => {
    const coreFiles = [
      'actors.ts',
      'annotations.ts',
      'events.ts',
      'catalog.ts',
      'bridge.ts',
      'cards.ts',
      'domain.ts',
    ]
    const forbidden = /\b(bid|tender|tiptap|docx|pdf)\b|标书/i
    for (const file of coreFiles) {
      const content = await readFile(path.resolve(import.meta.dirname, '../src', file), 'utf8')
      expect(content, `${file} must not contain domain-specific terms`).not.toMatch(forbidden)
    }
  })
})
