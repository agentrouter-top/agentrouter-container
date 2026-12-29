// Reusable file dropzone attachment & DOM builder for storefront hero and welcome surfaces.

import { createEl, filterFilesByExtensions } from './utils.js'

export function attachFileDropzone(
  zoneEl,
  inputEl,
  {
    onFiles,
    acceptExtensions = [],
    onInvalidFiles,
    onPartialIgnored,
    boundDatasetKey = 'sfDropzoneBound',
  } = {},
) {
  if (!zoneEl || zoneEl.dataset?.[boundDatasetKey] === 'true') {
    return () => {}
  }
  if (zoneEl.dataset) zoneEl.dataset[boundDatasetKey] = 'true'

  const removers = []
  const on = (el, evt, fn) => {
    if (!el || typeof el.addEventListener !== 'function') return
    el.addEventListener(evt, fn)
    removers.push(() => el.removeEventListener?.(evt, fn))
  }

  const dispatchFiles = (rawFiles) => {
    const { all, valid } = filterFilesByExtensions(rawFiles, acceptExtensions)
    if (all.length === 0) return
    if (valid.length === 0) {
      onInvalidFiles?.(all)
      return
    }
    if (valid.length < all.length) {
      onPartialIgnored?.(all, valid)
    }
    void onFiles?.(valid)
  }

  on(zoneEl, 'dragenter', (e) => {
    if (!Array.from(e.dataTransfer?.types || []).includes('Files')) return
    e.preventDefault?.()
    zoneEl.classList?.add('is-drag-over')
  })
  on(zoneEl, 'dragover', (e) => {
    if (!Array.from(e.dataTransfer?.types || []).includes('Files')) return
    e.preventDefault?.()
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
    zoneEl.classList?.add('is-drag-over')
  })
  on(zoneEl, 'dragleave', (e) => {
    if (!zoneEl.contains?.(e.relatedTarget)) {
      zoneEl.classList?.remove('is-drag-over')
    }
  })
  on(zoneEl, 'drop', (e) => {
    zoneEl.classList?.remove('is-drag-over')
    const rawFiles = Array.from(e.dataTransfer?.files || [])
    if (rawFiles.length === 0) return
    e.preventDefault?.()
    e.stopPropagation?.()
    dispatchFiles(rawFiles)
  })

  if (inputEl) {
    on(inputEl, 'change', (e) => {
      const rawFiles = Array.from(e.target?.files || [])
      if (e.target) e.target.value = ''
      if (rawFiles.length > 0) {
        dispatchFiles(rawFiles)
      }
    })
  }

  return () => {
    removers.splice(0).forEach((fn) => fn())
    if (zoneEl.dataset) delete zoneEl.dataset[boundDatasetKey]
  }
}

export function buildDropzoneElement(doc, cfg, { listen, listeners, callbacks, getManifest }) {
  const zone = createEl(doc, 'div', cfg.className)
  zone.id = cfg.id

  const copy = createEl(doc, 'div', cfg.copyClassName)
  copy.append(
    createEl(doc, 'span', cfg.titleClassName, cfg.title),
    createEl(doc, 'span', cfg.subClassName, cfg.subtitle),
  )

  const fileInput = doc.createElement('input')
  fileInput.type = 'file'
  fileInput.id = cfg.inputId
  if (cfg.acceptExtensions.length > 0) {
    fileInput.accept = cfg.acceptExtensions.join(',')
  }
  fileInput.multiple = cfg.multiple
  fileInput.hidden = true

  const uploadBtn = createEl(doc, 'button', cfg.buttonClassName, cfg.buttonLabel)
  uploadBtn.type = 'button'
  uploadBtn.id = cfg.buttonId
  listen(uploadBtn, 'click', () => fileInput.click?.())

  zone.append(copy, fileInput, uploadBtn)
  const unbind = attachFileDropzone(zone, fileInput, {
    acceptExtensions: cfg.acceptExtensions,
    boundDatasetKey: cfg.boundDatasetKey,
    onInvalidFiles: () => {
      if (cfg.invalidFileToast) callbacks.onShowToast?.(cfg.invalidFileToast, 'warn')
    },
    onPartialIgnored: () => {
      if (cfg.partialIgnoredToast) callbacks.onShowToast?.(cfg.partialIgnoredToast, 'warn')
    },
    onFiles: (validFiles) => callbacks.onUploadFiles?.(validFiles, getManifest()),
  })
  listeners.push(unbind)
  return zone
}
