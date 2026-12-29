// XuZhang V5 Canvas Performance Engine barrel: preserves 100% export parity across 3 focused submodules.

export {
  buildDataCacheKey,
  buildFileVersionToken,
  buildSlotKey,
  cloneBufferSafely,
  createCanvasDataCache,
  createHoverPrefetchCoordinator,
  DEFAULT_DATA_CACHE_MAX_BYTES,
  DEFAULT_DATA_CACHE_MAX_ENTRIES,
  isAbortError,
  PREFETCH_MAX_FILE_BYTES,
} from './cache-data-lru.js'

export {
  captureSlotScroll,
  createCanvasSkeletonEl,
  createKeepAliveViewerPool,
  DEFAULT_KEEP_ALIVE_SLOTS,
  restoreSlotScroll,
} from './cache-viewer-pool.js'

export {
  attachCanvasExternalRefBanner,
  attachCanvasReplaceRefreshBanner,
  buildFileAccessors,
  buildNewTabPreviewUrl,
  buildReturnWorkroomUrl,
  dispatchSafeWindowEvent,
  getSafeOrigin,
  mountCanvasWindowActions,
  parseStandaloneParams,
  syncCanvasFullscreenDom,
} from './canvas-window-chrome.js'
