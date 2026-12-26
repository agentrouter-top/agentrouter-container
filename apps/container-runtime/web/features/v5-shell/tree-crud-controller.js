// Left-Sidebar File-Tree CRUD Action Orchestrator (`v5-shell`).
// Wires API mutations, same-name collision handling, in-place replace, version history rollback,
// inline rename, batch move + 5s Undo, soft-delete + non-empty folder confirm + 5s Undo,
// 720x500 Trash Modal, Read-Only External Mounts, and Folder Extract/Promote workflows.

import * as api from '../../modules/api.js'
import { getChatProjectId, getPreviewFiles, getPreviewProject, getPreviewProjectId, state } from '../../modules/state.js'
import { h, resolveDoc, resolveWin } from './dom-utils.js'
import { createExternalRefsModalController, formatExternalRefSourceLabel } from './external-refs-ui.js'
import { createTrashModalController } from './trash-modal.js'
import { createTreeContextModalsController } from './tree-context-modals.js'
import { normalizeTopLevelSelectedKeys } from './tree-dnd-selection.js'
import {
  LIFECYCLE_BUCKET_META, buildFourBucketRepoTree, buildTreeNodeIndex, classifyProjectFileBucket,
  countSubtreeItems, makeBucketNodeKey, makeFolderNodeKey, parseTreeNodeKey, resolveFileDirSegmentsInBucket,
} from './tree-taxonomy.js'

