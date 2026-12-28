// Layer 1 Personal Vault Retrieval Engine used by `container_vault_search`.
// Queries Cloud Spaces (`shared_customer`, `shared_studio`, `project`), mounted Vault items (`vault`),
// and local `vault-links.json` entries with metadata ranking + bounded content snippets.
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { AgentBridgeClient } from './client.ts'
import type { VaultAuthority, VaultLinkEntry } from './doc-engineering-types.ts'
import {
  MAX_VAULT_SNIPPET_READS,
  extractBoundedSnippet,
  inferVaultAuthority,
  isSnippetEligibleFile,
  readVaultLinksManifest,
  resolveVaultSandboxPath,
  scoreVaultCandidateMetadata,
  tokenizeSearchQuery,
} from './vault-links.ts'

export type VaultSearchScope = 'shared_customer' | 'shared_studio' | 'vault' | 'project'

export interface VaultSearchParams {
  client: AgentBridgeClient
  projectId: string
  sandboxDir: string
  query?: string
  scopes?: VaultSearchScope[]
  extensions?: string[]
  authority?: VaultAuthority[]
  includeSnippets: boolean
  maxResults: number
  vaultLinksPath?: string
}

interface SearchCandidate {
  fileId: string
  spaceScope: VaultSearchScope
  relativePath: string
  filename: string
  title: string
  description?: string | null
  tags?: string[]
  sizeBytes: number
  updatedAt: string | null
  authority: VaultAuthority
  alreadyLinkedId?: string
  localSnapshotPath?: string
  inlineText?: string
  score: number
  snippet?: string
}

function normalizeExtensions(extensions?: readonly string[]): string[] {
  if (!extensions || extensions.length === 0) return []
  return [
    ...new Set(
      extensions
        .map((ext) => ext.trim().replace(/^\.+/, '').toLowerCase())
        .filter(Boolean)
        .map((ext) => `.${ext}`),
    ),
  ]
}

function matchesExtensionList(filenameOrPath: string, normalizedExts: readonly string[]): boolean {
  if (normalizedExts.length === 0) return true
  const lower = filenameOrPath.toLowerCase()
  return normalizedExts.some((ext) => lower.length > ext.length && lower.endsWith(ext))
}

async function readCandidateTextForSnippet(
  client: AgentBridgeClient,
  projectId: string,
  sandboxDir: string,
  candidate: SearchCandidate,
): Promise<string | null> {
  if (candidate.inlineText) return candidate.inlineText
  if (candidate.localSnapshotPath) {
    try {
      const { absPath } = await resolveVaultSandboxPath(sandboxDir, candidate.localSnapshotPath)
      return await readFile(absPath, 'utf8')
    } catch {
      // fall through to remote read
    }
  }
  try {
    if (typeof client.readSpaceFileText === 'function' && !candidate.fileId.startsWith('local:')) {
      const res = await client.readSpaceFileText(projectId, candidate.fileId, {
        startLine: 1,
        endLine: 250,
      })
      if (typeof res?.content === 'string') return res.content
    }
  } catch {
    // Fallback to raw download for mock/older servers
  }
  try {
    if (
      (candidate.spaceScope === 'shared_customer' || candidate.spaceScope === 'shared_studio') &&
      typeof client.downloadSpaceFile === 'function'
    ) {
      const dl = await client.downloadSpaceFile(candidate.fileId)
      return Buffer.from(dl.bytes).toString('utf8')
    }
    if (candidate.spaceScope === 'project' && typeof client.downloadFile === 'function') {
      const dl = await client.downloadFile(projectId, candidate.fileId)
      return Buffer.from(dl.bytes).toString('utf8')
    }
  } catch {
    // Non-fatal snippet read failure
  }
  return null
}

