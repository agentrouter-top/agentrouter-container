// Thin wrapper re-exporting canonical 4-Bucket Lifecycle Taxonomy from `@agentrouter-top/container-protocol`.
// Zero duplicated rules; preserves 100% backward-compatible local imports across server domains.
export {
  CHINESE_BUCKET_PREFIX_MAP,
  FINAL_FILENAME_RE,
  FINAL_ROOT_SEGMENTS,
  INTERNAL_PROCESS_DIR_LABELS,
  LEGACY_DISPLAY_WRAPPER_SEGMENTS,
  classifyProjectFileBucket,
  getVisualRelativePath,
  isHiddenProjectFile,
  isPinnedReadmeFile,
  localizeInternalDirSegment,
  normalizePathWithoutAreaPrefix,
  resolveEffectiveBucket,
  type ClassifiableProjectFile,
  type ProjectFileClassification,
} from '@agentrouter-top/container-protocol'
