// UTF-8 BOM stripping, manifest YAML object parsing, and fact-file flattening helpers.

import path from 'node:path'
import { HttpError } from '../../../errors.ts'
import {
  FORBIDDEN_YAML_KEYS,
  MAX_YAML_DEPTH,
  createSafeRecord,
  parseSimpleYaml,
  sanitizeParsedJson,
  stripMarkdownFrontmatter,
} from '../simple-yaml.ts'
import {
  MAX_FACT_ENTRIES,
  MAX_FACT_FILES,
  MAX_SECTION_COUNT,
  type ParsedManifest,
  type ParsedSectionDecl,
  type SpaceFileRecord,
} from './types.ts'

/** Strip one or more leading UTF-8 BOM (`\uFEFF`) characters so frontmatter, JSON, and headings parse cleanly. */
export function stripUtf8Bom(text: string): string {
  return text.replace(/^\uFEFF+/, '')
}

export function asString(val: unknown): string | undefined {
  if (typeof val === 'string' && val.trim()) return val.trim()
  if (typeof val === 'number' || typeof val === 'boolean') return String(val)
  return undefined
}

export function flattenFactsValue(
  value: unknown,
  prefix: string,
  target: Record<string, string>,
  depth = 0,
): void {
  if (depth > MAX_YAML_DEPTH || Object.keys(target).length >= MAX_FACT_ENTRIES) return
  if (value === null || value === undefined) return
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    if (prefix) target[prefix] = String(value)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (Object.keys(target).length >= MAX_FACT_ENTRIES) break
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const rec = item as Record<string, unknown>
        const rawId = rec.id ?? rec.key ?? rec.code
        if (typeof rawId === 'string' && rawId.trim()) {
          const id = rawId.trim()
          const primaryVal = rec.value ?? rec.title ?? rec.name ?? rec.label
          if (
            typeof primaryVal === 'string' ||
            typeof primaryVal === 'number' ||
            typeof primaryVal === 'boolean'
          ) {
            target[id] = String(primaryVal)
            if (prefix) target[`${prefix}.${id}`] = String(primaryVal)
          }
          for (const [k, v] of Object.entries(rec)) {
            if (FORBIDDEN_YAML_KEYS.has(k)) continue
            flattenFactsValue(v, `${id}.${k}`, target, depth + 1)
            if (prefix) flattenFactsValue(v, `${prefix}.${id}.${k}`, target, depth + 1)
          }
        }
      }
    }
    return
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_YAML_KEYS.has(k)) continue
      const nextPrefix = prefix ? `${prefix}.${k}` : k
      flattenFactsValue(v, nextPrefix, target, depth + 1)
    }
  }
}

export function parseManifestObject(raw: unknown): ParsedManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(
      400,
      'invalid_master_doc_manifest',
      'Master document manifest must be a YAML mapping',
    )
  }
  const rec = raw as Record<string, unknown>
  const docId = asString(rec.doc_id) ?? asString(rec.docId) ?? asString(rec.id)
  const title = asString(rec.title) ?? asString(rec.name)
  const version = asString(rec.version)

  const factsImportRaw = rec.facts_import ?? rec.factsImport ?? []
  const factsImport: string[] = []
  if (typeof factsImportRaw === 'string' && factsImportRaw.trim()) {
    factsImport.push(factsImportRaw.trim())
  } else if (Array.isArray(factsImportRaw)) {
    for (const entry of factsImportRaw) {
      if (typeof entry === 'string' && entry.trim()) {
        factsImport.push(entry.trim())
      } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const p =
          asString((entry as Record<string, unknown>).path) ??
          asString((entry as Record<string, unknown>).file)
        if (p) factsImport.push(p)
      }
    }
  }

  const inlineFacts =
    rec.facts && typeof rec.facts === 'object' && !Array.isArray(rec.facts)
      ? (rec.facts as Record<string, unknown>)
      : createSafeRecord()

  const rawSections = rec.sections ?? rec.modules ?? []
  const sections: ParsedSectionDecl[] = []
  if (Array.isArray(rawSections)) {
    for (const entry of rawSections.slice(0, MAX_SECTION_COUNT)) {
      if (typeof entry === 'string' && entry.trim()) {
        sections.push({ path: entry.trim() })
      } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const s = entry as Record<string, unknown>
        const secPath = asString(s.path) ?? asString(s.file) ?? asString(s.src)
        if (!secPath) continue
        sections.push({
          moduleId: asString(s.moduleId) ?? asString(s.module_id) ?? asString(s.id),
          title: asString(s.title) ?? asString(s.label),
          path: secPath,
        })
      }
    }
  }

  let linkedManifestPath =
    asString(rec.master_doc) ?? asString(rec.masterDoc) ?? asString(rec.manifest)
  if (!linkedManifestPath && Array.isArray(rec.documents)) {
    for (const d of rec.documents) {
      if (typeof d === 'string' && /\.ya?ml$/i.test(d.trim())) {
        linkedManifestPath = d.trim()
        break
      }
      if (d && typeof d === 'object' && !Array.isArray(d)) {
        const dRec = d as Record<string, unknown>
        const candidate = asString(dRec.manifest) ?? asString(dRec.path)
        if (candidate && /\.ya?ml$/i.test(candidate)) {
          linkedManifestPath = candidate
          break
        }
      }
    }
  }

  return {
    docId,
    title,
    version,
    factsImport: factsImport.slice(0, MAX_FACT_FILES),
    inlineFacts,
    sections,
    linkedManifestPath,
  }
}

export function parseFactFileText(
  file: Pick<SpaceFileRecord, 'area' | 'path'>,
  rawText: string,
  facts: Record<string, string>,
  unresolvedRefs: Set<string>,
): void {
  const cleanText = stripUtf8Bom(rawText)
  const ext = path.posix.extname(file.path).toLowerCase()
  if (ext === '.json') {
    try {
      flattenFactsValue(sanitizeParsedJson(JSON.parse(cleanText), 0), '', facts)
    } catch {
      unresolvedRefs.add(`invalid_fact_file:${file.area}/${file.path}`)
    }
    return
  }
  if (ext === '.md' || ext === '.markdown') {
    const { frontmatter } = stripMarkdownFrontmatter(cleanText)
    flattenFactsValue(frontmatter, '', facts)
    return
  }
  try {
    flattenFactsValue(parseSimpleYaml(cleanText), '', facts)
  } catch {
    unresolvedRefs.add(`invalid_fact_file:${file.area}/${file.path}`)
  }
}
