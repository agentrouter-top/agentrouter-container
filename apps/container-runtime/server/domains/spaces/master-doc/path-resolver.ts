// Strict project-space path safety & manifest/reference resolution helpers.
// Prevents path traversal, inputs/ leakage, and working/ exposure in manual_release mode.

import type { SandboxArea } from '@agentrouter-top/container-protocol'
import { HttpError } from '../../../errors.ts'
import type { SpaceFileRecord } from './types.ts'

export function assertNoDangerousPathSyntax(raw: string, label: string): string {
  const trimmed = raw.trim()
  if (
    !trimmed ||
    trimmed.includes('\0') ||
    trimmed.includes('\\') ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('~') ||
    /^[A-Za-z]:/.test(trimmed) ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ||
    /^file:/i.test(trimmed)
  ) {
    throw new HttpError(400, 'path_traversal_blocked', `Disallowed path in ${label}: "${raw}"`)
  }
  return trimmed
}

export function resolveRefCandidates(input: {
  rawRef: string
  manifestArea: SandboxArea
  manifestRelPath: string
  hideWorking: boolean
  label: string
}): {
  explicitArea: SandboxArea | null
  isGlobDir: boolean
  candidates: string[]
} {
  const trimmed = assertNoDangerousPathSyntax(input.rawRef, input.label)

  let explicitArea: SandboxArea | null = null
  let workRef = trimmed
  if (workRef.startsWith('inputs/') || workRef === 'inputs') {
    throw new HttpError(
      400,
      'path_traversal_blocked',
      `Reference to inputs/ is not permitted in ${input.label}: "${input.rawRef}"`,
    )
  }
  if (workRef.startsWith('working/')) {
    if (input.hideWorking) {
      throw new HttpError(
        403,
        'working_area_hidden',
        'Working area references are forbidden in manual_release mode',
      )
    }
    explicitArea = 'working'
    workRef = workRef.slice('working/'.length)
  } else if (workRef.startsWith('deliverables/')) {
    explicitArea = 'deliverables'
    workRef = workRef.slice('deliverables/'.length)
  }

  let isGlobDir = false
  if (workRef.endsWith('/*')) {
    isGlobDir = true
    workRef = workRef.slice(0, -2)
  } else if (workRef.endsWith('/')) {
    isGlobDir = true
    workRef = workRef.slice(0, -1)
  }

  const rawSegments = workRef.split('/')
  const hasParentTraversal = rawSegments.some((s) => s === '..')
  const manifestDirSegments = input.manifestRelPath.includes('/')
    ? input.manifestRelPath.split('/').slice(0, -1)
    : []

  const stack = explicitArea ? [] : [...manifestDirSegments]
  for (const seg of rawSegments) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      if (stack.length === 0) {
        throw new HttpError(
          400,
          'path_traversal_blocked',
          `Path traversal outside project space blocked in ${input.label}: "${input.rawRef}"`,
        )
      }
      stack.pop()
      continue
    }
    if (seg.includes('*') && !isGlobDir) {
      throw new HttpError(
        400,
        'path_traversal_blocked',
        `Unsupported wildcard in ${input.label}: "${input.rawRef}"`,
      )
    }
    stack.push(seg)
  }

  const resolvedFromManifest = stack.join('/')
  const candidates: string[] = []
  const pushUnique = (p: string) => {
    if (p && !candidates.includes(p)) candidates.push(p)
  }

  if (resolvedFromManifest) pushUnique(resolvedFromManifest)

  if (!hasParentTraversal && !explicitArea) {
    const directClean = rawSegments.filter((s) => s && s !== '.').join('/')
    pushUnique(directClean)
    const modIdx = manifestDirSegments.indexOf('02-modules')
    if (modIdx > 0) {
      const rootPrefix = manifestDirSegments.slice(0, modIdx).join('/')
      pushUnique(`${rootPrefix}/${directClean}`)
    }
  }

  return { explicitArea, isGlobDir, candidates }
}

