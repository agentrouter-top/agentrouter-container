// Canonical, pure zero-Node 4-Bucket Lifecycle Classifier & Internal Directory Localization (CONTRACT.md §2).
// Single Source of Truth shared across `@agentrouter-top/container-protocol`, server runtime,
// directory indexers, and client surfaces with zero DB mutations on legacy paths.
import { LIFECYCLE_BUCKETS, type LifecycleBucket } from './domain.ts'

const VALID_BUCKET_SET = new Set<string>(LIFECYCLE_BUCKETS)

export const INTERNAL_PROCESS_DIR_LABELS: Readonly<Record<string, string>> = Object.freeze({
  '00-facts': '共享事实基线',
  '01-governance': '治理与合规基线',
  '01-specs': '规范与评分约束',
  '02-domain': '领域知识底稿',
  '02-modules': '章节模块源码',
  '03-reviews': '审校与质检记录',
  '04-build': '文档构建中间产物',
  'doc-engineering': '文档工程配置',
  specialists: '协同专家过程稿',
  'working-drafts': '工作草稿',
  triage: '需求分诊记录',
  scratch: '临时过程记录',
  tmp: '临时过程记录',
  logs: '临时过程记录',
})

export const CHINESE_BUCKET_PREFIX_MAP: Readonly<Record<string, LifecycleBucket>> = Object.freeze({
  输入材料: 'input',
  过程性材料: 'process',
  输出材料: 'output',
  最终材料: 'final',
})

export const FINAL_ROOT_SEGMENTS: ReadonlySet<string> = new Set([
  '正式交付',
  '终稿',
  '最终版',
  '签审版',
  'final',
  'final-delivery',
])

export const FINAL_FILENAME_RE = /(?:终稿|终版|定稿|签审版|盖章版|正式版|FINAL)/i

export const LEGACY_DISPLAY_WRAPPER_SEGMENTS: ReadonlySet<string> = new Set([
  '项目原件',
  '交付成稿',
  '输入材料',
  '过程性材料',
  '输出材料',
  '最终材料',
])

export interface ClassifiableProjectFile {
  area?: string | null
  path: string
  filename: string
  mimeType?: string | null
  lifecycleBucket?: string | null
  isAcceptedFinal?: boolean
}

export type ProjectFileClassification = LifecycleBucket | 'pinned_readme' | 'hidden'

