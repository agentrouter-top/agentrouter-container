# Modular Document Engineering & Declarative Document CI — Architecture RFC

> **Status**: Implemented (builds directly on PR #119 `540eb68` and PR #129 `ea0f7d8`)  
> **Scope**: Product Core (`@agentrouter-top/container-protocol`, `@agentrouter-top/agent-bridge`, `@agentrouter-top/container-runtime`, `workspace-pack`)  
> **Directive**: Establish crystal-clear architectural boundaries from real customer failure evidence — zero rigid folder dogma, zero heavy platform blacklists, deterministic native tooling, and project-owned CI gates.

---

## 1. Evidence-Backed Retrospective (Real Customer Failure Modes)

Live customer feedback (`platform_feedback`) and 2026-12-28 founder retrospective surfaced five recurring product-core failure modes across multi-deliverable consulting, bid, audit, and architecture engagements:

| # | Evidence / Ticket | Observed Failure Mode | Root Architectural Gap |
|---|---|---|---|
| **1** | 2026-12-28 customer & founder feedback | **Monolithic Doc Drift & Throwaway Script Rot**: Large Word/Markdown deliverables edited as single giant files accumulate duplicated paragraphs/sections and cross-section numeric/term contradictions; per-project ad-hoc Python/shell merge scripts silently rot across engagements. | No deterministic platform-native assembly pipeline with SHA-256 lineage and source-map traceability; reliance on ad-hoc scripts instead of reusable bridge primitives. |
| **2** | 2026-12-28 founder directive | **Rigid Folder Taxonomy & Heavy Global Blacklist Anti-Patterns**: Real customer engagements vary wildly (RFP bids, technical schemes, financial workpapers, legal clauses, screenplays). Forcing a single folder schema or shipping an opinionated platform-wide banned-word list causes false positives (e.g., blocking legitimate domain words like `画像` in CRM or `依托` in engineering specs) and workflow friction. | Platform baseline lacked an explicit separation between domain-neutral structural checks and project-owned declarative rules (`.docci.json`). |
| **3** | 2026-12-28 founder directive + `fbk_7cbe2d4f0ab3` | **Personal Vault vs. Project Workspace Boundary Leakage**: Reusable client references, templates, standards, and historical clauses are copied repeatedly into mutable project folders, creating stale duplicates and blurring formally issued documents vs. internal drafts. | Missing explicit read-only link contract (`vault-links.json` + `ref://vault/<id>`) with authority status tracking and dangling-reference CI verification. |
| **4** | `fbk_d91a3191baee` (2026-12-28, HIGH) | **Generic Drafting Without Audience & Evaluator Persona (`目标群体洞悉卡`)**: Customers explicitly requested shifting from "immediately generating generic prose" to first anchoring an Audience & Evaluator Persona (who reads/approves, evaluation criteria, tone/density preferences, business red lines) bound to **both** drafting and independent review / CI verification. | Persona knowledge existed separately from the document assembly and automated CI gate; no deterministic pre-publish check verified persona completeness or persona-bound red lines. |
| **5** | `fbk_c1d966339f2f` (2026-12-28, HIGH BUG) | **Stale `updatedAt` on In-Place Publish & Space Writes**: In-place updates via `container_publish_deliverables` updated bytes/SHA-256 while leaving `updatedAt` stale or omitted on publish refs, preventing newly revised deliverables from surfacing at the top of the left file tree. | PR #119 (`540eb68`) fixed core `sandbox_files` monotonic timestamps and UI sort; remaining gaps persisted in `DeliverableFileRef` payloads (missing `updatedAt`/`versionNum`), `working/` project-level freshness when `emitFileUpdatedEvent: false`, and mock-server parity. |

*Related continuity*: Visual distillation (`fbk_15033d9c2656`) and PR #129 (`ea0f7d8`) already established IGA collaboration rhythm, domain-neutral `container_doc_lint` (`DEFAULT_FORBIDDEN_TERMS = []`), and OOXML-lossless `container_xlsx_preserve_sheets`. This RFC completes the 4-layer architecture cleanly on top of PR #119 and PR #129 without duplicating either.

---

## 2. Clean 4-Layer Boundary Architecture

```mermaid
flowchart TD
  L1["Layer 1: Personal Vault Read-Only Reference Layer\n(vault-links.json · ref://vault/&lt;id&gt;)"]
  L2["Layer 2: Flexible Modular Source Layer\n(optional doc-project.json · sources[] · facts · audiencePersona)"]
  L3["Layer 3: Platform Native Build &amp; Transform Tooling\n(container_doc_assemble · container_doc_lint · container_xlsx_preserve_sheets)"]
  L4["Layer 4: Declarative Project Document CI &amp; Pre-Publish Gate\n(.docci.json · container_doc_ci_run · container_publish_deliverables gate)"]

  L1 -->|"read-only URI resolution &amp; authority check"| L3
  L1 -->|"dangling-ref &amp; authority audit"| L4
  L2 -->|"modular units, facts &amp; Audience Persona"| L3
  L2 -->|"persona card &amp; canonical facts"| L4
  L3 -->|"assembled deliverable + SHA-256 manifest"| L4
```

### Boundary Ownership Matrix

| Layer | Canonical Artifacts / Tools | Owner | Explicit Non-Goals |
|---|---|---|---|
| **Layer 1: Personal Vault Read-Only Reference Layer** | `vault-links.json`, `ref://vault/<id>[#anchor]` URIs, Cloud Space `shared_customer` / `shared_studio` / Vault items | Customer (content) + Platform (immutability & read-only enforcement) | **NEVER** mutate Vault sources from inside a project build; **NEVER** silently duplicate raw Vault corpora into mutable project deliverables. |
| **Layer 2: Flexible Modular Source Layer** | Optional `doc-project.json` (`sources[]`, `facts`, `factsFiles`, `audiencePersona`) + arbitrary project Markdown/text files | Project Author / Agent | **NEVER** mandate a rigid folder tree (no forced `00-facts/02-modules/03-assemblies` dogma); **NEVER** force splitting 1–3 page short docs. |
| **Layer 3: Platform Native Build & Transform Tooling** | `container_doc_assemble` (MCP + CLI `doc-assemble`), `container_doc_lint`, `container_xlsx_preserve_sheets` | Platform Core (`packages/agent-bridge`) | **NEVER** rely on throwaway per-project `.py` merge scripts; **NEVER** hardcode vertical-specific templates or word bans in platform code. |
| **Layer 4: Declarative Project Document CI & Pre-Publish Gate** | `.docci.json` (backward-compatible with `.doc-ci.json`), `container_doc_ci_run` (MCP + CLI `doc-ci`), `container_publish_deliverables` pre-publish gate | Project / Customer (rule configuration) + Platform (deterministic execution & audit) | **NEVER** ship a heavy global blacklist; **NEVER** break existing projects that have no `.docci.json`; **NEVER** allow silent CI bypasses without an audited `bypassCiReason`. |

---

## 3. Layer Contracts & Schemas

### Layer 1: Personal Vault Read-Only Reference Layer (`vault-links.json`)

Projects bind immutable Personal Vault assets via a lightweight, auditable link manifest (`vault-links.json` at sandbox root or explicit path):

```json
{
  "version": 1,
  "links": [
    {
      "id": "iso-27001-policy",
      "title": "信息安全管理制度 V3.2",
      "vaultScope": "shared_customer",
      "vaultFileId": "spf_a1b2c3d4e5f6",
      "version": "v3.2",
      "authority": "official_issued",
      "readOnly": true,
      "sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      "localSnapshotPath": "refs/iso-27001-excerpt.md",
      "excerpt": "第4.2条要求全量核心数据加密落盘并按季审计。"
    }
  ]
}
```

- **Citation syntax**: `ref://vault/<id>` or `ref://vault/<id>#<section>` anywhere in modular source prose/tables.
- **Immutability**: `readOnly` defaults to `true`; platform build/CI tools strictly read snapshots and reject symlink or sandbox-escape paths.
- **Authority hygiene**: `authority` distinguishes `official_issued`, `reference_only`, and `internal_draft`. `doc_assemble` and `vault_ref_integrity` warn or block when an `internal_draft` is cited as official basis.

### Layer 2: Flexible Modular Source Layer (`doc-project.json`)

Completely optional — small 1–3 page deliverables need no manifest at all. Medium/large or multi-deliverable projects can declare arbitrary file paths without adopting any prescribed directory layout:

```json
{
  "version": 1,
  "title": "智慧园区网络升级方案",
  "outputPath": "deliverables/智慧园区网络升级方案.md",
  "vaultLinksPath": "vault-links.json",
  "facts": {
    "budget_cap": "480万元",
    "delivery_deadline": "2027-03-31",
    "sla_availability": "99.95%"
  },
  "audiencePersona": {
    "name": "政企评标专家组",
    "targetAudience": "省级国企信息部负责人与外部评标专家",
    "evaluators": ["技术评审组长", "财务合规审核员"],
    "tone": "务实克制、数据支撑、零空泛口号",
    "structurePreferences": ["每章先给核心结论表", "关键指标标注来源"],
    "decisionCriteria": ["合规性零瑕疵", "可量化运维SLA", "预算明细闭环"],
    "redLines": ["不得引用未正式发布草稿", "不得出现未核实竞品贬损"],
    "forbiddenTerms": ["赋能", "抓手", "闭环生态"],
    "requiredFocusKeywords": ["SLA", "预算", "合规"]
  },
  "sources": [
    { "id": "exec", "title": "一、执行摘要", "path": "chapters/exec-summary.md", "owns": ["总体目标", "投资概览"] },
    { "id": "arch", "title": "二、总体架构", "path": "tech/architecture.md", "owns": ["网络拓扑", "安全隔离"], "refsOnly": ["预算明细"] },
    { "id": "budget", "title": "三、预算与交付计划", "path": "commercial/budget.md", "owns": ["预算明细", "里程碑"] }
  ]
}
```

- **Audience & Evaluator Persona (`目标群体洞悉卡`)**: Can be embedded directly in `doc-project.json`, stored in a separate JSON file, or loaded from a Markdown persona card (e.g., `working/00-facts/audience-persona.md` materialized by `container_persona_bind`), binding the same reader contract to both drafting and Layer 4 CI.

### Layer 3: Platform Native Build & Transform Tooling (`container_doc_assemble`)

Deterministic, 0-token TypeScript build engine exposed via MCP (`container_doc_assemble`) and CLI (`doc-assemble`):

1. Loads `doc-project.json` (or explicit `sources[]` for projects without a manifest).
2. Loads shared facts (`facts` + `factsFiles` + `extraFacts`) and `vault-links.json`.
3. Stitches modular sources in declared order (preserving heading boundaries, stripping optional YAML frontmatter, ignoring fenced code blocks during interpolation).
4. Interpolates `{{fact.<key>}}` deterministically and reports any unresolved keys.
5. Resolves `ref://vault/<id>[#anchor]` citations in the chosen `citationStyle`:
   - `inline`: replaces with readable citation badge (e.g., `[参考: 信息安全管理制度 V3.2 (v3.2)]`).
   - `footnote`: emits `[^vault-<id>]` markers + auto-generated `## 参考资料（个人空间只读引用）` appendix.
   - `preserve`: validates URIs without rewriting prose.
6. Writes assembled output atomically inside sandbox and emits a deterministic **Build Manifest** (`outputSha256`, per-source `sha256` + `startLine`/`endLine` source map, Vault citation ledger, unresolved facts, and persona metadata).

Complements PR #129 tools cleanly:
- `container_doc_lint`: quick domain-neutral structural lint on ad-hoc paths.
- `container_xlsx_preserve_sheets`: OOXML-lossless untouched-sheet restoration & parity verification.

### Layer 4: Declarative Project Document CI & Pre-Publish Gate (`.docci.json`)

Project-owned CI configuration at `<sandbox>/.docci.json` (with automatic backward-compatible fallback to PR #129's `<sandbox>/.doc-ci.json`):

```json
{
  "version": 1,
  "prePublishGate": true,
  "projectConfigPath": "doc-project.json",
  "vaultLinksPath": "vault-links.json",
  "targets": ["deliverables/智慧园区网络升级方案.md"],
  "rules": [
    { "type": "no_placeholder_tokens", "severity": "error" },
    { "type": "no_duplicate_blocks", "severity": "error", "options": { "minChars": 40, "similarityThreshold": 0.85 } },
    { "type": "required_sections", "severity": "error", "options": { "sections": ["执行摘要", "总体架构", "预算"] } },
    { "type": "terminology_consistency", "severity": "error", "options": { "terms": [{ "canonical": "智慧园区网络平台", "forbiddenVariants": ["老园区网"] }], "forbiddenTerms": ["赋能"], "allowedTerms": [] } },
    { "type": "numeric_consistency", "severity": "error", "options": { "facts": { "预算上限": "480万元" }, "autoDetectContradictions": true } },
    { "type": "vault_ref_integrity", "severity": "error", "options": { "forbidDraftCitation": true, "verifyLocalSnapshot": true } },
    { "type": "audience_persona_check", "severity": "warn", "options": { "requirePersonaCard": true, "enforceForbiddenTerms": true, "enforceRequiredKeywords": true } },
    { "type": "custom_regex", "severity": "warn", "options": { "id": "no-draft-watermark", "pattern": "内部草稿|机密未审", "mode": "forbid", "message": "交付正文不得保留内部草稿字样" } }
  ]
}
```

#### Composable Rule Catalog (Zero Heavy Global Blacklist)

| Rule | Default Scope | What It Catches |
|---|---|---|
| `no_duplicate_blocks` | Within-file & cross-file | Exact & high-similarity duplicated paragraphs/sections outside code fences (fixes monolithic copy-paste drift). |
| `required_sections` | Headings (`#..######`) | Missing mandatory deliverable sections (`contains`, `exact`, or `regex`, `any` vs `each` file). |
| `terminology_consistency` | Project glossary & opt-in terms | Forbidden glossary variants, mixed alias drift, and project-declared `forbiddenTerms` minus `allowedTerms`. |
| `numeric_consistency` | Canonical facts & labeled metrics | Cross-section/cross-file contradictions on budgets, counts, dates, SLAs, or drift from declared canonical facts. |
| `no_placeholder_tokens` | Outside fenced code blocks | Unresolved `TODO`, `TBD`, `FIXME`, `{{...}}`, `[待补充]`, `【待补充】`, custom tokens. |
| `vault_ref_integrity` | All `ref://vault/<id>` URIs | Dangling Vault IDs missing from `vault-links.json`, missing/tampered local snapshots (SHA-256), or `internal_draft` citations when `forbidDraftCitation: true`. |
| `audience_persona_check` | `doc-project.json` / `personaPath` / `audience-persona.md` | Missing Audience & Evaluator Persona card fields (`targetAudience`, `evaluators`/`decisionCriteria`, `redLines`), persona-declared `forbiddenTerms`, and missing `requiredFocusKeywords`. |
| `custom_regex` | Arbitrary project patterns | Opt-in project-specific `forbid` or `require` regex checks without modifying platform code. |

#### Pre-Publish Gate Contract (`container_publish_deliverables`)

1. **Zero-Config Backward Compatibility**: If the project sandbox has no `.docci.json` (and no `.doc-ci.json` opting into CI rules / `prePublishGate: true`), `container_publish_deliverables` skips the gate with zero overhead and identical output shape.
2. **Error Findings Block Publish**: When `.docci.json` is active and `summary.errors > 0`, publish is blocked **before** uploading or mutating server state, returning `{ published: false, blockedByDocCi: true, status: 'doc_ci_blocked', ciReport }`.
3. **Audited Bypass**: Callers may explicitly supply `bypassCiReason` (1–500 chars, edge-sanitized). Publish proceeds and records `{ status: 'bypassed', bypassCiReason, report }` in the returned `docCiGate` metadata.
4. **Warnings Pass with Report**: When `summary.errors === 0` and `summary.warnings > 0`, publish succeeds and attaches the structured `docCiGate: { status: 'passed_with_warnings', report }`.

---

## 4. `fbk_c1d966339f2f` Fix Summary (Monotonic `updatedAt` End-to-End)

Auditing every write and publish path confirmed PR #119's SQL monotonic `updated_at = GREATEST(clock_timestamp(), COALESCE(updated_at, created_at) + INTERVAL '1 millisecond')` on `sandbox_files` and `project_artifacts`, and sealed the remaining edge gaps:

1. **`DeliverableFileRef` returns refreshed `updatedAt` & `versionNum`**: `container-protocol`, `events-repo.ts` (`publishDeliverables`), and `mock-server.ts` now populate `updatedAt` and `versionNum` on every deliverable reference returned by `container_publish_deliverables`.
2. **`container_space_write` / `container_space_patch` project-level freshness**: Real in-place mutations to `working/` files now also bump `projects.updated_at = NOW()` even when `emitFileUpdatedEvent: false`.
3. **Mock server parity**: `InMemoryContainerServer` now enforces monotonic `updatedAt` on in-place `/sandbox/files` overwrites, initializes `updatedAt` on creation, and sorts `/spaces` `projectFiles` latest-updated-first.
4. **Regression coverage**: Verified end-to-end across `container_publish_deliverables` (`localPath` & `fileId`), `container_space_write`, `GET /files`, `GET /artifacts`, `container_space_list`, and UI tree sorting.
