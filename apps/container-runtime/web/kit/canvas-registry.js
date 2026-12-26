// Formal Pluggable Canvas Plugin Registry.
// Unifies built-in document, sheet, decision, image, and structured-text canvas plugins
// behind a declarative descriptor:
//   { id, aliases?, label?, description?, priority, capabilities?, match({ file, recipe, capabilities }), register(workspaceCanvas) }
// New vertical Apps either pick built-in plugins by ID or register 1 custom plugin without editing core shell logic.

import {
  getFileExtension,
  registerCanvasViewer as registerGlobalCanvasViewer,
} from '../modules/workspace-canvas.js'
import { ensureSheetCanvasCssLoaded } from '../modules/boot-fastpath.js'
import { registerDocumentViewers } from '../modules/viewers/doc-canvas-viewer.js'
import { imagePreviewViewer, isSupportedImageFile } from '../modules/viewers/image-preview.js'
import { opsCanvasViewer, registerOpsViewers } from '../modules/viewers/ops-canvas-viewer.js'
import { textDataPreviewViewer } from '../modules/viewers/text-data-preview.js'
import { registerSheetViewers } from '../sheet-canvas-viewer.js'

export const DEFAULT_CANVAS_PLUGIN_IDS = Object.freeze([
  'doc-canvas',
  'sheet-canvas',
  'ops-canvas',
  'media-preview',
  'text-data-preview',
])

const DOC_CANVAS_EXTS = new Set(['.md', '.markdown', '.txt', '.docx', '.pdf'])
const SHEET_CANVAS_EXTS = new Set(['.xlsx', '.xls', '.csv'])
const DOC_VIEWER_IDS = new Set(['tiptap-markdown', 'docx-preview', 'pdfjs-preview'])

function isUnsafePreviewFile(file) {
  if (!file) return true
  const ext = getFileExtension(file.filename)
  const mime = String(file.mimeType || '').toLowerCase()
  if (ext === '.svg' || mime === 'image/svg+xml') return true
  if (mime.startsWith('audio/')) return true
  return false
}

function isDocCanvasFile(file) {
  if (!file || isUnsafePreviewFile(file)) return false
  const ext = getFileExtension(file.filename)
  const mime = String(file.mimeType || '').toLowerCase()
  return (
    DOC_CANVAS_EXTS.has(ext) ||
    mime === 'text/markdown' ||
    mime === 'text/plain' ||
    mime === 'application/pdf' ||
    mime.includes('wordprocessingml')
  )
}

function isSheetCanvasFile(file, recipe) {
  if (!file || isUnsafePreviewFile(file)) return false
  const name = String(file.filename || '').trim().toLowerCase()
  const ext = getFileExtension(name)
  const mime = String(file.mimeType || '').toLowerCase()
  if (name.endsWith('.sheet.json')) return true
  if (
    SHEET_CANVAS_EXTS.has(ext) ||
    mime === 'text/csv' ||
    mime.includes('spreadsheetml') ||
    mime === 'application/vnd.ms-excel'
  ) {
    return true
  }
  const preferredId = typeof recipe === 'string' ? recipe : recipe?.canvasPluginId
  if ((preferredId === 'sheet' || preferredId === 'sheet-canvas') && ext === '.json') {
    return true
  }
  return false
}

function normalizeWorkspaceCanvasHost(workspaceCanvas) {
  if (typeof workspaceCanvas === 'function') {
    return {
      registerViewer: workspaceCanvas,
      unregisterViewer: null,
      setCanvasRegistry: null,
    }
  }
  if (workspaceCanvas && typeof workspaceCanvas === 'object') {
    const registerViewer =
      typeof workspaceCanvas.registerViewer === 'function'
        ? (v) => workspaceCanvas.registerViewer(v)
        : typeof workspaceCanvas.registerCanvasViewer === 'function'
          ? (v) => workspaceCanvas.registerCanvasViewer(v)
          : (v) => registerGlobalCanvasViewer(v)
    return {
      ...workspaceCanvas,
      registerViewer,
      unregisterViewer:
        typeof workspaceCanvas.unregisterViewer === 'function'
          ? (id) => workspaceCanvas.unregisterViewer(id)
          : null,
      setCanvasRegistry:
        typeof workspaceCanvas.setCanvasRegistry === 'function'
          ? (reg) => workspaceCanvas.setCanvasRegistry(reg)
          : null,
    }
  }
  return {
    registerViewer: (v) => registerGlobalCanvasViewer(v),
    unregisterViewer: null,
    setCanvasRegistry: null,
  }
}

