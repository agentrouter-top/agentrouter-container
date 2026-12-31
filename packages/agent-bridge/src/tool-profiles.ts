// Role-Scoped Tool Profiles & Progressive Disclosure (`toolProfile` / `AR_TOOL_PROFILE`)
// + `container_tool_catalog` on-demand discovery tool.
// Zero external dependencies beyond `zod` — keeps full backward compatibility with `'full'` default.
import { z } from 'zod'

export const BRIDGE_TOOL_PROFILES = [
  'full',
  'frontdesk',
  'doc_specialist',
  'reviewer',
  'ops',
] as const
export type BridgeToolProfile = (typeof BRIDGE_TOOL_PROFILES)[number]
export const BridgeToolProfileSchema = z.enum(BRIDGE_TOOL_PROFILES)

export const BRIDGE_TOOL_GROUPS = [
  'lifecycle',
  'spaces',
  'messaging',
  'deliverables',
  'canvas_artifacts',
  'doc_engineering',
  'vault',
  'personas',
  'collaboration',
  'signals_mesh',
  'im',
  'pulse',
  'miniprogram_ops',
  'discovery',
] as const
export type BridgeToolGroup = (typeof BRIDGE_TOOL_GROUPS)[number]
export const BridgeToolGroupSchema = z.enum(BRIDGE_TOOL_GROUPS)

export interface ToolGroupMetadata {
  id: BridgeToolGroup
  title: string
  description: string
  tools: readonly string[]
}

export interface ProfileToolLike {
  name: string
  description: string
  inputSchema: z.ZodType
  jsonSchema: Record<string, unknown>
  execute: (rawArgs: unknown) => Promise<unknown>
}

export const TOOL_GROUP_METADATA: readonly ToolGroupMetadata[] = [
  {
    id: 'lifecycle',
    title: 'Project Lifecycle',
    description: 'Platform catalog inspection, project listing, space creation, lease claim/release, and event history.',
    tools: [
      'container_catalog', 'container_list_projects', 'container_claim_project',
      'container_release_project', 'container_get_events', 'container_create_space',
    ],
  },
  {
    id: 'spaces',
    title: 'Cloud-First Spaces & Sandbox I/O',
    description: 'Direct Cloud Space listing, reading, writing, patching, organizing, local fetch, and sandbox sync.',
    tools: [
      'container_sync_sandbox', 'container_get_spaces', 'container_space_list',
      'container_space_read', 'container_space_write', 'container_space_patch',
      'container_space_organize', 'container_space_fetch_local',
    ],
  },
  {
    id: 'messaging',
    title: 'Customer Messaging & Interactive Cards',
    description: 'Customer messages, UI components, structured cards, and reply waiting.',
    tools: ['container_wait_reply', 'container_post_message', 'container_post_card', 'container_emit_ui'],
  },
  {
    id: 'deliverables',
    title: 'Deliverable Publishing',
    description: 'Publishing finalized project deliverables with pre-publish Document CI gating.',
    tools: ['container_publish_deliverables'],
  },
  {
    id: 'canvas_artifacts',
    title: 'Canvas, Artifacts & Annotations',
    description: 'Artifact lifecycle, canvas focus control, customer feedback reporting, and annotation triage.',
    tools: [
      'container_artifact_upsert', 'container_artifact_list', 'container_artifact_archive',
      'container_canvas_focus', 'container_report_feedback', 'container_list_annotations',
      'container_update_annotation', 'container_resolve_annotations',
    ],
  },
  {
    id: 'doc_engineering',
    title: 'Document Engineering, CI & Office Verification',
    description: 'Modular assembly, declarative Document CI, linting, diagram rendering, Office verification, and structured doc transforms.',
    tools: [
      'container_doc_lint', 'container_xlsx_preserve_sheets', 'container_doc_assemble',
      'container_doc_ci_run', 'container_doc_diagram', 'container_office_render_verify',
      'container_office_verify_status', 'container_office_extract', 'container_docx_patch',
      'container_doc_diff', 'container_facts_ledger', 'container_doc_build',
    ],
  },
  {
    id: 'vault',
    title: 'Personal Vault (Layer 1 Read-Only References)',
    description: 'Vault retrieval, atomic read-only citation linking (vault-links.json), and vault knowledge proposals.',
    tools: ['container_propose_vault', 'container_vault_search', 'container_vault_link'],
  },
  {
    id: 'personas',
    title: 'Audience & Brand Personas',
    description: 'Listing, inspecting, upserting, and binding customer audience/evaluator persona cards.',
    tools: [
      'container_persona_list', 'container_persona_get', 'container_persona_upsert',
      'container_persona_bind', 'container_persona_bindings',
    ],
  },
  {
    id: 'collaboration',
    title: 'Multi-Agent Collaboration',
    description: 'Dispatching specialist workers and emitting structured team activity/handoff/challenge events.',
    tools: ['container_dispatch_specialist', 'container_post_team_event'],
  },
  {
    id: 'signals_mesh',
    title: 'Platform Signals, Mesh & External Channels',
    description: 'Platform signals, bidirectional ops threads, peer mesh messaging, and external channel replies.',
    tools: [
      'container_emit_signal', 'container_reply_platform_thread', 'container_read_platform_thread',
      'container_mesh_list_peers', 'container_mesh_send', 'container_reply_external_channel',
    ],
  },
  {
    id: 'im',
    title: 'Agent IM & Contacts',
    description: 'IM contacts, conversations, messages, and peer friend requests.',
    tools: [
      'container_im_contact_upsert', 'container_im_contact_list', 'container_im_send',
      'container_im_list_conversations', 'container_im_read_messages',
      'container_im_friend_request', 'container_im_friend_respond',
    ],
  },
  {
    id: 'pulse',
    title: 'Pulse Schedules',
    description: 'Scheduling, listing, and cancelling autonomous pulse wakeups.',
    tools: ['container_pulse_schedule', 'container_pulse_list', 'container_pulse_cancel'],
  },
  {
    id: 'miniprogram_ops',
    title: 'Mini-Program Delivery & Customer-Server Ops',
    description: 'WeChat Mini-Program preview/upload CI and approval-gated customer-server inspection, log tailing, and controlled execution.',
    tools: [
      'container_mp_preview', 'container_mp_upload',
      'container_ops_inspect', 'container_ops_logs', 'container_ops_execute',
      'container_ssh_workspace', 'container_web_deploy', 'container_git_workspace',
    ],
  },
  {
    id: 'discovery',
    title: 'Progressive Tool Discovery',
    description: 'On-demand inspection of all registered tools, role profiles, and schema token savings.',
    tools: ['container_tool_catalog'],
  },
] as const

