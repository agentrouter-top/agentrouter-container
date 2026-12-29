// Mountable DOM Dropzone Binder with full listener cleanup, stuck drag-over class reset,
// and post-unmount async extraction suppression.

export function bindDropUploadZone({
  controller,
  dropZoneEl = null,
  pageDropEl = null,
  fileInputEl = null,
  folderInputEl = null,
  pickFileBtnEl = null,
  pickFolderBtnEl = null,
  dragOverClass = 'is-drag-over',
  isEnabled = () => true,
  autoQueue = true,
  emptyFolderLabel = '所选文件夹',
  onScanStart = null,
  onScanProgress = null,
  onFilesExtracted = null,
  onDropError = null,
  onScanEnd = null,
} = {}) {
  if (!controller) {
    throw new Error('bindDropUploadZone requires a controller instance')
  }

  let isDestroyed = false
  const cleanups = []
  const addListener = (target, type, handler) => {
    if (!target || typeof target.addEventListener !== 'function') return
    target.addEventListener(type, handler)
    cleanups.push(() => {
      try {
        target.removeEventListener(type, handler)
      } catch {
        // ignore
      }
    })
  }

  const clearDragOver = () => {
    try {
      dropZoneEl?.classList?.remove?.(dragOverClass)
    } catch {
      // ignore
    }
  }

  const hasDraggedFiles = (evt) => {
    const types = evt?.dataTransfer?.types
    if (!types) return false
    return Array.from(types).includes('Files')
  }

  const handleDataTransfer = (dataTransfer) => {
    if (isDestroyed || !isEnabled()) return
    // Synchronously snapshot DataTransfer inside extractFromDataTransfer BEFORE any await
    const extractionPromise = controller.extractFromDataTransfer(dataTransfer, {
      autoQueue,
      emptyFolderLabel,
      onScanProgress: (info) => {
        if (!isDestroyed) onScanProgress?.(info)
      },
    })
    try {
      onScanStart?.()
    } catch {
      // ignore
    }
    void extractionPromise
      .then((extracted) => {
        if (!isDestroyed) onFilesExtracted?.(extracted)
      })
      .catch((err) => {
        if (!isDestroyed) onDropError?.(err)
      })
      .finally(() => {
        if (!isDestroyed) onScanEnd?.()
      })
  }

  const openFilePicker = () => {
    if (isDestroyed || !isEnabled()) return
    fileInputEl?.click?.()
  }

  const openFolderPicker = () => {
    if (isDestroyed || !isEnabled()) return
    folderInputEl?.click?.()
  }

  if (pickFileBtnEl) {
    addListener(pickFileBtnEl, 'click', (e) => {
      e.stopPropagation?.()
      openFilePicker()
    })
  }

  if (pickFolderBtnEl) {
    addListener(pickFolderBtnEl, 'click', (e) => {
      e.stopPropagation?.()
      openFolderPicker()
    })
  }

  if (dropZoneEl) {
    addListener(dropZoneEl, 'click', (e) => {
      if (e.target?.closest?.('button')) return
      openFilePicker()
    })
    addListener(dropZoneEl, 'keydown', (e) => {
      if (e.target?.closest?.('button')) return
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault?.()
        openFilePicker()
      }
    })
    addListener(dropZoneEl, 'dragenter', (e) => {
      if (isDestroyed || !isEnabled() || !hasDraggedFiles(e)) return
      e.preventDefault?.()
      dropZoneEl.classList?.add?.(dragOverClass)
    })
    addListener(dropZoneEl, 'dragover', (e) => {
      if (isDestroyed || !isEnabled() || !hasDraggedFiles(e)) return
      e.preventDefault?.()
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
      dropZoneEl.classList?.add?.(dragOverClass)
    })
    addListener(dropZoneEl, 'dragleave', (e) => {
      if (!dropZoneEl.contains?.(e.relatedTarget)) {
        clearDragOver()
      }
    })
    addListener(dropZoneEl, 'dragend', () => {
      clearDragOver()
    })
    addListener(dropZoneEl, 'drop', (e) => {
      clearDragOver()
      if (isDestroyed || !isEnabled()) return
      e.preventDefault?.()
      e.stopPropagation?.()
      handleDataTransfer(e.dataTransfer)
    })
  }

  if (pageDropEl && pageDropEl !== dropZoneEl) {
    addListener(pageDropEl, 'dragover', (e) => {
      if (isDestroyed || !isEnabled() || !hasDraggedFiles(e)) return
      e.preventDefault?.()
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
      dropZoneEl?.classList?.add?.(dragOverClass)
    })
    addListener(pageDropEl, 'dragleave', (e) => {
      if (!pageDropEl.contains?.(e.relatedTarget)) {
        clearDragOver()
      }
    })
    addListener(pageDropEl, 'dragend', () => {
      clearDragOver()
    })
    addListener(pageDropEl, 'drop', (e) => {
      if (isDestroyed || !isEnabled() || !hasDraggedFiles(e)) return
      clearDragOver()
      e.preventDefault?.()
      e.stopPropagation?.()
      handleDataTransfer(e.dataTransfer)
    })
  }

  const handleInputChange = (e) => {
    if (isDestroyed || !isEnabled()) return
    const extracted = controller.extractFromFileList(e.target?.files, {
      autoQueue,
      emptyFolderLabel,
      onScanProgress: (info) => {
        if (!isDestroyed) onScanProgress?.(info)
      },
    })
    if (e.target) e.target.value = ''
    if (!isDestroyed) onFilesExtracted?.(extracted)
  }

  if (fileInputEl) {
    addListener(fileInputEl, 'change', handleInputChange)
  }
  if (folderInputEl) {
    addListener(folderInputEl, 'change', handleInputChange)
  }

  return {
    openFilePicker,
    openFolderPicker,
    destroy() {
      if (isDestroyed) return
      isDestroyed = true
      clearDragOver()
      while (cleanups.length > 0) {
        cleanups.pop()()
      }
    },
  }
}
