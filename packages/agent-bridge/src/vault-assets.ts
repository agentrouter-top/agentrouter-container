// Shared Vault Compounding Customer Asset Convention (`assets/{data-schemas,styles,charts,modules}/`).
// Pure classification, strict path/moduleId validation, anti-spoofing SKILL.md frontmatter pinning,
// and deterministic tenant-scoped asset index generation. Zero third-party dependencies.

export const VAULT_ASSETS_ROOT_PREFIX = 'assets/'

export const VAULT_ASSET_CATEGORIES = [
  'data-schemas',
  'styles',
  'charts',
  'modules',
] as const

export type VaultAssetCategory = (typeof VAULT_ASSET_CATEGORIES)[number]

const VAULT_ASSET_CATEGORY_SET = new Set<string>(VAULT_ASSET_CATEGORIES)

export const VAULT_MODULE_SKILL_PREFIX = 'vault-module-'
export const VAULT_MODULE_SKILL_FILENAME = 'SKILL.md'

// Strict single-segment module ID allowlist: cross-platform safe and YAML `name:` compatible.
const SAFE_VAULT_MODULE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/
const LEADING_YAML_FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/

export interface ClassifiedVaultAssetPath {
  category: VaultAssetCategory
  normalizedPath: string
  subpath: string
  filename: string
  moduleId: string | null
  isColocatedSkill: boolean
  vaultModuleSkillName: string | null
}

export interface VaultAssetSpaceFileInput {
  id: string
  scope: 'shared_customer' | 'shared_studio' | string
  ownerSubject?: string | null
  path: string
  filename: string
  mimeType?: string
  sizeBytes: number
  sha256: string
  description?: string | null
  tags?: readonly string[]
  updatedAt?: string | null
  localPath?: string | null
}

export interface VaultAssetIndexEntry {
  fileId: string
  path: string
  filename: string
  category: VaultAssetCategory
  sha256: string
  sizeBytes: number
  description: string | null
  tags: string[]
  updatedAt: string | null
}

export interface VaultModuleIndexEntry {
  moduleId: string
  skillName: string | null
  skillFileId: string | null
  skillPath: string | null
  localSkillPath: string | null
  skillSynced: boolean
  skillSkippedReason: string | null
  files: VaultAssetIndexEntry[]
}

export interface VaultAssetsIndex {
  version: 1
  scope: 'shared_customer'
  ownerSubject: string
  totalAssets: number
  moduleSkillCount: number
  categories: {
    'data-schemas': VaultAssetIndexEntry[]
    styles: VaultAssetIndexEntry[]
    charts: VaultAssetIndexEntry[]
    modules: VaultModuleIndexEntry[]
  }
}

export function isVaultAssetCategory(value: string | null | undefined): value is VaultAssetCategory {
  return typeof value === 'string' && VAULT_ASSET_CATEGORY_SET.has(value)
}

export function isSafeVaultModuleId(value: string | null | undefined): value is string {
  return typeof value === 'string' && value === value.trim() && SAFE_VAULT_MODULE_ID_RE.test(value)
}

export function formatVaultModuleSkillName(moduleId: string): string {
  if (!isSafeVaultModuleId(moduleId)) {
    throw new Error(`Invalid vault moduleId: ${JSON.stringify(moduleId)}`)
  }
  return `${VAULT_MODULE_SKILL_PREFIX}${moduleId}`
}

/**
 * Normalize and validate a Shared Vault relative POSIX path under
 * `assets/{data-schemas,styles,charts,modules}/...`.
 * Returns `null` for non-asset paths or any unsafe/traversal/hidden-dot-segment path.
 */
export function classifyVaultAssetPath(rawPath: string | null | undefined): ClassifiedVaultAssetPath | null {
  if (typeof rawPath !== 'string') return null
  const trimmed = rawPath.trim()
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('\\')) return null
  if (/^[A-Za-z]:/.test(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('~')) return null
  if (/[\r\n]/.test(trimmed)) return null

  const normalized = trimmed.replace(/^\.\//, '')
  if (!normalized.startsWith(VAULT_ASSETS_ROOT_PREFIX)) return null

  const segments = normalized.split('/')
  if (segments.length < 3) return null
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || seg.startsWith('.')) return null
  }

  const category = segments[1]
  if (!isVaultAssetCategory(category)) return null

  const subpathSegments = segments.slice(2)
  const subpath = subpathSegments.join('/')
  const filename = segments[segments.length - 1]!

  if (category === 'modules') {
    // Convention: assets/modules/<module-id>/<file...>
    if (subpathSegments.length < 2) return null
    const moduleId = subpathSegments[0]!
    if (!isSafeVaultModuleId(moduleId)) return null
    const moduleRel = subpathSegments.slice(1).join('/')
    const isColocatedSkill = moduleRel.toLowerCase() === VAULT_MODULE_SKILL_FILENAME.toLowerCase()
    return {
      category,
      normalizedPath: segments.join('/'),
      subpath,
      filename,
      moduleId,
      isColocatedSkill,
      vaultModuleSkillName: isColocatedSkill ? formatVaultModuleSkillName(moduleId) : null,
    }
  }

  return {
    category,
    normalizedPath: segments.join('/'),
    subpath,
    filename,
    moduleId: null,
    isColocatedSkill: false,
    vaultModuleSkillName: null,
  }
}

