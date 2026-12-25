// Prototype-safe, zero-dependency pure-Node YAML subset parser & frontmatter helper
// for Linked Master Document manifests (`document.yaml`, `project.yaml`) and `00-facts/*` registries.

import { HttpError } from '../../errors.ts'

export const MAX_YAML_BYTES = 512 * 1024
export const MAX_YAML_DEPTH = 16
export const FORBIDDEN_YAML_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export function createSafeRecord(): Record<string, unknown> {
  return Object.create(null) as Record<string, unknown>
}

export function setSafeKey(target: Record<string, unknown>, key: string, value: unknown): void {
  if (!key || FORBIDDEN_YAML_KEYS.has(key)) return
  target[key] = value
}

function stripYamlInlineComment(raw: string): string {
  let inSingle = false
  let inDouble = false
  let escaped = false
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!
    if (escaped) {
      escaped = false
      continue
    }
    if (inDouble && ch === '\\') {
      escaped = true
      continue
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle
      continue
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble
      continue
    }
    if (!inSingle && !inDouble && ch === '#' && (i === 0 || /\s/.test(raw[i - 1]!))) {
      return raw.slice(0, i).trimEnd()
    }
  }
  return raw.trimEnd()
}

function splitTopLevelCommas(raw: string): string[] {
  const parts: string[] = []
  let current = ''
  let inSingle = false
  let inDouble = false
  let escaped = false
  let depth = 0
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (inDouble && ch === '\\') {
      current += ch
      escaped = true
      continue
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle
      continue
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble
      continue
    }
    if (!inSingle && !inDouble) {
      if (ch === '[' || ch === '{') depth += 1
      else if (ch === ']' || ch === '}') depth = Math.max(0, depth - 1)
      else if (ch === ',' && depth === 0) {
        parts.push(current.trim())
        current = ''
        continue
      }
    }
    current += ch
  }
  if (current.trim().length > 0) parts.push(current.trim())
  return parts
}

function findUnquotedColon(line: string): number {
  let inSingle = false
  let inDouble = false
  let escaped = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!
    if (escaped) {
      escaped = false
      continue
    }
    if (inDouble && ch === '\\') {
      escaped = true
      continue
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle
      continue
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble
      continue
    }
    if (!inSingle && !inDouble && ch === ':') {
      const next = line[i + 1]
      if (next === undefined || next === ' ' || next === '\t') {
        return i
      }
    }
  }
  return -1
}

function parseYamlScalar(raw: string, depth = 0): unknown {
  if (depth > MAX_YAML_DEPTH) return raw
  const cleaned = stripYamlInlineComment(raw).trim()
  if (cleaned === '' || cleaned === 'null' || cleaned === '~') return null
  if (cleaned === 'true') return true
  if (cleaned === 'false') return false
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(cleaned)) {
    const n = Number(cleaned)
    if (Number.isFinite(n)) return n
  }
  if (cleaned.startsWith('"') && cleaned.endsWith('"') && cleaned.length >= 2) {
    try {
      return JSON.parse(cleaned)
    } catch {
      return cleaned.slice(1, -1)
    }
  }
  if (cleaned.startsWith("'") && cleaned.endsWith("'") && cleaned.length >= 2) {
    return cleaned.slice(1, -1).replace(/''/g, "'")
  }
  if (cleaned.startsWith('[') && cleaned.endsWith(']')) {
    const inner = cleaned.slice(1, -1).trim()
    if (!inner) return []
    return splitTopLevelCommas(inner).map((part) => parseYamlScalar(part, depth + 1))
  }
  if (cleaned.startsWith('{') && cleaned.endsWith('}')) {
    const inner = cleaned.slice(1, -1).trim()
    const obj = createSafeRecord()
    if (!inner) return obj
    for (const part of splitTopLevelCommas(inner)) {
      const colonIdx = findUnquotedColon(part)
      if (colonIdx <= 0) continue
      const key = String(parseYamlScalar(part.slice(0, colonIdx), depth + 1) ?? '').trim()
      const val = parseYamlScalar(part.slice(colonIdx + 1), depth + 1)
      setSafeKey(obj, key, val)
    }
    return obj
  }
  return cleaned
}

interface YamlLine {
  indent: number
  text: string
  raw: string
  rawIdx: number
}