export async function executeVaultSearch(params: VaultSearchParams) {
  const requestedScopes: VaultSearchScope[] = params.scopes ?? [
    'shared_customer',
    'shared_studio',
    'vault',
    'project',
  ]
  const scopeSet = new Set<VaultSearchScope>(requestedScopes)
  const normalizedExts = normalizeExtensions(params.extensions)
  const authorityFilter = params.authority ? new Set<VaultAuthority>(params.authority) : null
  const queryTerms = tokenizeSearchQuery(params.query)

  let existingLinks: VaultLinkEntry[] = []
  try {
    const loaded = await readVaultLinksManifest(params.sandboxDir, params.vaultLinksPath)
    existingLinks = loaded.manifest.links
  } catch {
    existingLinks = []
  }

  const linkByFileId = new Map<string, VaultLinkEntry>()
  const linkByPath = new Map<string, VaultLinkEntry>()
  for (const link of existingLinks) {
    if (link.vaultFileId) linkByFileId.set(link.vaultFileId, link)
    if (link.vaultPath) linkByPath.set(link.vaultPath.replace(/\\/g, '/').toLowerCase(), link)
    if (link.localSnapshotPath) {
      linkByPath.set(link.localSnapshotPath.replace(/\\/g, '/').toLowerCase(), link)
    }
  }

  const candidates: SearchCandidate[] = []
  const seenFileIds = new Set<string>()

  const addCandidate = (c: Omit<SearchCandidate, 'score'>) => {
    if (!scopeSet.has(c.spaceScope)) return
    if (!matchesExtensionList(c.filename || c.relativePath, normalizedExts)) return
    if (authorityFilter && !authorityFilter.has(c.authority)) return
    const score = scoreVaultCandidateMetadata({
      queryTerms,
      filename: c.filename,
      relativePath: c.relativePath,
      title: c.title,
      description: c.description,
      tags: c.tags,
    })
    candidates.push({ ...c, score })
  }

  // 1. Fetch Cloud Space files (gracefully handling servers without /spaces)
  try {
    const spaces = await params.client.getProjectSpaces(params.projectId)
    for (const [scope, list] of [
      ['shared_customer', spaces.sharedCustomer ?? []] as const,
      ['shared_studio', spaces.sharedStudio ?? []] as const,
    ]) {
      for (const f of list) {
        seenFileIds.add(f.id)
        const linked = linkByFileId.get(f.id) ?? linkByPath.get(f.path.toLowerCase())
        addCandidate({
          fileId: f.id,
          spaceScope: scope,
          relativePath: f.path,
          filename: f.filename,
          title: linked?.title ?? f.filename,
          description: f.description ?? null,
          sizeBytes: f.sizeBytes,
          updatedAt: f.updatedAt ?? null,
          authority: inferVaultAuthority({
            existing: linked,
            relativePath: f.path,
            title: linked?.title ?? f.filename,
            description: f.description,
          }),
          alreadyLinkedId: linked?.id,
          localSnapshotPath: linked?.localSnapshotPath,
        })
      }
    }
    for (const f of spaces.projectFiles ?? []) {
      seenFileIds.add(f.id)
      const linked = linkByFileId.get(f.id) ?? linkByPath.get(f.path.toLowerCase())
      addCandidate({
        fileId: f.id,
        spaceScope: 'project',
        relativePath: f.path,
        filename: f.filename,
        title: linked?.title ?? f.filename,
        sizeBytes: f.bytes,
        updatedAt: f.updatedAt ?? f.createdAt ?? null,
        authority: inferVaultAuthority({
          existing: linked,
          relativePath: f.path,
          title: linked?.title ?? f.filename,
        }),
        alreadyLinkedId: linked?.id,
        localSnapshotPath: linked?.localSnapshotPath,
      })
    }
  } catch {
    // Graceful fallback if getProjectSpaces is unavailable
  }

  // 2. Fetch mounted Customer Vault items when `vault` scope is requested
  if (scopeSet.has('vault') && typeof params.client.getSandbox === 'function') {
    try {
      const sb = await params.client.getSandbox(params.projectId)
      for (const item of sb.vault?.items ?? []) {
        if (seenFileIds.has(item.id)) continue
        seenFileIds.add(item.id)
        const linked = linkByFileId.get(item.id)
        const relPath = `vault/${item.category}/${item.title}.md`
        const contentStr =
          typeof item.content === 'string' ? item.content : JSON.stringify(item.content ?? '')
        addCandidate({
          fileId: item.id,
          spaceScope: 'vault',
          relativePath: relPath,
          filename: `${item.title}.md`,
          title: linked?.title ?? item.title,
          description: item.summary ?? null,
          tags: item.tags ?? [],
          sizeBytes: Buffer.byteLength(contentStr, 'utf8'),
          updatedAt: item.updatedAt ?? null,
          authority: inferVaultAuthority({
            existing: linked,
            relativePath: relPath,
            title: item.title,
            description: item.summary,
            tags: item.tags,
          }),
          alreadyLinkedId: linked?.id,
          localSnapshotPath: linked?.localSnapshotPath,
          inlineText: contentStr,
        })
      }
    } catch {
      // Non-fatal on servers without vault items
    }
  }

  // 3. Merge any local-only `vault-links.json` entries
  for (const link of existingLinks) {
    const idKey = link.vaultFileId ?? `local:${link.id}`
    if (seenFileIds.has(idKey)) continue
    const mappedScope: VaultSearchScope =
      link.vaultScope === 'shared_studio'
        ? 'shared_studio'
        : link.vaultScope === 'vault_item'
          ? 'vault'
          : link.vaultScope === 'external_ref'
            ? 'project'
            : 'shared_customer'
    const relPath = link.vaultPath ?? link.localSnapshotPath ?? `${link.id}.md`
    addCandidate({
      fileId: idKey,
      spaceScope: mappedScope,
      relativePath: relPath,
      filename: path.posix.basename(relPath.replace(/\\/g, '/')),
      title: link.title,
      description: link.excerpt ?? link.notes ?? null,
      sizeBytes: 0,
      updatedAt: null,
      authority: link.authority,
      alreadyLinkedId: link.id,
      localSnapshotPath: link.localSnapshotPath,
    })
  }

  // 4. Optional bounded snippet matching (<= 128 KB, capped at top 8 reads)
  if (params.includeSnippets && queryTerms.length > 0) {
    const eligible = [...candidates]
      .filter((c) => isSnippetEligibleFile(c.relativePath, c.sizeBytes))
      .sort((a, b) => b.score - a.score)
      .slice(0, MAX_VAULT_SNIPPET_READS)

    for (const candidate of eligible) {
      const text = await readCandidateTextForSnippet(
        params.client,
        params.projectId,
        params.sandboxDir,
        candidate,
      )
      if (!text) continue
      const hit = extractBoundedSnippet(text, queryTerms)
      if (hit) {
        candidate.snippet = hit.snippet
        candidate.score += Math.min(15, 5 + hit.matchCount * 2)
      }
    }
  }

  const matched = (
    queryTerms.length > 0 ? candidates.filter((c) => c.score > 0) : candidates
  ).sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    return (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '')
  })

  const results = matched.slice(0, params.maxResults).map((c) => ({
    fileId: c.fileId,
    spaceScope: c.spaceScope,
    relativePath: c.relativePath,
    title: c.title,
    sizeBytes: c.sizeBytes,
    updatedAt: c.updatedAt,
    authority: c.authority,
    ...(c.alreadyLinkedId ? { alreadyLinkedId: c.alreadyLinkedId } : {}),
    ...(c.snippet ? { snippet: c.snippet } : {}),
  }))

  return {
    projectId: params.projectId,
    query: params.query ?? null,
    scopes: requestedScopes,
    totalMatched: matched.length,
    returned: results.length,
    results,
  }
}
