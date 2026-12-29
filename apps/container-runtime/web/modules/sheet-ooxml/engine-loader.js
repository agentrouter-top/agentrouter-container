// Lazy loader for the self-hosted MIT spreadsheet vendor bundle (`@borgar/xlsx-convert`,
// `numfmt`, `papaparse`) — kept externalized by `build-web-bundle.mjs` (0 KB on initial app.bundle.js).

let cachedSheetEnginePromise = null
let cachedPapa = null

export async function loadSheetEngine() {
  if (!cachedSheetEnginePromise) {
    cachedSheetEnginePromise = import('../../vendor/sheet-engine-bundle.min.js').then((mod) => {
      if (mod?.Papa) cachedPapa = mod.Papa
      return mod
    })
  }
  return cachedSheetEnginePromise
}

export function getCachedPapa() {
  return cachedPapa
}
