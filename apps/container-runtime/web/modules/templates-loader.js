// Single-flight lazy loader for full Starter Template Markdown payloads (`./templates.js`).
// Bundled into `/starter-templates.bundle.js?v=<digest>` so returning users never download ~70 KB gz
// of full tender Markdown on cold boot, while retrying cleanly on transient network failures.

import {
  STARTER_TEMPLATE_CATALOG,
  getStarterTemplateCatalogById,
} from './templates/catalog.js'

let templatesModulePromise = null

const defaultImportTemplatesModule = () => import('./templates.js')

export { STARTER_TEMPLATE_CATALOG, getStarterTemplateCatalogById }

export function loadStarterTemplatesModule(importer = defaultImportTemplatesModule) {
  if (!templatesModulePromise) {
    templatesModulePromise = Promise.resolve()
      .then(() => importer())
      .catch((err) => {
        templatesModulePromise = null
        throw err
      })
  }
  return templatesModulePromise
}

export async function loadStarterTemplates(importer = defaultImportTemplatesModule) {
  const mod = await loadStarterTemplatesModule(importer)
  return mod.STARTER_TEMPLATES
}

export async function loadStarterTemplateById(templateId, importer = defaultImportTemplatesModule) {
  const mod = await loadStarterTemplatesModule(importer)
  return mod.getStarterTemplateById(templateId)
}

export async function loadStarterTemplateSeed(templateOrId, importer = defaultImportTemplatesModule) {
  if (!templateOrId) return null
  if (typeof templateOrId === 'object' && typeof templateOrId.contentMarkdown === 'string') {
    return {
      templateId: templateOrId.id,
      templateTitle: templateOrId.title,
      filename: templateOrId.filename,
      contentMarkdown: templateOrId.contentMarkdown,
      openingMessage: templateOrId.openingMessage,
      versionLabel: templateOrId.versionLabel || 'v0.1',
    }
  }
  const templateId = typeof templateOrId === 'string' ? templateOrId : templateOrId.id
  if (!String(templateId || '').trim()) return null
  const mod = await loadStarterTemplatesModule(importer)
  const fullTemplate = mod.getStarterTemplateById(templateId)
  return mod.buildStarterTemplateSeed(fullTemplate)
}

export function resetStarterTemplatesLoaderForTests() {
  templatesModulePromise = null
}
