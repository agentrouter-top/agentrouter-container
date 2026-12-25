export {
  PREVIEW_KINDS,
  classifyPreviewKind,
  withPreviewKind,
  type PreviewKind,
} from './preview-classifier.ts'

export {
  assertContainedPersonalStorageKey,
  countOwnerPersonalSpaceFiles,
  deletePersonalSpaceFile,
  getPersonalSpaceFileContent,
  linkPersonalSpaceFileToProject,
  listPersonalSpaceFiles,
  listPersonalSpaceFilesForProjectOwner,
  mapSpaceFileToPersonalItem,
  uploadPersonalSpaceItems,
  validatePersonalSpaceRelativePath,
  type PersonalSpaceFileItem,
  type PersonalSpaceFolderGroup,
  type PersonalSpaceListing,
  type PersonalSpaceTreeNode,
  type PersonalSpaceUploadError,
  type PersonalSpaceUploadItemInput,
  type PersonalSpaceUploadResult,
} from './personal-space-service.ts'

export {
  computeLineDiff,
  computeNextVersionLabel,
  diffProjectRepoVersion,
  ensureWorkspaceVersionsSchema,
  getLatestRepoVersionLabel,
  insertRepoVersionTx,
  isTextDiffableFile,
  listProjectRepoVersions,
  mapRepoVersionRow,
  restoreProjectRepoVersion,
  type RepoVersionAuthor,
  type RepoVersionDiffLine,
  type RepoVersionDiffResponse,
  type RepoVersionItem,
  type RepoVersionListResponse,
  type RepoVersionRestoreResponse,
} from './repo-versions-repo.ts'

export {
  UpdateProjectReadmeBodySchema,
  buildGeneratedFallbackReadme,
  buildStarterReadmeMarkdown,
  enrichProjectsForList,
  getProjectReadme,
  writeProjectReadme,
  type EnrichedProjectListItem,
  type ProjectReadmeResponse,
  type ProjectReadmeWriteResponse,
} from './repo-readme-service.ts'
