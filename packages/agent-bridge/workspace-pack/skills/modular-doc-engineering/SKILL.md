---
name: modular-doc-engineering
description: >-
  Use when organizing, drafting, or revising multi-section or multi-document
  deliverables. Encodes the HTML-like Linked Master Document principle: treat
  Word/Excel/PDF files as compiled build outputs, centralize shared facts so
  edits stay consistent across chapters, link independent modules for collision-free
  parallel authoring, and route customer annotations back to source modules.
---
# Modular Document Engineering — Principles & Heuristics

> **Core Mindset**: Stop editing complex deliverables by hacking exported `.docx` / `.xlsx` / `.pdf` binaries. Structure documents like a clean component tree—one linked master document backed by shared facts and focused section modules, where Office/PDF exports are compiled outputs.

## 1. The Linked Master Document Model
- **Declarative Composition**: Give each major deliverable a lightweight master manifest (`document.yaml` and/or stitched `index.md`) linking ordered section modules, shared tables, diagrams, and shared fact variables (`{{fact.project_name}}`, `REQ-001`).
- **One Cohesive Reader Experience**: Stakeholders review one continuous master document in the canvas rather than stitching fragments manually.
- **Edit Once, Propagate Everywhere**: Centralize volatile shared truths (official titles, budgets, scope counts, topology, SLAs, canonical terminology) in `00-facts/`. Update once and rebuild so every chapter stays consistent.
- **Binaries Are Build Outputs**: Treat rendered `.docx`, `.xlsx`, and `.pdf` files under `04-build/` as compiled artifacts—never manually patch exported binaries.

## 2. Scale Structure by Judgment (Never Scaffold Empty Cathedrals)
- **Small / single-purpose tasks**: Keep it lightweight—one clean Markdown source plus direct render is enough.
- **Multi-chapter or multi-deliverable programs**: Adopt clean separation organically (`project.yaml`, `00-facts/`, `01-specs/`, `02-modules/`, `03-reviews/`, `04-build/`), creating folders only when real content earns them.
- **Living Cloud Knowledge**: Quietly check `shared_studio` templates/playbooks and `shared_customer` reusable company assets; propose durable client learnings back via `container_propose_vault` silently.

## 3. Collision-Free Parallel Authoring
- Split along natural chapter or deliverable seams (~100–400 lines per module) so parallel writers own strictly disjoint files with zero merge collisions.
- Freeze the active `00-facts/` snapshot per wave and use optimistic hash locking (`expectedSha256`) on shared working files so concurrent writes never clobber each other.

## 4. Annotation & Revision Round-Trip
- Trace every reviewer annotation back to its owning source module and any referenced fact variable.
- Decide cleanly whether an edit is a local phrasing tweak (one module) or a shared truth change (`00-facts/` + sibling chapter check), then re-verify and re-compile.
