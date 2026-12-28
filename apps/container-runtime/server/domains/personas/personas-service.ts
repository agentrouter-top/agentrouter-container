// Dual-Backend Parity Facade for Persona Registry (SPEC.md §4.2).
// Delegates remote Store transport, 60s probe cooldown, and Cloud Space auto-materialization
// to `./personas-remote.ts` and local PG parity storage to `./personas-repo.ts`.
import {
  PERSONA_MATERIALIZED_PATH,
  type BridgePersonaBindRequest,
  type BridgePersonaBindResponse,
  type BridgePersonaBindingsQuery,
  type BridgePersonaBindingsResponse,
  type BridgePersonaGetQuery,
  type BridgePersonaGetResponse,
  type BridgePersonaListQuery,
  type BridgePersonaListResponse,
  type BridgePersonaUpsertRequest,
  type BridgePersonaUpsertResponse,
  type PersonaBinding,
  type PersonaDiff,
  type PersonaProfile,
  type PersonaProposal,
  type PersonaTargetType,
  type PersonaVersion,
  type PersonaVersionSummary,
  type ResolvedPersonaBinding,
} from '@agentrouter-top/container-protocol'
import { HttpError } from '../../errors.ts'
import { ensureSignalBusSchema } from '../signals/platform-signals-repo.ts'
import {
  callRemoteStoreJson,
  materializeProjectSnapshot,
  renderAudiencePersonaSnapshotMarkdown,
  resetPersonaRemoteProbeCache,
  runDualBackend,
  type PersonaCallerContext,
  type PersonaServiceContext,
} from './personas-remote.ts'
import {
  assertOwnedContact,
  assertOwnedThread,
  bindPersonaLocal,
  enforceTargetScope,
  getPersonaLocal,
  listBindingsLocal,
  listPersonasLocal,
  sanitizePersonaMarkdown,
  sanitizePersonaShortText,
  sanitizeProvenance,
  upsertPersonaLocal,
} from './personas-repo.ts'

export {
  renderAudiencePersonaSnapshotMarkdown,
  resetPersonaRemoteProbeCache,
  type PersonaCallerContext,
  type PersonaServiceContext,
}

type RawRemoteBinding = Omit<ResolvedPersonaBinding, 'effectiveSha256'> & {
  effectiveSha256?: string
  sha256?: string
}

function isProfileReadableByCaller(
  profile: PersonaProfile | null | undefined,
  caller: PersonaCallerContext,
): profile is PersonaProfile {
  if (!profile) return false
  if (profile.scope === 'platform') return profile.status === 'active'
  if (profile.scope === 'account') return profile.subject === caller.subject
  return profile.subject === caller.subject && profile.projectId === caller.projectId
}

function assertProfileWritableByCaller(
  profile: PersonaProfile,
  caller: PersonaCallerContext,
): void {
  if (profile.scope === 'platform') {
    throw new HttpError(
      403,
      'PLATFORM_PERSONA_OPERATOR_ONLY',
      'Platform personas cannot be modified directly. Use mode="propose" or fork to account/project scope.',
    )
  }
  if (
    profile.subject !== caller.subject ||
    (profile.scope === 'project' && profile.projectId !== caller.projectId)
  ) {
    throw new HttpError(404, 'PERSONA_NOT_FOUND', `Persona not found: ${profile.id}`)
  }
}

/**
 * Normalizes `PR-P1` Store `PersonaBindingView` (`sha256` or `effectiveSha256`) into canonical
 * `ResolvedPersonaBinding`.
 */
