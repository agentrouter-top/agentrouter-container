// Persona Registry × Comms Bus Phase 1 canonical protocol contracts (SPEC.md §2–§4).
// Byte-compatible with `agentrouter-store/core/personas/contracts.ts`.
// Freeform Card-Format Markdown (`bodyMd`: 1..32,000 chars) + thin indexed metadata + strict secret rejection.
import { z } from 'zod'
import { INTERNAL_XML_TAG_GROUP } from './internal-xml-tags.ts'

// ---- Identifiers, Slugs & Safety Grammar ---------------------------------------------------------------

export const PERSONA_ID_REGEX = /^per_[0-9a-f]{12}$/
export const PERSONA_VERSION_ID_REGEX = /^prv_[0-9a-f]{12}$/
export const PERSONA_PROPOSAL_ID_REGEX = /^prp_[0-9a-f]{12}$/
export const PERSONA_BINDING_ID_REGEX = /^prb_[0-9a-f]{12}$/
export const PERSONA_SLUG_REGEX = /^[a-z0-9][a-z0-9_-]{1,63}$/
export const PERSONA_SHA256_REGEX = /^[0-9a-f]{64}$/

export const PERSONA_BODY_MIN_CHARS = 1
export const PERSONA_BODY_MAX_CHARS = 32_000
export const PERSONA_MATERIALIZED_PATH = 'working/00-facts/audience-persona.md'
export const PERSONA_MATERIALIZED_REL_PATH = '00-facts/audience-persona.md'
export const PERSONA_MATERIALIZED_MAX_BYTES = 65_536

const CONTROL_AND_BIDI_TEST_RE =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u202A-\u202E\u2066-\u2069]/

const PROMPT_SPOOF_TAG_TEST_RE =
  /<\/?(?:system|system_message|user_request|instructions|assistant|developer|tool_call|tool_result|prompt|platform_ops_reply)\b[^>]*>|<\|(?:im_start|im_end|system|user|assistant|endoftext)\|>|\[\/?INST\]/i

const INTERNAL_XML_TAG_TEST_RE = new RegExp(`<\\/?(?:${INTERNAL_XML_TAG_GROUP})\\b`, 'i')

