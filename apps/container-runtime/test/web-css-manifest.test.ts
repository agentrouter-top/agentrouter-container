import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { listCssImports, readResolvedWebCss, WEB_DIR } from './helpers/read-web-css.ts'

const STYLES_DIR = path.join(WEB_DIR, 'styles')
const MAX_MODULE_LINES = 800

async function walkCss(dir: string): Promise<string[]> {
  const out: string[] = []
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name)
    if (e.isDirectory()) out.push(...(await walkCss(full)))
    else if (e.name.endsWith('.css')) out.push(full)
  }
  return out
}

function braceBalance(css: string): number {
  const bare = css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, '""')
  let depth = 0
  for (const ch of bare) {
    if (ch === '{') depth += 1
    else if (ch === '}') depth -= 1
    if (depth < 0) return -1
  }
  return depth
}

describe('web stylesheet manifest (styles.css -> styles/**)', () => {
  it('keeps styles.css a pure, ordered, duplicate-free @import manifest', async () => {
    const manifest = await readFile(path.join(WEB_DIR, 'styles.css'), 'utf8')
    const imports = listCssImports(manifest)
    expect(imports.length).toBeGreaterThan(10)
    expect(new Set(imports).size, 'duplicate @import in manifest').toBe(imports.length)
    const residue = manifest
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/@import\s+'[^']+'\s*;/g, '')
      .trim()
    expect(residue, 'styles.css must contain only @import lines and comments').toBe('')
    for (const rel of imports) {
      expect(rel, 'imports must be local ./styles/ files').toMatch(/^\.\/styles\/[\w./-]+\.css$/)
      expect(rel).not.toContain('..')
    }
  })

  it('imports every module under styles/ (no orphans) and every import resolves', async () => {
    const manifest = await readFile(path.join(WEB_DIR, 'styles.css'), 'utf8')
    const imported = listCssImports(manifest).map((rel) => path.resolve(WEB_DIR, rel))
    const onDisk = await walkCss(STYLES_DIR)
    expect([...onDisk].sort()).toEqual([...imported].sort())
  })

  it('keeps every module <= 800 lines with balanced braces', async () => {
    for (const file of await walkCss(STYLES_DIR)) {
      const src = await readFile(file, 'utf8')
      const rel = path.relative(WEB_DIR, file).replace(/\\/g, '/')
      expect(src.split('\n').length, `${rel} exceeds ${MAX_MODULE_LINES} lines`).toBeLessThanOrEqual(MAX_MODULE_LINES + 1)
      expect(braceBalance(src), `${rel} must be self-contained (balanced braces)`).toBe(0)
      expect(src.endsWith('\n'), `${rel} must end with a newline`).toBe(true)
    }
  })

  it('resolves to one cascade with tokens first, the shell before viewers, and ops/AI gate last', async () => {
    const css = await readResolvedWebCss()
    expect(css.startsWith('/* ====')).toBe(true)
    const at = (needle: string) => {
      const i = css.indexOf(needle)
      expect(i, `missing ${needle}`).toBeGreaterThanOrEqual(0)
      return i
    }
    expect(at(':root {')).toBeLessThan(at('LAYER 1 · STOREFRONT'))
    expect(at('LAYER 1 · STOREFRONT')).toBeLessThan(at('LAYER 2 · DECORATED CONTAINER WORKROOM'))
    expect(at('LAYER 2 · DECORATED CONTAINER WORKROOM')).toBeLessThan(at('Pluggable Ops Canvas'))
    expect(at('Pluggable Ops Canvas')).toBeLessThan(at('AI Access / Invite Gate Modal'))
    expect(braceBalance(css)).toBe(0)
  })

  it('prevents double-vision ::selection ghosting on transparent PDF text layers & C3 slash-highlight overlay', async () => {
    const extractBlock = (css: string, selectorNeedle: string): string => {
      const idx = css.indexOf(selectorNeedle)
      expect(idx, `missing selector ${selectorNeedle}`).toBeGreaterThanOrEqual(0)
      const open = css.indexOf('{', idx)
      const close = css.indexOf('}', open)
      expect(open, `unclosed selector ${selectorNeedle}`).toBeGreaterThan(idx)
      expect(close, `unclosed block ${selectorNeedle}`).toBeGreaterThan(open)
      return css.slice(open + 1, close)
    }

    const v5CanvasCss = await readFile(path.join(STYLES_DIR, 'features/v5-canvas/index.css'), 'utf8')
    const nativePreviewsCss = await readFile(path.join(STYLES_DIR, 'viewers/doc-canvas/native-previews.css'), 'utf8')
    const v5StreamCss = await readFile(path.join(STYLES_DIR, 'features/v5-stream/index.css'), 'utf8')

    for (const [rel, src] of [
      ['features/v5-canvas/index.css', v5CanvasCss],
      ['viewers/doc-canvas/native-previews.css', nativePreviewsCss],
      ['features/v5-stream/index.css', v5StreamCss],
    ] as const) {
      expect(src.split('\n').length, `${rel} exceeds ${MAX_MODULE_LINES} lines`).toBeLessThanOrEqual(MAX_MODULE_LINES + 1)
      expect(src.toLowerCase(), `${rel} must have 0 backdrop-filter`).not.toContain('backdrop-filter')
    }

    const v5PdfSelection = extractBlock(v5CanvasCss, '.v5-pdf-text-layer ::selection')
    expect(v5CanvasCss).toContain('.v5-pdf-text-layer::selection')
    expect(v5CanvasCss).toContain('.v5-pdf-text-span::selection')
    expect(v5PdfSelection).toMatch(/\bcolor\s*:\s*transparent\b/)
    expect(v5PdfSelection).toMatch(/-webkit-text-fill-color\s*:\s*transparent\b/)

    const normalCanvasSelection = extractBlock(v5CanvasCss, '.v5-a4-page ::selection')
    expect(normalCanvasSelection).not.toMatch(/\bcolor\s*:\s*transparent\b/)

    const legacyPdfSelection = extractBlock(nativePreviewsCss, '.pdf-text-layer.textLayer ::selection')
    expect(legacyPdfSelection).toMatch(/\bcolor\s*:\s*transparent\b/)
    expect(legacyPdfSelection).toMatch(/-webkit-text-fill-color\s*:\s*transparent\b/)

    const c3SlashSelection = extractBlock(v5StreamCss, '.v5-c3-editor-wrap.has-slash-highlight .v5-c3-input::selection')
    expect(c3SlashSelection).toMatch(/\bcolor\s*:\s*transparent\b/)
    expect(c3SlashSelection).toMatch(/-webkit-text-fill-color\s*:\s*transparent\b/)
  })
})