export const TOOL_PROFILE_DESCRIPTIONS: Record<BridgeToolProfile, string> = {
  full: 'All registered Business Container MCP tools (100% backward-compatible default).',
  frontdesk:
    'Chat-first coordinator lane: project lifecycle, messaging/cards, canvas focus, personas, vault search, specialist dispatch, and discovery.',
  doc_specialist:
    'Document & deliverable production lane: Cloud Space I/O, modular doc assembly/CI/lint/diagrams, Office verify/transforms, vault linking, and publishing.',
  reviewer:
    'Independent review & QA lane: read-only space access, Document CI/lint/Office verify/diff, vault search, annotations, canvas focus, and feedback.',
  ops: 'Platform operations, Mini-Program delivery & customer-server ops lane: signals, ops threads, peer mesh, IM, pulse, Mini-Program CI, and server ops.',
}

export const TOOL_PROFILE_ALLOWLISTS: Record<
  Exclude<BridgeToolProfile, 'full'>,
  ReadonlySet<string>
> = {
  frontdesk: new Set([
    'container_catalog', 'container_list_projects', 'container_claim_project',
    'container_create_space', 'container_emit_ui',
    'container_release_project', 'container_get_events', 'container_wait_reply',
    'container_post_message', 'container_post_card', 'container_space_list',
    'container_space_read', 'container_canvas_focus', 'container_report_feedback',
    'container_persona_list', 'container_persona_get', 'container_persona_upsert',
    'container_persona_bind', 'container_persona_bindings', 'container_vault_search',
    'container_dispatch_specialist', 'container_post_team_event', 'container_tool_catalog',
  ]),
  doc_specialist: new Set([
    'container_emit_ui',
    'container_space_list', 'container_space_read', 'container_space_write',
    'container_space_patch', 'container_space_organize', 'container_space_fetch_local',
    'container_sync_sandbox', 'container_get_spaces', 'container_doc_assemble',
    'container_doc_ci_run', 'container_doc_lint', 'container_doc_diagram',
    'container_xlsx_preserve_sheets', 'container_office_render_verify',
    'container_office_verify_status', 'container_office_extract', 'container_docx_patch',
    'container_doc_diff', 'container_facts_ledger', 'container_doc_build',
    'container_vault_search', 'container_vault_link', 'container_publish_deliverables',
    'container_propose_vault', 'container_persona_get', 'container_persona_list',
    'container_persona_bindings', 'container_artifact_list', 'container_artifact_upsert',
    'container_list_annotations', 'container_post_team_event', 'container_tool_catalog',
  ]),
  reviewer: new Set([
    'container_space_list', 'container_space_read', 'container_space_fetch_local',
    'container_doc_ci_run', 'container_doc_lint', 'container_office_render_verify',
    'container_office_verify_status', 'container_office_extract',
    'container_doc_diff', 'container_facts_ledger',
    'container_vault_search', 'container_persona_get', 'container_persona_list',
    'container_persona_bindings', 'container_list_annotations', 'container_update_annotation',
    'container_resolve_annotations', 'container_canvas_focus', 'container_post_team_event',
    'container_report_feedback', 'container_tool_catalog',
  ]),
  ops: new Set([
    'container_emit_signal', 'container_read_platform_thread', 'container_reply_platform_thread',
    'container_mesh_list_peers', 'container_mesh_send', 'container_reply_external_channel',
    'container_im_contact_upsert', 'container_im_contact_list', 'container_im_send',
    'container_im_list_conversations', 'container_im_read_messages',
    'container_im_friend_request', 'container_im_friend_respond',
    'container_pulse_schedule', 'container_pulse_list', 'container_pulse_cancel',
    'container_report_feedback', 'container_list_projects', 'container_get_events',
    'container_mp_preview', 'container_mp_upload',
    'container_ops_inspect', 'container_ops_logs', 'container_ops_execute',
    'container_ssh_workspace', 'container_web_deploy', 'container_git_workspace',
    'container_tool_catalog',
  ]),
}

