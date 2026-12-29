// Declarative Storefront Preset Registry and preset resolution pipeline.

import { normalizeStorefrontManifest } from './manifest.js'
import { asNonEmptyString } from './utils.js'

export function matchesStorefrontPreset(preset, definition) {
  if (!preset || !definition) return false
  const matcher = preset.match
  if (typeof matcher === 'function') {
    return Boolean(matcher(definition))
  }
  if (!matcher || typeof matcher !== 'object') {
    return Boolean(preset.id && definition.id && preset.id === definition.id)
  }
  if (Array.isArray(matcher.recipeIds) && definition.id && matcher.recipeIds.includes(definition.id)) {
    return true
  }
  if (
    Array.isArray(matcher.canvasPluginIds) &&
    definition.canvasPluginId &&
    matcher.canvasPluginIds.includes(definition.canvasPluginId)
  ) {
    return true
  }
  if (
    Array.isArray(matcher.recipeFamilies) &&
    definition.metadata?.recipeFamily &&
    matcher.recipeFamilies.includes(definition.metadata.recipeFamily)
  ) {
    return true
  }
  return false
}

export function createStorefrontPresetRegistry() {
  const entries = new Map()

  function register(presetId, descriptor) {
    const id = asNonEmptyString(presetId)
    if (!id || !descriptor || typeof descriptor !== 'object') {
      throw new Error('registerStorefrontPreset requires a non-empty presetId and descriptor object')
    }
    const entry = {
      id,
      priority: Number(descriptor.priority ?? 0) || 0,
      match: descriptor.match || { recipeIds: [id] },
      manifest: descriptor.manifest || descriptor,
    }
    entries.set(id, entry)
    return entry
  }

  function unregister(presetId) {
    return entries.delete(asNonEmptyString(presetId))
  }

  function list() {
    return Array.from(entries.values()).sort((a, b) => b.priority - a.priority)
  }

  function get(presetId) {
    return entries.get(asNonEmptyString(presetId)) || null
  }

  function clear() {
    entries.clear()
  }

  return { register, unregister, list, get, clear }
}

export const defaultPresetRegistry = createStorefrontPresetRegistry()

export function registerStorefrontPreset(presetId, descriptor) {
  return defaultPresetRegistry.register(presetId, descriptor)
}

export function unregisterStorefrontPreset(presetId) {
  return defaultPresetRegistry.unregister(presetId)
}

export function listStorefrontPresets() {
  return defaultPresetRegistry.list()
}

export function resolveStorefrontPreset({
  definition = null,
  manifest = null,
  presetId = null,
  presets = null,
  registry = defaultPresetRegistry,
} = {}) {
  // 1. Explicit manifest wins
  if (manifest && typeof manifest === 'object') {
    return {
      presetId: asNonEmptyString(manifest.id || presetId || definition?.id, 'explicit'),
      source: 'explicit',
      manifest: normalizeStorefrontManifest(manifest, definition),
    }
  }

  // 2. Manifest embedded declaratively inside ContainerDefinition metadata
  const embedded = definition?.metadata?.storefront || definition?.storefront
  if (embedded && typeof embedded === 'object') {
    return {
      presetId: asNonEmptyString(embedded.id || definition?.id, 'definition-embedded'),
      source: 'definition-embedded',
      manifest: normalizeStorefrontManifest(embedded, definition),
    }
  }

  // 3. Candidate presets from explicit list or registry
  const candidates = []
  if (Array.isArray(presets)) {
    candidates.push(...presets)
  } else if (presets && typeof presets.list === 'function') {
    candidates.push(...presets.list())
  }
  if (registry && typeof registry.list === 'function') {
    candidates.push(...registry.list())
  }

  const ordered = [...candidates].sort((a, b) => (Number(b?.priority || 0) - Number(a?.priority || 0)))

  if (presetId) {
    const byId = ordered.find((p) => p && p.id === presetId)
    if (byId) {
      const resolvedManifest = typeof byId.manifest === 'function' ? byId.manifest(definition) : byId.manifest
      return {
        presetId: byId.id,
        source: 'preset-id',
        manifest: normalizeStorefrontManifest(resolvedManifest, definition),
      }
    }
  }

  if (definition) {
    const matched = ordered.find((p) => matchesStorefrontPreset(p, definition))
    if (matched) {
      const resolvedManifest = typeof matched.manifest === 'function' ? matched.manifest(definition) : matched.manifest
      return {
        presetId: matched.id,
        source: 'preset-match',
        manifest: normalizeStorefrontManifest(resolvedManifest, definition),
      }
    }
  }

  // 4. Generic normalization purely from ContainerDefinition JSON (works for any new vertical recipe)
  return {
    presetId: asNonEmptyString(definition?.id || presetId, 'derived'),
    source: 'definition-derived',
    manifest: normalizeStorefrontManifest(null, definition),
  }
}
