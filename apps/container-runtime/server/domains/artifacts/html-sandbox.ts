// Zero-Trust HTML Interactive Design Draft Sandbox & Minimal Nonce Selection Shim.
// Layer 1 (HTTP CSP + size/ext guard) enforcing opaque `null` origin even on direct top-level navigation.
// Public share previews NEVER inject the selection bridge shim (`injectBridgeShim = false`).
import path from 'node:path'
import { HttpError } from '../../errors.ts'
import { DANGEROUS_SPACE_EXTENSIONS, DANGEROUS_SPACE_MIMES } from '../shared/types.ts'

export const HTML_SANDBOX_CSP =
  "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'"

export const DEFAULT_HTML_SANDBOX_MAX_BYTES = 2 * 1024 * 1024 // 2 MiB
export const DEFAULT_CHOICE_PAYLOAD_MAX_BYTES = 2048

const HTML_PREVIEW_EXTENSIONS = new Set(['.html', '.htm'])

const EXTRA_SCRIPTABLE_EXTENSIONS = new Set([
  '.xml',
  '.xsl',
  '.xslt',
  '.mhtml',
  '.mht',
  '.swf',
  '.xhtml',
  '.svg',
])

const EXTRA_SCRIPTABLE_MIMES = new Set([
  'text/xml',
  'application/xml',
  'application/xslt+xml',
  'text/xsl',
  'application/x-shockwave-flash',
  'application/xhtml+xml',
  'image/svg+xml',
  'text/html',
])

export function isHtmlDraftFilename(filename: string): boolean {
  const ext = path.posix.extname(String(filename || '').trim().toLowerCase())
  return HTML_PREVIEW_EXTENSIONS.has(ext)
}

/**
 * Checks whether a file is active/scriptable content that MUST NEVER be rendered inline
 * on normal download endpoints (`/files/:id/download` or `/shares/:token/content`).
 */
export function isActiveOrScriptableDownload(filename: string, mimeType: string): boolean {
  const ext = path.posix.extname(String(filename || '').trim().toLowerCase())
  if (ext && (DANGEROUS_SPACE_EXTENSIONS.has(ext) || EXTRA_SCRIPTABLE_EXTENSIONS.has(ext))) {
    return true
  }
  const baseMime =
    String(mimeType || '')
      .split(';')[0]
      ?.trim()
      .toLowerCase() ?? ''
  if (baseMime && (DANGEROUS_SPACE_MIMES.has(baseMime) || EXTRA_SCRIPTABLE_MIMES.has(baseMime))) {
    return true
  }
  return false
}

export function buildHtmlSandboxHeaders(contentLength: number): Record<string, string> {
  return {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': String(contentLength),
    'Content-Security-Policy': HTML_SANDBOX_CSP,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Cache-Control': 'private, no-store',
    Pragma: 'no-cache',
    'X-Robots-Tag': 'noindex, nofollow',
  }
}

/**
 * Compact 25-line XuZhang selection bridge shim injected ONLY on authenticated `/html-preview?bridge=1`.
 * Captures the parent-generated ephemeral `bridgeNonce` once and exposes frozen
 * `window.XuZhangArtifact.selectChoice({ optionId, label, summary })`.
 */
export function buildXuZhangSelectionBridgeShim(): string {
  return [
    '<script>(function(){',
    'var nonce=null;',
    'window.addEventListener("message",function(e){',
    'if(nonce!==null||e.source!==window.parent)return;',
    'var d=e.data;',
    'if(!d||typeof d!=="object"||d.type!=="xuzhang:artifact-init")return;',
    'if(typeof d.nonce==="string"&&d.nonce.length>=16&&d.nonce.length<=128){nonce=d.nonce;}',
    '});',
    'function clean(v,max){',
    'if(typeof v!=="string")return "";',
    'return v.replace(/[\\u0000-\\u001f\\u007f\\u202a-\\u202e\\u2066-\\u2069]/g," ").trim().slice(0,max);',
    '}',
    'var api=Object.freeze({',
    'selectChoice:function(input){',
    'if(!nonce||!input||typeof input!=="object")return false;',
    'var label=clean(input.label,120);',
    'if(!label)return false;',
    'var optionId=clean(input.optionId||"",64);',
    'var summary=clean(input.summary||"",400);',
    'window.parent.postMessage({type:"xuzhang:artifact-choice",nonce:nonce,optionId:optionId,label:label,summary:summary},"*");',
    'return true;',
    '}',
    '});',
    'try{Object.defineProperty(window,"XuZhangArtifact",{value:api,writable:false,configurable:false});}catch(_){window.XuZhangArtifact=api;}',
    '})();</script>',
  ].join('\n')
}

export interface PrepareHtmlSandboxInput {
  filename: string
  bytes: Uint8Array
  maxHtmlBytes?: number
  injectBridgeShim: boolean
}

export function prepareHtmlSandboxDocument(input: PrepareHtmlSandboxInput): {
  body: Buffer
  headers: Record<string, string>
} {
  if (!isHtmlDraftFilename(input.filename)) {
    throw new HttpError(
      400,
      'unsupported_html_preview',
      `File "${input.filename}" is not an .html/.htm interactive design draft`,
    )
  }

  const maxBytes =
    typeof input.maxHtmlBytes === 'number' && Number.isFinite(input.maxHtmlBytes) && input.maxHtmlBytes > 0
      ? Math.floor(input.maxHtmlBytes)
      : DEFAULT_HTML_SANDBOX_MAX_BYTES

  if (input.bytes.byteLength > maxBytes) {
    throw new HttpError(
      413,
      'html_preview_too_large',
      `HTML design draft exceeds maximum preview size (${maxBytes} bytes)`,
      { bytes: input.bytes.byteLength, maxHtmlBytes: maxBytes },
    )
  }

  let body: Buffer
  if (!input.injectBridgeShim) {
    body = Buffer.from(input.bytes)
  } else {
    const rawHtml = Buffer.from(input.bytes).toString('utf8')
    const shim = buildXuZhangSelectionBridgeShim()
    const bodyCloseMatches = [...rawHtml.matchAll(/<\/body\s*>/gi)]
    let injectedHtml: string
    if (bodyCloseMatches.length > 0) {
      const lastMatch = bodyCloseMatches[bodyCloseMatches.length - 1]!
      const idx = lastMatch.index!
      injectedHtml = `${rawHtml.slice(0, idx)}\n${shim}\n${rawHtml.slice(idx)}`
    } else {
      injectedHtml = `${rawHtml}\n${shim}\n`
    }
    body = Buffer.from(injectedHtml, 'utf8')
  }

  return {
    body,
    headers: buildHtmlSandboxHeaders(body.byteLength),
  }
}
