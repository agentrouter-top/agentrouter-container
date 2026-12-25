# XuZhang V5 Module Contracts & Zero-Collision Ownership Matrix

> **Status**: Authoritative Engineering Contract (V5 — Production-Mature Usability Bar)
> **Base Commit**: `origin/main` @ `1ebf799`
> **Companion Visual Spec**: [`docs/DESIGN.md`](./DESIGN.md)
> **Backward Compatibility Invariant**: 100% additive schemas, additive routes, and `CREATE TABLE IF NOT EXISTS` DDL. Zero destructive schema migrations; zero modification or data risk to existing pilot projects (including `prj_8b829145-6c2` with 1,711+ `inputs/` files and `manual_release` gating).
> **Founder Production Bar (#291)**: Zero hardcoded demo strings, zero stub buttons, zero mock-only flows. Every module must support real persistence, real error/retry paths, real SSE reconnect recovery, and live-device browser E2E acceptance (`1440×900` & `1280×800`).

---

## 1. Architecture & Zero-Collision Rules

1. **Additive Dual-Route Ergonomics**: Existing container APIs live under `/api/container/v1/*` and bridge APIs under `/api/bridge/v1/*`. Every new V5 customer-facing endpoint MUST be mounted at **both** its clean top-level `/api/*` path and its canonical `/api/container/v1/*` path via the exact same handler and auth guard.
2. **Protocol Wire Compatibility (Zero `sharedCore` Edits in Wave 1)**:
   - Do **NOT** edit `packages/container-protocol/src/events.ts` or `packages/container-protocol/src/domain.ts` in parallel Wave 1 worktrees.
   - All `S2-D` process events (`thought`, `read`, `spawn`, `message_subagent`, `wait_subagent`, `canvas_focus`, `feedback`, `cron`) are serialized as 100% `PostAgentEventInputSchema`-valid `team_activity` events (`payload.kind = 'team_activity'`), and real-time canvas focus also pushes a dedicated SSE frame `event: canvas_focus`.
   - Multi-primitive `background_tasks` / `worker_activity` telemetry is delivered cleanly via existing `UpdateStudioStatusRequest.specialists` + `team_activity` (`taskType: 'background_tasks' | 'swarm_snapshot' | 'swarm_post'`) + `postTeamEvent` (`SwarmBoardRelayEvent`), never stripped by Zod parsers.
3. **Self-Bootstrapping Domain DDL (Zero `server/db.ts` / `server/store.ts` Collisions)**:
   - New backend domain repositories (`server/domains/feedback/` and `server/domains/personal-space/`) MUST export an idempotent `ensure<Domain>Schema(pool)` using `CREATE TABLE IF NOT EXISTS`, cached per `Pool` via `WeakMap<Pool, Promise<void>>`.
   - Route modules consume existing `RouteContext` (`ctx.store.pool`, `ctx.store.storage`, `ctx.store.eventsBus`, `ctx.store.getProjectOrThrow`, `ctx.store.postAgentEvent`, `ctx.store.listSharedSpaces`, `ctx.store.uploadSpaceFile`, `ctx.store.importSharedFileToProject`, `ctx.store.uploadFile`, `ctx.store.listProjectFiles`) — ZERO edits to `server/db.ts` or `server/store.ts`!
4. **Strict Security Guardrails**:
   - **Anti-Prompt-Injection**: Every feedback/rating record persists `untrusted_telemetry = TRUE` (`untrustedTelemetry: true`).
   - **PII & Secret Scrubbing**: Server-side sanitizer scrubs keys, tokens, emails, phones, national IDs, and local filesystem paths BEFORE DB write.
   - **Path Traversal Protection**: Every Personal Space, README, and `canvas_focus` path MUST pass `SafeRelativePathSchema` + `isWithinRoot` realpath containment and reject dangerous executable/HTML/SVG extensions.
   - **Manual Release Isolation**: `canvas_focus` SSE events and `GET /api/projects/:id/readme` targeting `working/` MUST be suppressed for non-operator customers when `deliveryReleaseMode === 'manual_release'`.

---

## 2. Module #19 — `container_canvas_focus` Contract (`mcp-canvas-feedback`)

Replaces redundant "locate/download" file cards in the right conversation stream with direct Agent-driven focus of the Left `60%` Preview Canvas plus a single non-expandable `S2-D` trace row.

### 2.1 MCP Tool Schema (`container_canvas_focus`)

Registered via `packages/agent-bridge/src/tools-canvas-feedback.ts` (wired into `tools.ts` + `client.ts` by `@mcp-canvas-feedback`; bumps `BRIDGE_MCP_TOOL_COUNT` from `23` to `25`):

```ts
export const CanvasFocusViewSchema = z.enum(['brief', 'doc', 'swarm', 'personal'])

export const ContainerCanvasFocusInputSchema = z.object({
  projectId: z.string().trim().min(1).max(128),
  view: CanvasFocusViewSchema.optional(), // default inferred: 'brief' if README.md, else 'doc'
  fileId: z.string().trim().min(1).max(128).optional(),
  path: z.string().trim().min(1).max(260).optional(), // safe relative path or basename; rejects '..' / host paths
  section: z.string().trim().min(1).max(256).optional(), // e.g. "§4.2" or heading title
  page: z.number().int().positive().max(100_000).optional(), // 1-indexed page number
  highlight: z.string().trim().min(1).max(500).optional(), // short text excerpt or anchor id
})
```

### 2.2 Bridge HTTP Endpoint & SSE Wire Shape

- **Route**: `POST /api/bridge/v1/projects/:projectId/canvas-focus`
- **Auth**: Bridge Bearer token (`auth.requireBridgeAuth(req)`)
- **Request Body**: `ContainerCanvasFocusInputSchema` (`projectId` optional in body when in URL param; must match if provided).
- **Server Behavior**:
  1. Verify project exists (`404 project_not_found`).
  2. Reject unsafe paths (`..`, `\`, `\0`, `[A-Za-z]:`, leading `/Users/`/`/home/`/`/tmp/`) with `400 invalid_path`.
  3. Resolve `fileId`, `path`, `basename`, `area` from `sandbox_files` (or `space_files` when `view === 'personal'`). Non-fatal if `view` is `brief` / `swarm` / `personal` or if `path` is a clean basename.
  4. Construct `CanvasFocusPayload` (`focusId = "foc_<12hex>"`):
     ```json
     {
       "focusId": "foc_a1b2c3d4e5f6",
       "projectId": "prj_0c924dee-935",
       "view": "doc",
       "fileId": "fil_998877665544",
       "area": "deliverables",
       "path": "05 交付成稿/技术方案总稿_v2.4.docx",
       "basename": "技术方案总稿_v2.4.docx",
       "section": "§4.2",
       "page": 86,
       "highlight": "18 人本地化全时驻场运维团队",
       "issuedAt": "2026-12-26T02:30:00.000Z"
     }
     ```
  5. **SSE Broadcast**: Emit `ctx.store.eventsBus.emit(\`canvas_focus:\${projectId}\`, focusPayload)`.
     In `apps/container-runtime/server/routes/streaming.ts`, `openSseStream` subscribes to `canvas_focus:${projectId}` and writes:
     ```text
     event: canvas_focus
     data: {"focusId":"foc_...","projectId":"prj_...","view":"doc","fileId":"fil_...","area":"deliverables","path":"...","basename":"技术方案总稿_v2.4.docx","section":"§4.2","page":86,"highlight":"...","issuedAt":"..."}

     ```
     *(Suppressed for `isCustomerNonOperator && manualReleaseActive` when `focus.area === 'working'`.)*
  6. **S2-D Trace Event Recorded (`project_events`)** — 100% `PostAgentEventInputSchema`-valid `team_activity`:
     ```json
     {
       "kind": "team_activity",
       "agentRole": "coordinator",
       "agentLabel": "主对话",
       "status": "done",
       "dispatchId": "foc_a1b2c3d4e5f6",
       "taskType": "canvas_focus",
       "targetScope": "canvas_focus|done|已在左侧打开|p86",
       "targetFileId": "fil_998877665544",
       "targetSection": "技术方案总稿_v2.4.docx",
       "summary": "已在左侧打开 《技术方案总稿_v2.4.docx》 §4.2",
       "progress": 100
     }
     ```
     *(Fallback summaries without filename: `brief` → `已在左侧切换至项目简报`, `swarm` → `已在左侧打开专家白板`, `personal` → `已在左侧切换至个人资料空间`.)*
- **Response (`200 OK`)**: `{ "ok": true, "focus": CanvasFocusPayload, "event": ProjectEvent }`

---

## 3. Module #20 — `container_report_feedback` & `1–5` Rating Loop (`mcp-canvas-feedback`)

Unifies **Agent-observed friction**, **User explicit feedback**, and **R1 inline `1–5` experience ratings** into one sanitized, prompt-injection-hardened platform inbox.

### 3.1 Database Schema (`platform_feedback`)

Self-bootstrapped via `ensureFeedbackSchema(pool)` (`CREATE TABLE IF NOT EXISTS`, zero edits to `server/db.ts`):

```sql
CREATE TABLE IF NOT EXISTS platform_feedback (
  id TEXT PRIMARY KEY,
  project_id TEXT,
  subject TEXT,
  actor_role TEXT NOT NULL CHECK (actor_role IN ('customer', 'agent', 'operator', 'system')),
  source TEXT NOT NULL CHECK (source IN ('user_explicit', 'agent_observed', 'rating_inline')),
  category TEXT NOT NULL CHECK (category IN ('ux_friction', 'feature_request', 'bug', 'tool_gap', 'praise')),
  severity TEXT NOT NULL DEFAULT 'medium' CHECK (severity IN ('blocker', 'high', 'medium', 'low')),
  rating SMALLINT CHECK (rating IS NULL OR (rating >= 1 AND rating <= 5)),
  trigger_source TEXT,
  summary TEXT NOT NULL,
  suggested_fix TEXT,
  comment TEXT,
  context_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  untrusted_telemetry BOOLEAN NOT NULL DEFAULT TRUE,
  scrub_applied BOOLEAN NOT NULL DEFAULT FALSE,
  idempotency_key TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_platform_feedback_created ON platform_feedback (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_platform_feedback_project ON platform_feedback (project_id, created_at DESC) WHERE project_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_platform_feedback_idem ON platform_feedback (idempotency_key) WHERE idempotency_key IS NOT NULL;
```

### 3.2 Mandatory Server-Side Sanitization (`feedback-sanitizer.ts`)

Every incoming string (`summary`, `suggestedFix`, `comment`, `context`) MUST pass `sanitizeFeedbackText(...)` before persistence:
- **Secret Scrubbing**: Replace `sk-[A-Za-z0-9._-]{8,}`, `Bearer <token>`, `ar_brg_*`, `art_*`, `nap_*`, `whsec_*`, `ghp_*`/`gho_*`/`github_pat_*`, JWT `eyJ...`, and `(API_KEY|TOKEN|SECRET|PASSWORD)\s*[:=]\s*\S+` with `[REDACTED_SECRET]`.
- **PII Scrubbing**: Replace emails (`[REDACTED_EMAIL]`), 11-digit CN mobile phones (`(?<!\d)1[3-9]\d{9}(?!\d)` → `[REDACTED_PHONE]`), 18-char CN national IDs (`(?<!\d)\d{17}[\dXx](?!\d)` → `[REDACTED_ID]`).
- **Path & Raw Excerpt Guard**: Strip local OS paths (`[A-Za-z]:[/\\]...`, `/Users/...`, `/home/...`, `/tmp/...`, `file:///...`), strip fenced code blocks / multi-line document dumps, collapse whitespace, enforce hard limits:
  - `summary`: max `500` chars
  - `suggestedFix`: max `500` chars
  - `comment`: max `1000` chars
  - `context`: max `1000` chars serialized
- **Anti-Prompt-Injection Flag**: Always store `untrusted_telemetry = TRUE` and return `untrustedTelemetry: true`.

### 3.3 MCP Tool Schema (`container_report_feedback`)

```ts
export const ContainerReportFeedbackInputSchema = z.object({
  projectId: z.string().trim().min(1).max(128).optional(),
  source: z.enum(['user_explicit', 'agent_observed']),
  category: z.enum(['ux_friction', 'feature_request', 'bug', 'tool_gap', 'praise']),
  severity: z.enum(['blocker', 'high', 'medium', 'low']).default('medium'),
  summary: z.string().trim().min(1).max(2000), // sanitized & truncated <= 500
  suggestedFix: z.string().trim().max(2000).optional(), // sanitized & truncated <= 500
  context: z.union([z.string().max(4000), z.record(z.string(), z.unknown())]).optional(),
  silent: z.boolean().default(false),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
})
```

### 3.4 HTTP Endpoints (Feedback & `1–5` Experience Rating)

| Method & Paths (Top-Level + Canonical) | Auth | Request / Query | Response |
| --- | --- | --- | --- |
| `POST /api/bridge/v1/feedback` <br> `POST /api/bridge/v1/projects/:projectId/feedback` | Bridge Bearer | `ContainerReportFeedbackInputSchema` | `201` (`200` if dedup) `{ ok: true, feedback, event: ProjectEvent \| null, deduplicated }` <br> Unless `silent === true` or no `projectId`, appends 1 `S2-D` trace event (`kind: 'team_activity'`, `taskType: 'feedback'`, `dispatchId: feedback.id`, `targetScope: 'feedback|done|已提交改进反馈|'`, `summary: '已提交改进反馈 (不含项目原文)'`). |
| `POST /api/feedback/rating` <br> `POST /api/container/v1/feedback/rating` | Customer Session | `{ projectId?: string, rating: 1\|2\|3\|4\|5, comment?: string, trigger?: 'milestone_idle'\|'delivery_closeout'\|'manual', idempotencyKey?: string }` | `201` (`200` if dedup) `{ ok: true, feedback, deduplicated }`. Validates integer `1..5` (`400` otherwise). **Zero `project_events` written** (zero `S2-D` pollution). |
| `POST /api/feedback` <br> `POST /api/container/v1/feedback` | Customer Session | `{ projectId?: string, category, severity?, summary, suggestedFix?, context?, rating?: 1..5, idempotencyKey?: string }` | `201` (`200` if dedup) `{ ok: true, feedback, deduplicated }` (`source: 'user_explicit'`). |
| `GET /api/feedback` <br> `GET /api/container/v1/feedback` <br> `GET /api/container/v1/operator/feedback` | **Operator / Admin / Bridge ONLY** (`401`/`403` for customers & guests) | Query: `limit` (`1..200`, default `50`), `offset` (`>=0`), `category`, `source`, `severity`, `projectId`, `minRating`, `maxRating` | `200` `{ summary: { totalCount, ratingCount, averageRating, byScore: {'1'..'5'}, byCategory, bySource, bySeverity }, items: FeedbackRecord[], pagination: { limit, offset, hasMore } }` |

`FeedbackRecord` JSON shape:
```json
{
  "id": "fbk_a1b2c3d4e5f6",
  "projectId": "prj_0c924dee-935",
  "subject": "loc_founder_trial",
  "actorRole": "customer",
  "source": "rating_inline",
  "category": "praise",
  "severity": "low",
  "rating": 5,
  "trigger": "milestone_idle",
  "summary": "体验评分 5/5",
  "suggestedFix": null,
  "comment": "A4 固定版式和边注定位很顺手",
  "context": {},
  "untrustedTelemetry": true,
  "scrubApplied": false,
  "createdAt": "2026-12-26T02:35:00.000Z"
}
```

---

## 4. Dual-Space Personal Material Space, Repo `README.md` & Versions (`workspace-dual-space`)

### 4.1 Personal Material Space (`个人资料空间`)

- **Backing Storage (Confirmed per #293)**: Backed directly by the existing `space_files` table (`scope = 'shared_customer'`, `owner_subject = <subject>`) and `SandboxStorage.writeSpaceFile(...)` (stored cleanly under `spaces/customer/<subject>/...`, completely outside `projects/prj_*`).
  - Stays 100% unified with bridge `GET /api/bridge/v1/projects/:id/spaces` (`sharedCustomer`), `container_space_list`, `container_space_read`, and `POST /api/container/v1/projects/:id/files/import-shared`.
  - Preserves 100% of existing projects and `prj_8b829145-6c2`'s 1,711+ `inputs/` files untouched.
- **Canonical `previewKind` Classifier (`preview-classifier.ts`)**:
  - `"a4_doc"`: `.docx`, `.doc`, `.rtf`, `.odt`
  - `"pdf"`: `.pdf`
  - `"image"`: `.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.bmp`, `.tif`, `.tiff`, `.heic`
  - `"spreadsheet"`: `.xlsx`, `.xls`, `.csv`, `.tsv`, `.ods`
  - `"markdown"`: `.md`, `.markdown`
  - `"code"`: `.txt`, `.json`, `.jsonl`, `.yaml`, `.yml`, `.xml`, `.sql`, `.ts`, `.js`, `.py`, `.go`, `.rs`, `.css`, `.log`
  - `"binary"`: all other permitted types (e.g. `.zip`, `.pptx`, audio)

#### Personal Space REST Endpoints (Customer Auth; BOTH `/api/personal-space/*` & `/api/container/v1/personal-space/*`)

1. **`GET /api/personal-space/files`**
   ```json
   {
     "ownerSubject": "loc_...",
     "totalFiles": 18,
     "totalBytes": 48219044,
     "groups": [
       {
         "folder": "南网标书补充件_18份",
         "fileCount": 12,
         "totalBytes": 31200000,
         "latestAt": "2026-12-26T02:10:00.000Z",
         "files": [ "...PersonalSpaceFileItem..." ]
       }
     ],
     "looseFiles": [ "...PersonalSpaceFileItem (root files)..." ],
     "files": [ "...flat PersonalSpaceFileItem[]..." ]
   }
   ```
   `PersonalSpaceFileItem`: `{ id, path, folder, filename, mimeType, previewKind, bytes, sha256, uploadedBy, description, tags, createdAt, updatedAt, contentUrl }`.
2. **`POST /api/personal-space/upload`**
   - Supports **single file**, **multi-file** (`multipart/form-data` with repeated `file` / `files` parts + parallel `relativePaths` / `paths` / `path` fields preserving nested folders), AND raw binary upload with `X-Space-Path` / `X-Sandbox-Path` + `X-Space-Filename` headers.
   - Strict path-traversal & extension/MIME validation (`SafeRelativePathSchema`, blocks `..`, `\0`, drive prefixes, `DANGEROUS_SPACE_EXTENSIONS`, `DANGEROUS_SPACE_MIMES`).
   - Response (`201 Created`): `{ "file": uploaded[0], "uploaded": PersonalSpaceFileItem[], "totalFiles": number, "errors": Array<{ path: string, code: string, message: string }> }`.
3. **`DELETE /api/personal-space/files/:fileId`**
   - Enforces `scope = 'shared_customer' AND owner_subject = customer.subject` (`404` if absent or another user's file).
   - Response (`200 OK`): `{ "deleted": true, "id": "spf_..." }`.
4. **`GET /api/personal-space/files/:fileId/content`** (and `HEAD`)
   - Enforces owner isolation, `isWithinRoot` path safety, `X-Content-Type-Options: nosniff`, `Content-Disposition: inline` (unless `?download=1`), HTTP `Range` (`206 Partial Content`).
5. **Personal Space → Engineering Repo Link Helper**:
   - Export `linkPersonalSpaceFileToProject(...)` reusing `store.importSharedFileToProject(...)` + mount alias `POST /api/projects/:id/files/import-shared` alongside `/api/container/v1/projects/:id/files/import-shared`.

### 4.2 Engineering Repo `README.md` Briefing (`项目简报`)

Mounted at BOTH `/api/projects/:id/readme` AND `/api/container/v1/projects/:id/readme`:

1. **`GET /api/projects/:id/readme`** (Customer Auth):
   - Looks up root `README.md` (case-insensitive; priority `deliverables` > `working` > `inputs`; hides `working/` for non-operator customers in `manual_release`).
   - If present (`source: "file"`): returns actual stored Markdown + `fileId`, `version`, `updatedAt`, `stats`.
   - If absent (`source: "generated"`): synthesizes a **universal, domain-agnostic** Markdown briefing from real project metadata (`title`, folder/file counts, deliverable links, recent versions). **ZERO hardcoded bidding-only metrics!**
   - Response (`200 OK`):
     ```json
     {
       "projectId": "prj_...",
       "title": "2026 广东人工智能算力中心可行性研究报告",
       "markdown": "# 2026 广东人工智能算力中心可行性研究报告\n...",
       "source": "file",
       "fileId": "fil_...",
       "version": "v0.3",
       "updatedAt": "2026-12-26T02:20:00.000Z",
       "stats": { "fileCount": 14, "totalBytes": 4210880, "versionCount": 3 }
     }
     ```
2. **`PUT /api/projects/:id/readme`** (Customer Auth or Bridge Auth):
   - Request: `{ markdown: string (1..500_000), version?: string, summary?: string, createSnapshot?: boolean (default true) }`
   - Writes `README.md` into project storage and records an immutable version snapshot in `project_repo_versions`.
   - Response (`200 OK`): `{ projectId, fileId, version, updatedAt, snapshot }`.

### 4.3 Zero-File Direct Creation, Enriched Repo List & Version History (With Diff + Non-Destructive Restore)

1. **`POST /api/projects`** (alias of `POST /api/container/v1/projects`):
   - Supports zero-file direct project creation (`{ title, description?, initialPrompt?, zeroFile?: true, workflowMode?, intakeData? }`) with 0 files in Personal Space.
   - Initializes a universal starter `README.md` (`资料来源：零参考件起草` when 0 files) and records initial `v0.1` version snapshot in `project_repo_versions`.
2. **`GET /api/projects`** (alias of `GET /api/container/v1/projects`):
   - Backward-compatible enrichment on each item in `{ projects, projectQuota }`:
     - `fileCount: number`, `hasReadme: boolean`, `latestVersion: string`, `primaryDocFileId: string | null`, `primaryDocFilename: string | null`.
3. **`GET /api/projects/:id/files`** (alias of `GET /api/container/v1/projects/:id/files`):
   - Appends additive `previewKind` (`a4_doc | pdf | image | spreadsheet | markdown | code | binary`) to every file item.
4. **Version History, Textual Diff & Safe 1-Click Restore** (BOTH `/api/projects/:id/versions*` & `/api/container/v1/projects/:id/versions*`):
   - Self-bootstrapping DDL (`ensureWorkspaceVersionsSchema(pool)`):
     ```sql
     CREATE TABLE IF NOT EXISTS project_repo_versions (
       id TEXT PRIMARY KEY,
       project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
       version TEXT NOT NULL,
       summary TEXT NOT NULL,
       file_id TEXT,
       path TEXT NOT NULL,
       sha256 TEXT NOT NULL,
       content_snapshot TEXT,
       created_by TEXT NOT NULL CHECK (created_by IN ('customer', 'agent', 'system')),
       created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
     );
     CREATE INDEX IF NOT EXISTS idx_project_repo_versions_project ON project_repo_versions (project_id, created_at DESC);
     ```
   - **`GET /api/projects/:id/versions`**: Returns `{ projectId, currentVersion, versions: RepoVersionItem[] }` (falls back gracefully to synthesizing read-only version rows from existing `sandbox_files` on legacy projects with 0 rows in `project_repo_versions`).
   - **`GET /api/projects/:id/versions/:versionId/diff`** (optional `?compareTo=<otherVersionId|current>`): Returns line-level diff `{ projectId, path, fromVersion, toVersion, stats: { added, removed }, lines: Array<{ type: 'context' | 'add' | 'del', text: string, oldLine?: number, newLine?: number }> }`.
   - **`POST /api/projects/:id/versions/:versionId/restore`**: Non-destructively restores the snapshot's content to a **new forward version** (e.g. `v0.4`, summary `从 v0.2 恢复`) so immutable history is never overwritten. Returns `201` `{ ok: true, restoredFromVersion, newVersion, fileId, snapshot }`.

---

## 5. Bridge Live Telemetry Contract (`bridge-live-telemetry`)

Owned exclusively inside `packages/agent-bridge/src/watch/**`, `packages/agent-bridge/src/watch.ts`, and `packages/agent-bridge/test/**` (zero edits to `tools.ts`, `client.ts`, or `packages/container-protocol/**`).

### 5.1 Live Periodic `cli_thought` Snippet Streaming

- **Cadence**: Default **`2500ms`** (`minThrottleMs: 1500`) during long thinking phases; emits only when sanitized excerpt delta changes or elapsed cadence elapses (never floods SSE).
- **Stable In-Place Identity**: Deterministic `eventId` (= `thoughtId`, e.g. `th_<turnKey>_<blockIdx>`) persists from `status: "running"` deltas through terminal `status: "done"` + final `durationMs`.
- **Type Shape** (`packages/agent-bridge/src/watch/types.ts`):
  ```ts
  export type ProcessEventStatus = 'running' | 'done' | 'waiting' | 'failed'

  export interface CliThoughtEvent {
    kind: 'cli_thought'
    eventId: string          // deterministic ID (= thoughtId) for in-place S2-D replacement
    projectId?: string
    turnKey: string
    thoughtId: string
    summary: string          // sanitized single-line excerpt <= 160 chars
    fullText?: string
    durationMs: number
    status: 'running' | 'thinking' | 'done' | 'waiting' | 'failed'
    startedAt: string
    updatedAt: string
  }
  ```
- **Wire Mapping (`PostAgentEventInput`, zero `events.ts` edits)**:
  - `payload.kind = 'team_activity'`, `taskType = 'cli_thought'`, `dispatchId = eventId`, `waveId = turnKey`, `targetScope = \`ms:\${durationMs}\``, `targetSection = summary`, `summary = fullText || summary`, `status = status === 'done' ? 'done' : status === 'failed' ? 'error' : status === 'waiting' ? 'reviewing' : 'working'`.

### 5.2 Unified 7×4 In-Place Lifecycle Telemetry (`ProcessLifecycleEvent`)

Every process beat emitted by `packages/agent-bridge/src/watch/` normalizes into:

```ts
export type ProcessEventKind =
  | 'thought'
  | 'read'
  | 'spawn'
  | 'message_subagent' // send_message / post_message / "Messaged 1 subagent"
  | 'wait_subagent'    // swarm_wait / subagent wait barrier
  | 'canvas_focus'     // container_canvas_focus
  | 'feedback'         // container_report_feedback
  | 'cron'             // schedule / cron tick

export interface ProcessLifecycleEvent {
  kind: 'process_event'
  eventId: string             // deterministic stable ID for strict in-place S2-D updates
  projectId?: string
  turnKey: string
  processKind: ProcessEventKind
  status: ProcessEventStatus  // 'running' | 'done' | 'waiting' | 'failed'
  verb: string                // e.g. "正在联络专才" -> "已联络 1 位专才"
  target?: string             // safe basename / role / section
  summary: string             // crisp single-line context <= 180 chars (scrubbed)
  durationMs?: number
  startedAt: string
  updatedAt: string
}
```

- **Protocol Wire Mapping (`PostAgentEventInput`)**:
  - Emitted via `postTeamEvent` (`SwarmBoardRelayEvent`) AND mapped onto `PostAgentEventInput` (`payload.kind = 'team_activity'`):
    - `taskType`: `'cli_thought'` for `thought`, `'canvas_focus'` for `canvas_focus`, `'feedback'` for `feedback`, `'process_event'` (or backward-compatible `'cli_action'`) for `read` / `spawn` / `message_subagent` / `wait_subagent` / `cron`.
    - `dispatchId`: `eventId` (frontend keys the `S2-D` DOM row strictly by `eventId`!).
    - `targetScope`: `\`\${processKind}|\${status}|\${verb}|\${durationMs ?? ''}\``.
    - `targetSection`: `target ?? ''`.
    - `summary`: crisp single-line sanitized summary.
    - `status`: `'working'` (`running`), `'done'` (`done`), `'reviewing'` (`waiting`), `'error'` (`failed`).

### 5.3 Multi-Primitive Live Short-Action Telemetry (`background_tasks` / `worker_activity`)

Drives Right `40%` `A3-L1` AND Left `60%` Hybrid Swarm Board with **100% honest runtime primitives** (NEVER hardcoded fake personas like `"专属顾问"`):

```ts
export type BackgroundTaskPrimitive = 'swarm' | 'teamwork' | 'agent' | 'cron'
export type BackgroundTaskState = 'running' | 'waiting' | 'done'

export interface SwarmBoardLivePayload {
  swarmId: string
  title: string
  postCount: number
  overview: {
    percent: number
    doneMilestones: number
    totalMilestones: number
    streams: Array<{ name: string; done: number; total: number }>
  }
  roster: Array<{
    name: string
    model: string
    status: 'working' | 'waiting' | 'done' | 'stopped' | 'error'
    lastPostAgo: string
  }>
  completedFolded: string[]
  posts: Array<{
    seq: number
    time: string        // "HH:MM"
    fullTime: string
    who: string
    ago: string
    tag: '' | 'done' | 'pass' | 'stall' | 'handoff' | 'challenge' | 'fix'
    preview: string
    detail: string
    docJump?: { fileId?: string; path?: string; section?: string; page?: number }
  }>
}

export interface BackgroundTaskTelemetry {
  taskId: string
  primitive: BackgroundTaskPrimitive
  name: string               // exact real role/topic name
  model: string | null       // honest model display name (or "HH:MM:SS" schedule clock for cron)
  actionVerb: string         // 4-7 char verb: "思考推演中…" | "查阅文件中…" | "发送消息中…" | "等待回执中…" | "撰写修订中…" | "运行中" | "已完成" | "已收口"
  state: BackgroundTaskState
  startedAt: string
  updatedAt: string
  clickable: boolean         // true ONLY when primitive === 'swarm'
  swarm?: SwarmBoardLivePayload
}

export interface WorkerActivityEvent {
  kind: 'background_tasks'
  projectId: string
  turnKey: string
  tasks: BackgroundTaskTelemetry[]
  updatedAt: string
}
```

- **Dual Wire Delivery (Zero `domain.ts`/`events.ts` Schema Breakage)**:
  1. **`postTeamEvent`**: Emits full typed `WorkerActivityEvent` (`kind: 'background_tasks'`), plus `swarm_board_snapshot` & `swarm_board_post` carrying full `overview`, `roster`, `completedFolded`, and live `posts`.
  2. **`updateStudioStatus` (`StudioSpecialistRuntimeStatus[]`)**: Encodes every live background task into `StudioStatusSummary.specialists` without losing fields to Zod stripping:
     - `role`: `taskId` (max 64)
     - `label`: exact honest `name` (max 120)
     - `state`: `'working'` (`running`), `'queued'` (`waiting`), `'done'` (`done`)
     - `taskType`: `\`\${primitive}|\${model ?? ''}\`` (e.g. `"swarm|283"`, `"teamwork|"`, `"agent|Astra 6.3"`, `"cron|21:17:40"`)
     - `dispatchId`: `startedAt` ISO string (so frontend renders smooth tabular elapsed clocks!)
     - `summary`: exact 4–7 char `actionVerb`
     - `updatedAt`: ISO timestamp
  3. **`postEvent` (`team_activity`)**: Emits compact sanitized `taskType: 'background_tasks'` and `taskType: 'swarm_snapshot'` / `'swarm_post'` frames within `cliStreamProfile` byte budgets so SSE (`event: project_event`) hydrates both `A3-L1` and the Left `60%` Hybrid Swarm Board cleanly on page reload or reconnect!

---

## 6. Modular File Ownership Matrix (Zero File Collisions)

No two parallel workers edit the same file (except the tiny 2-line non-overlapping route registration in `server/http.ts` noted below). New `.ts` / `.js` / `.css` modules stay focused (`<= 800` lines).

### 6.1 Wave 1 — Specs, Supplemental Design & Backend (Active Parallel Worktrees)

| Worker / Branch | Exclusive Owned Paths | Strictly Forbidden Paths |
| --- | --- | --- |
| **`spec-architect`** <br> `feat/v5-design-and-contracts` | `docs/DESIGN.md`, `docs/V5_MODULE_CONTRACTS.md` (+ external artifacts mirror & blueprint #20) | All `apps/**`, `packages/**`, `scripts/**` |
| **`supplemental-designer`** <br> *(artifacts only)* | `D:\AgentTeam\.artifacts\workroom-design-lab-20261225\art-supplemental-*.html` + PNGs | Entire `agentrouter-container` git repo |
| **`mcp-canvas-feedback`** <br> `feat/v5-mcp-canvas-feedback` | `apps/container-runtime/server/domains/feedback/**` <br> `apps/container-runtime/server/routes/feedback.ts` <br> `apps/container-runtime/server/routes/streaming.ts` (`canvas_focus` SSE) <br> `apps/container-runtime/server/routes/bridge.ts` (`/canvas-focus`, `/feedback`) <br> `packages/agent-bridge/src/tools-canvas-feedback.ts` <br> `packages/agent-bridge/src/tools.ts` (4-line spread + `BRIDGE_MCP_TOOL_COUNT=25`) <br> `packages/agent-bridge/src/client.ts` (`canvasFocus`, `reportFeedback`) <br> `apps/container-runtime/test/mcp-canvas-feedback.test.ts` <br> `packages/agent-bridge/test/mcp-canvas-feedback.test.ts` | `packages/agent-bridge/src/watch/**` <br> `packages/agent-bridge/src/watch.ts` <br> `packages/container-protocol/**` <br> `apps/container-runtime/web/**` <br> `server/db.ts`, `server/store.ts` <br> `server/domains/personal-space/**` <br> `server/routes/personal-space.ts`, `routes/projects.ts`, `routes/spaces.ts` |
| **`workspace-dual-space`** <br> `feat/v5-dual-space-readme` | `apps/container-runtime/server/domains/personal-space/**` <br> `apps/container-runtime/server/routes/personal-space.ts` <br> `apps/container-runtime/server/routes/projects.ts` (`/readme`, `/versions*`, zero-file start, enriched list/files) <br> `apps/container-runtime/test/dual-space-readme.test.ts` | `packages/agent-bridge/**` <br> `packages/container-protocol/**` <br> `apps/container-runtime/web/**` <br> `server/db.ts`, `server/store.ts` <br> `server/domains/feedback/**` <br> `server/routes/feedback.ts`, `routes/streaming.ts`, `routes/bridge.ts` |
| **`bridge-live-telemetry`** <br> `feat/v5-bridge-live-telemetry` | `packages/agent-bridge/src/watch/**` <br> `packages/agent-bridge/src/watch.ts` <br> `packages/agent-bridge/test/**` *(excluding `mcp-canvas-feedback.test.ts`)* | `packages/agent-bridge/src/tools.ts`, `client.ts`, `tools-canvas-feedback.ts` <br> `packages/container-protocol/**` <br> `apps/container-runtime/**` |
| **`verify-backend`** | *(Read-only independent auditor & Vitest runner)* | All files (read-only) |

> **Coordinated 2-Line Mount in `apps/container-runtime/server/http.ts`**:
> - `mcp-canvas-feedback` mounts `tryRouteFeedback` in `handleRequest` directly after `/api/auth/redeem-invite` (handles `/api/feedback*` & `/api/container/v1/feedback*`).
> - `workspace-dual-space` mounts `tryRoutePersonalSpaceAndAliases` in `handleRequest` directly before the `if (pathname.startsWith('/api/'))` 404 fallback (handles `/api/personal-space*`, `/api/container/v1/personal-space*`, and top-level `/api/projects*` aliases).
> - Neither branch touches `server/db.ts`, `server/store.ts`, or `packages/container-protocol/**`. Merge sequence: `mcp-canvas-feedback` → trivial 2-line rebase of `http.ts` in `workspace-dual-space` → `bridge-live-telemetry`.

### 6.2 Wave 2 — 4 Parallel Frontend UI Modules (Strictly Disjoint)

Before Wave 2 fan-out, coordinator lands the thin shared client contract foundation (`web/modules/api.js` V5 endpoints, `web/modules/state.js` V5 state keys, `web/styles/tokens.css` V5 tokens, `web/views/project-session.js` `canvas_focus` SSE listener). All 4 frontend UI modules then execute 100% in parallel with zero file overlap:

| Frontend Module | Scope & Visual Reference | Exclusive Owned Paths | Append-Only CSS Import |
| --- | --- | --- | --- |
| **FE-1 `ui-shell-journey-rail`** | Landing Page + AgentRouter `IdentityDialog`, 50px Topbar, Dual-Space `工程仓库 \| 个人空间` Left Rail & Subbar switcher, Empty Workspace (file-cluster SVG + zero-file start), Personal Space Drop Veil & Triage, Delivery Close-Out Sheet (triggering `R1`), Minimal Account Popover | `web/features/v5-shell/**` <br> `web/styles/features/v5-shell/**` <br> `web/modules/storefront.js` <br> `web/views/welcome-view.js` <br> `web/views/drop-intake-view.js` <br> `web/views/shell-ui.js` <br> `apps/container-runtime/test/v5-shell-rail.test.ts` | Appends 1 line to `web/styles.css` |
| **FE-2 `ui-canvas-readme-a4`** | Universal `README.md` Project Briefing, Rigid `794×1123` A4 Stacked Sheets + sticky zoom bar (`−/%/+/适配宽度/100%`) + Margin Notes, Non-Word Previews (PDF, Image/Scan, Excel/CSV, Markdown/Code), Version History + Diff + 1-Click Restore, `canvas_focus` SSE consumer | `web/features/v5-canvas/**` <br> `web/styles/features/v5-canvas/**` <br> `web/modules/viewers/doc-canvas/**` <br> `web/modules/viewers/image-preview.js` <br> `web/modules/viewers/text-data-preview.js` <br> `web/modules/workspace-canvas.js` <br> `apps/container-runtime/test/v5-canvas-a4.test.ts` | Appends 1 line to `web/styles.css` |
| **FE-3 `ui-swarm-hybrid-board`** | Left `60%` Hybrid Swarm Board: Magazine Top (`80%` + 3 hairline progress bars + live-follow) × Paper-CLI Lower Body (`Roster` filter + 10-row `#seq` `Posts` + `Message` reader + CLI footer & keyboard `p/f/z/enter/↑/↓`) + Doc Jump bridge | `web/features/v5-swarm/**` <br> `web/styles/features/v5-swarm/**` <br> `web/kit/team-board-kit.js` <br> `apps/container-runtime/test/v5-swarm-board.test.ts` | Appends 1 line to `web/styles.css` |
| **FE-4 `ui-s2d-stream-dock`** | Right `40%` Pure `#FFFFFF` Column: `S2-D` Open Stream (zero boxes), 7×4 In-Place Lifecycle Rail, Live Heartbeat + `T1` GPU Vertical-Roll Rotating Tip, `Q3` Dashed Queue (real enqueue / `➤ 立即` steer / `✎` edit / `×` cancel, 0 `排队 1/2`), `R1` Inline `1–5` Rating (real `POST /api/feedback/rating`, auto-dismiss on work text), `C3` Soft-Mist Pill Composer (0 leading `+`), `A3-L1` 4-Row Console (`Swarm(...)`-only clickability, static dynamic `↓ N more`) | `web/features/v5-stream/**` <br> `web/styles/features/v5-stream/**` <br> `web/kit/elements/cli-activity-stream.js` <br> `web/views/timeline-renderer.js` <br> `web/views/composer-ui.js` <br> `web/views/composer-controller.js` <br> `apps/container-runtime/test/v5-stream-dock.test.ts` | Appends 1 line to `web/styles.css` |

---

## 7. Frontend Client API & SSE Surface (Wave 2 Shared Contract)

Additive methods exposed by `apps/container-runtime/web/modules/api.js`:

```js
// Personal Material Space
export function listPersonalSpaceFiles()                              // GET    /api/personal-space/files
export function uploadPersonalSpaceFiles(files, opts)                 // POST   /api/personal-space/upload
export function deletePersonalSpaceFile(fileId)                       // DELETE /api/personal-space/files/:fileId
export function buildPersonalSpaceContentUrl(fileId, { download }={}) // GET    /api/personal-space/files/:fileId/content

// Engineering Repo README & Versions
export function getProjectReadme(projectId)                           // GET    /api/projects/:id/readme
export function updateProjectReadme(projectId, body)                  // PUT    /api/projects/:id/readme
export function getProjectVersions(projectId)                         // GET    /api/projects/:id/versions
export function getProjectVersionDiff(projectId, versionId, compareTo)// GET    /api/projects/:id/versions/:versionId/diff
export function restoreProjectVersion(projectId, versionId)           // POST   /api/projects/:id/versions/:versionId/restore

// Feedback & Inline 1-5 Experience Rating
export function submitExperienceRating({ projectId, rating, comment, trigger, idempotencyKey }) // POST /api/feedback/rating
export function submitUserFeedback(body)                              // POST   /api/feedback
export function listFeedbackInbox(query)                              // GET    /api/feedback (operator)
```

Additive SSE event listener wired in `web/views/project-session.js`:
- `event: canvas_focus` → dispatches `CustomEvent('xuzhang:canvas-focus', { detail: focusPayload })` consumed by **FE-2** (`ui-canvas-readme-a4`) and **FE-3** (`ui-swarm-hybrid-board`) to seamlessly switch space/tab/file/section/page/highlight without resetting the right conversation stream.

### 7.1 Additive Phase-B Contracts (Entitlements Config, `#3` Preferences Doc, `#4` Read-Only Share Links)

1. **Modular Plans & Entitlements (`EntitlementConfig`, Addendum C)**:
   - Frontend plan & quota views (`套餐与额度`, Swarm Calm Gate, Quota Low/Exhausted Guard) MUST consume a modular, app-configurable `EntitlementConfig` object (never hardcoded vertical copy):
     ```ts
     export interface EntitlementTierDef {
       id: string;
       name: string;
       badge: string;
       desc: string;
       monthlyPrice: number;
       annualPrice: number;
       swarmEnabled?: boolean;
       highlight?: boolean;
       entitlements: Array<{ text: string; ok: boolean; accent?: boolean }>;
     }

     export interface EntitlementConfig {
       appName: string;
       billingHost: 'AgentRouter';
       currentTierId: string;
       billingCycle: 'monthly' | 'annual';
       autoBalanceFallback: boolean;
       usage: { used: number; limit: number; renewDate: string; sharedBalanceCny: string };
       tiers: EntitlementTierDef[];
     }
     ```
   - CustomEvents: `xuzhang:open-plans` (focuses `套餐与额度` sheet in Left `60%` and collapses Left Rail), `xuzhang:quota-status` (`{ state: 'ok' | 'low' | 'exhausted', used, limit, remainingPct, sharedBalanceCny, autoBalanceFallback }`).

2. **`#3` Personal Preferences Doc (`偏好与规范.md`)**:
   - Backed cleanly on the owner's `space_files` (`scope = 'shared_customer'`, `owner_subject = <subject>`, filename `偏好与规范.md`, UTF-8 size cap `<= 100 KB`).
   - Dual-mounted at `/api/personal-space/preferences` and `/api/container/v1/personal-space/preferences` (Customer Auth):
     - `GET` → `200 { exists: boolean, filename: '偏好与规范.md', content: string, updatedAt: string | null, bytes: number }`
     - `PUT` (`{ content: string }`) → `200 { exists: true, filename: '偏好与规范.md', content: string, updatedAt: string, bytes: number }` (`413` if `> 100 KB`).
   - `POST /api/projects` returns `hasPreferences: boolean` and appends a subtle reference note (`已关联个人偏好与规范.md`) into starter `README.md` when present.

3. **`#4` Read-Only Deliverable Share Links (`/share/:token`)**:
   - Self-bootstrapping DDL `ensureShareLinksSchema(pool)` (`CREATE TABLE IF NOT EXISTS project_share_links`, cached in `WeakMap`): stores ONLY `token_hash` (SHA-256 of 256-bit URL-safe token; raw token NEVER persisted) and `passcode_hash` (per-link random salt + `crypto.scryptSync`), plus `id`, `project_id`, `owner_subject`, `file_id`, `scope` (`'doc' | 'readme'`), `title`, `include_margin_notes`, `expires_at`, `revoked_at`, `view_count`, `created_at`.
   - Owner endpoints (Customer Auth, dual-mounted at `/api/projects/:id/shares*` and `/api/container/v1/projects/:id/shares*`):
     - `POST` (`{ scope, fileId?, title?, includeMarginNotes?, expiresInHours, passcode? }`) → `201 { share: ShareLinkMeta, shareUrl: '/share/<rawToken>' }` (raw token returned ONCE).
     - `GET` → `200 { shares: ShareLinkMeta[] }` (metadata only, zero raw tokens/hashes).
     - `DELETE /:shareId` → `200 { revoked: true, shareId }` (instant revocation).
   - Public read-only endpoints (NO customer session required; strictly read-only; ZERO leak of chat/events/`working/` files/other repos; `working/` suppressed under `manual_release`):
     - `GET /api/shares/:token` → `200 { title, scope, requiresPasscode, unlocked, expiresAt, includeMarginNotes, document?, readme?, marginNotes?, downloadUrl? }` (`404` unknown/revoked, `410` expired).
     - `POST /api/shares/:token/unlock` (`{ passcode }`) → constant-time `timingSafeEqual` check (`403` wrong passcode, per-IP/token rate limit), issues short-lived signed `shareAccessToken` / `HttpOnly; SameSite=Lax` cookie.
     - `GET /api/shares/:token/content` → streams shared deliverable (`X-Content-Type-Options: nosniff`, `Content-Disposition: inline` or `attachment` on `?download=1`).

---

## 8. Verification & Security Acceptance Checklist

Before any Wave 1 or Wave 2 PR merges to `main`:
1. `node scripts/check-module-ownership.mjs --repo agentrouter-container --base origin/main --validate-registry` passes with `0` overlaps.
2. `npm run typecheck` passes across all 3 workspaces (`container-protocol`, `agent-bridge`, `container-runtime`) with `0` errors.
3. Full Vitest suites pass green across `packages/agent-bridge` and `apps/container-runtime`:
   - `container_canvas_focus` MCP tool + Bridge HTTP + SSE `canvas_focus` frame + `S2-D` trace row + path-traversal rejection + `manual_release` working-area suppression.
   - `container_report_feedback` MCP tool + `POST /api/feedback/rating` (`1..5` int validation, zero `S2-D` pollution) + `POST/GET /api/feedback` (operator gate `401`/`403`, stats aggregation) + secret/PII scrubbing + `untrustedTelemetry: true`.
   - Personal Space single/multi/nested upload, owner isolation, safe inline preview, universal `README.md` read/fallback/write, zero-file project creation, version history/diff/non-destructive restore.
   - Bridge periodic `cli_thought` cadence throttling (`~2.5s`), 7×4 in-place lifecycle reducer (`message_subagent`, `wait_subagent`, etc.), and honest `Swarm`/`TeamWork`/`Agent`/`Cron` telemetry.
4. Real pilot project `prj_8b829145-6c2` compatibility verified: zero destructive DDL, zero mutation of `sandbox_files` or `project_events`.
5. Live browser E2E visual audit on Dev (`1440×900` & `1280×800`) verifies every strict ban in [`docs/DESIGN.md` §7](./DESIGN.md#7-strict-bans-checklist-hard-audit-gate--zero-exceptions).
