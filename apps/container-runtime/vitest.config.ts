export default {
  test: {
    // Allow sufficient headroom for concurrent PGlite WASM cold starts across 130+ test files on 2-vCPU CI runners.
    testTimeout: 15_000,
    hookTimeout: 15_000,
  },
}
