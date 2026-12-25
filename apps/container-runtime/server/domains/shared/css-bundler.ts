// 63-to-1 Recursive Cached `/styles.css` Bundler with relative `url(...)` rewriting,
// mtime invalidation, gzip compression, strong ETag, and strict path-traversal defense.
import { createHash } from 'node:crypto'
import { readFile, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { gzipSync } from 'node:zlib'
import { HttpError } from '../../errors.ts'

export interface TrackedFile {
  filePath: string
  mtimeMs: number
  size: number
}

export interface CachedCompressedPayload {
  rawBuffer: Buffer
  gzipBuffer: Buffer
  digest: string
  etagRaw: string
  etagGzip: string
}

export interface CachedCssBundle extends CachedCompressedPayload {
  files: TrackedFile[]
}

const cssBundleCache = new Map<string, CachedCssBundle>()
const cssBundleInflight = new Map<string, Promise<CachedCssBundle>>()

export function sha256Hex24(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex').slice(0, 24)
}

export function makeCompressedPayload(rawBuffer: Buffer): CachedCompressedPayload {
  const gzipBuffer = gzipSync(rawBuffer, { level: 6 })
  const digest = sha256Hex24(rawBuffer)
  return {
    rawBuffer,
    gzipBuffer,
    digest,
    etagRaw: `"${digest}"`,
    etagGzip: `"${digest}-gzip"`,
  }
}

export function isWithinRoot(rootDir: string, candidatePath: string): boolean {
  const rel = path.relative(rootDir, candidatePath)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

export async function areTrackedFilesFresh(files: TrackedFile[]): Promise<boolean> {
  try {
    const stats = await Promise.all(files.map((f) => stat(f.filePath)))
    for (let i = 0; i < files.length; i += 1) {
      const expected = files[i]!
      const actual = stats[i]!
      if (
        !actual.isFile() ||
        actual.mtimeMs !== expected.mtimeMs ||
        actual.size !== expected.size
      ) {
        return false
      }
    }
    return true
  } catch {
    return false
  }
}

function parseCssImportDirective(
  statement: string,
): { rawTarget: string; mediaQuery: string } | null {
  const urlMatch = statement.match(
    /^@import\s+url\(\s*(?:'([^']*)'|"([^"]*)"|([^)'"\s]+))\s*\)([^;]*);$/i,
  )
  if (urlMatch) {
    const rawTarget = (urlMatch[1] ?? urlMatch[2] ?? urlMatch[3] ?? '').trim()
    const mediaQuery = (urlMatch[4] ?? '').trim()
    return rawTarget ? { rawTarget, mediaQuery } : null
  }
  const strMatch = statement.match(/^@import\s+(?:'([^']*)'|"([^"]*)")([^;]*);$/i)
  if (strMatch) {
    const rawTarget = (strMatch[1] ?? strMatch[2] ?? '').trim()
    const mediaQuery = (strMatch[3] ?? '').trim()
    return rawTarget ? { rawTarget, mediaQuery } : null
  }
  return null
}

function isExternalCssRef(ref: string): boolean {
  return /^(?:https?:|data:|blob:|about:|\/\/)/i.test(ref)
}

/**
 * Rewrite relative `url(...)` references inside an inlined stylesheet so paths remain valid
 * when served from `/styles.css`. Skips comments, non-url strings, absolute/external/data/hash URLs.
 */
function rewriteRelativeCssUrls(css: string, cssRelDirPosix: string): string {
  if (!css || !/url\s*\(/i.test(css)) return css
  let out = ''
  let i = 0
  const len = css.length

  while (i < len) {
    const ch = css[i]!
    if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2)
      if (end === -1) {
        out += css.slice(i)
        break
      }
      out += css.slice(i, end + 2)
      i = end + 2
      continue
    }
    if (ch === "'" || ch === '"') {
      const quote = ch
      let j = i + 1
      while (j < len) {
        if (css[j] === '\\') {
          j += 2
          continue
        }
        if (css[j] === quote) {
          j += 1
          break
        }
        j += 1
      }
      out += css.slice(i, j)
      i = j
      continue
    }
    if (
      (ch === 'u' || ch === 'U') &&
      (css[i + 1] === 'r' || css[i + 1] === 'R') &&
      (css[i + 2] === 'l' || css[i + 2] === 'L') &&
      (i === 0 || !/[A-Za-z0-9_-]/.test(css[i - 1]!))
    ) {
      let openIdx = i + 3
      while (openIdx < len && /\s/.test(css[openIdx]!)) openIdx += 1
      if (css[openIdx] === '(') {
        let j = openIdx + 1
        let innerQuote: string | null = null
        while (j < len) {
          const c = css[j]!
          if (innerQuote) {
            if (c === '\\') {
              j += 2
              continue
            }
            if (c === innerQuote) innerQuote = null
            j += 1
            continue
          }
          if (c === "'" || c === '"') {
            innerQuote = c
            j += 1
            continue
          }
          if (c === ')') break
          j += 1
        }
        if (j < len && css[j] === ')') {
          const rawInside = css.slice(openIdx + 1, j).trim()
          let quote = ''
          let target = rawInside
          if (
            (rawInside.startsWith("'") && rawInside.endsWith("'") && rawInside.length >= 2) ||
            (rawInside.startsWith('"') && rawInside.endsWith('"') && rawInside.length >= 2)
          ) {
            quote = rawInside[0]!
            target = rawInside.slice(1, -1).trim()
          }
          if (
            target &&
            !isExternalCssRef(target) &&
            !target.startsWith('/') &&
            !target.startsWith('#') &&
            !target.includes('\\') &&
            !target.includes('\0')
          ) {
            const m = target.match(/^([^?#]+)([?#].*)?$/)
            const pathPart = m?.[1] ?? ''
            const suffix = m?.[2] ?? ''
            if (pathPart) {
              const joined =
                !cssRelDirPosix || cssRelDirPosix === '.'
                  ? pathPart
                  : `${cssRelDirPosix}/${pathPart}`
              const normalized = path.posix.normalize(joined)
              if (
                normalized &&
                normalized !== '..' &&
                !normalized.startsWith('../') &&
                !normalized.startsWith('/')
              ) {
                const q = quote || "'"
                out += `url(${q}./${normalized}${suffix}${q})`
                i = j + 1
                continue
              }
            }
          }
          out += css.slice(i, j + 1)
          i = j + 1
          continue
        }
      }
    }

    out += ch
    i += 1
  }
  return out
}

async function bundleCssFileRecursive(
  realFilePath: string,
  realWebDir: string,
  activeStack: Set<string>,
  trackedFiles: Map<string, TrackedFile>,
): Promise<string> {
  if (activeStack.has(realFilePath)) {
    throw new HttpError(500, 'css_bundle_cycle', 'Circular CSS @import detected')
  }
  const fileStat = await stat(realFilePath)
  if (!fileStat.isFile()) {
    throw new HttpError(404, 'not_found', 'CSS asset is not a file')
  }
  trackedFiles.set(realFilePath, {
    filePath: realFilePath,
    mtimeMs: fileStat.mtimeMs,
    size: fileStat.size,
  })

  const css = await readFile(realFilePath, 'utf8')
  const relFromWeb = path.relative(realWebDir, realFilePath).replace(/\\/g, '/')
  const cssRelDirPosix = path.posix.dirname(relFromWeb)

  activeStack.add(realFilePath)
  try {
    const chunks: string[] = []
    let sliceStart = 0
    let i = 0
    const len = css.length

    while (i < len) {
      const ch = css[i]!
      if (ch === '/' && css[i + 1] === '*') {
        const end = css.indexOf('*/', i + 2)
        if (end === -1) break
        i = end + 2
        continue
      }
      if (ch === "'" || ch === '"') {
        const quote = ch
        let j = i + 1
        while (j < len) {
          if (css[j] === '\\') {
            j += 2
            continue
          }
          if (css[j] === quote) {
            j += 1
            break
          }
          j += 1
        }
        i = j
        continue
      }
      if (
        ch === '@' &&
        css.slice(i, i + 7).toLowerCase() === '@import' &&
        (i + 7 >= len || /[\s'"u(]/i.test(css[i + 7]!))
      ) {
        let j = i + 7
        let parenDepth = 0
        while (j < len) {
          const c = css[j]!
          if (c === "'" || c === '"') {
            const q = c
            j += 1
            while (j < len) {
              if (css[j] === '\\') {
                j += 2
                continue
              }
              if (css[j] === q) {
                j += 1
                break
              }
              j += 1
            }
            continue
          }
          if (c === '(') parenDepth += 1
          else if (c === ')' && parenDepth > 0) parenDepth -= 1
          else if (c === ';' && parenDepth === 0) break
          j += 1
        }

        if (j < len && css[j] === ';') {
          const stmt = css.slice(i, j + 1)
          const parsed = parseCssImportDirective(stmt)
          if (parsed && !isExternalCssRef(parsed.rawTarget)) {
            if (i > sliceStart) {
              chunks.push(rewriteRelativeCssUrls(css.slice(sliceStart, i), cssRelDirPosix))
            }

            const rawWithoutQuery = parsed.rawTarget.split(/[?#]/)[0] ?? ''
            let decodedTarget: string
            try {
              decodedTarget = decodeURIComponent(rawWithoutQuery)
            } catch {
              throw new HttpError(403, 'forbidden', 'Invalid CSS @import path')
            }
            if (
              !decodedTarget ||
              decodedTarget.includes('\0') ||
              decodedTarget.includes('\\') ||
              /^[A-Za-z]:/.test(decodedTarget)
            ) {
              throw new HttpError(403, 'forbidden', 'Invalid CSS @import path')
            }

            const candidatePath = decodedTarget.startsWith('/')
              ? path.resolve(realWebDir, decodedTarget.replace(/^\/+/, ''))
              : path.resolve(path.dirname(realFilePath), decodedTarget)

            if (!isWithinRoot(realWebDir, candidatePath)) {
              throw new HttpError(403, 'forbidden', 'CSS @import escapes web root')
            }
            if (path.extname(candidatePath).toLowerCase() !== '.css') {
              throw new HttpError(403, 'forbidden', 'CSS @import must reference a .css file')
            }

            let realTarget: string
            try {
              realTarget = await realpath(candidatePath)
            } catch {
              throw new HttpError(404, 'not_found', `CSS @import asset not found: ${decodedTarget}`)
            }
            if (!isWithinRoot(realWebDir, realTarget)) {
              throw new HttpError(403, 'forbidden', 'CSS @import escapes web root')
            }

            const inlined = await bundleCssFileRecursive(
              realTarget,
              realWebDir,
              activeStack,
              trackedFiles,
            )
            const needsMediaWrap =
              parsed.mediaQuery.length > 0 &&
              !/^(?:layer|supports)\b/i.test(parsed.mediaQuery)
            if (needsMediaWrap) {
              chunks.push(`@media ${parsed.mediaQuery} {\n${inlined}\n}\n`)
            } else {
              chunks.push(inlined.endsWith('\n') ? inlined : `${inlined}\n`)
            }

            let nextIdx = j + 1
            if (css[nextIdx] === '\r' && css[nextIdx + 1] === '\n') nextIdx += 2
            else if (css[nextIdx] === '\n') nextIdx += 1
            sliceStart = nextIdx
            i = nextIdx
            continue
          }
          i = j + 1
          continue
        }
      }

      i += 1
    }

    if (sliceStart < len) {
      chunks.push(rewriteRelativeCssUrls(css.slice(sliceStart), cssRelDirPosix))
    }
    return chunks.join('')
  } finally {
    activeStack.delete(realFilePath)
  }
}

export async function getOrBuildStylesCssBundle(realWebDir: string): Promise<CachedCssBundle> {
  const existing = cssBundleCache.get(realWebDir)
  if (existing && (await areTrackedFilesFresh(existing.files))) {
    return existing
  }

  const inflight = cssBundleInflight.get(realWebDir)
  if (inflight) return inflight

  const buildPromise = (async (): Promise<CachedCssBundle> => {
    const entryCandidate = path.join(realWebDir, 'styles.css')
    let realEntry: string
    try {
      realEntry = await realpath(entryCandidate)
    } catch {
      throw new HttpError(404, 'not_found', 'Asset not found: /styles.css')
    }
    if (!isWithinRoot(realWebDir, realEntry)) {
      throw new HttpError(403, 'forbidden', 'Invalid static asset path')
    }

    const trackedFiles = new Map<string, TrackedFile>()
    const bundledCss = await bundleCssFileRecursive(
      realEntry,
      realWebDir,
      new Set<string>(),
      trackedFiles,
    )
    const payload = makeCompressedPayload(Buffer.from(bundledCss, 'utf8'))
    const built: CachedCssBundle = {
      ...payload,
      files: [...trackedFiles.values()],
    }
    if (cssBundleCache.size > 32) {
      cssBundleCache.clear()
    }
    cssBundleCache.set(realWebDir, built)
    return built
  })().finally(() => {
    cssBundleInflight.delete(realWebDir)
  })

  cssBundleInflight.set(realWebDir, buildPromise)
  return buildPromise
}