/** Normalizes separators and strips leading slashes plus legacy area prefixes (`inputs/`, `working/`, `deliverables/`). */
export function normalizePathWithoutAreaPrefix(rawPath: string): string {
  const s = String(rawPath ?? '')
  if (!s) return ''
  let out = s.includes('\\') ? s.replace(/\\/g, '/') : s
  if (out.charCodeAt(0) === 47) out = out.replace(/^\/+/, '')
  const c0 = out.charCodeAt(0)
  if (c0 === 105 || c0 === 73 || c0 === 119 || c0 === 87 || c0 === 100 || c0 === 68) {
    out = out.replace(/^(?:inputs|working|deliverables)\//i, '')
  }
  if (out.length > 0 && out.charCodeAt(out.length - 1) === 47) {
    out = out.replace(/\/+$/, '')
  }
  return out
}

/** Checks whether a file must be hidden from the customer left-rail tree (CONTRACT.md §2.3 step 1). */
export function isHiddenProjectFile(file: {
  filename: string
  path: string
  mimeType?: string | null
}): boolean {
  const rawMime = file.mimeType
  if (rawMime) {
    const c0 = rawMime.charCodeAt(0)
    if ((c0 === 97 || c0 === 65) && rawMime.trim().toLowerCase().startsWith('audio/')) return true
    if (c0 <= 32 && rawMime.trim().toLowerCase().startsWith('audio/')) return true
  }

  const rawName = String(file.filename ?? '')
  if (rawName.startsWith('.ar-') || (rawName.charCodeAt(0) <= 32 && rawName.trim().startsWith('.ar-'))) {
    return true
  }

  const cleanPath = normalizePathWithoutAreaPrefix(file.path)
  if (!cleanPath) return false
  const p0 = cleanPath.charCodeAt(0)
  if ((p0 === 118 || p0 === 86) && /^voice\//i.test(cleanPath)) return true

  if (!cleanPath.includes('.ar-')) return false
  return cleanPath.split('/').some((seg) => seg.startsWith('.ar-'))
}

/** Checks whether a file is the pinned root `README.md` project brief (CONTRACT.md §2.3 step 1). */
export function isPinnedReadmeFile(file: { filename: string; path: string }): boolean {
  const name = String(file.filename ?? '').trim()
  const lastChar = name.charCodeAt(name.length - 1)
  // Fast exit: 99%+ of files are not README.md (must end with 'd'/'D' and have length 9)
  if (name.length !== 9 || (lastChar !== 100 && lastChar !== 68)) {
    const rawPath = String(file.path ?? '')
    if (
      !rawPath.endsWith('md') &&
      !rawPath.endsWith('MD') &&
      !rawPath.endsWith('Md') &&
      !rawPath.endsWith('mD')
    ) {
      return false
    }
  }
  const cleanName = name.toLowerCase()
  const rawLower = String(file.path ?? '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .trim()
    .toLowerCase()
  const cleanLower = normalizePathWithoutAreaPrefix(file.path).toLowerCase()
  if (rawLower === 'readme.md' || cleanLower === 'readme.md') {
    return true
  }
  return cleanName === 'readme.md' && !cleanLower.includes('/')
}

/**
 * Deterministic 4-bucket classifier evaluated strictly top-to-bottom (CONTRACT.md §2.3):
 * 1. Hidden (`.ar-*`, `audio/*`, `voice/*`) & Pinned `README.md`
 * 2. Explicit `lifecycleBucket` override (`input` | `process` | `output` | `final`)
 * 3. Explicit Chinese bucket root prefix (`输入材料` / `过程性材料` / `输出材料` / `最终材料`)
 * 4. Known English internal working directory (`INTERNAL_PROCESS_DIR_LABELS`) -> `process`
 * 5. Deliverables split (`output` vs `final`)
 * 6. Area fallback (`working` -> `process`, `inputs`/other -> `input`)
 */
export function classifyProjectFileBucket(file: ClassifiableProjectFile): ProjectFileClassification {
  if (isHiddenProjectFile(file)) {
    return 'hidden'
  }
  if (isPinnedReadmeFile(file)) {
    return 'pinned_readme'
  }

  const explicit = typeof file.lifecycleBucket === 'string' ? file.lifecycleBucket.trim() : ''
  if (explicit && VALID_BUCKET_SET.has(explicit)) {
    return explicit as LifecycleBucket
  }

  const cleanPath = normalizePathWithoutAreaPrefix(file.path)
  let seg0 = ''
  if (cleanPath) {
    const slashIdx = cleanPath.indexOf('/')
    seg0 = slashIdx === -1 ? cleanPath : cleanPath.slice(0, slashIdx)
  }

  if (seg0 && seg0.charCodeAt(0) >= 0x4e00 && seg0 in CHINESE_BUCKET_PREFIX_MAP) {
    return CHINESE_BUCKET_PREFIX_MAP[seg0]!
  }

  const seg0Lower = seg0 ? seg0.toLowerCase() : ''
  if (seg0Lower && seg0Lower in INTERNAL_PROCESS_DIR_LABELS) {
    return 'process'
  }

  const rawArea = file.area
  const area =
    rawArea === 'inputs' || rawArea === 'working' || rawArea === 'deliverables'
      ? rawArea
      : String(rawArea ?? '').trim().toLowerCase()
  if (area === 'deliverables') {
    if (
      FINAL_ROOT_SEGMENTS.has(seg0) ||
      FINAL_ROOT_SEGMENTS.has(seg0Lower) ||
      FINAL_FILENAME_RE.test(String(file.filename ?? '')) ||
      file.isAcceptedFinal === true
    ) {
      return 'final'
    }
    return 'output'
  }

  if (area === 'working') {
    return 'process'
  }
  return 'input'
}

/** Returns the resolved `LifecycleBucket` for a normal project file, or `null` for pinned README / hidden files. */
export function resolveEffectiveBucket(file: ClassifiableProjectFile): LifecycleBucket | null {
  const classified = classifyProjectFileBucket(file)
  if (classified === 'hidden' || classified === 'pinned_readme') {
    return null
  }
  return classified
}

/** Localizes a known English internal directory segment inside `过程性材料`, or returns `null` if not an internal dir. */
export function localizeInternalDirSegment(segment: string): string | null {
  const key = String(segment ?? '').trim().toLowerCase()
  return key && key in INTERNAL_PROCESS_DIR_LABELS ? INTERNAL_PROCESS_DIR_LABELS[key]! : null
}

/**
 * Strips synthetic legacy wrapper prefixes (`inputs/`, `项目原件/`, `交付成稿/`, `输入材料/`, etc.)
 * strictly for visual display tree nesting while keeping raw DB path untouched.
 */
export function getVisualRelativePath(rawPath: string): string {
  const clean = normalizePathWithoutAreaPrefix(rawPath)
  const segments = clean ? clean.split('/').filter(Boolean) : []
  if (segments.length > 1 && LEGACY_DISPLAY_WRAPPER_SEGMENTS.has(segments[0]!)) {
    return segments.slice(1).join('/')
  }
  return clean
}