const SECRET_DETECTION_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i,
  /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqps?):\/\/[^\s"'`<>)}\]]+/i,
  /\bAuthorization\s*:\s*(?:Bearer|Basic|Token)\s+\S+/i,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/i,
  /\bBasic\s+[A-Za-z0-9+/=]{8,}/i,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
  /\bsk-[A-Za-z0-9._-]{4,}\b/i,
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{8,}\b/i,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{12,}\b/i,
  /\bgithub_pat_[A-Za-z0-9_]{16,}\b/i,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/i,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /\b(?:ar_brg|ar_adm|ar_op|art|nap|whsec)_[A-Za-z0-9._-]{4,}\b/i,
  /\bard1\.[A-Za-z0-9._-]{12,}\b/,
  /\b(?:DATABASE_URL|API_KEY|X-API-KEY|X-ADMIN-TOKEN|X-OPERATOR-TOKEN|X-BRIDGE-TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|SECRET_KEY|SESSION_SECRET|BRIDGE_TOKEN|OPERATOR_TOKEN|ADMIN_TOKEN|WEBHOOK_SECRET|PASSWORD|PASSWD|PRIVATE_KEY|AUTHORIZATION|COOKIE|TOKEN|SECRET|AR_[A-Z0-9_]*(?:TOKEN|SECRET|KEY))\s*[:=]\s*[^\s"'`,;)}\]]+/i,
]

/**
 * Returns `true` when `raw` contains credentials/tokens, prompt-spoof wrappers,
 * internal XML tags, or control/bidi override characters.
 */
export function containsSecretMaterial(raw: string): boolean {
  if (!raw) return false
  if (CONTROL_AND_BIDI_TEST_RE.test(raw)) return true
  if (PROMPT_SPOOF_TAG_TEST_RE.test(raw)) return true
  if (INTERNAL_XML_TAG_TEST_RE.test(raw)) return true
  for (const re of SECRET_DETECTION_PATTERNS) {
    if (re.test(raw)) return true
  }
  return false
}

// ---- Enums ---------------------------------------------------------------------------------------------

export const PERSONA_SCOPES = ['platform', 'account', 'project'] as const
export const PersonaScopeSchema = z.enum(PERSONA_SCOPES)
export type PersonaScope = z.infer<typeof PersonaScopeSchema>

export const PERSONA_VERTICALS = ['doc', 'finance', 'legal', 'general'] as const
export const PersonaVerticalSchema = z.enum(PERSONA_VERTICALS)
export type PersonaVertical = z.infer<typeof PersonaVerticalSchema>

export const PERSONA_STATUSES = ['active', 'archived'] as const
export const PersonaStatusSchema = z.enum(PERSONA_STATUSES)
export type PersonaStatus = z.infer<typeof PersonaStatusSchema>

export const PERSONA_TARGET_TYPES = ['account', 'contact', 'thread', 'project'] as const
export const PersonaTargetTypeSchema = z.enum(PERSONA_TARGET_TYPES)
export type PersonaTargetType = z.infer<typeof PersonaTargetTypeSchema>

export const PERSONA_RELATIONS = [
  'primary_reviewer',
  'secondary_reviewer',
  'audience',
  'challenger',
  'counterparty',
  'owner_pref',
] as const
export const PersonaRelationSchema = z.enum(PERSONA_RELATIONS)
export type PersonaRelation = z.infer<typeof PersonaRelationSchema>

export const PERSONA_PROPOSAL_STATUSES = ['pending', 'approved', 'rejected'] as const
export const PersonaProposalStatusSchema = z.enum(PERSONA_PROPOSAL_STATUSES)
export type PersonaProposalStatus = z.infer<typeof PersonaProposalStatusSchema>

export const PERSONA_SUBMITTER_ROLES = ['customer', 'agent', 'operator', 'platform_agent'] as const
export const PersonaSubmitterRoleSchema = z.enum(PERSONA_SUBMITTER_ROLES)
export type PersonaSubmitterRole = z.infer<typeof PersonaSubmitterRoleSchema>

export const PERSONA_UPSERT_MODES = [
  'create',
  'new_version',
  'propose',
  'promote',
  'rollback',
] as const
export const PersonaUpsertModeSchema = z.enum(PERSONA_UPSERT_MODES)
export type PersonaUpsertMode = z.infer<typeof PersonaUpsertModeSchema>

export const PERSONA_BIND_ACTIONS = ['bind', 'unbind'] as const
export const PersonaBindActionSchema = z.enum(PERSONA_BIND_ACTIONS)
export type PersonaBindAction = z.infer<typeof PersonaBindActionSchema>

export const PERSONA_BACKEND_SOURCES = ['store_remote', 'local_fallback', 'local_only'] as const
export const PersonaBackendSourceSchema = z.enum(PERSONA_BACKEND_SOURCES)
export type PersonaBackendSource = z.infer<typeof PersonaBackendSourceSchema>

// ---- Primitive Schemas ---------------------------------------------------------------------------------

export const PersonaIdSchema = z
  .string()
  .trim()
  .regex(PERSONA_ID_REGEX, 'personaId must match per_<12-hex>')

export const PersonaVersionIdSchema = z
  .string()
  .trim()
  .regex(PERSONA_VERSION_ID_REGEX, 'versionId must match prv_<12-hex>')

export const PersonaProposalIdSchema = z
  .string()
  .trim()
  .regex(PERSONA_PROPOSAL_ID_REGEX, 'proposalId must match prp_<12-hex>')

export const PersonaBindingIdSchema = z
  .string()
  .trim()
  .regex(PERSONA_BINDING_ID_REGEX, 'bindingId must match prb_<12-hex>')

export const PersonaSlugSchema = z
  .string()
  .trim()
  .regex(PERSONA_SLUG_REGEX, 'slug must match ^[a-z0-9][a-z0-9_-]{1,63}$')
  .refine((v) => !containsSecretMaterial(v), 'slug must not contain secret material')

export const PersonaIdOrSlugSchema = z
  .string()
  .trim()
  .min(2)
  .max(64)
  .refine(
    (v) => PERSONA_ID_REGEX.test(v) || PERSONA_SLUG_REGEX.test(v),
    'idOrSlug must be a valid per_<12-hex> ID or lowercase slug',
  )
  .refine((v) => !containsSecretMaterial(v), 'idOrSlug must not contain secret material')

export const PersonaTagSchema = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .refine((v) => !containsSecretMaterial(v), 'tag must not contain secret or spoof material')

export const PersonaTagsSchema = z.array(PersonaTagSchema).max(20)

export const PersonaSafeTargetIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .refine((v) => !containsSecretMaterial(v), 'targetId must not contain secret or spoof material')

export const PersonaSafeRefIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine((v) => !containsSecretMaterial(v), 'reference ID must not contain secret material')

export const PersonaProvenanceSchema = z.object({
  sourceThreadId: PersonaSafeRefIdSchema.optional(),
  sourceSignalId: PersonaSafeRefIdSchema.optional(),
  sourceMessageId: PersonaSafeRefIdSchema.optional(),
  evidenceNote: z.string().trim().max(400).optional(),
})
export type PersonaProvenance = z.infer<typeof PersonaProvenanceSchema>

export const PersonaBodyMdSchema = z
  .string()
  .min(PERSONA_BODY_MIN_CHARS)
  .max(PERSONA_BODY_MAX_CHARS)
  .refine((v) => v.trim().length >= 1, 'bodyMd must not be blank')

export const PersonaSha256Schema = z
  .string()
  .regex(PERSONA_SHA256_REGEX, 'sha256 must be 64 lowercase hex characters')

// ---- Entity Schemas ------------------------------------------------------------------------------------

export const PersonaProfileSchema = z.object({
  id: PersonaIdSchema,
  slug: PersonaSlugSchema,
  scope: PersonaScopeSchema,
  subject: z.string().min(1).max(256).nullable(),
  projectId: z.string().min(1).max(128).nullable(),
  vertical: PersonaVerticalSchema,
  displayName: z.string().min(1).max(120),
  summary: z.string().max(400),
  tags: z.array(z.string().min(1).max(40)).max(20),
  parentPersonaId: PersonaIdSchema.nullable(),
  parentVersion: z.number().int().positive().nullable(),
  activeVersion: z.number().int().positive(),
  latestVersion: z.number().int().positive(),
  status: PersonaStatusSchema,
  createdBy: z.string().min(1).max(128),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
})
export type PersonaProfile = z.infer<typeof PersonaProfileSchema>

export const PersonaVersionSummarySchema = z.object({
  id: PersonaVersionIdSchema,
  personaId: PersonaIdSchema,
  version: z.number().int().positive(),
  sha256: PersonaSha256Schema,
  changeSummary: z.string().max(400),
  provenance: PersonaProvenanceSchema.default({}),
  scrubApplied: z.boolean().default(false),
  createdBy: z.string().min(1).max(128),
  createdAt: z.string().datetime(),
})
export type PersonaVersionSummary = z.infer<typeof PersonaVersionSummarySchema>

export const PersonaVersionSchema = PersonaVersionSummarySchema.extend({
  bodyMd: PersonaBodyMdSchema,
})
export type PersonaVersion = z.infer<typeof PersonaVersionSchema>

export const PersonaProposalSchema = z.object({
  id: PersonaProposalIdSchema,
  personaId: PersonaIdSchema,
  baseVersion: z.number().int().positive(),
  proposedBodyMd: PersonaBodyMdSchema,
  sha256: PersonaSha256Schema,
  changeSummary: z.string().min(1).max(400),
  provenance: PersonaProvenanceSchema.default({}),
  status: PersonaProposalStatusSchema,
  submittedByRole: PersonaSubmitterRoleSchema,
  submittedById: z.string().min(1).max(128),
  submittedSubject: z.string().min(1).max(256).nullable(),
  reviewedBy: z.string().min(1).max(128).nullable(),
  reviewNote: z.string().max(500).nullable(),
  promotedVersion: z.number().int().positive().nullable(),
  scrubApplied: z.boolean().default(false),
  createdAt: z.string().datetime(),
  reviewedAt: z.string().datetime().nullable(),
})
export type PersonaProposal = z.infer<typeof PersonaProposalSchema>

export const PersonaBindingSchema = z.object({
  id: PersonaBindingIdSchema,
  subject: z.string().min(1).max(256),
  targetType: PersonaTargetTypeSchema,
  targetId: z.string().min(1).max(256),
  relation: PersonaRelationSchema,
  personaId: PersonaIdSchema,
  pinnedVersion: z.number().int().positive().nullable(),
  note: z.string().max(300).nullable(),
  createdBy: z.string().min(1).max(128),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
})
export type PersonaBinding = z.infer<typeof PersonaBindingSchema>

export const ResolvedPersonaBindingSchema = PersonaBindingSchema.extend({
  persona: PersonaProfileSchema,
  effectiveVersion: z.number().int().positive(),
  activeVersion: z.number().int().positive(),
  latestVersion: z.number().int().positive(),
  hasNewerVersion: z.boolean(),
  effectiveSha256: PersonaSha256Schema,
  bodyMd: PersonaBodyMdSchema.optional(),
})
export type ResolvedPersonaBinding = z.infer<typeof ResolvedPersonaBindingSchema>

export const PersonaDiffSchema = z.object({
  personaId: PersonaIdSchema,
  fromVersion: z.number().int().positive(),
  toVersion: z.number().int().positive(),
  fromSha256: PersonaSha256Schema,
  toSha256: PersonaSha256Schema,
  unifiedDiff: z.string(),
  changed: z.boolean(),
})
export type PersonaDiff = z.infer<typeof PersonaDiffSchema>

// ---- 5 Bridge / MCP Tool Request & Response Schemas ----------------------------------------------------

export const BridgePersonaListQuerySchema = z.object({
  projectId: z.string().trim().min(1).max(128),
  scope: PersonaScopeSchema.optional(),
  vertical: PersonaVerticalSchema.optional(),
  tag: PersonaTagSchema.optional(),
  q: z.string().trim().max(120).optional(),
  includeArchived: z.boolean().default(false),
  limit: z.number().int().min(1).max(100).default(50),
})
export type BridgePersonaListQuery = z.input<typeof BridgePersonaListQuerySchema>

export const BridgePersonaListResponseSchema = z.object({
  ok: z.literal(true),
  backend: PersonaBackendSourceSchema,
  personas: z.array(PersonaProfileSchema),
  total: z.number().int().nonnegative(),
})
export type BridgePersonaListResponse = z.infer<typeof BridgePersonaListResponseSchema>

export const BridgePersonaGetQuerySchema = z.object({
  projectId: z.string().trim().min(1).max(128),
  idOrSlug: PersonaIdOrSlugSchema,
  version: z.number().int().positive().optional(),
  includeVersions: z.boolean().default(false),
  diffFrom: z.number().int().positive().optional(),
})
export type BridgePersonaGetQuery = z.input<typeof BridgePersonaGetQuerySchema>

export const BridgePersonaGetResponseSchema = z.object({
  ok: z.literal(true),
  backend: PersonaBackendSourceSchema,
  persona: PersonaProfileSchema,
  version: PersonaVersionSchema,
  versions: z.array(PersonaVersionSummarySchema).optional(),
  diff: PersonaDiffSchema.nullable().optional(),
})
export type BridgePersonaGetResponse = z.infer<typeof BridgePersonaGetResponseSchema>

export const BridgePersonaUpsertRequestBaseSchema = z.object({
  projectId: z.string().trim().min(1).max(128),
  mode: PersonaUpsertModeSchema,
  personaId: PersonaIdSchema.optional(),
  idOrSlug: PersonaIdOrSlugSchema.optional(),
  slug: PersonaSlugSchema.optional(),
  scope: PersonaScopeSchema.optional(),
  vertical: PersonaVerticalSchema.optional(),
  displayName: z.string().trim().min(1).max(120).optional(),
  summary: z.string().trim().max(400).optional(),
  tags: PersonaTagsSchema.optional(),
  bodyMd: PersonaBodyMdSchema.optional(),
  changeSummary: z.string().trim().max(400).optional(),
  parentPersonaId: PersonaIdSchema.optional(),
  parentVersion: z.number().int().positive().optional(),
  baseVersion: z.number().int().positive().optional(),
  targetVersion: z.number().int().positive().optional(),
  expectedLatestVersion: z.number().int().positive().optional(),
  activate: z.boolean().optional(),
  provenance: PersonaProvenanceSchema.optional(),
})

export function validateBridgePersonaUpsertInput(
  data: z.infer<typeof BridgePersonaUpsertRequestBaseSchema>,
  ctx: z.RefinementCtx,
): void {
  const targetRef = data.personaId ?? data.idOrSlug
  if (data.mode === 'create') {
    if (!data.slug) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['slug'],
        message: 'slug is required when mode="create"',
      })
    }
    if (!data.displayName) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['displayName'],
        message: 'displayName is required when mode="create"',
      })
    }
    if (!data.bodyMd) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['bodyMd'],
        message: 'bodyMd is required when mode="create"',
      })
    }
    return
  }

  if (!targetRef) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['personaId'],
      message: `personaId or idOrSlug is required when mode="${data.mode}"`,
    })
  }

  if (data.mode === 'new_version' && !data.bodyMd) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['bodyMd'],
      message: 'bodyMd is required when mode="new_version"',
    })
  }

  if (data.mode === 'propose') {
    if (!data.bodyMd) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['bodyMd'],
        message: 'bodyMd is required when mode="propose"',
      })
    }
    if (!data.changeSummary || data.changeSummary.trim().length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['changeSummary'],
        message: 'changeSummary (1..400 chars) is required when mode="propose"',
      })
    }
  }

  if ((data.mode === 'promote' || data.mode === 'rollback') && data.targetVersion === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['targetVersion'],
      message: `targetVersion is required when mode="${data.mode}"`,
    })
  }
}