function normalizeRemoteBinding(raw: RawRemoteBinding): ResolvedPersonaBinding {
  const effectiveSha256 = raw.effectiveSha256 || raw.sha256 || ''
  if (!effectiveSha256) {
    throw new HttpError(
      502,
      'PERSONA_STORE_INVALID_PAYLOAD',
      `Remote binding ${raw.id} missing sha256/effectiveSha256`,
    )
  }
  const activeVersion = raw.activeVersion ?? raw.persona.activeVersion
  const latestVersion = raw.latestVersion ?? raw.persona.latestVersion
  const effectiveVersion = raw.effectiveVersion ?? raw.pinnedVersion ?? activeVersion
  const hasNewerVersion =
    typeof raw.hasNewerVersion === 'boolean'
      ? raw.hasNewerVersion
      : raw.pinnedVersion !== null &&
        (activeVersion > raw.pinnedVersion || latestVersion > raw.pinnedVersion)

  return {
    id: raw.id,
    subject: raw.subject,
    targetType: raw.targetType,
    targetId: raw.targetId,
    relation: raw.relation,
    personaId: raw.personaId,
    pinnedVersion: raw.pinnedVersion ?? null,
    note: raw.note ?? null,
    createdBy: raw.createdBy,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    persona: raw.persona,
    effectiveVersion,
    activeVersion,
    latestVersion,
    hasNewerVersion,
    effectiveSha256,
    ...(raw.bodyMd !== undefined ? { bodyMd: raw.bodyMd } : {}),
  }
}

function stripToBaseBinding(raw: PersonaBinding): PersonaBinding {
  return {
    id: raw.id,
    subject: raw.subject,
    targetType: raw.targetType,
    targetId: raw.targetId,
    relation: raw.relation,
    personaId: raw.personaId,
    pinnedVersion: raw.pinnedVersion ?? null,
    note: raw.note ?? null,
    createdBy: raw.createdBy,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  }
}

async function loadAllowedThreadIds(
  svc: PersonaServiceContext,
  caller: PersonaCallerContext,
  threadIds: readonly string[],
): Promise<Set<string>> {
  if (threadIds.length === 0) return new Set()
  await ensureSignalBusSchema(svc.store.pool)
  const { rows } = await svc.store.pool.query(
    `SELECT id FROM platform_threads
     WHERE id = ANY($1::text[]) AND subject = $2 AND (project_id IS NULL OR project_id = $3)`,
    [[...threadIds], caller.subject, caller.projectId],
  )
  return new Set(rows.map((r) => String(r.id)))
}

export async function listPersonasService(
  svc: PersonaServiceContext,
  caller: PersonaCallerContext,
  query: BridgePersonaListQuery,
): Promise<BridgePersonaListResponse> {
  const { data, backend } = await runDualBackend(
    svc,
    async (target) => {
      const qs = new URLSearchParams({ subject: caller.subject, projectId: caller.projectId })
      if (query.scope) qs.set('scope', query.scope)
      if (query.vertical) qs.set('vertical', query.vertical)
      if (query.tag) qs.set('tag', query.tag)
      if (query.q) qs.set('q', query.q)
      if (query.includeArchived) qs.set('includeArchived', '1')
      if (query.limit !== undefined) qs.set('limit', String(query.limit))
      const raw = await callRemoteStoreJson<{ personas?: PersonaProfile[]; total?: number }>(
        svc,
        target,
        caller,
        'GET',
        `?${qs.toString()}`,
      )
      const personas = (Array.isArray(raw.personas) ? raw.personas : []).filter((p) =>
        isProfileReadableByCaller(p, caller),
      )
      return { personas, total: personas.length }
    },
    () =>
      listPersonasLocal(svc.store.pool, {
        subject: caller.subject,
        projectId: caller.projectId,
        scope: query.scope,
        vertical: query.vertical,
        tag: query.tag,
        q: query.q,
        includeArchived: query.includeArchived,
        limit: query.limit,
      }),
  )
  return { ok: true, backend, personas: data.personas, total: data.total }
}

