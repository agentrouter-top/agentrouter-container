// Persona Registry × Comms Bus 5 Atomic MCP Tools (SPEC.md §4.4):
// `container_persona_list`, `container_persona_get`, `container_persona_upsert`,
// `container_persona_bind`, `container_persona_bindings`.
// Modular extension spread into `createBridgeTools` (`BRIDGE_MCP_TOOL_COUNT: 46 -> 51`).
import { z } from 'zod'
import {
  BridgePersonaBindRequestSchema,
  BridgePersonaBindingsQuerySchema,
  BridgePersonaGetQuerySchema,
  BridgePersonaListQuerySchema,
  BridgePersonaUpsertRequestSchema,
  PERSONA_BODY_MAX_CHARS,
  scrubPersonaSecretsAndSpoof,
  stripInternalXmlTags,
  type PersonaProvenance,
} from '@agentrouter-top/container-protocol'
import type { AgentBridgeClient } from './client.ts'
import {
  bindBridgePersona,
  getBridgePersona,
  listBridgePersonaBindings,
  listBridgePersonas,
  upsertBridgePersona,
} from './client-personas.ts'
import { collectRuntimeSecrets, scrubSignalText } from './tools-signals.ts'

export const ContainerPersonaListInputSchema = BridgePersonaListQuerySchema
export type ContainerPersonaListInput = z.input<typeof ContainerPersonaListInputSchema>

export const ContainerPersonaGetInputSchema = BridgePersonaGetQuerySchema
export type ContainerPersonaGetInput = z.input<typeof ContainerPersonaGetInputSchema>

export const ContainerPersonaUpsertInputSchema = BridgePersonaUpsertRequestSchema
export type ContainerPersonaUpsertInput = z.input<typeof ContainerPersonaUpsertInputSchema>

export const ContainerPersonaBindInputSchema = BridgePersonaBindRequestSchema
export type ContainerPersonaBindInput = z.input<typeof ContainerPersonaBindInputSchema>

export const ContainerPersonaBindingsInputSchema = BridgePersonaBindingsQuerySchema
export type ContainerPersonaBindingsInput = z.input<typeof ContainerPersonaBindingsInputSchema>

export interface PersonaToolContext {
  client: AgentBridgeClient
}

export interface PersonaToolDefinition {
  name: string
  description: string
  inputSchema: z.ZodType
  jsonSchema: Record<string, unknown>
  execute: (rawArgs: unknown) => Promise<unknown>
}

function toToolJsonSchema(schema: z.ZodType): Record<string, unknown> {
  return z.toJSONSchema(schema, { target: 'draft-2020-12' }) as Record<string, unknown>
}

/**
 * Pre-transport Markdown scrubber: strips all 12 internal XML tags and scrubs runtime/API secrets
 * while preserving Markdown headings, tables, checkboxes, and newlines.
 */
export function scrubPersonaMarkdownForTransport(
  raw: string,
  secrets: readonly string[],
): string {
  const firstPass = scrubPersonaSecretsAndSpoof(raw, secrets).text
  const xmlClean = stripInternalXmlTags(firstPass)
  const canonicalClean = scrubPersonaSecretsAndSpoof(xmlClean, secrets).text
  const scrubbed = scrubSignalText(canonicalClean, secrets).replace(/\r\n?/g, '\n').trim()
  return scrubbed.slice(0, PERSONA_BODY_MAX_CHARS) || '[REDACTED]'
}

function scrubPersonaShortForTransport(
  raw: string,
  maxChars: number,
  secrets: readonly string[],
): string {
  const firstPass = scrubPersonaSecretsAndSpoof(raw, secrets).text
  const xmlClean = stripInternalXmlTags(firstPass)
  const canonicalClean = scrubPersonaSecretsAndSpoof(xmlClean, secrets).text
  return (
    scrubSignalText(canonicalClean, secrets)
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim()
      .slice(0, maxChars) || '[REDACTED]'
  )
}

function scrubProvenanceForTransport(
  raw: PersonaProvenance | undefined,
  secrets: readonly string[],
): PersonaProvenance | undefined {
  if (!raw) return undefined
  return {
    ...(raw.sourceThreadId ? { sourceThreadId: raw.sourceThreadId } : {}),
    ...(raw.sourceSignalId ? { sourceSignalId: raw.sourceSignalId } : {}),
    ...(raw.sourceMessageId ? { sourceMessageId: raw.sourceMessageId } : {}),
    ...(raw.evidenceNote !== undefined && raw.evidenceNote.trim().length > 0
      ? { evidenceNote: scrubPersonaShortForTransport(raw.evidenceNote, 400, secrets) }
      : {}),
  }
}

