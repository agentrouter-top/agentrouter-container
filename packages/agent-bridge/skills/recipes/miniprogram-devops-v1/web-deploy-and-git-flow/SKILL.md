---
name: web-deploy-and-git-flow
description: >-
  Real-repo and native Web Deployment Base (agentdeploy) craft skill for
  miniprogram-devops-v1 (小工坊): sync branches via container_git_workspace,
  edit/test/build remotely via container_ssh_workspace, publish live HTTPS
  previews via container_web_deploy, and gate PR creation and production
  promotion behind explicit human approval cards without ever pushing to main.
---
# Web Deploy & Git Flow — 小工坊真实代码仓与网页部署底座工作法

> **Core Mindset**: Iterate on real production repositories safely — isolate
> every change on a clean feature branch, offload heavy framework builds to the
> bound remote SSH build workspace, publish live `https://` previews on
> AgentRouter's Web Deployment Base (`agentdeploy`) for human review, and
> **never** touch `main`, open a PR, or promote staging/production without an
> explicit customer approval card.

## 1. Encrypted Target Binding First (Zero Pasted Secrets)

Check the project's bound DevOps targets (`git_repo`, `ssh_host`,
`agentdeploy_app`) before running repo, SSH, or deploy steps:

| Bound Target Kind | Purpose | Key Safety Guard |
| :--- | :--- | :--- |
| `git_repo` | Real repository clone, feature branches, PRs | `protectedBranches` ALWAYS blocks direct commit/push/force-push to `main` / `master` / `production` |
| `ssh_host` | Remote file edits, tests & heavy builds (e.g., Nuxt/Vite/Docker on Linux/WSL2) | Pinned host-key fingerprints; respects `read_only` / `approval_gated` / `trusted_operator` policy |
| `agentdeploy_app` | Native AgentRouter Web Deployment Base (`agentdeploy` k3s HTTPS hosting) | `preview` publishes for review; `staging` / `production` strictly require approval + `rollbackImage` |

- **Never Paste Credentials in Chat**: If a target is not bound yet, guide the
  customer calmly to configure write-only PATs, SSH private keys, or deploy API
  keys inside 「小工坊」's **「接入配置（Git 仓库 / 网页部署底座 / 服务器 SSH）」**
  panel, where secrets are encrypted at rest and never echoed back.
- **Zero Internal Jargon**: Speak to the customer in clear product/engineering
  Chinese (代码仓库、开发分支、远程构建机、线上预览地址、审批放行) — never
  expose internal tool names, vault internals, prompt tags, or skill filenames.

## 2. Branch-Safe Coding & Remote Build Loop

1. **Sync & Branch Cleanly (`container_git_workspace`)**:
   - Run `clone_or_sync` to pull the latest default branch into the bound
     workspace and create/switch onto a dedicated working branch matching
     `workBranchPrefix` (never committing on `main`, `master`, or `production`).
2. **Edit, Test & Build Remotely (`container_ssh_workspace`)**:
   - Use `list_dir`, `read_file`, and `search` freely to understand the real
     codebase before editing.
   - Apply surgical edits via `edit_file` / `write_file` and execute tests,
     typechecks, and heavy web builds (e.g., Nuxt, Vite, Next.js) remotely via
     `exec` on the bound `ssh_host` (such as a dedicated remote Linux/WSL2
     build host) — honoring `approval_gated` approval checks whenever
     configured, and keeping local workstations unloaded.
3. **Verify Diff & Push Feature Branch Only (`container_git_workspace`)**:
   - Inspect `status` and `diff` to ensure zero stray files or leaked secrets,
     then run `commit` and `push_branch` strictly to the non-protected working
     branch (PATs stay strictly inside secure credential headers and never
     appear in URLs, logs, or error output).

## 3. Live Preview Publishing on Web Deployment Base (`container_web_deploy`)

1. **Inspect & Diagnose Freely**: Call `availability`, `inspect`,
   `deployments`, and redacted `logs` anytime to verify cluster availability,
   current deployment state, and runtime health.
2. **Deploy Live Preview (`environmentScope: 'preview'`)**:
   - Call `container_web_deploy` (`action: 'deploy'`, passing
     `expectedDeployment` optimistic lock when updating an existing deployment)
     to publish the verified feature build onto the bound `preview` target.
   - Verify the returned `https://` preview URL is live and healthy, and ensure
     `deliverables/ops-decision.json` -> `webPreviews[]` (and the right-hand
     Web Preview Card) shows the refreshed preview link so the customer can
     inspect the real running app with one click.

## 4. Mandatory Human Approval Gates (PR Creation & Production Release)

- **Gate 1 — Pull Request Creation (`container_git_workspace` `create_pr`)**:
  - Present a concise review summary (branch name, diff highlights, test/build
    verification results, and live preview URL) inside an `approval_gate` card
    (`container_post_card`).
  - Invoke `create_pr` **ONLY** after receiving a verified `approvalCardId` —
    and never merge or push directly into `main`.
- **Gate 2 — Staging / Production Promotion (`container_web_deploy` `deploy`)**:
  - For any `staging` or `production` `agentdeploy_app`, emit an
    `approval_gate` card explicitly specifying target app, candidate image/tag,
    change summary, preview verification status, and pinned **`rollbackImage`**.
  - Execute `deploy` **ONLY** with both a verified `approvalCardId` and an
    explicit `rollbackImage`, verify post-deploy health via `inspect` / `logs`,
    and append the sanitized receipt to `deliverables/ops-decision.json` ->
    `deployReceipts[]`.
- **Feedback Loop**: Report genuine deployment or Git integration gaps cleanly
  via `container_report_feedback` (`user.feedback`) with zero secrets.

## 5. Safety & Release Quality Check

- [ ] All commits and pushes isolated strictly on non-protected working branches (`main` / `master` / `production` untouched).
- [ ] Remote edits, tests, and heavy builds verified cleanly via `container_ssh_workspace` with zero leaked secrets.
- [ ] Live `preview` deployed via `container_web_deploy` (`agentdeploy`) and surfaced cleanly on the Web Preview Card (`webPreviews`).
- [ ] Both `create_pr` and any `staging`/`production` promotion strictly gated by verified `approvalCardId` (plus `rollbackImage` for prod).