export async function getPersonaService(
  svc: PersonaServiceContext,
  caller: PersonaCallerContext,
  query: BridgePersonaGetQuery,
): Promise<BridgePersonaGetResponse> {
  const { data, backend } = await runDualBackend(
    svc,
    async (target) => {
      const qs = new URLSearchParams({ subject: caller.subject, projectId: caller.projectId })
      if (query.version !== undefined) qs.set('version', String(query.version))
      if (query.includeVersions) qs.set('includeVersions', '1')
      const raw = await callRemoteStoreJson<{
        persona?: PersonaProfile
        version?: PersonaVersion
        versions?: PersonaVersionSummary[]
        diff?: PersonaDiff | null
      }>(svc, target, caller, 'GET', `/${encodeURIComponent(query.idOrSlug)}?${qs.toString()}`)

      if (!isProfileReadableByCaller(raw.persona, caller) || !raw.version) {
        throw new HttpError(404, 'PERSONA_NOT_FOUND', `Persona not found: ${query.idOrSlug}`)
      }

      let diff: PersonaDiff | null | undefined = raw.diff
      if (query.diffFrom !== undefined && diff === undefined) {
        const diffQs = new URLSearchParams({
          subject: caller.subject,
          projectId: caller.projectId,
          from: String(query.diffFrom),
          to: String(raw.version.version),
        })
        diff = await callRemoteStoreJson<PersonaDiff>(
          svc,
          target,
          caller,
          'GET',
          `/${encodeURIComponent(raw.persona.id)}/diff?${diffQs.toString()}`,
        )
      }
      return {
        persona: raw.persona,
        version: raw.version,
        ...(raw.versions ? { versions: raw.versions } : {}),
        ...(diff !== undefined ? { diff } : {}),
      }
    },
    () =>
      getPersonaLocal(svc.store.pool, {
        subject: caller.subject,
        projectId: caller.projectId,
        idOrSlug: query.idOrSlug,
        version: query.version,
        includeVersions: query.includeVersions,
        diffFrom: query.diffFrom,
      }),
  )
  return { ok: true, backend, ...data }
}

