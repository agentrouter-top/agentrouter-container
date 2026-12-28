// Compact Cloud/Local Workspace Space Map renderer for cold Watch/Frontdesk/Worker sessions.
import path from 'node:path'
import type { SyncStateFileEntry } from '../sandbox.ts'
import {
  READ_FILE_AUDIO_EXTENSIONS,
  TRANSCODE_AUDIO_EXTENSIONS,
  type PromptSyncResult,
} from './types.ts'

function isInternalOrVoiceSyncEntry(entry: SyncStateFileEntry): boolean {
  const normalizedRemote = entry.remotePath.replace(/\\/g, '/')
  const base = path.posix.basename(normalizedRemote)
  const localBase = path.basename(entry.localPath)
  if (base.startsWith('.ar-') || localBase.startsWith('.ar-')) return true
  if (normalizedRemote.split('/').some((seg) => seg.startsWith('.ar-'))) return true
  if (
    entry.area === 'working' &&
    (normalizedRemote.startsWith('specialists/') ||
      normalizedRemote.includes('/specialists/') ||
      normalizedRemote.startsWith('voice/') ||
      normalizedRemote.includes('/voice/'))
  ) {
    return true
  }
  const lowerRemote = normalizedRemote.toLowerCase()
  return (
    entry.area === 'inputs' &&
    (lowerRemote.startsWith('voice/') || lowerRemote.includes('/voice/')) &&
    (READ_FILE_AUDIO_EXTENSIONS.has(path.posix.extname(lowerRemote)) ||
      TRANSCODE_AUDIO_EXTENSIONS.has(path.posix.extname(lowerRemote)))
  )
}