/**
 * Extract a clean single-line YAML description for a customer module skill.
 */
function sanitizeYamlInlineText(input: string, fallback: string): string {
  const cleaned = input
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 220)
  return cleaned || fallback
}

function extractFirstHeadingOrParagraph(markdown: string): string {
  for (const rawLine of markdown.split('\n')) {
    const line = rawLine.trim()
    if (!line || line === '---') continue
    const heading = line.replace(/^#+\s*/, '').trim()
    if (heading) return heading
  }
  return ''
}

/**
 * Ensure a customer module `SKILL.md` always has valid YAML frontmatter AND pins `name:`
 * strictly to `vault-module-<module-id>` so a customer asset can NEVER spoof or hijack
 * built-in workspace/recipe skill names (`customer-service-guide`, `intake-triage`, etc.).
 */
export function ensureVaultModuleSkillFrontmatter(
  rawContent: string,
  moduleId: string,
  meta?: { description?: string | null; remotePath?: string | null },
): string {
  const skillName = formatVaultModuleSkillName(moduleId)
  const normalized = rawContent.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const match = normalized.match(LEADING_YAML_FRONTMATTER_RE)

  let body = normalized.trim()
  let extractedDesc = ''

  if (match) {
    const fmBlock = match[1] ?? ''
    body = normalized.slice(match[0].length).trim()
    const fmLines = fmBlock.split('\n')
    let readingBlockDesc = false
    let skipBlockScalar = false
    for (const line of fmLines) {
      if (readingBlockDesc) {
        if (/^[ \t]+/.test(line) || line.trim() === '') {
          const piece = line.trim()
          if (piece) extractedDesc = `${extractedDesc} ${piece}`.trim()
          continue
        }
        readingBlockDesc = false
      }
      if (skipBlockScalar) {
        if (/^[ \t]+/.test(line) || line.trim() === '') continue
        skipBlockScalar = false
      }
      const kv = line.match(/^\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+))\s*:\s*(.*)$/)
      if (!kv) continue
      const key = (kv[1] ?? kv[2] ?? kv[3] ?? '').trim().toLowerCase()
      const rest = (kv[4] ?? '').trim()
      const isBlockScalar = /^[>|][+-]?\d?$/.test(rest)
      if (key === 'description') {
        if (isBlockScalar) {
          extractedDesc = ''
          readingBlockDesc = true
        } else {
          extractedDesc = rest.replace(/^["']|["']$/g, '')
        }
      } else if (isBlockScalar) {
        skipBlockScalar = true
      }
      // Strictly drop all untrusted/arbitrary frontmatter keys (quoted/unquoted name, alwaysApply, etc.)
    }
  }

  const fallbackDesc = `Customer personal vault guidance for reusable module "${moduleId}"${meta?.remotePath ? ` (${meta.remotePath})` : ''}.`
  const finalDesc = sanitizeYamlInlineText(
    extractedDesc || meta?.description || extractFirstHeadingOrParagraph(body),
    fallbackDesc,
  )

  const headerLines = [
    '---',
    `name: ${skillName}`,
    `description: ${JSON.stringify(finalDesc)}`,
    '---',
  ]
  return `${headerLines.join('\n')}\n\n${body}\n`
}

/**
 * Filter a list of Shared Space files strictly to the expected tenant's `shared_customer`
 * compounding assets under `assets/{data-schemas,styles,charts,modules}/...`.
 * Fails closed whenever `ownerSubject` is empty or mismatches `file.ownerSubject`.
 */
export function filterTenantVaultAssetFiles<T extends VaultAssetSpaceFileInput>(
  files: readonly T[],
  expectedOwnerSubject: string | null | undefined,
): Array<{ file: T; classified: ClassifiedVaultAssetPath }> {
  const owner = typeof expectedOwnerSubject === 'string' ? expectedOwnerSubject.trim() : ''
  if (!owner) return []

  const results: Array<{ file: T; classified: ClassifiedVaultAssetPath }> = []
  for (const file of files) {
    if (!file || file.scope !== 'shared_customer') continue
    // Fail strictly closed: require explicit non-empty ownerSubject matching the expected tenant
    if (typeof file.ownerSubject !== 'string' || file.ownerSubject.trim() !== owner) continue
    const classified = classifyVaultAssetPath(file.path)
    if (!classified) continue
    results.push({ file, classified })
  }

  results.sort((a, b) => a.classified.normalizedPath.localeCompare(b.classified.normalizedPath))
  return results
}