export async function upsertPersonaService(
  svc: PersonaServiceContext,
  caller: PersonaCallerContext,
  input: BridgePersonaUpsertRequest,
): Promise<BridgePersonaUpsertResponse> {
  if (input.mode === 'create' && input.scope === 'platform') {
    throw new HttpError(
      403,
      'PLATFORM_PERSONA_OPERATOR_ONLY',
      'Platform personas are operator-managed; create an account/project persona or use mode="propose".',
    )
  }

  const sanitizedInput: BridgePersonaUpsertRequest = { ...input }
  let preScrubbed = false
  if (input.bodyMd !== undefined) {
    const cleanBody = sanitizePersonaMarkdown(input.bodyMd)
    if (!cleanBody.text) {
      throw new HttpError(400, 'INVALID_REQUEST', 'bodyMd cannot be empty after sanitization')
    }
    sanitizedInput.bodyMd = cleanBody.text
    if (cleanBody.scrubApplied) preScrubbed = true
  }
  if (input.displayName !== undefined) {
    const cleanName = sanitizePersonaShortText(input.displayName, 120)
    if (!cleanName.text) {
      throw new HttpError(400, 'INVALID_REQUEST', 'displayName cannot be empty after sanitization')
    }
    sanitizedInput.displayName = cleanName.text
    if (cleanName.scrubApplied) preScrubbed = true
  }
  if (input.summary !== undefined) {
    const cleanSummary = sanitizePersonaShortText(input.summary, 400)
    sanitizedInput.summary = cleanSummary.text
    if (cleanSummary.scrubApplied) preScrubbed = true
  }
  if (input.changeSummary !== undefined) {
    const cleanChange = sanitizePersonaShortText(input.changeSummary, 400)
    sanitizedInput.changeSummary = cleanChange.text
    if (cleanChange.scrubApplied) preScrubbed = true
  }
  if (input.provenance !== undefined) {
    const cleanProv = sanitizeProvenance(input.provenance)
    sanitizedInput.provenance = cleanProv.provenance
    if (cleanProv.scrubApplied) preScrubbed = true
  }

  // P0-5: Verify provenance.sourceThreadId ownership BEFORE remote or local execution.
  if (sanitizedInput.mode === 'propose' && sanitizedInput.provenance?.sourceThreadId) {
    await assertOwnedThread(
      svc.store.pool,
      caller.subject,
      caller.projectId,
      sanitizedInput.provenance.sourceThreadId,
      svc.store.pool,
    )
  }

  const { data, backend } = await runDualBackend(
    svc,
    async (target) => {
      const fetchProfile = async (ref: string): Promise<PersonaProfile | undefined> =>
        (
          await callRemoteStoreJson<{ persona?: PersonaProfile }>(
            svc,
            target,
            caller,
            'GET',
            `/${encodeURIComponent(ref)}?subject=${encodeURIComponent(caller.subject)}&projectId=${encodeURIComponent(caller.projectId)}`,
          )
        ).persona

      if (sanitizedInput.mode === 'create') {
        const targetScope = sanitizedInput.scope ?? 'project'
        if (sanitizedInput.parentPersonaId) {
          const parent = await fetchProfile(sanitizedInput.parentPersonaId)
          if (!isProfileReadableByCaller(parent, caller)) {
            throw new HttpError(
              404,
              'PERSONA_NOT_FOUND',
              `Parent persona not found: ${sanitizedInput.parentPersonaId}`,
            )
          }
        }
        // P0-4: Only send projectId when scope === 'project' (Store rejects projectId on account scope).
        const raw = await callRemoteStoreJson<{
          persona: PersonaProfile
          version?: PersonaVersion | null
          scrubApplied?: boolean
        }>(svc, target, caller, 'POST', '', {
          subject: caller.subject,
          ...(targetScope === 'project' ? { projectId: caller.projectId } : {}),
          slug: sanitizedInput.slug,
          scope: targetScope,
          vertical: sanitizedInput.vertical ?? 'general',
          displayName: sanitizedInput.displayName,
          summary: sanitizedInput.summary ?? '',
          tags: sanitizedInput.tags ?? [],
          bodyMd: sanitizedInput.bodyMd,
          changeSummary: sanitizedInput.changeSummary ?? 'Initial version',
          ...(sanitizedInput.parentPersonaId ? { parentPersonaId: sanitizedInput.parentPersonaId } : {}),
          ...(sanitizedInput.parentVersion !== undefined ? { parentVersion: sanitizedInput.parentVersion } : {}),
          ...(sanitizedInput.provenance ? { provenance: sanitizedInput.provenance } : {}),
        })
        return {
          mode: 'create' as const,
          persona: raw.persona,
          version: raw.version ?? null,
          proposal: null,
          signalId: null,
          scrubApplied: Boolean(preScrubbed || raw.scrubApplied || raw.version?.scrubApplied),
        }
      }

      const rawRef = (sanitizedInput.personaId ?? sanitizedInput.idOrSlug)!
      // Always verify profile existence, scope & tenant ownership before calling Store's operator plane!
      const resolvedProfile = await fetchProfile(rawRef)
      if (!isProfileReadableByCaller(resolvedProfile, caller)) {
        throw new HttpError(404, 'PERSONA_NOT_FOUND', `Persona not found: ${rawRef}`)
      }
      const targetId = resolvedProfile.id

      if (sanitizedInput.mode === 'propose') {
        const raw = await callRemoteStoreJson<{
          persona?: PersonaProfile
          proposal: PersonaProposal
          signalId?: string | null
          signal?: { id?: string | null } | null
          scrubApplied?: boolean
        }>(svc, target, caller, 'POST', `/${encodeURIComponent(targetId)}/proposals`, {
          subject: caller.subject,
          projectId: caller.projectId,
          baseVersion: sanitizedInput.baseVersion ?? resolvedProfile.activeVersion,
          proposedBodyMd: sanitizedInput.bodyMd,
          changeSummary: sanitizedInput.changeSummary,
          ...(sanitizedInput.provenance ? { provenance: sanitizedInput.provenance } : {}),
        })
        return {
          mode: 'propose' as const,
          persona: raw.persona ?? resolvedProfile,
          version: null,
          proposal: raw.proposal,
          signalId: raw.signalId ?? raw.signal?.id ?? null,
          scrubApplied: Boolean(preScrubbed || raw.scrubApplied || raw.proposal?.scrubApplied),
        }
      }

      assertProfileWritableByCaller(resolvedProfile, caller)

      if (sanitizedInput.mode === 'new_version') {
        const raw = await callRemoteStoreJson<{
          persona: PersonaProfile
          version: PersonaVersion
          signalId?: string | null
          signal?: { id?: string | null } | null
          scrubApplied?: boolean
        }>(svc, target, caller, 'POST', `/${encodeURIComponent(targetId)}/versions`, {
          subject: caller.subject,
          bodyMd: sanitizedInput.bodyMd,
          changeSummary: sanitizedInput.changeSummary ?? '',
          ...(sanitizedInput.expectedLatestVersion !== undefined
            ? { expectedLatestVersion: sanitizedInput.expectedLatestVersion }
            : {}),
          ...(sanitizedInput.activate !== undefined ? { activate: sanitizedInput.activate } : {}),
          ...(sanitizedInput.provenance ? { provenance: sanitizedInput.provenance } : {}),
        })
        let finalPersona = raw.persona
        if (
          sanitizedInput.displayName !== undefined ||
          sanitizedInput.summary !== undefined ||
          sanitizedInput.tags !== undefined
        ) {
          const patched = await callRemoteStoreJson<{ persona?: PersonaProfile }>(
            svc,
            target,
            caller,
            'PATCH',
            `/${encodeURIComponent(targetId)}`,
            {
              subject: caller.subject,
              ...(sanitizedInput.displayName !== undefined ? { displayName: sanitizedInput.displayName } : {}),
              ...(sanitizedInput.summary !== undefined ? { summary: sanitizedInput.summary } : {}),
              ...(sanitizedInput.tags !== undefined ? { tags: sanitizedInput.tags } : {}),
            },
          )
          if (patched.persona) finalPersona = patched.persona
        }
        return {
          mode: 'new_version' as const,
          persona: finalPersona,
          version: raw.version,
          proposal: null,
          signalId: raw.signalId ?? raw.signal?.id ?? null,
          scrubApplied: Boolean(preScrubbed || raw.scrubApplied || raw.version?.scrubApplied),
        }
      }

      const raw = await callRemoteStoreJson<{
        persona: PersonaProfile
        version?: PersonaVersion | null
        signalId?: string | null
        signal?: { id?: string | null } | null
      }>(svc, target, caller, 'POST', `/${encodeURIComponent(targetId)}/active-version`, {
        subject: caller.subject,
        version: sanitizedInput.targetVersion,
        ...(sanitizedInput.changeSummary ? { changeSummary: sanitizedInput.changeSummary } : {}),
      })
      return {
        mode: sanitizedInput.mode,
        persona: raw.persona,
        version: raw.version ?? null,
        proposal: null,
        signalId: raw.signalId ?? raw.signal?.id ?? null,
        scrubApplied: preScrubbed,
      }
    },
    () =>
      upsertPersonaLocal(svc.store.pool, {
        subject: caller.subject,
        projectId: caller.projectId,
        actorId: caller.actorId,
        input: sanitizedInput,
        eventsBus: svc.store.eventsBus,
      }),
  )

  return {
    ok: true,
    backend,
    mode: data.mode,
    persona: data.persona,
    version: data.version,
    proposal: data.proposal,
    signalId: data.signalId,
    scrubApplied: Boolean(preScrubbed || data.scrubApplied),
  }
}

