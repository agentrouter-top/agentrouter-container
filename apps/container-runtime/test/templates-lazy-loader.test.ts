import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeEach, describe, expect, it } from 'vitest'
// @ts-expect-error Untyped browser ESM module tested in Node
import { STARTER_TEMPLATES, countTemplatePlaceholders } from '../web/modules/templates.js'
import {
  STARTER_TEMPLATE_CATALOG,
  getStarterTemplateCatalogById,
  loadStarterTemplateById,
  loadStarterTemplateSeed,
  loadStarterTemplates,
  loadStarterTemplatesModule,
  resetStarterTemplatesLoaderForTests,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/modules/templates-loader.js'

const WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'web')

describe('Lazy Starter Templates Loader & Lightweight Catalog Parity', () => {
  beforeEach(() => {
    resetStarterTemplatesLoaderForTests()
  })

  it('keeps STARTER_TEMPLATE_CATALOG 100% aligned with STARTER_TEMPLATES metadata without embedding heavy Markdown', () => {
    expect(STARTER_TEMPLATE_CATALOG).toHaveLength(STARTER_TEMPLATES.length)
    expect(STARTER_TEMPLATE_CATALOG.length).toBe(8)

    for (let i = 0; i < STARTER_TEMPLATES.length; i += 1) {
      const full = STARTER_TEMPLATES[i]
      const meta = STARTER_TEMPLATE_CATALOG[i]
      expect('contentMarkdown' in meta).toBe(false)
      expect('openingMessage' in meta).toBe(false)
      expect(meta.placeholderCount).toBe(countTemplatePlaceholders(full.contentMarkdown))

      const { contentMarkdown: _md, openingMessage: _msg, ...expectedMeta } = full
      const { placeholderCount: _pc, ...actualMeta } = meta
      expect(actualMeta).toEqual(expectedMeta)
      expect(getStarterTemplateCatalogById(` ${full.id} `)).toBe(meta)
    }

    expect(getStarterTemplateCatalogById('unknown-case')).toBeNull()
  })

  it('coalesces concurrent imports via single-flight cache and retries cleanly after transient failures', async () => {
    let calls = 0
    let failFirst = true
    const mockMod = {
      STARTER_TEMPLATES: [{ id: 'case-mock', title: 'Mock' }],
      getStarterTemplateById: (id: string) => (id === 'case-mock' ? { id: 'case-mock', title: 'Mock' } : null),
      buildStarterTemplateSeed: (t: { id: string; title: string } | null) =>
        t ? { templateId: t.id, templateTitle: t.title, filename: 'm.md', contentMarkdown: '# M', openingMessage: 'Hi', versionLabel: 'v0.1' } : null,
    }
    const importer = async () => {
      calls += 1
      if (failFirst) {
        failFirst = false
        throw new Error('transient network error')
      }
      return mockMod
    }

    await expect(loadStarterTemplatesModule(importer)).rejects.toThrow('transient network error')
    expect(calls).toBe(1)

    // Subsequent concurrent calls retry once and share the same single-flight promise
    const [a, b] = await Promise.all([
      loadStarterTemplates(importer),
      loadStarterTemplateById('case-mock', importer),
    ])
    expect(calls).toBe(2)
    expect(a).toEqual(mockMod.STARTER_TEMPLATES)
    expect(b).toEqual({ id: 'case-mock', title: 'Mock' })
  })

  it('builds seeds lazily for IDs/catalog objects and synchronously for pre-hydrated template objects', async () => {
    let importerCalls = 0
    const spyImporter = async () => {
      importerCalls += 1
      // @ts-expect-error Untyped browser ESM module tested in Node
      return import('../web/modules/templates.js')
    }

    // Pre-hydrated template object bypasses lazy fetch
    const hydratedSeed = await loadStarterTemplateSeed(
      {
        id: 'custom-tpl',
        title: 'Custom',
        filename: 'custom.md',
        contentMarkdown: '# Custom',
        openingMessage: 'Ready',
        versionLabel: 'v0.2',
      },
      spyImporter,
    )
    expect(importerCalls).toBe(0)
    expect(hydratedSeed?.templateId).toBe('custom-tpl')
    expect(hydratedSeed?.versionLabel).toBe('v0.2')

    // Catalog object or string ID triggers single lazy import and produces full seed
    const catalogItem = getStarterTemplateCatalogById('case-smart-park')
    expect(catalogItem).toBeTruthy()
    const seedFromCatalog = await loadStarterTemplateSeed(catalogItem, spyImporter)
    const seedFromId = await loadStarterTemplateSeed('case-hospital-xinchuang', spyImporter)
    expect(importerCalls).toBe(1)
    expect(seedFromCatalog?.templateId).toBe('case-smart-park')
    expect(seedFromCatalog?.contentMarkdown).toContain('<!-- cover:start -->')
    expect(seedFromId?.templateId).toBe('case-hospital-xinchuang')
    expect(await loadStarterTemplateSeed('does-not-exist', spyImporter)).toBeNull()
    expect(await loadStarterTemplateSeed(null, spyImporter)).toBeNull()
  })

  it('ensures storefront.js and welcome-view.js have zero static imports of templates.js and zero .innerHTML', async () => {
    for (const rel of ['modules/storefront.js', 'views/welcome-view.js', 'modules/templates-loader.js', 'modules/templates/catalog.js']) {
      const src = await readFile(path.join(WEB_DIR, rel), 'utf8')
      expect(src, `${rel} must not use .innerHTML`).not.toMatch(/\.innerHTML\s*=/)
      if (rel === 'modules/storefront.js' || rel === 'views/welcome-view.js') {
        expect(src, `${rel} must not statically import templates.js`).not.toMatch(/from\s+['"][^'"]*modules\/templates\.js['"]|from\s+['"]\.\/templates\.js['"]/)
      }
    }
  })
})