const TOOL_TO_GROUP_MAP = new Map<string, BridgeToolGroup>()
for (const group of TOOL_GROUP_METADATA) {
  for (const toolName of group.tools) {
    TOOL_TO_GROUP_MAP.set(toolName, group.id)
  }
}

export function getToolGroupForTool(toolName: string): BridgeToolGroup {
  return TOOL_TO_GROUP_MAP.get(toolName) ?? 'discovery'
}

export function isToolAllowedInProfile(toolName: string, profile: BridgeToolProfile): boolean {
  if (profile === 'full') return true
  return TOOL_PROFILE_ALLOWLISTS[profile].has(toolName)
}

export function getProfilesForTool(toolName: string): BridgeToolProfile[] {
  const result: BridgeToolProfile[] = ['full']
  for (const profile of ['frontdesk', 'doc_specialist', 'reviewer', 'ops'] as const) {
    if (TOOL_PROFILE_ALLOWLISTS[profile].has(toolName)) {
      result.push(profile)
    }
  }
  return result
}

/** Resolve active BridgeToolProfile: explicit arg -> `AR_TOOL_PROFILE` env -> `'full'`. */
export function resolveToolProfile(
  input?: string | null,
  env: Record<string, string | undefined> = process.env,
): BridgeToolProfile {
  const raw =
    typeof input === 'string' && input.trim().length > 0
      ? input.trim()
      : typeof env.AR_TOOL_PROFILE === 'string' && env.AR_TOOL_PROFILE.trim().length > 0
        ? env.AR_TOOL_PROFILE.trim()
        : 'full'

  const parsed = BridgeToolProfileSchema.safeParse(raw.toLowerCase())
  if (!parsed.success) {
    throw new Error(
      `Invalid tool profile "${raw}". Expected one of: ${BRIDGE_TOOL_PROFILES.join(', ')}.`,
    )
  }
  return parsed.data
}

/** Filter registered bridge tools for a given profile while preserving original registration order. */
export function filterBridgeToolsByProfile<T extends { name: string }>(
  tools: readonly T[],
  profile: BridgeToolProfile,
): T[] {
  if (profile === 'full') return [...tools]
  const allowlist = TOOL_PROFILE_ALLOWLISTS[profile]
  return tools.filter((tool) => allowlist.has(tool.name))
}

export interface SchemaBudgetEstimate {
  bytes: number
  estimatedTokens: number
}

export function estimateToolSchemaBudget(
  tools: readonly Pick<ProfileToolLike, 'name' | 'description' | 'jsonSchema'>[],
): SchemaBudgetEstimate {
  const serialized = JSON.stringify(
    tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.jsonSchema })),
  )
  const bytes = Buffer.byteLength(serialized, 'utf8')
  return { bytes, estimatedTokens: Math.ceil(bytes / 4) }
}