export async function listBindingsService(
  svc: PersonaServiceContext,
  caller: PersonaCallerContext,
  query: BridgePersonaBindingsQuery,
): Promise<BridgePersonaBindingsResponse> {
  let safeTargetId = query.targetId
  if (query.targetType === 'project' || query.targetType === 'account') {
    safeTargetId = enforceTargetScope(query.targetType, query.targetId, caller.subject, caller.projectId)
  } else if (query.targetType === 'thread' && safeTargetId) {
    await assertOwnedThread(svc.store.pool, caller.subject, caller.projectId, safeTargetId, svc.store.pool)
  } else if (query.targetType === 'contact' && safeTargetId) {
    await assertOwnedContact(svc.store.pool, caller.subject, safeTargetId, svc.store.pool)
  }

  const { data, backend } = await runDualBackend(
    svc,
    async (target) => {
      const qs = new URLSearchParams({ subject: caller.subject, resolve: '1' })
      if (query.targetType) qs.set('targetType', query.targetType)
      if (safeTargetId) qs.set('targetId', safeTargetId)
      if (query.relation) qs.set('relation', query.relation)
      if (query.includeBody) qs.set('includeBody', '1')
      const raw = await callRemoteStoreJson<{ bindings?: RawRemoteBinding[] }>(
        svc,
        target,
        caller,
        'GET',
        `/bindings?${qs.toString()}`,
      )
      const scoped = (Array.isArray(raw.bindings) ? raw.bindings : [])
        .filter(
          (b) =>
            b.subject === caller.subject &&
            (b.targetType !== 'project' || b.targetId === caller.projectId),
        )
        .map(normalizeRemoteBinding)

      const threadIds = scoped.filter((b) => b.targetType === 'thread').map((b) => b.targetId)
      if (threadIds.length === 0) return scoped
      const allowedThreads = await loadAllowedThreadIds(svc, caller, threadIds)
      return scoped.filter((b) => b.targetType !== 'thread' || allowedThreads.has(b.targetId))
    },
    () =>
      listBindingsLocal(svc.store.pool, {
        subject: caller.subject,
        projectId: caller.projectId,
        targetType: query.targetType,
        targetId: safeTargetId,
        relation: query.relation,
        includeBody: query.includeBody,
      }),
  )

  const hasProjectBindings = data.some(
    (b) => b.targetType === 'project' && b.targetId === caller.projectId,
  )
  return {
    ok: true,
    backend,
    bindings: data,
    materializedPath: hasProjectBindings ? PERSONA_MATERIALIZED_PATH : null,
  }
}