export function createTreeCrudController({
  doc = null, win = null, apiClient = api, onSync = null, onShowToast = null,
  onRefreshReposAndPersonal = null, onExpandFolderKey = null, onOpenExternalRefCanvas = null,
  onInvalidateCanvasFiles = null, onSwitchRepoPreview = null,
} = {}) {
  const getDoc = () => resolveDoc(doc)
  const getWin = () => resolveWin(win)
  const expandedRefIds = new Set()
  const refFolderFilesMap = new Map()
  let lastHydratedProjectId = null

  const modals = createTreeContextModalsController({ doc, win })
  const resolveActiveProjectId = () => getPreviewProjectId() || getChatProjectId() || null
  const getCurrentBuckets = () => buildFourBucketRepoTree(getPreviewFiles(), state.previewFolders)

  function dispatchWinEvent(name, detail) {
    const w = getWin()
    if (!w?.dispatchEvent) return
    try {
      w.dispatchEvent(typeof CustomEvent === 'function' ? new CustomEvent(name, { detail }) : { type: name, detail })
    } catch { /* ignore */ }
  }

  async function refreshTreeData(projectIdOverride = null) {
    const pid = projectIdOverride || resolveActiveProjectId()
    if (!pid || typeof apiClient?.listProjectFiles !== 'function') return null
    try {
      const res = await apiClient.listProjectFiles(pid)
      if (!res || pid !== resolveActiveProjectId()) return res
      if (Array.isArray(res.files)) {
        state.previewFiles = res.files
        if (pid === getChatProjectId()) state.activeFiles = res.files
      }
      if (Array.isArray(res.folders)) state.previewFolders = res.folders
      if (Array.isArray(res.externalRefs)) state.previewExternalRefs = res.externalRefs
      if (Number.isFinite(Number(res.trashCount))) state.previewTrashCount = Math.max(0, Number(res.trashCount))
      lastHydratedProjectId = pid
      onSync?.()
      return res
    } catch { return null }
  }

  function maybeHydrateProjectTree(projectId = null) {
    const pid = projectId || resolveActiveProjectId()
    if (!pid || !state.me?.authenticated || pid === lastHydratedProjectId) return
    lastHydratedProjectId = pid
    void refreshTreeData(pid)
  }

  const trashModal = createTrashModalController({ doc, apiClient, onShowToast, onChanged: async () => { await refreshTreeData() } })
  const extRefModals = createExternalRefsModalController({ doc, apiClient, onShowToast, onMounted: async () => { await refreshTreeData() } })

  function triggerHiddenFilePicker({ multiple = false, onPicked }) {
    const d = getDoc()
    if (!d?.body) return
    const input = h('input', {
      type: 'file', multiple: Boolean(multiple), class: 'v5-sr-only',
      on: { change: (e) => { const files = Array.from(e?.target?.files || []); input.remove?.(); if (files.length > 0) void onPicked?.(files) } },
    }, [], d)
    d.body.appendChild(input)
    input.click?.()
  }

  function startInlineRename(nodeKey) { state.treeEditingNodeKey = nodeKey || null; onSync?.() }
  function cancelInlineRename() { if (!state.treeEditingNodeKey) return; state.treeEditingNodeKey = null; onSync?.() }

  async function commitProjectRename(projectId, nextTitle) {
    const clean = String(nextTitle || '').trim()
    if (!clean) return { error: '工程名称不能为空' }
    try {
      const res = await apiClient.renameProject(projectId, clean)
      const updated = res?.project || { title: clean }
      state.projects = (state.projects || []).map((p) => (p && p.id === projectId ? { ...p, ...updated, title: clean } : p))
      if (state.previewProject?.id === projectId) state.previewProject = { ...state.previewProject, ...updated, title: clean }
      if (state.activeProject?.id === projectId) state.activeProject = { ...state.activeProject, ...updated, title: clean }
      if (state.chatProject?.id === projectId) state.chatProject = { ...state.chatProject, ...updated, title: clean }
      state.treeEditingNodeKey = null
      onSync?.()
      onShowToast?.(`已将工程名称更新为「${clean}」`, 'ok', 2600)
      return { ok: true }
    } catch (err) { return { error: err?.message || '重命名工程失败' } }
  }

  async function commitNodeRename(nodeKey, nextName) {
    const pid = resolveActiveProjectId()
    const parsed = parseTreeNodeKey(nodeKey)
    if (!pid || !parsed) return { error: '无效节点' }
    try {
      const payload = parsed.kind === 'folder'
        ? { kind: 'folder', bucket: parsed.bucket, folderPath: parsed.folderPath, newName: nextName }
        : { kind: 'file', fileId: parsed.fileId, newName: nextName }
      await apiClient.renameProjectNode(pid, payload)
      state.treeEditingNodeKey = null
      await refreshTreeData(pid)
      onShowToast?.(`已重命名为「${nextName}」`, 'ok', 2600)
      return { ok: true }
    } catch (err) { return { error: err?.message || '重命名失败，可能与同级重名' } }
  }

  function openNewFolderDialog(bucket = 'input', parentPath = '', parentLabel = '') {
    const pid = resolveActiveProjectId()
    if (!pid) return
    const label = parentLabel || (parentPath ? `${LIFECYCLE_BUCKET_META[bucket]?.label || ''} / ${parentPath}` : LIFECYCLE_BUCKET_META[bucket]?.label || '输入材料')
    modals.openNewFolderModal({
      parentLabel: label,
      onSubmit: async (name) => {
        await apiClient.createProjectFolder(pid, { bucket, parentPath, name })
        const newPath = parentPath ? `${parentPath}/${name}` : name
        onExpandFolderKey?.(makeBucketNodeKey(bucket))
        if (parentPath) onExpandFolderKey?.(makeFolderNodeKey(bucket, parentPath))
        onExpandFolderKey?.(makeFolderNodeKey(bucket, newPath))
        await refreshTreeData(pid)
        onShowToast?.(`已新建文件夹「${name}」`, 'ok', 2600)
      },
    })
  }

  function findLocalSiblingCollision(bucket, folderPath, filename) {
    const lowerName = String(filename || '').trim().toLowerCase()
    const targetFolder = String(folderPath || '').replace(/^\/+|\/+$/g, '')
    for (const f of getPreviewFiles()) {
      if (!f?.id || f.deletedAt || f.purgedAt) continue
      if (classifyProjectFileBucket(f) !== bucket) continue
      if (resolveFileDirSegmentsInBucket(f).join('/') !== targetFolder) continue
      const fName = String(f.filename || String(f.path || '').split('/').pop() || '').trim().toLowerCase()
      if (fName === lowerName) return f
    }
    return null
  }

  async function replaceFileWithBlob(fileObj, incomingFile, versionNote = '') {
    const pid = resolveActiveProjectId()
    if (!pid || !fileObj?.id || !incomingFile) return null
    try {
      const res = await apiClient.replaceProjectFile(pid, fileObj.id, incomingFile, {
        filename: fileObj.filename || incomingFile.name,
        mimeType: incomingFile.type || fileObj.mimeType || 'application/octet-stream',
        ...(versionNote ? { versionNote } : {}),
      })
      if (res?.unchanged) {
        onShowToast?.(`「${fileObj.filename || incomingFile.name}」内容未变化，保持当前版本`, 'info', 2600)
        return res
      }
      const updatedFile = res?.file || { ...fileObj, versionNum: (Number(fileObj.versionNum || 1) || 1) + 1 }
      await refreshTreeData(pid)
      dispatchWinEvent('xuzhang:v5-file-replaced', {
        projectId: pid, fileId: updatedFile.id || fileObj.id, filename: updatedFile.filename || fileObj.filename,
        versionNum: Number(updatedFile.versionNum || 2), file: updatedFile, operation: 'replaced',
      })
      onShowToast?.(`已原地替换「${updatedFile.filename || fileObj.filename}」至 v${updatedFile.versionNum || 2}`, 'ok', 3200)
      return res
    } catch (err) { onShowToast?.(err?.message || '替换文件失败，请重试', 'warn', 3600); return null }
  }

  const promptCollisionChoice = ({ bucket, folderPath, existingFile, incomingFile }) =>
    new Promise((resolve) => {
      modals.openCollisionModal({
        folderLabel: [LIFECYCLE_BUCKET_META[bucket]?.label || bucket, folderPath].filter(Boolean).join(' / '),
        existingFile, incomingFile, onChoose: resolve,
      })
    })

  async function uploadFilesToTarget({ bucket = 'input', folderPath = '', files = [] } = {}) {
    const pid = resolveActiveProjectId()
    const list = Array.from(files || []).filter(Boolean)
    if (!pid || list.length === 0) return { uploaded: 0, replaced: 0 }
    const area = LIFECYCLE_BUCKET_META[bucket]?.area || 'inputs'
    let uploaded = 0
    let replaced = 0

    for (const file of list) {
      const localExisting = findLocalSiblingCollision(bucket, folderPath, file.name)
      if (localExisting) {
        const choice = await promptCollisionChoice({ bucket, folderPath, existingFile: localExisting, incomingFile: file })
        if (choice === 'cancel') continue
        if (choice === 'replace') { if (await replaceFileWithBlob(localExisting, file)) replaced += 1; continue }
        try {
          await apiClient.uploadProjectFile(pid, file, folderPath || null, { area, lifecycleBucket: bucket, collisionMode: 'copy' })
          uploaded += 1
        } catch (err) { onShowToast?.(err?.message || `上传「${file.name}」失败`, 'warn', 3600) }
        continue
      }

      try {
        await apiClient.uploadProjectFile(pid, file, folderPath || null, { area, lifecycleBucket: bucket, collisionMode: 'ask' })
        uploaded += 1
      } catch (err) {
        if (err?.code === 'filename_collision' && err?.details?.existingFile) {
          const choice = await promptCollisionChoice({ bucket, folderPath, existingFile: err.details.existingFile, incomingFile: file })
          if (choice === 'replace') { if (await replaceFileWithBlob(err.details.existingFile, file)) replaced += 1 }
          else if (choice === 'copy') {
            try {
              await apiClient.uploadProjectFile(pid, file, folderPath || null, { area, lifecycleBucket: bucket, collisionMode: 'copy' })
              uploaded += 1
            } catch (copyErr) { onShowToast?.(copyErr?.message || `保存副本「${file.name}」失败`, 'warn', 3600) }
          }
        } else onShowToast?.(err?.message || `上传「${file.name}」失败`, 'warn', 3600)
      }
    }

    if (uploaded > 0 || replaced > 0) {
      onExpandFolderKey?.(makeBucketNodeKey(bucket))
      if (folderPath) onExpandFolderKey?.(makeFolderNodeKey(bucket, folderPath))
      await refreshTreeData(pid)
      if (uploaded > 0) onShowToast?.(`已上传 ${uploaded} 份文件至「${folderPath || LIFECYCLE_BUCKET_META[bucket]?.label || '目标目录'}」`, 'ok', 3000)
    }
    return { uploaded, replaced }
  }

  function openFileVersions(fileObj) {
    const pid = resolveActiveProjectId()
    if (!pid || !fileObj?.id) return
    modals.openFileVersionsModal({
      projectId: pid, file: fileObj, apiClient,
      onTriggerReplace: (target) => triggerHiddenFilePicker({ multiple: false, onPicked: (picked) => replaceFileWithBlob(target, picked[0]) }),
      onRollback: async (target, versionRow) => {
        try {
          const res = await apiClient.rollbackFileVersion(pid, target.id, versionRow.id)
          if (res?.unchanged) {
            onShowToast?.(`文件内容与 ${versionRow.versionLabel || `v${versionRow.versionNum}`} 完全一致，无需回滚`, 'info', 2600)
            return
          }
          await refreshTreeData(pid)
          const nextVer = Number(res?.newVersionNum || res?.file?.versionNum || 2)
          dispatchWinEvent('xuzhang:v5-file-replaced', {
            projectId: pid, fileId: target.id, filename: target.filename,
            versionNum: nextVer, file: res?.file || null, operation: 'rolled_back',
          })
          onShowToast?.(`已回滚至 ${versionRow.versionLabel || `v${versionRow.versionNum}`}（生成 v${nextVer}）`, 'ok', 3200)
        } catch (err) { onShowToast?.(err?.message || '版本回滚失败', 'warn', 3600) }
      },
    })
  }

  function keysToMoveItems(keys) {
    const items = []
    for (const k of keys) {
      const parsed = parseTreeNodeKey(k)
      if (parsed?.kind === 'file') items.push({ kind: 'file', fileId: parsed.fileId })
      else if (parsed?.kind === 'folder') items.push({ kind: 'folder', bucket: parsed.bucket, folderPath: parsed.folderPath })
    }
    return items
  }

  async function moveSelectedKeys({ keys = [], targetBucket = 'input', targetFolderPath = '', displayCount = 0 } = {}) {
    const pid = resolveActiveProjectId()
    if (!pid) return false
    const topKeys = normalizeTopLevelSelectedKeys(keys, buildTreeNodeIndex(getCurrentBuckets()))
    const items = keysToMoveItems(topKeys)
    if (items.length === 0) return false
    try {
      const res = await apiClient.moveProjectNodes(pid, { items, targetBucket, targetFolderPath, collisionStrategy: 'copy' })
      if (state.treeSelectedIds instanceof Set) state.treeSelectedIds.clear()
      onExpandFolderKey?.(makeBucketNodeKey(targetBucket))
      if (targetFolderPath) onExpandFolderKey?.(makeFolderNodeKey(targetBucket, targetFolderPath))
      await refreshTreeData(pid)
      const destLabel = targetFolderPath || LIFECYCLE_BUCKET_META[targetBucket]?.label || targetBucket
      const count = Math.max(displayCount || 0, items.length)
      const msg = count > 1 ? `已移动 ${count} 项至「${destLabel}」` : `已移动至「${destLabel}」`
      if (Array.isArray(res?.undoSnapshot) && res.undoSnapshot.length > 0) {
        modals.showUndoToast({
          message: msg, iconKind: 'move',
          onUndo: async () => {
            try { await apiClient.undoProjectNodesMove(pid, res.undoSnapshot); await refreshTreeData(pid); onShowToast?.('已撤销移动并恢复原位置', 'ok', 2800) }
            catch (err) { onShowToast?.(err?.message || '撤销移动失败', 'warn', 3200) }
          },
        })
      } else onShowToast?.(msg, 'ok', 2800)
      return true
    } catch (err) { onShowToast?.(err?.message || '移动失败，请检查目标目录', 'warn', 3600); return false }
  }

  function openMoveDialogForKeys(rawKeys) {
    const buckets = getCurrentBuckets()
    const topKeys = normalizeTopLevelSelectedKeys(rawKeys, buildTreeNodeIndex(buckets))
    if (topKeys.length === 0) return
    modals.openMoveModal({
      count: rawKeys.length, buckets, excludeKeys: new Set(topKeys),
      onConfirm: (targetBucket, targetFolderPath) => void moveSelectedKeys({ keys: topKeys, targetBucket, targetFolderPath, displayCount: rawKeys.length }),
    })
  }

  async function executeSoftDelete(topKeys, displayCount) {
    const pid = resolveActiveProjectId()
    const items = keysToMoveItems(topKeys)
    if (!pid || items.length === 0) return false
    try {
      const res = await apiClient.softDeleteProjectNodes(pid, items)
      if (state.treeSelectedIds instanceof Set) state.treeSelectedIds.clear()
      if (Number.isFinite(Number(res?.trashCount))) state.previewTrashCount = Math.max(0, Number(res.trashCount))
      await refreshTreeData(pid)
      const affected = Math.max(displayCount || 0, Number(res?.deletedFilesCount || 0) + Number(res?.deletedFoldersCount || 0), items.length)
      const msg = `已将 ${affected} 项移至最近删除（保留 7 天）`
      if (res?.trashBatchId) {
        modals.showUndoToast({
          message: msg, iconKind: 'trash',
          onUndo: async () => {
            try { await apiClient.restoreProjectTrash(pid, { trashBatchId: res.trashBatchId }); await refreshTreeData(pid); onShowToast?.('已撤销删除并还原至原目录', 'ok', 2800) }
            catch (err) {
              const isQuota = err?.status === 413 || err?.code === 'storage_quota_exceeded'
              onShowToast?.(isQuota ? '项目可用存储空间不足，无法撤销删除' : (err?.message || '撤销删除失败'), 'warn', 3800)
            }
          },
        })
      } else onShowToast?.(msg, 'ok', 2800)
      return true
    } catch (err) { onShowToast?.(err?.message || '移至最近删除失败', 'warn', 3600); return false }
  }

  function requestSoftDelete(rawKeys = []) {
    const nodeIndex = buildTreeNodeIndex(getCurrentBuckets())
    const topKeys = normalizeTopLevelSelectedKeys(rawKeys, nodeIndex)
    if (topKeys.length === 0) return
    const folderSummaries = []
    let totalAffected = 0
    for (const k of topKeys) {
      const entry = nodeIndex.byKey.get(k)
      if (entry?.isFolder && !entry.isBucket) {
        const sub = countSubtreeItems(entry)
        totalAffected += 1 + sub.totalCount
        if (sub.totalCount > 0) folderSummaries.push({ name: entry.name, count: sub.totalCount, fileNames: sub.fileNames })
      } else totalAffected += 1
    }
    if (folderSummaries.length > 0) {
      modals.openFolderDeleteConfirmModal({ summaries: folderSummaries, totalAffected, onConfirm: () => void executeSoftDelete(topKeys, totalAffected) })
      return
    }
    void executeSoftDelete(topKeys, totalAffected)
  }

  async function toggleExternalRefFolder(ref) {
    const pid = resolveActiveProjectId()
    if (!pid || !ref?.id) return
    if (expandedRefIds.has(ref.id)) { expandedRefIds.delete(ref.id); onSync?.(); return }
    expandedRefIds.add(ref.id); onSync?.()
    try {
      const res = await apiClient.listExternalRefFiles(pid, ref.id)
      refFolderFilesMap.set(ref.id, Array.isArray(res?.files) ? res.files : [])
    } catch { refFolderFilesMap.set(ref.id, []) }
    onSync?.()
  }

  function openExternalRefInCanvas(ref, childFile = null) {
    if (!ref) return
    const srcLabel = formatExternalRefSourceLabel(ref)
    onOpenExternalRefCanvas?.({
      id: childFile?.id || ref.sourceFileId || ref.id, refId: ref.id, sourceFileId: childFile?.id || ref.sourceFileId || null,
      filename: childFile?.filename || ref.displayName, path: childFile?.path || ref.sourcePath || ref.displayName,
      mimeType: childFile?.mimeType || ref.mimeType || 'application/octet-stream', bytes: childFile?.bytes ?? ref.bytes ?? 0,
      isExternalRef: true, readOnly: true, stale: Boolean(ref.stale), sourceLabel: srcLabel,
      sourcePath: `${srcLabel} / ${childFile?.path || ref.sourcePath || ref.displayName}`, externalRef: ref,
    })
  }

  async function unmountExternalRef(ref) {
    const pid = resolveActiveProjectId()
    if (!pid || !ref?.id) return
    try {
      const res = await apiClient.unmountProjectExternalRef(pid, ref.id)
      expandedRefIds.delete(ref.id); refFolderFilesMap.delete(ref.id)
      await refreshTreeData(pid)
      const prevRef = res?.ref || ref
      modals.showUndoToast({
        message: `已移除外部引用「${ref.displayName}」（源文件不受影响）`, iconKind: 'link-ref',
        onUndo: async () => {
          try {
            await apiClient.mountProjectExternalRef(pid, {
              sourceKind: prevRef.sourceKind, sourceProjectId: prevRef.sourceProjectId, targetType: prevRef.targetType,
              sourceFileId: prevRef.sourceFileId, sourceFolderPath: prevRef.sourceFolderPath, displayName: prevRef.displayName,
            })
            await refreshTreeData(pid)
            onShowToast?.(`已恢复只读引用「${prevRef.displayName}」`, 'ok', 2600)
          } catch (err) { onShowToast?.(err?.message || '恢复外部引用失败', 'warn', 3200) }
        },
      })
    } catch (err) { onShowToast?.(err?.message || '移除外部引用失败', 'warn', 3400) }
  }

  function openExtractFolderDialog(folderNode) {
    const pid = resolveActiveProjectId()
    const proj = getPreviewProject()
    if (!pid || !folderNode) return
    modals.openExtractProjectModal({
      bucket: folderNode.bucket, folderPath: folderNode.rawPath, folderName: folderNode.name,
      fileCount: folderNode.totalFileCount || 0, defaultTitle: `${proj?.title || '工程'} · ${folderNode.name}专项`,
      onConfirm: async ({ newProjectTitle, mode }) => {
        try {
          const res = await apiClient.extractFolderToProject(pid, { bucket: folderNode.bucket, folderPath: folderNode.rawPath, newProjectTitle, mode })
          await onRefreshReposAndPersonal?.({ skipPersonal: true })
          if (mode === 'migrate') await refreshTreeData(pid)
          const created = res?.newProject
          onShowToast?.(`已拆分独立工程「${created?.title || newProjectTitle}」（共 ${res?.copiedFilesCount || 0} 份文件）`, 'ok', 3800)
          if (created?.id && typeof onSwitchRepoPreview === 'function') await onSwitchRepoPreview(created.id)
        } catch (err) { onShowToast?.(err?.message || '拆分为新工程失败', 'warn', 4200) }
      },
    })
  }

  function openPromoteFolderDialog(folderNode) {
    const pid = resolveActiveProjectId()
    if (!pid || !folderNode) return
    modals.openPromotePersonalModal({
      bucket: folderNode.bucket, folderPath: folderNode.rawPath, folderName: folderNode.name, fileCount: folderNode.totalFileCount || 0,
      onConfirm: async ({ targetPersonalFolder, convertToMount }) => {
        try {
          const res = await apiClient.promoteFolderToPersonalSpace(pid, { bucket: folderNode.bucket, folderPath: folderNode.rawPath, targetPersonalFolder, convertToMount })
          await onRefreshReposAndPersonal?.({ skipRepos: true })
          if (convertToMount) await refreshTreeData(pid)
          onShowToast?.(convertToMount
            ? `已沉淀至个人空间「${res?.personalFolderPath || targetPersonalFolder}」并转为只读引用`
            : `已沉淀 ${res?.promotedFilesCount || 0} 份文件至个人空间「${res?.personalFolderPath || targetPersonalFolder}」`, 'ok', 3600)
        } catch (err) { onShowToast?.(err?.message || '沉淀至个人空间失败', 'warn', 4000) }
      },
    })
  }

  return {
    modals, trashModal, extRefModals, expandedRefIds, refFolderFilesMap,
    refreshTreeData, maybeHydrateProjectTree, startInlineRename, cancelInlineRename, commitProjectRename, commitNodeRename,
    openNewFolderDialog, uploadFilesToTarget, replaceFileWithBlob, openFileVersions, moveSelectedKeys, openMoveDialogForKeys,
    requestSoftDelete, toggleExternalRefFolder, openExternalRefInCanvas, unmountExternalRef,
    openExtractFolderDialog, openPromoteFolderDialog,
    openTrashModal: () => { const pid = resolveActiveProjectId(); if (pid) void trashModal.open(pid) },
    openMountRefModal: () => { const pid = resolveActiveProjectId(); if (pid) void extRefModals.openMountModal(pid, state.previewExternalRefs) },
    openSourceInfoModal: (ref) => extRefModals.openSourceInfoModal(ref),
    triggerUploadToBucket: (bucket = 'input', folderPath = '') =>
      triggerHiddenFilePicker({ multiple: true, onPicked: (files) => uploadFilesToTarget({ bucket, folderPath, files }) }),
    openProjectContextMenu: (x, y, repo) => modals.openContextMenu({
      x, y, items: [
        { label: '重命名工程名称', icon: 'edit', testId: 'ctx-rename-project', onClick: () => startInlineRename(`project:${repo.id}`) },
        { label: '新建文件夹…', icon: 'folder-plus', testId: 'ctx-new-folder-root', onClick: () => openNewFolderDialog('input', '') },
        { label: '引用外部资料…', icon: 'link-ref', testId: 'ctx-mount-ext-ref', onClick: () => void extRefModals.openMountModal(repo.id, state.previewExternalRefs) },
      ],
    }),
    openBucketContextMenu: (x, y, bucketNode) => modals.openContextMenu({
      x, y, items: [
        { label: '上传文件至此…', icon: 'upload', testId: 'ctx-upload-folder', onClick: () => triggerHiddenFilePicker({ multiple: true, onPicked: (files) => uploadFilesToTarget({ bucket: bucketNode.bucket, folderPath: '', files }) }) },
        { label: '新建文件夹…', icon: 'folder-plus', testId: 'ctx-new-subfolder', onClick: () => openNewFolderDialog(bucketNode.bucket, '', bucketNode.name) },
      ],
    }),
    openFolderContextMenu: (x, y, folderNode, { isSelected, onToggleSelect }) => modals.openContextMenu({
      x, y, items: [
        { label: '上传文件至此…', icon: 'upload', testId: 'ctx-upload-folder', onClick: () => triggerHiddenFilePicker({ multiple: true, onPicked: (files) => uploadFilesToTarget({ bucket: folderNode.bucket, folderPath: folderNode.rawPath, files }) }) },
        { label: '新建子文件夹…', icon: 'folder-plus', testId: 'ctx-new-subfolder', onClick: () => openNewFolderDialog(folderNode.bucket, folderNode.rawPath, folderNode.name) },
        { separator: true },
        { label: '基于此目录拆分为新工程…', icon: 'split-proj', testId: 'ctx-extract-project', onClick: () => openExtractFolderDialog(folderNode) },
        { label: '沉淀至个人空间…', icon: 'promote-lib', testId: 'ctx-promote-personal', onClick: () => openPromoteFolderDialog(folderNode) },
        { separator: true },
        { label: isSelected ? '取消选择此项' : '选择此项', icon: 'list-check', testId: 'ctx-select-item', onClick: () => onToggleSelect?.() },
        { label: '重命名', icon: 'edit', testId: 'ctx-rename', onClick: () => startInlineRename(folderNode.nodeKey) },
        { separator: true },
        { label: '移至回收站', icon: 'trash', danger: true, testId: 'ctx-delete', onClick: () => requestSoftDelete([folderNode.nodeKey]) },
      ],
    }),
    openFileContextMenu: (x, y, fileObj, nodeKey, { isSelected, onToggleSelect }) => modals.openContextMenu({
      x, y, items: [
        { label: '替换此文件 (留存历史)', icon: 'replace', testId: 'ctx-replace-file', onClick: () => triggerHiddenFilePicker({ multiple: false, onPicked: (picked) => replaceFileWithBlob(fileObj, picked[0]) }) },
        { label: `版本历史 (v${Number(fileObj.versionNum || 1) || 1})`, icon: 'history', testId: 'ctx-file-versions', onClick: () => openFileVersions(fileObj) },
        { label: '移动至文件夹…', icon: 'move', testId: 'ctx-move-file', onClick: () => openMoveDialogForKeys([nodeKey]) },
        { separator: true },
        { label: isSelected ? '取消选择此项' : '选择此项', icon: 'list-check', testId: 'ctx-select-item', onClick: () => onToggleSelect?.() },
        { label: '重命名', icon: 'edit', testId: 'ctx-rename', onClick: () => startInlineRename(nodeKey) },
        { separator: true },
        { label: '移至回收站', icon: 'trash', danger: true, testId: 'ctx-delete', onClick: () => requestSoftDelete([nodeKey]) },
      ],
    }),
    openExternalRefContextMenu: (x, y, ref) => modals.openContextMenu({
      x, y, width: 214, items: [
        { label: '查看源位置', icon: 'link-ref', testId: 'ctx-ref-source', onClick: () => extRefModals.openSourceInfoModal(ref) },
        { separator: true },
        { label: '移除引用（不影响源文件）', icon: 'x', danger: true, testId: 'ctx-ref-unmount', onClick: () => void unmountExternalRef(ref) },
      ],
    }),
    destroy: () => { modals.destroy(); trashModal.destroy(); extRefModals.destroy() },
  }
}
