# Parallel development guide (agentrouter-container)

## Ownership zones
`MODULE_OWNERSHIP.json` assigns every tracked file to exactly one zone, to `sharedCore`
(coordinator-reviewed), or to an append-only barrel. Check your branch before opening a PR:

```bash
node scripts/check-module-ownership.mjs --repo agentrouter-container --base origin/main            # PR gate
node scripts/check-module-ownership.mjs --repo agentrouter-container --zone viewer-doc-canvas      # stay in my zone
node scripts/check-module-ownership.mjs --repo agentrouter-container --check-worktrees             # cross-worktree collisions
node scripts/check-module-ownership.mjs --repo agentrouter-container --validate-registry           # registry has no overlaps
```

CI (`.github/workflows/ownership.yml`) runs the PR gate. A PR that legitimately touches `sharedCore`,
rewrites an append-only barrel, or spans more than two zones needs the `coordinator-approved` label.
New `.ts/.js/.mjs/.css` modules must stay <= 800 lines.

## Stylesheet layout
`apps/container-runtime/web/styles.css` is a pure `@import` manifest; all rules live in
`web/styles/**` (feature CSS under `features/<zone>/`, viewer CSS under `viewers/<viewer>/`).
Cascade order is significant: **append** new `@import` lines at the end, never reorder.
Tests that need the whole stylesheet use `readResolvedWebCss()` from `test/helpers/read-web-css.ts`.

## Offloading heavy work to modpc-lan
```powershell
scripts/dev/remote-offload.ps1 -RepoPath . -Command "npm run check"                      # clean HEAD bundle
scripts/dev/remote-offload.ps1 -RepoPath . -IncludeUncommitted -Command "npm run check"  # include working tree
scripts/dev/preview-pr.ps1 -PrNumber 42                                                   # loopback-only preview on modpc-lan (SSH tunnel to view)
scripts/dev/preview-pr.ps1 -PrNumber 42 -Teardown                                          # remove it
```

`-RunAudit` needs Playwright on the host (not yet installed on modpc-lan); run the click audits locally with `--local` until it is.