function parseBlockScalar(
  rawLines: string[],
  startRawIdx: number,
  parentIndent: number,
  style: string,
): { value: string; consumedCount: number } {
  const folded = style.startsWith('>')
  const chomp = style.endsWith('-') ? 'strip' : style.endsWith('+') ? 'keep' : 'clip'
  const collected: string[] = []
  let blockIndent: number | null = null
  let idx = startRawIdx
  while (idx < rawLines.length) {
    const line = rawLines[idx]!
    if (line.trim() === '') {
      collected.push('')
      idx += 1
      continue
    }
    let ind = 0
    while (ind < line.length && line[ind] === ' ') ind += 1
    if (ind <= parentIndent) break
    if (blockIndent === null) blockIndent = ind
    collected.push(line.slice(Math.min(ind, blockIndent)))
    idx += 1
  }
  while (chomp === 'strip' && collected.length > 0 && collected[collected.length - 1] === '') {
    collected.pop()
  }
  const joined = folded ? collected.join(' ').replace(/\s+/g, ' ').trim() : collected.join('\n')
  return {
    value: chomp === 'strip' ? joined.replace(/\n+$/, '') : joined,
    consumedCount: idx - startRawIdx,
  }
}

export function sanitizeParsedJson(value: unknown, depth = 0): unknown {
  if (depth > MAX_YAML_DEPTH || value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeParsedJson(item, depth + 1))
  }
  const obj = createSafeRecord()
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_YAML_KEYS.has(k)) continue
    obj[k] = sanitizeParsedJson(v, depth + 1)
  }
  return obj
}

