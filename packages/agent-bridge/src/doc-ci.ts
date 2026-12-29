// Layer 4: Declarative Project-Level Document CI Engine (`.docci.json`, backward-compatible with `.doc-ci.json`).
// Zero heavy global platform blacklists: every rule is opt-in, composable, project-customizable,
// deterministic (0 LLM tokens), and safe for use both via `container_doc_ci_run` / CLI `doc-ci`
// AND as the pre-publish gate in `container_publish_deliverables`.
//
// Thin backward-compatible barrel re-exporting cohesive submodules under `./doc-ci/`.
export {
  buildBaselineDocCiConfig,
  initBaselineDocCiConfig,
  loadDocCiConfig,
  type InitBaselineDocCiResult,
  type LoadedDocCiConfig,
} from './doc-ci/config.ts'
export {
  runSandboxDocCi,
  type DocCiRunOptions,
  type ExternalCiTextTarget,
  type SandboxDocCiResult,
} from './doc-ci/runner.ts'