export const BridgePersonaUpsertRequestSchema = BridgePersonaUpsertRequestBaseSchema.superRefine(
  validateBridgePersonaUpsertInput,
)
export type BridgePersonaUpsertRequest = z.input<typeof BridgePersonaUpsertRequestSchema>

export const BridgePersonaUpsertResponseSchema = z.object({
  ok: z.literal(true),
  backend: PersonaBackendSourceSchema,
  mode: PersonaUpsertModeSchema,
  persona: PersonaProfileSchema,
  version: PersonaVersionSchema.nullable().optional(),
  proposal: PersonaProposalSchema.nullable().optional(),
  signalId: z.string().min(1).max(64).nullable().optional(),
  scrubApplied: z.boolean().default(false),
})
export type BridgePersonaUpsertResponse = z.infer<typeof BridgePersonaUpsertResponseSchema>

export const BridgePersonaBindRequestBaseSchema = z.object({
  projectId: z.string().trim().min(1).max(128),
  action: PersonaBindActionSchema.default('bind'),
  targetType: PersonaTargetTypeSchema.default('project'),
  targetId: PersonaSafeTargetIdSchema.optional(),
  relation: PersonaRelationSchema.default('primary_reviewer'),
  personaId: PersonaIdOrSlugSchema.optional(),
  bindingId: PersonaBindingIdSchema.optional(),
  pinnedVersion: z.number().int().positive().nullable().optional(),
  note: z.string().trim().max(300).optional(),
})