function normalizePluginDescriptor(raw) {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Invalid canvas plugin descriptor: expected object')
  }
  const id = String(raw.id || '').trim()
  if (!id) {
    throw new Error('Invalid canvas plugin descriptor: non-empty `id` is required')
  }
  if (typeof raw.match !== 'function') {
    throw new Error(`Invalid canvas plugin "${id}": \`match({ file, recipe, capabilities })\` function is required`)
  }
  if (typeof raw.register !== 'function' && typeof raw.mount !== 'function') {
    throw new Error(`Invalid canvas plugin "${id}": \`register(workspaceCanvas)\` or \`mount(container, ctx)\` is required`)
  }

  const priority = Number.isFinite(Number(raw.priority)) ? Number(raw.priority) : 50
  const aliases = Array.isArray(raw.aliases)
    ? raw.aliases.map((a) => String(a || '').trim()).filter((a) => a && a !== id)
    : []
  const capabilities = Array.isArray(raw.capabilities)
    ? raw.capabilities.map((c) => String(c || '').trim()).filter(Boolean)
    : []
  const primaryExtensions = Array.isArray(raw.primaryExtensions)
    ? raw.primaryExtensions.map((e) => String(e || '').trim().toLowerCase()).filter(Boolean)
    : []

  const registerFn =
    typeof raw.register === 'function'
      ? raw.register
      : (workspaceCanvas) => {
          const host = normalizeWorkspaceCanvasHost(workspaceCanvas)
          host.registerViewer({
            id,
            pluginId: id,
            label: raw.label || id,
            priority,
            match(file, matchCtx = {}) {
              return Boolean(
                raw.match({
                  file,
                  recipe: matchCtx.recipe || matchCtx.definition || null,
                  definition: matchCtx.definition || matchCtx.recipe || null,
                  capabilities: matchCtx.capabilities || null,
                  context: matchCtx,
                }),
              )
            },
            mount: raw.mount,
          })
        }

  return {
    id,
    aliases,
    label: String(raw.label || id),
    description: String(raw.description || ''),
    priority,
    capabilities,
    defaultChatWidthPct: Number.isFinite(Number(raw.defaultChatWidthPct))
      ? Number(raw.defaultChatWidthPct)
      : null,
    prefersAllAnnotations: Boolean(raw.prefersAllAnnotations),
    suppressProjectScopePill: Boolean(raw.suppressProjectScopePill),
    primaryExtensions,
    viewerIds: Array.isArray(raw.viewerIds) ? [...raw.viewerIds] : [],
    match: raw.match,
    register: registerFn,
    mount: typeof raw.mount === 'function' ? raw.mount : null,
  }
}

function pluginMatchesIdOrAlias(plugin, idOrAlias) {
  if (!plugin || !idOrAlias) return false
  const needle = String(idOrAlias).trim()
  if (!needle) return false
  return plugin.id === needle || plugin.aliases.includes(needle)
}

function resolveRecipePreferredPluginId(recipe, definition) {
  if (typeof recipe === 'string' && recipe.trim()) return recipe.trim()
  const candidate = recipe?.canvasPluginId || definition?.canvasPluginId || null
  return candidate ? String(candidate).trim() : null
}

/**
 * Create built-in recipe-agnostic Canvas Plugin descriptors covering:
 *   - `doc-canvas`: rich markdown/text editorial canvas + DOCX/PDF previews
 *   - `sheet-canvas` (alias `sheet`): multi-sheet table & workbook canvas
 *   - `ops-canvas`: live signal/evidence comparison & approval decision canvas
 *   - `media-preview`: raster image preview (explicitly excludes .svg)
 *   - `text-data-preview`: CSV & JSON structured preview
 */