export function findManifestRecord(
  files: SpaceFileRecord[],
  hideWorking: boolean,
  requestedManifestPath?: string,
): SpaceFileRecord | null {
  const areaPriority: SandboxArea[] = hideWorking
    ? ['deliverables']
    : ['deliverables', 'working']

  if (requestedManifestPath !== undefined) {
    const trimmed = assertNoDangerousPathSyntax(requestedManifestPath, 'manifestPath')
    if (trimmed.split('/').some((seg) => seg === '..')) {
      throw new HttpError(
        400,
        'path_traversal_blocked',
        `Path traversal blocked in manifestPath: "${requestedManifestPath}"`,
      )
    }
    if (trimmed.startsWith('inputs/')) {
      throw new HttpError(
        400,
        'path_traversal_blocked',
        'Master document manifest cannot live in inputs/',
      )
    }
    if (trimmed.startsWith('working/') && hideWorking) {
      throw new HttpError(
        403,
        'working_area_hidden',
        'Working area manifest is hidden in manual_release mode',
      )
    }
    let explicitArea: SandboxArea | null = null
    let rel = trimmed
    if (rel.startsWith('deliverables/')) {
      explicitArea = 'deliverables'
      rel = rel.slice('deliverables/'.length)
    } else if (rel.startsWith('working/')) {
      explicitArea = 'working'
      rel = rel.slice('working/'.length)
    }
    const searchAreas = explicitArea ? [explicitArea] : areaPriority
    for (const area of searchAreas) {
      const hit = files.find((f) => f.area === area && f.path === rel)
      if (hit) return hit
    }
    return null
  }

  const pickBest = (candidates: SpaceFileRecord[]): SpaceFileRecord | null => {
    if (candidates.length === 0) return null
    const sorted = [...candidates].sort((a, b) => {
      if (b.updatedAtMs !== a.updatedAtMs) return b.updatedAtMs - a.updatedAtMs
      if (a.path.length !== b.path.length) return a.path.length - b.path.length
      return a.path.localeCompare(b.path)
    })
    return sorted[0] ?? null
  }

  for (const area of areaPriority) {
    const inArea = files.filter((f) => f.area === area)
    const docManifests = inArea.filter((f) => /(?:^|\/)document\.ya?ml$/i.test(f.path))
    const bestDoc = pickBest(docManifests)
    if (bestDoc) return bestDoc

    const projectManifests = inArea.filter((f) =>
      /(?:^|\/)doc-engineering\/project\.ya?ml$/i.test(f.path),
    )
    const bestProject = pickBest(projectManifests)
    if (bestProject) return bestProject
  }

  return null
}

export function lookupFilesForRef(
  files: SpaceFileRecord[],
  manifestArea: SandboxArea,
  manifestRelPath: string,
  rawRef: string,
  hideWorking: boolean,
  label: string,
): SpaceFileRecord[] {
  const { explicitArea, isGlobDir, candidates } = resolveRefCandidates({
    rawRef,
    manifestArea,
    manifestRelPath,
    hideWorking,
    label,
  })
  const areaOrder: SandboxArea[] = explicitArea
    ? [explicitArea]
    : hideWorking
      ? ['deliverables']
      : manifestArea === 'working'
        ? ['working', 'deliverables']
        : ['deliverables', 'working']

  if (isGlobDir) {
    const matched: SpaceFileRecord[] = []
    const seenPaths = new Set<string>()
    for (const area of areaOrder) {
      for (const prefix of candidates) {
        const dirPrefix = `${prefix}/`
        const hits = files
          .filter((f) => f.area === area && f.path.startsWith(dirPrefix))
          .sort((a, b) => a.path.localeCompare(b.path))
        for (const hit of hits) {
          if (!seenPaths.has(hit.path)) {
            seenPaths.add(hit.path)
            matched.push(hit)
          }
        }
      }
      if (matched.length > 0) break
    }
    return matched
  }

  for (const area of areaOrder) {
    for (const candidate of candidates) {
      const hit = files.find((f) => f.area === area && f.path === candidate)
      if (hit) return [hit]
    }
  }
  return []
}