export function validateBridgePersonaBindInput(
  data: z.infer<typeof BridgePersonaBindRequestBaseSchema>,
  ctx: z.RefinementCtx,
): void {
  if (data.action === 'bind' && !data.personaId) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['personaId'],
      message: 'personaId (per_* ID or slug) is required when action="bind"',
    })
  }
  if (data.action === 'unbind' && !data.bindingId && !data.personaId) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['personaId'],
      message: 'Either bindingId or personaId is required when action="unbind"',
    })
  }
  if (
    (data.targetType === 'contact' || data.targetType === 'thread') &&
    (!data.targetId || data.targetId.trim().length === 0) &&
    !(data.action === 'unbind' && data.bindingId)
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['targetId'],
      message: `targetId is required when targetType="${data.targetType}"`,
    })
  }
}

export const BridgePersonaBindRequestSchema = BridgePersonaBindRequestBaseSchema.superRefine(
  validateBridgePersonaBindInput,
)
export type BridgePersonaBindRequest = z.input<typeof BridgePersonaBindRequestSchema>

export const BridgePersonaBindResponseSchema = z.object({
  ok: z.literal(true),
  backend: PersonaBackendSourceSchema,
  action: PersonaBindActionSchema,
  binding: PersonaBindingSchema.nullable(),
  removed: z.boolean().optional(),
  resolved: ResolvedPersonaBindingSchema.nullable().optional(),
  materializedPath: z.string().min(1).max(256).nullable().optional(),
  sha256: PersonaSha256Schema.nullable().optional(),
  boundCount: z.number().int().nonnegative().optional(),
})
export type BridgePersonaBindResponse = z.infer<typeof BridgePersonaBindResponseSchema>

export const BridgePersonaBindingsQuerySchema = z.object({
  projectId: z.string().trim().min(1).max(128),
  targetType: PersonaTargetTypeSchema.optional(),
  targetId: PersonaSafeTargetIdSchema.optional(),
  relation: PersonaRelationSchema.optional(),
  includeBody: z.boolean().default(false),
})
export type BridgePersonaBindingsQuery = z.input<typeof BridgePersonaBindingsQuerySchema>

export const BridgePersonaBindingsResponseSchema = z.object({
  ok: z.literal(true),
  backend: PersonaBackendSourceSchema,
  bindings: z.array(ResolvedPersonaBindingSchema),
  materializedPath: z.string().min(1).max(256).nullable().optional(),
})
export type BridgePersonaBindingsResponse = z.infer<typeof BridgePersonaBindingsResponseSchema>
