---
name: modular-doc-engineering
description: >-
  Foundational quality-floor skill for bid-delivery-v1 (小书桌): treat complex
  proposals, bids, and data-heavy reports as compiled artifacts from a
  structured single-source data layer (working/data/ + working/doc-contract.md)
  and natural exclusive-ownership sections with repeatable build-check export.
---
# Modular Document Engineering — 小书桌大型文档工程化质量底座

> **Core Mindset**: Treat complex, data-heavy proposals, bids, or due-diligence
> reports (`>= 5` pages or multi-table packs) as **compiled artifacts built
> from structured source data — not one-shot prose**. Keep canonical data in
> one source, split prose into natural exclusive-ownership modules, and compile
> via a repeatable build/link check so any late change propagates cleanly in
> sync — completely invisible to the customer.

## 1. Proportionality Rule (Scale Discipline to Deliverable Size)

Pair silently with `skeleton-blueprint`, `multi-draft-batch`,
`red-blue-review`, and `swarm-delivery` — never force heavy machinery on small
documents:

| Deliverable Scale | Right Engineering Structure |
| :--- | :--- |
| Short **1–3 pages** (memo, notice, single-section letter) | **Single clean Markdown source** + direct build. Never build a database or multi-folder tree for a short memo. |
| Medium / Long **>= 5 pages** (bid, tech proposal, feasibility study) | **`working/doc-contract.md` + `working/data/` + natural per-section files** + repeatable compile & consistency check. |
| **Data-heavy / multi-deliverable pack** (Word + Excel + PPT, budgets, rosters, compliance matrices) | **Structured single-source data layer -> modular sections -> compiled `deliverables/*`** so every summary, table, and matrix stays 100% in sync. |

- **Zero Internal Jargon**: Keep `working/data/`, `working/doc-contract.md`,
  modular sources, and compilation steps strictly invisible behind the scenes;
  the customer simply chats comfortably and reviews clean web previews and
  business deliverables (统一口径、章节分工、数据联动校验、正式正件).

## 2. Pillar 1 — Structured Single-Source Data Layer & Shared Contract

Before parallel drafting on complex or data-heavy work, establish a single
authoritative source of truth:

- **Structured Source Data (`working/data/`)**: Store canonical structured
  records in lightweight workspace files (`working/data/*.json`, `.csv`, or a
  lightweight SQLite file when multi-table joins justify it) synchronized with
  `container_facts_ledger`:
  - Canonical budgets, line-item quotes, timelines/milestones, team rosters &
    qualifications, hardware/software BOMs, SLAs, and RFP requirement-to-
    response mappings.
  - Mark unverified client values explicitly (`[待确认]`) instead of guessing.
- **Shared Doc Contract (`working/doc-contract.md`)**: Keep a concise human-
  readable contract beside the data layer defining exact entity names/glossary,
  forbidden synonyms, audience/tone posture (`working/00-facts/style-contract.md`),
  and the RFP/rubric traceability map assigning each scoring & veto clause to
  **one owning section**.
- **Edit Once, Rebuild Everywhere**: When the customer makes a late change
  (e.g., "把工期从 60 天调成 45 天" or "去掉备选设备 B"), update **that single
  source record** and re-run the compile/link pass so executive summaries,
  Gantt schedules, pricing tables, and compliance matrices all refresh in sync
  without hand-chasing numbers across 8 chapters.

## 3. Pillar 2 — Natural Modular Sections (Zero Rigid Mechanical Slicing)

- **Follow Authentic Document Architecture**: Split prose along natural logical
  chapters (for example `working/sections/01-executive-summary.md`,
  `02-technical-architecture.md`, `03-implementation-plan.md`,
  `04-sla-and-ops.md`, `05-commercial-and-qualifications.md`), adapting cleanly
  to each deliverable instead of enforcing rigid boilerplate folders.
- **Reference Data Rather Than Hand-Copying**: Chapters consume canonical
  values from `working/data/` / `container_facts_ledger` (`{{fact.*}}` or
  generated tables) instead of duplicating raw numbers from memory.
- **Exclusive Ownership & Natural Prose Flow**: Give every module exclusive
  file and topic ownership for collision-free parallel drafting while keeping
  heading depth, terminology, voice, and transitions seamless across seams.
- **Vault-First Reference Hygiene**: Keep reusable credentials, case proof, and
  standards in Personal Vault (`shared_customer` / `shared_studio`) linked
  read-only (`container_vault_link` / `ref://vault/<id>`); separate officially
  issued specifications from internal working drafts.
- **Compound Validated Building Blocks**: Once a delivery succeeds, draw on
  `vault-asset-compounding` to quietly offer saving proven `working/data/`
  schemas, chart styles, and reusable sections (+ co-located module `SKILL.md`)
  into the customer's Shared Vault (`assets/{data-schemas,styles,charts,modules}/`).

## 4. Pillar 3 — Repeatable Build/Link Check & Clean Compilation

- **Minimal-Blast-Radius Updates**: Patch only the affected data record or
  owning section, then recompile — never rewrite untouched chapters.
- **Repeatable Pre-Export Build & Consistency Gate**:
  1. **Data-to-Prose Parity**: Cross-check all section prose, tables, charts,
     and companion spreadsheets against `working/data/`,
     `working/doc-contract.md`, and `container_facts_ledger`.
  2. **Rubric & Veto Coverage**: Verify every mandatory clause in the RFP
     traceability map is backed in its owning section; separate missing client
     originals (stamped scans, wet signatures) into a clear `待客户补件` list.
  3. **Deterministic Stitch & Automated CI**: Compile sources via
     `container_doc_assemble`, then run `container_doc_lint` and
     `container_doc_ci_run` (zero unresolved `{{fact.*}}`, zero stray
     `TBD`/`TODO`, zero broken refs, zero duplicated blocks).
  4. **Template-Clean Export & Visual Smoke**: Build `.docx`/`.pdf` via
     `container_doc_build` (or preserve client binaries via
     `container_docx_patch` / `container_xlsx_preserve_sheets` with live
     formulas) and inspect rendered pages via `container_office_render_verify`.
- **Versionless Clean Delivery**: Publish final compiled outputs in place under
  `deliverables/` (never `v1/`/`v2/` folders or `-终稿2` suffixes) and keep
  `deliverables/README.md` current.

## 5. Quality-Floor Sanity Reference

- [ ] Short 1–3 page docs kept direct; complex/multi-table docs backed by `working/data/` + `working/doc-contract.md`.
- [ ] Sections split along natural boundaries with exclusive ownership and zero hand-copied figure drift.
- [ ] Repeatable build/link check (`container_doc_assemble`, `container_doc_lint`, `container_doc_ci_run`, visual smoke) green.