export function appendWorkspaceSpaceMapSection(
  lines: string[],
  syncResult: Pick<
    PromptSyncResult,
    | 'downloaded'
    | 'skipped'
    | 'sharedStudioCount'
    | 'sharedCustomerCount'
    | 'sharedFiles'
    | 'externalRefs'
    | 'externalFiles'
    | 'cloudMode'
  >,
  options?: { hasDirectoryIndex?: boolean },
): void {
  const studioCount = syncResult.sharedStudioCount ?? 0
  const customerCount = syncResult.sharedCustomerCount ?? 0
  const sharedList = syncResult.sharedFiles ?? []
  const isCloudMode = Boolean(syncResult.cloudMode)

  const localPathByExternalKey = new Map<string, string>()
  for (const ef of syncResult.externalFiles ?? []) {
    localPathByExternalKey.set(`${ef.refId}:${ef.sourceFileId}`, ef.localPath)
  }
  const externalList =
    syncResult.externalRefs && syncResult.externalRefs.length > 0
      ? syncResult.externalRefs.map((ref) => ({
          refId: ref.refId,
          sourceKind: ref.sourceKind,
          sourceFileId: ref.sourceFileId,
          mountName: ref.mountName,
          mountRelPath: ref.mountRelPath,
          bytes: ref.bytes,
          localPath: localPathByExternalKey.get(`${ref.refId}:${ref.sourceFileId}`),
        }))
      : (syncResult.externalFiles ?? []).map((ef) => ({
          refId: ef.refId,
          sourceKind: ef.sourceKind,
          sourceFileId: ef.sourceFileId,
          mountName: ef.mountName,
          mountRelPath: ef.mountRelPath,
          bytes: ef.bytes,
          localPath: ef.localPath,
        }))

  const seenKeys = new Set<string>()
  const projectFiles: SyncStateFileEntry[] = []
  for (const entry of [...(syncResult.downloaded ?? []), ...(syncResult.skipped ?? [])]) {
    if (isInternalOrVoiceSyncEntry(entry)) continue
    const dedupKey = isCloudMode
      ? `${entry.fileId}:${entry.area}:${entry.remotePath}`
      : path.normalize(entry.localPath)
    if (seenKeys.has(dedupKey)) continue
    seenKeys.add(dedupKey)
    projectFiles.push(entry)
  }

  if (
    studioCount === 0 &&
    customerCount === 0 &&
    sharedList.length === 0 &&
    projectFiles.length === 0 &&
    externalList.length === 0
  ) {
    return
  }

  const studioFiles = sharedList.filter((f) => f.scope === 'shared_studio')
  const customerFiles = sharedList.filter((f) => f.scope === 'shared_customer')
  const inputsFiles = projectFiles.filter((f) => f.area === 'inputs')
  const workingFiles = projectFiles.filter((f) => f.area === 'working')
  const deliverablesFiles = projectFiles.filter((f) => f.area === 'deliverables')

  lines.push('', isCloudMode ? '## Cloud Space Map' : '## Workspace Space Map')

  const fmtProjFile = (prefix: string, f: SyncStateFileEntry) => {
    const cleanRemote = f.remotePath.replace(/\\/g, '/')
    return isCloudMode
      ? `  - \`${prefix}/${cleanRemote}\` (fileId=\`${f.fileId}\`, ${f.bytes} bytes)`
      : `  - \`${prefix}/${cleanRemote}\` (${f.bytes} bytes, localPath=\`${f.localPath}\`)`
  }

  if (inputsFiles.length > 0) {
    lines.push(`- \`inputs/\` (项目资料，共 ${inputsFiles.length} 个文件)`)
    for (const f of inputsFiles.slice(0, 40)) lines.push(fmtProjFile('inputs', f))
    if (isCloudMode && inputsFiles.length > 40) {
      lines.push(
        options?.hasDirectoryIndex
          ? `  - ... (${inputsFiles.length - 40} more omitted — see \`<directory_index>\` below)`
          : `  - ... (${inputsFiles.length - 40} more omitted — filter via \`container_space_list\`)`,
      )
    }
  } else {
    lines.push('- `inputs/` (项目资料，当前暂无文件)')
  }

  if (workingFiles.length > 0) {
    lines.push(`- \`working/\` (工作草稿，共 ${workingFiles.length} 个文件)`)
    for (const f of workingFiles.slice(0, 30)) lines.push(fmtProjFile('working', f))
  }
  if (deliverablesFiles.length > 0) {
    lines.push(`- \`deliverables/\` (交付成果，共 ${deliverablesFiles.length} 个文件)`)
    for (const f of deliverablesFiles.slice(0, 30)) lines.push(fmtProjFile('deliverables', f))
  }
  if (studioCount > 0 || studioFiles.length > 0) {
    lines.push(`- \`shared/studio/\` (工作室规范，只读参考，共 ${studioCount || studioFiles.length} 个文件)`)
    for (const f of studioFiles.slice(0, 20)) {
      lines.push(
        `  - \`shared/studio/${f.remotePath}\` (${isCloudMode ? `fileId=\`${f.fileId}\`, ` : ''}${f.bytes} bytes${f.description ? ` · ${f.description}` : ''})`,
      )
    }
  }
  if (customerCount > 0 || customerFiles.length > 0) {
    lines.push(`- \`shared/customer/\` (客户跨项目共享空间，共 ${customerCount || customerFiles.length} 个文件)`)
    for (const f of customerFiles.slice(0, 30)) {
      lines.push(
        `  - \`shared/customer/${f.remotePath}\` (${isCloudMode ? `fileId=\`${f.fileId}\`, ` : ''}${f.bytes} bytes${f.description ? ` · ${f.description}` : ''})`,
      )
    }
  }

  if (externalList.length > 0) {
    lines.push('', '### External Read-Only References (外部引用 · 只读，禁止修改源文件)')
    const grouped = new Map<
      string,
      { mountName: string; sourceKind: 'personal_space' | 'project'; items: typeof externalList }
    >()
    for (const item of externalList) {
      let group = grouped.get(item.refId)
      if (!group) {
        group = { mountName: item.mountName, sourceKind: item.sourceKind, items: [] }
        grouped.set(item.refId, group)
      }
      group.items.push(item)
    }
    const MAX_EXTERNAL = 25
    let count = 0
    for (const group of grouped.values()) {
      const sourceLabel = group.sourceKind === 'personal_space' ? '个人空间' : '其他工程'
      lines.push(`- \`external/${group.mountName}/\` (来源：${sourceLabel}，只读挂载，共 ${group.items.length} 个文件)`)
      for (const item of group.items) {
        if (count >= MAX_EXTERNAL) break
        count += 1
        const cleanRel = item.mountRelPath.replace(/\\/g, '/')
        const handle =
          isCloudMode || !item.localPath
            ? `fileId=\`${item.sourceFileId}\`, ${item.bytes} bytes, readOnly=true`
            : `fileId=\`${item.sourceFileId}\`, ${item.bytes} bytes, readOnly=true, localPath=\`${item.localPath}\``
        lines.push(`  - \`external/${group.mountName}/${cleanRel}\` (${handle})`)
      }
      if (count >= MAX_EXTERNAL && externalList.length > count) {
        lines.push(`  - ... (${externalList.length - count} more omitted — query with \`scope: "external_ref"\`)`)
        break
      }
    }
    lines.push('- Read-only policy: never edit external references in place; copy into the active project if edits are needed.')
  }
}