export function createBuiltInCanvasPlugins() {
  return [
    {
      id: 'ops-canvas',
      label: '决策与审批画布',
      description: '结构化信号证据、横向对比与人工审批决策视图。',
      priority: 120,
      capabilities: ['decision_card', 'approval_gate', 'comparison_table', 'virtual_artifact'],
      suppressProjectScopePill: true,
      primaryExtensions: ['.ops.json', '.json'],
      viewerIds: ['ops-canvas'],
      match({ file, recipe, definition }) {
        if (!file || isUnsafePreviewFile(file)) return false
        const effectiveDef = definition || (recipe && typeof recipe === 'object' ? recipe : null)
        return Boolean(opsCanvasViewer.match(file, { definition: effectiveDef }))
      },
      register(workspaceCanvas) {
        const host = normalizeWorkspaceCanvasHost(workspaceCanvas)
        registerOpsViewers((viewer) => {
          host.registerViewer({ ...viewer, pluginId: viewer.pluginId || 'ops-canvas' })
        })
      },
    },
    {
      id: 'sheet-canvas',
      aliases: ['sheet'],
      label: '多表工作簿画布',
      description: '多工作表电子表格浏览、核验标记与导出画布。',
      priority: 105,
      capabilities: ['spreadsheet', 'row_annotations', 'xlsx_export', 'csv_export'],
      defaultChatWidthPct: 31,
      prefersAllAnnotations: true,
      primaryExtensions: ['.xlsx', '.xls', '.csv', '.sheet.json'],
      viewerIds: ['sheet-canvas'],
      match({ file, recipe, definition }) {
        return isSheetCanvasFile(file, definition || recipe)
      },
      register(workspaceCanvas) {
        const host = normalizeWorkspaceCanvasHost(workspaceCanvas)
        registerSheetViewers((viewer) => {
          const origMount = typeof viewer?.mount === 'function' ? viewer.mount : null
          host.registerViewer({
            ...viewer,
            pluginId: viewer.pluginId || 'sheet-canvas',
            ...(origMount
              ? {
                  mount(...args) {
                    if (typeof document !== 'undefined') ensureSheetCanvasCssLoaded(document)
                    return origMount.apply(this, args)
                  },
                }
              : {}),
          })
        })
      },
    },
    {
      id: 'doc-canvas',
      aliases: ['document', 'doc'],
      label: '文档编审画布',
      description: '富文本编审、章节大纲、行内批注、版本对比与导出画布。',
      priority: 100,
      capabilities: ['rich_text_edit', 'annotations', 'version_diff', 'docx_preview', 'pdf_preview'],
      primaryExtensions: ['.md', '.markdown', '.docx', '.pdf', '.txt'],
      viewerIds: ['tiptap-markdown', 'docx-preview', 'pdfjs-preview'],
      match({ file }) {
        return isDocCanvasFile(file)
      },
      register(workspaceCanvas) {
        const host = normalizeWorkspaceCanvasHost(workspaceCanvas)
        registerDocumentViewers((viewer) => {
          if (DOC_VIEWER_IDS.has(viewer.id)) {
            host.registerViewer({ ...viewer, pluginId: viewer.pluginId || 'doc-canvas' })
          }
        })
      },
    },
    {
      id: 'media-preview',
      aliases: ['image-preview'],
      label: '图片预览画布',
      description: '安全栅格图片在线预览（显式排除 SVG）。',
      priority: 85,
      capabilities: ['image_preview'],
      primaryExtensions: ['.png', '.jpg', '.jpeg', '.webp', '.gif'],
      viewerIds: ['image-preview'],
      match({ file }) {
        return Boolean(isSupportedImageFile(file))
      },
      register(workspaceCanvas) {
        const host = normalizeWorkspaceCanvasHost(workspaceCanvas)
        host.registerViewer({ ...imagePreviewViewer, pluginId: 'media-preview' })
      },
    },
    {
      id: 'text-data-preview',
      aliases: ['data-preview'],
      label: '文本与结构化数据预览',
      description: 'CSV 表格与 JSON 结构化数据只读预览。',
      priority: 82,
      capabilities: ['csv_preview', 'json_preview'],
      primaryExtensions: ['.csv', '.json'],
      viewerIds: ['text-data-preview'],
      match({ file }) {
        if (!file || isUnsafePreviewFile(file)) return false
        return Boolean(textDataPreviewViewer.match(file))
      },
      register(workspaceCanvas) {
        const host = normalizeWorkspaceCanvasHost(workspaceCanvas)
        host.registerViewer({ ...textDataPreviewViewer, pluginId: 'text-data-preview' })
      },
    },
  ]
}

/**
 * Create an isolated, composable Canvas Plugin Registry instance.
 */
