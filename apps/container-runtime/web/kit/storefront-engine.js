// Unified Declarative JSON-Driven Storefront Rendering & State Engine (Thin Facade).
// 100% recipe-agnostic, framework-free core with clean Headless Selector + Mountable DOM Renderer boundary.
// External Vue/React/Nuxt apps can import headless exports directly without a DOM; host shells mount via createStorefrontEngine.

export {
  defaultIsProjectClosed,
  getFileExtension,
  isSafeAssetUrl,
  truncateProjectTitle,
} from './storefront/utils.js'
export { normalizeStorefrontManifest } from './storefront/manifest.js'
export {
  createStorefrontPresetRegistry,
  listStorefrontPresets,
  matchesStorefrontPreset,
  registerStorefrontPreset,
  resolveStorefrontPreset,
  unregisterStorefrontPreset,
} from './storefront/presets.js'
export {
  selectReturningUserState,
  selectStorefrontViewModel,
} from './storefront/selectors.js'
export { attachFileDropzone } from './storefront/dropzone.js'
export { createStorefrontEngine } from './storefront/engine.js'
