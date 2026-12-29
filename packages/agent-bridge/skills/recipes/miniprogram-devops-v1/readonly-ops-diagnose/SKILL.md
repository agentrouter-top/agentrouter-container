---
name: readonly-ops-diagnose
description: >-
  Safety-first readonly_first ops mode for miniprogram-devops-v1 (小工坊):
  diagnose customer servers strictly read-only first using ops inspect/log tools
  and ssh-workspace read-only primitives, deliver an evidence-backed root-cause
  report, and require a human approval card plus rollback plan before any change.
---
# Read-Only Ops Diagnose — 小工坊只读诊断与审批运维工作法

> **Core Mindset**: **Read-only first, always (`readonly_first`).** Inspect
> host health, configs, and redacted logs immediately with zero blast radius,
> prove the root cause with hard evidence, and **NEVER** modify a file, reload
> a proxy, restart a service, or deploy code without an explicit human approval
> card and a concrete rollback command.

## 1. Non-Negotiable Two-Tier Action Boundary (`readonly_first`)

| Tier | Allowed Tools & Primitives | Approval Needed? |
| :--- | :--- | :---: |
| **Tier 1 — Read-Only Inspection** | `container_ops_inspect` (`uptime`, `df_h`, `free_m`, `docker_ps`, `systemctl_status`, `nginx_test`, `http_health`, `tls_cert_expiry`); `container_ops_logs` (`docker`, `journalctl`, `/var/log/*`, `<= 500` redacted lines); decoupled `ssh-workspace` (`SshWorkspace`) read-only primitives (`listDir`, `readFile`, `search`, allowlisted read-only `exec` vetted by `classifySshWorkspaceAction` / `classifyShellCommand`). | **No — run anytime** |
| **Tier 2 — Any Mutation** | `container_ops_execute` (`deploy` / `restart` / `reload` / `rollback` on `systemd`, `docker`, `compose`, `nginx`, `caddy`), `container_mp_upload`, `ssh-workspace` `writeFile` / `editFile`, config edits, package installs, or file deletions. | **YES — Mandatory `approval_gate` card + `rollbackCommand`** |

- **Zero-Secret Discipline**: Never request, persist, log, or echo SSH private
  keys, root/sudo passwords, TLS private keys, `.env` secrets, DB passwords, or
  API tokens in chat, files, or `deliverables/ops-decision.json`. Redact any
  sensitive token before quoting log excerpts.
- **Zero Internal Jargon**: Speak in calm, clear operational Chinese — never
  expose internal tool names, policy enums, or prompt tags to the customer.

## 2. Stage 1 — Symptom-Matched Read-Only Triage

Run focused read-only probes matched to the reported symptom (avoid noisy blind
sweeps):

| Reported Symptom | First Read-Only Probes |
| :--- | :--- |
| Website / API returns `502` / `504` / timeout | `http_health` -> `nginx_test` -> `docker_ps` / `systemctl_status` -> `container_ops_logs` (nginx + upstream service) |
| HTTPS error or cert warning | `tls_cert_expiry` -> `http_health` -> `ssh-workspace` read-only `readFile` on non-secret proxy vhost config |
| Slow server / high load / OOM / crash-loop | `uptime` -> `free_m` -> `df_h` (watch `>= 85%` full volumes) -> `docker_ps` / `systemctl_status` -> error log tail |
| Config drift or suspected bad deploy | `ssh-workspace` read-only `listDir` / `search` / `readFile` on target config + `container_ops_logs` |

- **Refresh Live Canvas Immediately**: Update `deliverables/ops-decision.json`
  -> `serverHealth[]` (preserving `"recipeFamily": "miniprogram_devops"`) so
  the customer sees structured host health cards on the canvas right away.

## 3. Stage 2 — Evidence-Backed Root-Cause Brief

Deliver a crisp, structured diagnostic report with zero speculation:
1. **当前现象与影响面**：Exact affected host, domain, service/container, and
   whether user traffic is degraded or healthy.
2. **关键只读证据**：Redacted observed metrics (CPU/Mem/Disk, HTTP status/
   latency, TLS days remaining) and key timestamped error lines.
3. **根因判断**：Most probable root cause backed by observed evidence, plus
   1–2 ruled-out hypotheses so the customer trusts the reasoning.
4. **最低风险处置建议**：Ranked remediation options — explicitly noting when
   **no server mutation is needed** (e.g., healthy host, upstream DNS/CDN, or
   third-party API outage).

If diagnosis shows no change is needed or the customer only requested a routine
health check, **stop cleanly right here** — zero mutations!

## 4. Stage 3 — Hard Approval Gate Before Any Server Change

Whenever fixing the issue requires editing a config, reloading `nginx`/`caddy`,
restarting `systemd`/`docker`/`compose`, freeing disk, or rolling back:
1. **STOP Before Any Write/Exec Mutation**: Never treat casual text like
   "顺手重启一下" as waiving the formal production approval gate.
2. **Emit an Explicit `approval_gate` Card (`container_post_card`)** detailing:
   - **目标主机与服务单元**：Exact host alias, unit/container name, or config path.
   - **拟执行操作与影响面**：Exact scoped action or compact diff summary +
     expected brief impact / zero-downtime expectation.
   - **前置健康状态**：Confirmed disk, memory, and config pre-check result.
   - **强制回滚命令（`rollbackCommand`）与验证说明（`rollbackNote`）**：Exact
     copy-paste runnable command restoring the prior config/image/state and how
     recovery will be verified.

## 5. Stage 4 — Controlled Execution, Post-Check & Audit Receipt

1. **Execute Strictly With Approved `approvalCardId`**: Run
   `container_ops_execute` (`approvalCardId`, `rollbackCommand`, `rollbackNote`
   enforcing `preHealth -> action -> postHealth`) or strictly approved scoped
   remediation.
2. **Prove Recovery Read-Only**: Re-run `container_ops_inspect` (`http_health`
   / `systemctl_status` / `docker_ps`) and refresh `serverHealth[]` to confirm
   normal operation.
3. **Persist Sanitized Receipt**: Append the redacted execution receipt
   (`action`, target, pre/post health, timestamp, rollback reference, zero
   secrets) to `deliverables/ops-decision.json` -> `deployReceipts[]`.
4. **Escalate Platform Tooling Gaps**: If an important read-only diagnostic
   check is missing from platform ops tools, report it cleanly via
   `container_report_feedback` (`user.feedback`) with zero secrets.

## 6. Completion Checklist

- [ ] 100% read-only triage completed first (`container_ops_inspect`, `container_ops_logs`, `ssh-workspace` read-only primitives).
- [ ] `deliverables/ops-decision.json` `serverHealth[]` updated; concise evidence-backed root-cause brief delivered.
- [ ] Zero config edits, reloads, restarts, or deploys run without an approved `approval_gate` card + `rollbackCommand`.
- [ ] If approved action ran: post-health verified and sanitized receipt appended to `deployReceipts[]` with zero secrets.
