# Release history

These tags reconstruct the project milestones for its first public distribution. Each entry describes the implementation at that milestone.

## Unreleased (v1.4 / v1.5)

- **v1.4 (`WorkerAdapter` abstraction)**: Extracted `src/adapters/index.mjs` and `src/adapters/codex-cli.mjs`, enabling per-role adapter binding (`adapter: "codex-cli" | "dsh-cli" | "deepseek-harness"`), adapter-isolated cooldowns/usage records, and `run_token`-based cancellation for non-PID HTTP workers.
- **v1.5 (DeepSeek Harness adapters: `dsh-cli` + `deepseek-harness`)**: Added `src/adapters/dsh-cli.mjs` for DeepSeek Harness Desktop's official `dsh` headless CLI (direct Electron-as-Node `shell: false` spawn, `--permission-mode read-only|workspace-write`, `--session-id` rework, NDJSON event parsing, `MISSING_CREDENTIAL` -> `auth_required` mapping) and `src/adapters/deepseek-harness.mjs` (zero-dependency HTTP API harness with `deepseek-chat`/`deepseek-reasoner` tiering, thinking-mode `reasoning_content` preservation, bounded file tools, SSRF/redirect defense, streaming cap, and pre-request token reservation).

## 1.3.0

Stable release completing P0–P3 milestones:
- **P0**: Candidate snapshot binding across initial verify, standalone re-verify, and transactional apply; real Windows child-process-tree heartbeat verification for cancel and timeout.
- **P1**: Per-attempt usage/cache/timing telemetry; single-order & multi-milestone usage estimation with `codex app-server` account window calibration and chronological holdout backtest; hard per-task launch caps (`max_launches`) and `quota.allowed_profiles` boundaries; cross-project atomic 24h deep-run slot reservation; separated review (`astra/medium`, `astra/high`) vs. execution (`sol/high`, `sol/xhigh`, `astra/medium`) routing.
- **P2**: Deterministic `compact` handoff summaries (~75% byte reduction) with secret redaction and per-attempt/per-verify detail index (`codex_status` + `attempt_id`); reproducible zero-quota cross-module contract-mismatch demo (`npm run demo:contract`); local workflow & timeout metrics report (`npm run report:metrics`).
- **P3**: Snapshot copy instrumentation across verify and integration gates with repeatable-cost cache gating; AB/BA controlled workflow comparison harness and synthetic NTFS snapshot benchmark (`npm run compare:workflows`).

## 1.2.5-rc.1

Cancel requests are scoped to a single run. Poll task status after requesting cancellation. Verification copies dependencies, MCP checks require registered argument vectors, and API-key output is redacted. Windows process-tree termination requires further validation.

## 1.2.4

Narrower deep-review criteria and a rolling 24-hour deep-run budget.

## 1.2.3

Updated light, standard and deep profiles and approval rules.

## 1.2.2

Explicit approval for elevated reasoning requests.

## 1.2.1

Lower default reasoning effort for deep review.

## 1.2.0

Dynamic model catalog, aliases and reasoning-effort limits.

## 1.1.0

Capability profiles, quota cooldowns and optional API fallback.

## 1.0.0

Windows task isolation, independent verification, integration checks, plugin setup and diagnostics.