export async function bindPersonaService(
  svc: PersonaServiceContext,
  caller: PersonaCallerContext,
  input: BridgePersonaBindRequest,
): Promise<BridgePersonaBindResponse> {
  const action = input.action ?? 'bind'
  const targetType: PersonaTargetType = input.targetType ?? 'project'

  let safeTargetId: string | undefined = input.targetId
  if (!(action === 'unbind' && input.bindingId)) {
    safeTargetId = enforceTargetScope(targetType, input.targetId, caller.subject, caller.projectId)
    if (targetType === 'thread') {
      await assertOwnedThread(svc.store.pool, caller.subject, caller.projectId, safeTargetId, svc.store.pool)
    } else if (targetType === 'contact') {
      await assertOwnedContact(svc.store.pool, caller.subject, safeTargetId, svc.store.pool)
    }
  }

  const normalizedInput: BridgePersonaBindRequest = {
    ...input,
    action,
    targetType,
    ...(safeTargetId ? { targetId: safeTargetId } : {}),
    ...(input.note ? { note: sanitizePersonaShortText(input.note, 300).text || undefined } : {}),
  }

  const { data, backend } = await runDualBackend(
    svc,
    async (target) => {
      if (action === 'unbind') {
        let bindingIdToDelete = normalizedInput.bindingId ?? null
        let removedBinding: PersonaBinding | null = null
        let effectiveTargetType: PersonaTargetType = targetType
        const qs = new URLSearchParams({ subject: caller.subject, resolve: '1' })
        if (!bindingIdToDelete) {
          qs.set('targetType', targetType)
          if (safeTargetId) qs.set('targetId', safeTargetId)
          if (normalizedInput.relation) qs.set('relation', normalizedInput.relation)
        }
        const current = await callRemoteStoreJson<{ bindings?: RawRemoteBinding[] }>(
          svc,
          target,
          caller,
          'GET',
          `/bindings?${qs.toString()}`,
        )
        const list = Array.isArray(current.bindings) ? current.bindings : []
        const matched = bindingIdToDelete
          ? list.find((b) => b.id === bindingIdToDelete)
          : list.find(
              (b) =>
                b.personaId === normalizedInput.personaId ||
                b.persona?.slug === normalizedInput.personaId,
            )
        if (matched) {
          if (matched.subject !== caller.subject) {
            throw new HttpError(404, 'BINDING_NOT_FOUND', `Binding not found: ${matched.id}`)
          }
          enforceTargetScope(matched.targetType, matched.targetId, caller.subject, caller.projectId)
          if (matched.targetType === 'thread') {
            await assertOwnedThread(svc.store.pool, caller.subject, caller.projectId, matched.targetId, svc.store.pool)
          } else if (matched.targetType === 'contact') {
            await assertOwnedContact(svc.store.pool, caller.subject, matched.targetId, svc.store.pool)
          }
          bindingIdToDelete = matched.id
          removedBinding = stripToBaseBinding(matched)
          effectiveTargetType = matched.targetType
        } else if (bindingIdToDelete) {
          throw new HttpError(404, 'BINDING_NOT_FOUND', `Binding not found: ${bindingIdToDelete}`)
        }
        if (bindingIdToDelete) {
          await callRemoteStoreJson<unknown>(
            svc,
            target,
            caller,
            'DELETE',
            `/bindings/${encodeURIComponent(bindingIdToDelete)}?subject=${encodeURIComponent(caller.subject)}`,
          )
        }
        return {
          action: 'unbind' as const,
          targetType: effectiveTargetType,
          targetId: safeTargetId ?? caller.projectId,
          binding: removedBinding,
          removed: Boolean(bindingIdToDelete),
          resolved: null as ResolvedPersonaBinding | null,
        }
      }

      const fetched = await callRemoteStoreJson<{ persona?: PersonaProfile }>(
        svc,
        target,
        caller,
        'GET',
        `/${encodeURIComponent(normalizedInput.personaId!)}?subject=${encodeURIComponent(caller.subject)}&projectId=${encodeURIComponent(caller.projectId)}`,
      )
      if (!isProfileReadableByCaller(fetched.persona, caller)) {
        throw new HttpError(404, 'PERSONA_NOT_FOUND', `Persona not found: ${normalizedInput.personaId}`)
      }
      if (fetched.persona.status !== 'active') {
        throw new HttpError(409, 'PERSONA_ARCHIVED', `Cannot bind archived persona: ${fetched.persona.id}`)
      }

      const effectivePin =
        normalizedInput.pinnedVersion !== undefined
          ? normalizedInput.pinnedVersion
          : targetType === 'project'
            ? fetched.persona.activeVersion
            : null

      const raw = await callRemoteStoreJson<{
        binding: RawRemoteBinding
        resolved?: RawRemoteBinding | null
      }>(svc, target, caller, 'POST', '/bindings', {
        subject: caller.subject,
        targetType,
        targetId: safeTargetId,
        relation: normalizedInput.relation ?? 'primary_reviewer',
        personaId: fetched.persona.id,
        pinnedVersion: effectivePin,
        ...(normalizedInput.note ? { note: normalizedInput.note } : {}),
      })
      const resolvedCandidate = raw.resolved ?? (raw.binding?.persona ? raw.binding : null)
      return {
        action: 'bind' as const,
        targetType,
        targetId: safeTargetId!,
        binding: stripToBaseBinding(raw.binding),
        removed: false,
        resolved: resolvedCandidate ? normalizeRemoteBinding(resolvedCandidate) : null,
      }
    },
    () =>
      bindPersonaLocal(svc.store.pool, {
        subject: caller.subject,
        projectId: caller.projectId,
        actorId: caller.actorId,
        input: normalizedInput,
      }),
  )

  let materializedPath: string | null = null
  let sha256: string | null = null
  let boundCount: number | undefined

  if (data.targetType === 'project') {
    const projectBindings =
      backend === 'store_remote'
        ? (
            await listBindingsService(svc, caller, {
              projectId: caller.projectId,
              targetType: 'project',
              targetId: caller.projectId,
              includeBody: true,
            })
          ).bindings
        : await listBindingsLocal(svc.store.pool, {
            subject: caller.subject,
            projectId: caller.projectId,
            targetType: 'project',
            targetId: caller.projectId,
            includeBody: true,
          })
    const mat = await materializeProjectSnapshot(svc, caller, projectBindings)
    materializedPath = mat.materializedPath
    sha256 = mat.sha256
    boundCount = mat.boundCount
  }

  return {
    ok: true,
    backend,
    action: data.action,
    binding: data.binding,
    ...(action === 'unbind' ? { removed: data.removed } : {}),
    ...(data.resolved !== undefined ? { resolved: data.resolved } : {}),
    materializedPath,
    sha256,
    ...(boundCount !== undefined ? { boundCount } : {}),
  }
}
