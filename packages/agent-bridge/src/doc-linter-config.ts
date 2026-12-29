// Project `.doc-ci.json` / `.docci.json` & glossary config loader for `doc-linter.ts`.
import { lstat, readFile } from 'node:fs/promises'
import path from 'node:path'
import { isPathSafelyInsideRoot } from './path-safety.ts'

export const DOC_CI_CONFIG_FILENAME = '.doc-ci.json'
export const DOC_CI_ALT_CONFIG_FILENAME = '.docci.json'

export interface GlossaryTermEntry {
  canonical: string
  aliases?: string[]
  forbiddenVariants?: string[]
}

export interface ProjectDocCiConfig {
  forbiddenTerms?: string[]
  allowedTerms?: string[]
  glossary?: Array<string | GlossaryTermEntry>
  maxAdjacentOverlap?: number
  minRepeatedEntities?: number
  preserveXlsxSheets?: string[]
}

/** Load optional `<sandboxDir>/.doc-ci.json` or `.docci.json` (returns null if absent; rejects symlinks). */
export async function loadProjectDocCiConfig(sandboxDir: string): Promise<ProjectDocCiConfig | null> {
  const root = path.resolve(sandboxDir)
  let cfgPath = path.join(root, DOC_CI_CONFIG_FILENAME)
  let activeFilename = DOC_CI_CONFIG_FILENAME
  let st
  try {
    st = await lstat(cfgPath)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
    cfgPath = path.join(root, DOC_CI_ALT_CONFIG_FILENAME)
    activeFilename = DOC_CI_ALT_CONFIG_FILENAME
    try {
      st = await lstat(cfgPath)
    } catch (err2) {
      if ((err2 as NodeJS.ErrnoException)?.code === 'ENOENT') return null
      throw err2
    }
  }
  if (st.isSymbolicLink() || !(await isPathSafelyInsideRoot(root, cfgPath))) {
    throw new Error(`Refusing unsafe ${activeFilename} outside sandbox`)
  }
  const parsed = JSON.parse(await readFile(cfgPath, 'utf8')) as unknown
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${activeFilename} must be a JSON object`)
  }
  const obj = parsed as Record<string, unknown>
  const toStrArray = (v: unknown): string[] | undefined =>
    Array.isArray(v)
      ? v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim())
      : undefined
  const glossary = Array.isArray(obj.glossary)
    ? obj.glossary
        .map((item): string | GlossaryTermEntry | null => {
          if (typeof item === 'string' && item.trim()) return item.trim()
          if (item && typeof item === 'object' && !Array.isArray(item)) {
            const rec = item as Record<string, unknown>
            const canonical = typeof rec.canonical === 'string' ? rec.canonical.trim() : ''
            if (!canonical) return null
            return {
              canonical,
              aliases: toStrArray(rec.aliases),
              forbiddenVariants: toStrArray(rec.forbiddenVariants ?? rec.forbidden_variants),
            }
          }
          return null
        })
        .filter((x): x is string | GlossaryTermEntry => x !== null)
    : undefined

  return {
    ...(toStrArray(obj.forbiddenTerms) ? { forbiddenTerms: toStrArray(obj.forbiddenTerms) } : {}),
    ...(toStrArray(obj.allowedTerms) ? { allowedTerms: toStrArray(obj.allowedTerms) } : {}),
    ...(glossary ? { glossary } : {}),
    ...(typeof obj.maxAdjacentOverlap === 'number' && Number.isFinite(obj.maxAdjacentOverlap)
      ? { maxAdjacentOverlap: obj.maxAdjacentOverlap }
      : {}),
    ...(typeof obj.minRepeatedEntities === 'number' && Number.isFinite(obj.minRepeatedEntities)
      ? { minRepeatedEntities: Math.floor(obj.minRepeatedEntities) }
      : {}),
    ...(toStrArray(obj.preserveXlsxSheets) ? { preserveXlsxSheets: toStrArray(obj.preserveXlsxSheets) } : {}),
  }
}

export function parseGlossaryFileContent(raw: string): { terms: GlossaryTermEntry[]; forbiddenTerms: string[] } {
  const trimmed = raw.trim()
  if (!trimmed) return { terms: [], forbiddenTerms: [] }
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>
      const terms: GlossaryTermEntry[] = []
      if (Array.isArray(obj.terms)) {
        for (const item of obj.terms) {
          if (!item || typeof item !== 'object') continue
          const rec = item as Record<string, unknown>
          const canonical = typeof rec.canonical === 'string' ? rec.canonical.trim() : ''
          if (!canonical) continue
          const toArr = (v: unknown) =>
            Array.isArray(v)
              ? v.filter((x): x is string => typeof x === 'string' && Boolean(x.trim())).map((x) => x.trim())
              : []
          terms.push({
            canonical,
            aliases: toArr(rec.aliases),
            forbiddenVariants: toArr(rec.forbiddenVariants ?? rec.forbidden_variants),
          })
        }
      }
      const rawFt = obj.forbiddenTerms ?? obj.forbidden_terms
      const forbiddenTerms = Array.isArray(rawFt)
        ? rawFt.filter((x): x is string => typeof x === 'string' && Boolean(x.trim())).map((x) => x.trim())
        : []
      return { terms, forbiddenTerms }
    } catch {
      // fall through
    }
  }
  const unquote = (s: string) => s.trim().replace(/^["']|["']$/g, '')
  const parseArr = (s: string) =>
    s.trim().startsWith('[') && s.trim().endsWith(']')
      ? s.trim().slice(1, -1).split(',').map(unquote).filter(Boolean)
      : []

  const terms: GlossaryTermEntry[] = []
  const forbiddenTerms: string[] = []
  let section: 'none' | 'terms' | 'forbidden' = 'none'
  let sub: 'none' | 'aliases' | 'fv' = 'none'
  let cur: GlossaryTermEntry | null = null

  for (const rawLine of trimmed.replace(/\r\n/g, '\n').split('\n')) {
    const line = rawLine.replace(/(^|\s)#.*$/, '').trimEnd()
    if (!line.trim()) continue
    const indent = line.length - line.trimStart().length
    const text = line.trim()
    if (indent === 0) {
      sub = 'none'
      cur = null
      if (/^terms\s*:/.test(text)) section = 'terms'
      else if (/^(?:forbidden_terms|forbiddenTerms)\s*:/.test(text)) {
        section = 'forbidden'
        forbiddenTerms.push(...parseArr(text.slice(text.indexOf(':') + 1)))
      } else section = 'none'
      continue
    }
    if (section === 'forbidden' && text.startsWith('- ')) {
      const val = unquote(text.slice(2))
      if (val) forbiddenTerms.push(val)
    } else if (section === 'terms') {
      if (text.startsWith('- ') && indent <= 4) {
        sub = 'none'
        const rest = text.slice(2).trim()
        const mCan = rest.match(/^canonical\s*:\s*(.+)$/)
        if (mCan?.[1]) {
          cur = { canonical: unquote(mCan[1]), aliases: [], forbiddenVariants: [] }
          terms.push(cur)
        } else if (rest.startsWith('{') && rest.endsWith('}')) {
          const can = rest.match(/canonical\s*:\s*("[^"]*"|'[^']*'|[^,}]+)/)?.[1]
          if (can) {
            cur = {
              canonical: unquote(can),
              aliases: parseArr(rest.match(/aliases\s*:\s*(\[[^\]]*\])/)?.[1] ?? ''),
              forbiddenVariants: parseArr(
                rest.match(/(?:forbidden_variants|forbiddenVariants)\s*:\s*(\[[^\]]*\])/)?.[1] ?? '',
              ),
            }
            terms.push(cur)
          }
        }
      } else if (cur) {
        if (/^canonical\s*:/.test(text)) cur.canonical = unquote(text.slice(text.indexOf(':') + 1))
        else if (/^aliases\s*:/.test(text)) {
          const after = text.slice(text.indexOf(':') + 1).trim()
          if (after.startsWith('[')) {
            cur.aliases = parseArr(after)
            sub = 'none'
          } else sub = 'aliases'
        } else if (/^(?:forbidden_variants|forbiddenVariants)\s*:/.test(text)) {
          const after = text.slice(text.indexOf(':') + 1).trim()
          if (after.startsWith('[')) {
            cur.forbiddenVariants = parseArr(after)
            sub = 'none'
          } else sub = 'fv'
        } else if (text.startsWith('- ')) {
          const val = unquote(text.slice(2))
          if (val && sub === 'aliases') (cur.aliases ??= []).push(val)
          if (val && sub === 'fv') (cur.forbiddenVariants ??= []).push(val)
        }
      }
    }
  }
  return { terms: terms.filter((t) => Boolean(t.canonical)), forbiddenTerms }
}