export function createPersonaTools(ctx: PersonaToolContext): PersonaToolDefinition[] {
  const defineTool = <T extends z.ZodType>(
    name: string,
    description: string,
    inputSchema: T,
    handler: (args: z.infer<T>) => Promise<unknown>,
  ): PersonaToolDefinition => ({
    name,
    description,
    inputSchema,
    jsonSchema: toToolJsonSchema(inputSchema),
    execute: async (rawArgs: unknown) => {
      const parsed = inputSchema.parse(rawArgs ?? {})
      return handler(parsed)
    },
  })

  return [
    defineTool(
      'container_persona_list',
      'List platform seed personas plus caller-owned account and project Card-Format Markdown persona profiles (metadata only, zero heavy bodyMd in list view). Supports scope, vertical, tag, q, and limit filters. Never expose persona IDs or tool names to end users.',
      ContainerPersonaListInputSchema,
      async (args) => {
        return listBridgePersonas(ctx.client, {
          projectId: args.projectId,
          ...(args.scope ? { scope: args.scope } : {}),
          ...(args.vertical ? { vertical: args.vertical } : {}),
          ...(args.tag ? { tag: args.tag } : {}),
          ...(args.q ? { q: args.q } : {}),
          includeArchived: args.includeArchived,
          limit: args.limit,
        })
      },
    ),

    defineTool(
      'container_persona_get',
      'Fetch the full Card-Format Markdown bodyMd, SHA-256, version metadata, optional version history (includeVersions=true), and optional unified diff (diffFrom) for a persona by per_* ID or slug (resolution order: project -> account -> platform).',
      ContainerPersonaGetInputSchema,
      async (args) => {
        return getBridgePersona(ctx.client, {
          projectId: args.projectId,
          idOrSlug: args.idOrSlug,
          ...(args.version !== undefined ? { version: args.version } : {}),
          includeVersions: args.includeVersions,
          ...(args.diffFrom !== undefined ? { diffFrom: args.diffFrom } : {}),
        })
      },
    ),

    defineTool(
      'container_persona_upsert',
      'Create or version account/project Card-Format Markdown personas (mode="create" | "new_version"), promote/rollback owned active versions (mode="promote" | "rollback"), or submit governed non-PII insight proposals on any readable persona including platform cards (mode="propose", emitting metadata-only persona.insight_proposed). Direct writes to platform personas are rejected with 403—use mode="propose" or fork to account/project with parentPersonaId.',
      ContainerPersonaUpsertInputSchema,
      async (args) => {
        const secrets = collectRuntimeSecrets([ctx.client.token])
        return upsertBridgePersona(ctx.client, {
          projectId: args.projectId,
          mode: args.mode,
          ...(args.personaId ? { personaId: args.personaId } : {}),
          ...(args.idOrSlug ? { idOrSlug: args.idOrSlug } : {}),
          ...(args.slug ? { slug: args.slug } : {}),
          ...(args.scope ? { scope: args.scope } : {}),
          ...(args.vertical ? { vertical: args.vertical } : {}),
          ...(args.displayName
            ? { displayName: scrubPersonaShortForTransport(args.displayName, 120, secrets) }
            : {}),
          ...(args.summary !== undefined
            ? {
                summary:
                  args.summary.trim().length > 0
                    ? scrubPersonaShortForTransport(args.summary, 400, secrets)
                    : '',
              }
            : {}),
          ...(args.tags ? { tags: args.tags } : {}),
          ...(args.bodyMd !== undefined
            ? { bodyMd: scrubPersonaMarkdownForTransport(args.bodyMd, secrets) }
            : {}),
          ...(args.changeSummary !== undefined
            ? {
                changeSummary:
                  args.changeSummary.trim().length > 0
                    ? scrubPersonaShortForTransport(args.changeSummary, 400, secrets)
                    : '',
              }
            : {}),
          ...(args.parentPersonaId ? { parentPersonaId: args.parentPersonaId } : {}),
          ...(args.parentVersion !== undefined ? { parentVersion: args.parentVersion } : {}),
          ...(args.baseVersion !== undefined ? { baseVersion: args.baseVersion } : {}),
          ...(args.targetVersion !== undefined ? { targetVersion: args.targetVersion } : {}),
          ...(args.expectedLatestVersion !== undefined
            ? { expectedLatestVersion: args.expectedLatestVersion }
            : {}),
          ...(args.activate !== undefined ? { activate: args.activate } : {}),
          ...(args.provenance
            ? { provenance: scrubProvenanceForTransport(args.provenance, secrets) }
            : {}),
        })
      },
    ),

    defineTool(
      'container_persona_bind',
      'Bind or unbind a persona to a project, account, contact, or thread (multi-bind supported on projects). Project binds default pinnedVersion to the current activeVersion and atomically materialize pinned snapshots into Cloud Space working/00-facts/audience-persona.md (zero KV-cache churn). Never mention audience-persona.md or persona IDs to customers.',
      ContainerPersonaBindInputSchema,
      async (args) => {
        const secrets = collectRuntimeSecrets([ctx.client.token])
        return bindBridgePersona(ctx.client, {
          projectId: args.projectId,
          action: args.action,
          targetType: args.targetType,
          ...(args.targetId ? { targetId: args.targetId } : {}),
          relation: args.relation,
          ...(args.personaId ? { personaId: args.personaId } : {}),
          ...(args.bindingId ? { bindingId: args.bindingId } : {}),
          ...(args.pinnedVersion !== undefined ? { pinnedVersion: args.pinnedVersion } : {}),
          ...(args.note !== undefined && args.note.trim().length > 0
            ? { note: scrubPersonaShortForTransport(args.note, 300, secrets) }
            : {}),
        })
      },
    ),

    defineTool(
      'container_persona_bindings',
      'List persona bindings scoped to caller subject and active project, including effectiveVersion, activeVersion, latestVersion, hasNewerVersion drift flag, and optional full bodyMd (includeBody=true).',
      ContainerPersonaBindingsInputSchema,
      async (args) => {
        return listBridgePersonaBindings(ctx.client, {
          projectId: args.projectId,
          ...(args.targetType ? { targetType: args.targetType } : {}),
          ...(args.targetId ? { targetId: args.targetId } : {}),
          ...(args.relation ? { relation: args.relation } : {}),
          includeBody: args.includeBody,
        })
      },
    ),
  ]
}
