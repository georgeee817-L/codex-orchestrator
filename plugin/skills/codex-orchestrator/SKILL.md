---
name: codex-orchestrator
description: Orchestrate OpenAI Codex CLI (ChatGPT Plus subscription) as an adversarial reviewer and module-level implementer under Antigravity supervision. Activate when delegating architecture/code reviews to GPT, dispatching scoped module work orders, verifying/applying isolated changes, running cross-module integration gates, or checking orchestrator health/cleanup.
---

# Codex Orchestrator Workflow

Use the `codex-orchestrator` MCP tools (or `node src/cli.mjs`) to collaborate with GPT/Codex across a strict 5-stage engineering loop while protecting the local workspace and ChatGPT Plus quota.

## Core Tools

1. `codex_list_projects` — check registered `project_id`s, root paths, allowed modes, whitelisted test binaries, and `shared_readonly_dirs`.
2. `codex_review` — read-only GPT review (`--sandbox read-only`, default `xhigh`). Never modifies repository files.
3. `codex_implement` — isolated `git worktree` implementation (`--sandbox workspace-write`), followed automatically by independent filesystem-vs-baseline audit and snapshot `verify_commands`.
4. `codex_apply` — transactional allowlist-only patch application to the target repo (refuses drift, gitignored collisions, or unverified tasks).
5. `codex_integrate` — runs real cross-module `integration_cases` on an isolated snapshot and verifies `candidate_digest`.
6. `codex_status` / `codex_cancel` — inspect state (plus `live_progress` while running) or terminate an active Codex process tree cleanly.
7. `codex_doctor` / `codex_cleanup` — run non-destructive health diagnostics or safely prune finished/applied worktrees (never touches `running` or `unknown_needs_reconcile`).

## 5-Stage Engineering Loop

1. **Stage 1 (Prototype & Scope)**: Align requirements, constraints, and rough architecture with the user before calling Codex.
2. **Stage 2 (Adversarial Design Review)**:
   - For **high-stakes decisions** (permissions, contracts, architecture), run a **blind review first**: give `codex_review` only goals, constraints, and acceptance criteria to propose independent options before showing Antigravity's draft.
   - For normal modules, ask `codex_review` to hunt concrete edge cases, race conditions, and contract mismatches.
3. **Stage 3 (Finalize Contracts & Module Plan)**: Synthesize both perspectives into exact interfaces, per-module `allowed_changes`, unit `verify_commands`, and cross-module `integration_cases`. Get user sign-off.
4. **Stage 4 (Module-by-Module Implementation & Gate)**:
   - Dispatch **1–4 tightly related files** per `codex_implement` order with explicit interface contracts and boundaries.
   - Only call `codex_apply` after `status === "verified_ready_to_apply"`.
   - On failure (`verify_failed` / `failed` / `timed_out`), rework with `rework: true` and the saved `session_id` (capped at `max_code_retries: 2` per work order). Escalate to the user after 2 failed code retries.
5. **Stage 5 (Cross-Module Integration Gate & Final Review)**:
   - Run `codex_integrate` across the combined modules using real end-to-end integration tests (never mock-only).
   - Optionally run one final read-only `codex_review` on the combined diff before reporting completion.
   - Periodically run `codex_cleanup` after modules are applied to keep `state/workspaces/` tidy.

## Guardrails & Quota Rules

- **Skip GPT for trivial tasks**: Do not call Codex for quick questions, file lookups, or 3–5 line edits Antigravity can do directly.
- **Never count auth/quota errors as code retries**: If status is `auth_required`, ask the user to run `codex login`. If `rate_limited`, stop retrying immediately and either wait or continue in Antigravity.
- **Never bypass project registration**: If a target repo is not in `codex_list_projects`, ask the user for approval first, then register it with `node scripts/setup.mjs register <project_id> <root_path> [--modes review,implement,integrate] [--bin <abs_exe>] [--shared-dep node_modules]`.
- **Never execute unapproved commands**: `verify_commands` and `integration_cases` must reference absolute executable paths registered in the project's `allowed_command_bins`.
- **Preserve failed/reconcile workspaces**: Never force-unlock `unknown_needs_reconcile` without inspecting the workspace and confirming no Codex child process remains alive.