export function createCanvasRegistry({ plugins = [], workspaceCanvas = null } = {}) {
  const entries = []
  let seqCounter = 0
  let attachedHost = workspaceCanvas ? normalizeWorkspaceCanvasHost(workspaceCanvas) : null
  const mountedPluginIds = new Set()
  const pluginViewerIds = new Map()

  function sortEntries() {
    entries.sort((a, b) => {
      if (b.plugin.priority !== a.plugin.priority) {
        return b.plugin.priority - a.plugin.priority
      }
      return a.order - b.order
    })
  }

  function runPluginRegister(plugin, host) {
    if (!host) return []
    const recordedIds = new Set(plugin.viewerIds || [])
    const trackedHost = {
      ...host,
      registerViewer(viewerDef) {
        if (viewerDef?.id) recordedIds.add(viewerDef.id)
        const stamped = viewerDef?.pluginId
          ? viewerDef
          : { ...viewerDef, pluginId: plugin.id }
        return host.registerViewer(stamped)
      },
    }
    plugin.register(trackedHost)
    const ids = Array.from(recordedIds)
    pluginViewerIds.set(plugin.id, ids)
    plugin.viewerIds = ids
    mountedPluginIds.add(plugin.id)
    return ids
  }

  function registerCanvasPluginInternal(descriptor) {
    const plugin = normalizePluginDescriptor(descriptor)
    const existingIdx = entries.findIndex((e) => e.plugin.id === plugin.id)
    if (existingIdx >= 0) {
      entries[existingIdx] = { plugin, order: entries[existingIdx].order }
      mountedPluginIds.delete(plugin.id)
    } else {
      entries.push({ plugin, order: seqCounter++ })
    }
    sortEntries()
    if (attachedHost) {
      runPluginRegister(plugin, attachedHost)
    }
    return plugin
  }

  function unregisterCanvasPluginInternal(pluginId) {
    const idx = entries.findIndex((e) => e.plugin.id === pluginId)
    if (idx < 0) return false
    entries.splice(idx, 1)
    mountedPluginIds.delete(pluginId)
    const viewerIds = pluginViewerIds.get(pluginId) || []
    if (attachedHost?.unregisterViewer) {
      for (const vid of viewerIds) {
        attachedHost.unregisterViewer(vid)
      }
    }
    pluginViewerIds.delete(pluginId)
    return true
  }

  function listCanvasPluginsInternal({ enabledIds = null, capability = null } = {}) {
    const allowedSet =
      Array.isArray(enabledIds) && enabledIds.length > 0
        ? new Set(enabledIds.map((id) => String(id).trim()).filter(Boolean))
        : null
    return entries
      .map((e) => e.plugin)
      .filter((plugin) => {
        if (allowedSet && !allowedSet.has(plugin.id) && !plugin.aliases.some((a) => allowedSet.has(a))) {
          return false
        }
        if (capability && !plugin.capabilities.includes(capability)) {
          return false
        }
        return true
      })
      .map((plugin) => ({
        ...plugin,
        aliases: [...plugin.aliases],
        capabilities: [...plugin.capabilities],
        primaryExtensions: [...plugin.primaryExtensions],
        viewerIds: [...(pluginViewerIds.get(plugin.id) || plugin.viewerIds || [])],
      }))
  }

  function getPlugin(idOrAlias) {
    if (!idOrAlias) return null
    const hit = entries.find((e) => pluginMatchesIdOrAlias(e.plugin, idOrAlias))
    return hit ? hit.plugin : null
  }

  function resolveCanvasPluginInternal({
    file = null,
    recipe = null,
    definition = null,
    capabilities = null,
    context = null,
    enabledIds = null,
  } = {}) {
    if (!file || isUnsafePreviewFile(file)) return null

    const effectiveDefinition =
      definition || (recipe && typeof recipe === 'object' ? recipe : null) || context?.definition || null
    const preferredId = resolveRecipePreferredPluginId(recipe, effectiveDefinition)
    const allowedSet =
      Array.isArray(enabledIds) && enabledIds.length > 0
        ? new Set(enabledIds.map((id) => String(id).trim()).filter(Boolean))
        : null

    const candidates = entries
      .map((e) => e.plugin)
      .filter((p) => !allowedSet || allowedSet.has(p.id) || p.aliases.some((a) => allowedSet.has(a)))

    const matchInput = {
      file,
      recipe: recipe || effectiveDefinition,
      definition: effectiveDefinition,
      capabilities: capabilities || context?.capabilities || null,
      context: context || {},
    }

    const safeMatch = (plugin) => {
      try {
        return Boolean(plugin.match(matchInput))
      } catch {
        return false
      }
    }

    // Pass 1: Preferred plugin affinity (matches recipe.canvasPluginId or alias)
    if (preferredId) {
      for (const plugin of candidates) {
        if (pluginMatchesIdOrAlias(plugin, preferredId) && safeMatch(plugin)) {
          return plugin
        }
      }
    }

    // Pass 2: Descending priority order across all registered plugins
    for (const plugin of candidates) {
      if (safeMatch(plugin)) {
        return plugin
      }
    }

    return null
  }

  function attachWorkspaceCanvas(target) {
    const nextHost = normalizeWorkspaceCanvasHost(target)
    attachedHost = nextHost
    mountedPluginIds.clear()
    for (const { plugin } of entries) {
      runPluginRegister(plugin, attachedHost)
    }
    return {
      mountedIds: Array.from(mountedPluginIds),
      host: attachedHost,
    }
  }

  function mountToWorkspaceCanvas(target, { pluginIds = null } = {}) {
    const host = normalizeWorkspaceCanvasHost(target)
    attachedHost = host
    mountedPluginIds.clear()
    const allowedSet =
      Array.isArray(pluginIds) && pluginIds.length > 0
        ? new Set(pluginIds.map((id) => String(id).trim()).filter(Boolean))
        : null

    const mountedIds = []
    for (const { plugin } of entries) {
      if (allowedSet && !allowedSet.has(plugin.id) && !plugin.aliases.some((a) => allowedSet.has(a))) {
        continue
      }
      runPluginRegister(plugin, host)
      mountedIds.push(plugin.id)
    }
    return { mountedIds, host }
  }

  function clear() {
    entries.length = 0
    mountedPluginIds.clear()
    pluginViewerIds.clear()
  }

  for (const p of plugins) {
    registerCanvasPluginInternal(p)
  }

  const registryApi = {
    registerCanvasPlugin: registerCanvasPluginInternal,
    register: registerCanvasPluginInternal,
    unregisterCanvasPlugin: unregisterCanvasPluginInternal,
    resolveCanvasPlugin: resolveCanvasPluginInternal,
    listCanvasPlugins: listCanvasPluginsInternal,
    getPlugin,
    getPluginViewerIds: (pluginId) => [...(pluginViewerIds.get(pluginId) || [])],
    attachWorkspaceCanvas,
    mountToWorkspaceCanvas,
    clear,
  }

  if (workspaceCanvas && typeof workspaceCanvas?.setCanvasRegistry === 'function') {
    workspaceCanvas.setCanvasRegistry(registryApi)
  }

  return registryApi
}