export const ContainerToolCatalogInputSchema = z.object({
  profile: BridgeToolProfileSchema.optional(),
  group: BridgeToolGroupSchema.optional(),
  query: z.string().trim().max(200).optional(),
  includeSchemas: z.boolean().default(false),
})
export type ContainerToolCatalogInput = z.input<typeof ContainerToolCatalogInputSchema>

function shortenDescription(desc: string, maxLen = 160): string {
  const oneLine = desc.replace(/\s+/g, ' ').trim()
  return oneLine.length <= maxLen ? oneLine : `${oneLine.slice(0, maxLen - 1).trimEnd()}…`
}

/** Create the `container_tool_catalog` progressive-disclosure MCP tool. */
export function createToolCatalogTool(
  getAllTools: () => readonly ProfileToolLike[],
  activeProfile: BridgeToolProfile,
): ProfileToolLike {
  const jsonSchema = z.toJSONSchema(ContainerToolCatalogInputSchema, {
    target: 'draft-2020-12',
  }) as Record<string, unknown>

  return {
    name: 'container_tool_catalog',
    description:
      'Progressive-disclosure catalog of all Business Container MCP tools. Inspect the active role-scoped toolProfile, schema token savings vs full, logical tool groups, and search/filter all platform tools on demand (optionally returning full JSON schemas).',
    inputSchema: ContainerToolCatalogInputSchema,
    jsonSchema,
    execute: async (rawArgs: unknown) => {
      const args = ContainerToolCatalogInputSchema.parse(rawArgs ?? {})
      const allTools = getAllTools()
      const activeTools = filterBridgeToolsByProfile(allTools, activeProfile)
      const fullBudget = estimateToolSchemaBudget(allTools)
      const activeBudget = estimateToolSchemaBudget(activeTools)
      const savedBytes = Math.max(0, fullBudget.bytes - activeBudget.bytes)
      const savedEstimatedTokens = Math.max(
        0,
        fullBudget.estimatedTokens - activeBudget.estimatedTokens,
      )
      const savedPct =
        fullBudget.bytes > 0 ? Number(((savedBytes / fullBudget.bytes) * 100).toFixed(1)) : 0

      const inspectedProfile = args.profile ?? 'full'
      const queryLower = args.query?.trim().toLowerCase() || null

      const filteredTools = allTools.filter((tool) => {
        if (!isToolAllowedInProfile(tool.name, inspectedProfile)) return false
        const groupId = getToolGroupForTool(tool.name)
        if (args.group && groupId !== args.group) return false
        if (queryLower) {
          const hay = `${tool.name} ${groupId} ${tool.description}`.toLowerCase()
          if (!hay.includes(queryLower)) return false
        }
        return true
      })

      const activeSet = new Set(activeTools.map((t) => t.name))
      const toolEntries = filteredTools.map((tool) => ({
        name: tool.name,
        group: getToolGroupForTool(tool.name),
        shortDescription: shortenDescription(tool.description),
        profiles: getProfilesForTool(tool.name),
        exposedInActiveProfile: activeSet.has(tool.name),
        ...(args.includeSchemas ? { inputSchema: tool.jsonSchema } : {}),
      }))

      const groups = TOOL_GROUP_METADATA.map((meta) => {
        const groupTools = toolEntries.filter((t) => t.group === meta.id)
        return {
          id: meta.id,
          title: meta.title,
          description: meta.description,
          toolCount: groupTools.length,
          tools: groupTools,
        }
      }).filter((g) => g.toolCount > 0)

      const availableProfiles = BRIDGE_TOOL_PROFILES.map((profileName) => ({
        profile: profileName,
        description: TOOL_PROFILE_DESCRIPTIONS[profileName],
        toolCount: filterBridgeToolsByProfile(allTools, profileName).length,
      }))

      return {
        activeProfile,
        inspectedProfile,
        totalToolCount: allTools.length,
        exposedToolCount: activeTools.length,
        matchedToolCount: toolEntries.length,
        schemaSavings: {
          fullBytes: fullBudget.bytes,
          fullEstimatedTokens: fullBudget.estimatedTokens,
          activeBytes: activeBudget.bytes,
          activeEstimatedTokens: activeBudget.estimatedTokens,
          savedBytes,
          savedEstimatedTokens,
          savedPct,
        },
        availableProfiles,
        groups,
        matches: toolEntries,
      }
    },
  }
}
