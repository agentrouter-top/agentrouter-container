import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** Absolute path of `apps/container-runtime/web`. */
export const WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'web')

const IMPORT_RE = /@import\s+(?:url\(\s*)?(['"])([^'"]+)\1\s*\)?\s*[^;]*;/g

/** Strip CSS comments so commented-out `@import` lines are never followed. */
function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '')
}

/** Local `@import` targets of a stylesheet, in cascade order (relative to the importing file). */
export function listCssImports(css: string): string[] {
  const out: string[] = []
  for (const m of stripComments(css).matchAll(IMPORT_RE)) out.push(m[2] as string)
  return out
}

/**
 * Read a web stylesheet with every local `@import './x.css';` inlined at the import site,
 * exactly as a browser's cascade would apply it. Existing CSS assertions can therefore keep
 * matching against one resolved string after `web/styles.css` became a thin import manifest.
 * Imports must stay inside `WEB_DIR` and may not form cycles.
 */
export async function readResolvedWebCss(entry = 'styles.css', seen: string[] = []): Promise<string> {
  const abs = path.resolve(WEB_DIR, entry)
  if (!abs.startsWith(WEB_DIR + path.sep)) throw new Error(`CSS import escapes web dir: ${entry}`)
  if (seen.includes(abs)) throw new Error(`CSS @import cycle: ${[...seen, abs].join(' -> ')}`)
  const css = await readFile(abs, 'utf8')
  const imports = listCssImports(css)
  if (imports.length === 0) return css
  if (/^[\s\S]*?\{/.test(stripComments(css).replace(IMPORT_RE, ''))) {
    throw new Error(`${entry} mixes @import with rules; a manifest must contain @import only`)
  }
  const parts: string[] = []
  for (const rel of imports) {
    const next = path.relative(WEB_DIR, path.resolve(path.dirname(abs), rel))
    parts.push(await readResolvedWebCss(next, [...seen, abs]))
  }
  return parts.join('')
}