const defaultCanvasRegistry = createCanvasRegistry()

export function getDefaultCanvasRegistry() {
  return defaultCanvasRegistry
}

export function registerCanvasPlugin(descriptor, registry = defaultCanvasRegistry) {
  return registry.registerCanvasPlugin(descriptor)
}

export function unregisterCanvasPlugin(pluginId, registry = defaultCanvasRegistry) {
  return registry.unregisterCanvasPlugin(pluginId)
}

export function resolveCanvasPlugin(query, registry = defaultCanvasRegistry) {
  return registry.resolveCanvasPlugin(query)
}

export function listCanvasPlugins(filter, registry = defaultCanvasRegistry) {
  return registry.listCanvasPlugins(filter)
}

/**
 * Register and mount built-in Canvas plugins (`doc-canvas`, `sheet-canvas`, `ops-canvas`,
 * `media-preview`, `text-data-preview`) plus optional custom vertical plugins onto `workspaceCanvas`.
 * Pass `pluginIds` to select only a subset for lightweight vertical Apps.
 */
export function mountDefaultCanvasPlugins(
  workspaceCanvas = null,
  {
    registry = defaultCanvasRegistry,
    pluginIds = null,
    extraPlugins = [],
  } = {},
) {
  const allowedSet =
    Array.isArray(pluginIds) && pluginIds.length > 0
      ? new Set(pluginIds.map((id) => String(id).trim()).filter(Boolean))
      : null

  const builtIns = createBuiltInCanvasPlugins()
  const selected = builtIns.filter(
    (p) =>
      !allowedSet ||
      allowedSet.has(p.id) ||
      (Array.isArray(p.aliases) && p.aliases.some((a) => allowedSet.has(a))),
  )

  for (const plugin of selected) {
    registry.registerCanvasPlugin(plugin)
  }
  for (const custom of extraPlugins || []) {
    registry.registerCanvasPlugin(custom)
  }

  const { mountedIds } = registry.mountToWorkspaceCanvas(workspaceCanvas)
  if (workspaceCanvas && typeof workspaceCanvas.setCanvasRegistry === 'function') {
    workspaceCanvas.setCanvasRegistry(registry, { skipMount: true })
  }

  return {
    registry,
    mountedIds,
    plugins: registry.listCanvasPlugins(),
  }
}
