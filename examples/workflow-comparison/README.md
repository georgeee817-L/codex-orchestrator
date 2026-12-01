# Controlled Workflow Comparison & Snapshot Benchmark (P3)

This directory documents the measurement-first P3 protocol for deciding:
1. **When to use direct Codex vs. orchestrated dual-model workflow** (`single_file_fix`, `cross_module_contract`, `failure_rework`).
2. **When snapshot dependency copying becomes a real bottleneck** that justifies an immutable cache.

## 1. Generate an Alternating AB/BA Schedule

```powershell
node scripts/compare-workflows.mjs --plan --rounds 3
```

- Covers all 3 task classes (`single_file_fix`, `cross_module_contract`, `failure_rework`).
- Alternates the starting arm across rounds and classes (`direct_codex` vs. `orchestrated_dual`) to balance order bias.
- Reset the workspace to `base_commit` and start a fresh session between arms.

## 2. Record Raw Trials (`trials.jsonl`) & Analyze

Append one JSON object per trial line with:
- `task_class`, `round`, `order_in_round` (`1` | `2`), `arm` (`direct_codex` | `orchestrated_dual`), `base_commit`
- `completed` (boolean), `timed_out` (boolean), `manual_interventions` (int >= 0), `total_duration_ms` (number >= 0), `retry_count` (int >= 0)
- `codex_input_tokens`, `codex_output_tokens`, `antigravity_input_tokens`, `antigravity_output_tokens`, `handoff_bytes` (`null` when unobserved — never coerce missing values to `0`)

Run the analyzer:

```powershell
node scripts/compare-workflows.mjs --analyze path/to/trials.jsonl
```

- Requires at least **3 matched pairs** (same `task_class`, `round`, and `base_commit`) per class before emitting a verdict (`direct_codex`, `orchestrated_dual`, or `inconclusive`).
- Rejects duplicate `(task_class, round, arm)` entries and flags incomplete or `base_commit`-mismatched pairs.

## 3. Synthetic Snapshot Copy Benchmark

```powershell
node scripts/compare-workflows.mjs --snapshot-bench --files 200 --shared-files 200
```

Measures local filesystem copy throughput and verifies snapshot dependency-mutation isolation (`isolation_verified: true`). Production caching decisions should still be gated on real task/integration measurements via `npm run report:metrics`.