export function parseSimpleYaml(source: string): unknown {
  if (Buffer.byteLength(source, 'utf8') > MAX_YAML_BYTES) {
    throw new HttpError(
      400,
      'invalid_master_doc_manifest',
      `YAML document exceeds maximum allowed size (${MAX_YAML_BYTES} bytes)`,
    )
  }
  const stripped = source.replace(/^\uFEFF/, '').trim()
  if (!stripped) return createSafeRecord()
  if (stripped.startsWith('{') || stripped.startsWith('[')) {
    try {
      return sanitizeParsedJson(JSON.parse(stripped), 0)
    } catch {
      // fall through to line-based YAML parser
    }
  }

  const normalized = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const rawLines = normalized.split('\n')
  const indexedLines: YamlLine[] = []
  for (let rawIdx = 0; rawIdx < rawLines.length; rawIdx += 1) {
    const raw = rawLines[rawIdx]!
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith('#') || trimmed === '---' || trimmed === '...') continue
    let indent = 0
    while (indent < raw.length && raw[indent] === ' ') indent += 1
    indexedLines.push({ indent, text: raw.slice(indent), raw, rawIdx })
  }
  if (indexedLines.length === 0) return createSafeRecord()

  let cursor = 0

  function parseBlock(minIndent: number, depth: number): unknown {
    if (depth > MAX_YAML_DEPTH || cursor >= indexedLines.length) return null
    const first = indexedLines[cursor]!
    if (first.indent < minIndent) return null
    if (first.text === '-' || first.text.startsWith('- ')) {
      return parseSequence(first.indent, depth)
    }
    return parseMapping(first.indent, depth)
  }

  function advancePastRawIdx(targetRawIdxExclusive: number): void {
    while (cursor < indexedLines.length && indexedLines[cursor]!.rawIdx < targetRawIdxExclusive) {
      cursor += 1
    }
  }

  function parseSequence(seqIndent: number, depth: number): unknown[] {
    const arr: unknown[] = []
    while (cursor < indexedLines.length) {
      const line = indexedLines[cursor]!
      if (line.indent !== seqIndent) break
      if (!(line.text === '-' || line.text.startsWith('- '))) break

      const rest = line.text === '-' ? '' : line.text.slice(2).trimStart()
      const itemContentIndent = line.indent + 2
      cursor += 1

      if (!rest) {
        if (cursor < indexedLines.length && indexedLines[cursor]!.indent > seqIndent) {
          arr.push(parseBlock(indexedLines[cursor]!.indent, depth + 1))
        } else {
          arr.push(null)
        }
        continue
      }

      if (/^[|>][+-]?$/.test(stripYamlInlineComment(rest).trim())) {
        const block = parseBlockScalar(
          rawLines,
          line.rawIdx + 1,
          line.indent,
          stripYamlInlineComment(rest).trim(),
        )
        advancePastRawIdx(line.rawIdx + 1 + block.consumedCount)
        arr.push(block.value)
        continue
      }

      const colonIdx = findUnquotedColon(rest)
      if (colonIdx > 0) {
        const obj = createSafeRecord()
        const key = String(parseYamlScalar(rest.slice(0, colonIdx), depth + 1) ?? '').trim()
        const valRaw = stripYamlInlineComment(rest.slice(colonIdx + 1)).trim()
        if (!valRaw) {
          if (cursor < indexedLines.length && indexedLines[cursor]!.indent > itemContentIndent) {
            setSafeKey(obj, key, parseBlock(indexedLines[cursor]!.indent, depth + 1))
          } else {
            setSafeKey(obj, key, null)
          }
        } else if (/^[|>][+-]?$/.test(valRaw)) {
          const block = parseBlockScalar(rawLines, line.rawIdx + 1, itemContentIndent, valRaw)
          advancePastRawIdx(line.rawIdx + 1 + block.consumedCount)
          setSafeKey(obj, key, block.value)
        } else {
          setSafeKey(obj, key, parseYamlScalar(valRaw, depth + 1))
        }

        if (cursor < indexedLines.length && indexedLines[cursor]!.indent >= itemContentIndent) {
          const more = parseMapping(indexedLines[cursor]!.indent, depth + 1)
          for (const [k, v] of Object.entries(more)) {
            setSafeKey(obj, k, v)
          }
        }
        arr.push(obj)
      } else {
        arr.push(parseYamlScalar(rest, depth + 1))
      }
    }
    return arr
  }

  function parseMapping(mapIndent: number, depth: number): Record<string, unknown> {
    const obj = createSafeRecord()
    while (cursor < indexedLines.length) {
      const line = indexedLines[cursor]!
      if (line.indent !== mapIndent) break
      if (line.text === '-' || line.text.startsWith('- ')) break

      const colonIdx = findUnquotedColon(line.text)
      if (colonIdx <= 0) {
        cursor += 1
        continue
      }
      const key = String(parseYamlScalar(line.text.slice(0, colonIdx), depth + 1) ?? '').trim()
      const valRaw = stripYamlInlineComment(line.text.slice(colonIdx + 1)).trim()
      cursor += 1

      if (/^[|>][+-]?$/.test(valRaw)) {
        const block = parseBlockScalar(rawLines, line.rawIdx + 1, mapIndent, valRaw)
        advancePastRawIdx(line.rawIdx + 1 + block.consumedCount)
        setSafeKey(obj, key, block.value)
        continue
      }

      if (valRaw.length > 0) {
        setSafeKey(obj, key, parseYamlScalar(valRaw, depth + 1))
        continue
      }

      if (cursor < indexedLines.length) {
        const next = indexedLines[cursor]!
        if (next.indent > mapIndent) {
          setSafeKey(obj, key, parseBlock(next.indent, depth + 1))
        } else if (
          next.indent === mapIndent &&
          (next.text === '-' || next.text.startsWith('- '))
        ) {
          setSafeKey(obj, key, parseSequence(next.indent, depth + 1))
        } else {
          setSafeKey(obj, key, null)
        }
      } else {
        setSafeKey(obj, key, null)
      }
    }
    return obj
  }

  return parseBlock(indexedLines[0]!.indent, 0)
}

export function stripMarkdownFrontmatter(markdown: string): {
  frontmatter: Record<string, unknown>
  body: string
} {
  const normalized = markdown.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const match = normalized.match(/^---\n([\s\S]*?)\n---(?:\n|$)/)
  if (!match) {
    return { frontmatter: createSafeRecord(), body: normalized }
  }
  let fm: Record<string, unknown> = createSafeRecord()
  try {
    const parsed = parseSimpleYaml(match[1] ?? '')
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      fm = parsed as Record<string, unknown>
    }
  } catch {
    // ignore malformed frontmatter and still strip block cleanly
  }
  return {
    frontmatter: fm,
    body: normalized.slice(match[0].length),
  }
}
