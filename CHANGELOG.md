# Release history

These tags reconstruct the project milestones for its first public distribution. Each entry describes the implementation at that milestone.

## 2.0.0

**MACA (Multi-Agent Cooperative Architects)** — Universal Multi-Agent Delivery Gate:
- **Multi-Adapter Core (`WorkerAdapter`)**: Extracted `src/adapters/` with 4 production adapters — `codex-cli`, `claude-code`, `dsh-cli` (DeepSeek Harness Desktop CLI with Electron `app.asar` direct launch), and generalized `openai-compat` (DeepSeek, Qwen, GLM, Ollama, or custom OpenAI-compatible endpoints) plus `deepseek-harness` alias.
- **Three-Role Decoupled Routing (`controller` / `reviewer` / `executor`)**: Added 5 built-in presets (`gpt-lead-deepseek-exec`, `gpt-lead-deepseek-api`, `claude-lead-codex-exec`, `antigravity-lead-gpt-exec`, `antigravity-lead-deepseek-exec`) and `controller_self` review short-circuit when the controller is stronger than the executor.
- **Multi-Host Controller Onboarding**: Added canonical `maca_*` MCP tools (preserving all `codex_*` aliases for 100% backward compatibility) and `node scripts/setup.mjs host <antigravity|codex|claude|cursor>`.
- **Zero-Dependency Local MACA Dashboard (`npm run ui`)**: Loopback-only (`127.0.0.1`) bilingual (ZH/EN) web dashboard with session token auth, tier intensity overview, active-only adapter readiness, 24h cache hit rate KPI, one-click AI auto-setup prompts per host, and write-only local API key vault (`config/secrets.env`, gitignored, auto-loaded, never echoed).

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

