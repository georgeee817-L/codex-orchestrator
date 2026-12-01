import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runContractMismatchDemo } from '../examples/contract-mismatch-demo/run-demo.mjs';
import { buildBenchmarkReport } from '../scripts/benchmark-report.mjs';
import { writeTaskRecord } from '../src/workspace-manager.mjs';

test('P2.3: reproducible contract-mismatch demo catches mismatch, confirms fix digest, and rejects post-gate tamper', async () => {
  const res = await runContractMismatchDemo();
  assert.equal(res.ok, true);
  assert.equal(res.steps.wo1_producer_applied, true);
  assert.equal(res.steps.wo2_consumer_applied, true);
  assert.equal(res.steps.integration_caught_mismatch, true);
  assert.equal(res.steps.wo3_fix_applied, true);
  assert.ok(typeof res.steps.integration_passed_digest === 'string' && res.steps.integration_passed_digest.length === 64);
  assert.equal(res.steps.post_gate_tamper_rejected, true);
});

test('P2.4: buildBenchmarkReport handles partial/missing tokens, retry timeout rates, exact percentiles, and non-ASCII compact deltas', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p2-bench-'));
  const stateDir = path.join(tmp, 'state');
  fs.mkdirSync(stateDir, { recursive: true });

  try {
    // Task 1 (implement/light): timed-out attempt (missing usage) + applied rework (measured 0 cached, 1000 input)
    writeTaskRecord(stateDir, {
      task_id: 'T-BENCH-1',
      project_id: 'bench-proj',
      mode: 'implement',
      profile: 'light',
      status: 'applied',
      verification_duration_ms: 400,
      run_attempts: [
        { id: '1.1', status: 'timed_out', duration_ms: 5000, usage: null },
        { id: '2.1', status: 'succeeded_pending_verify', duration_ms: 1000, usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 200 } },
      ],
      final_text: '中文长日志\n'.repeat(300),
    });

    // Task 2 (implement/light): verified_ready_to_apply (NOT yet applied -> not delivered) with measured 0 input
    writeTaskRecord(stateDir, {
      task_id: 'T-BENCH-2',
      project_id: 'bench-proj',
      mode: 'implement',
      profile: 'light',
      status: 'verified_ready_to_apply',
      verification_duration_ms: 200,
      run_attempts: [
        { id: '1.1', status: 'succeeded_pending_verify', duration_ms: 2000, usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 50 } },
      ],
      final_text: 'ok',
    });

    // Task 3 (review/standard): all-missing usage + tiny record (compact form may be larger -> negative saved_bytes preserved)
    writeTaskRecord(stateDir, {
      task_id: 'T-BENCH-3',
      project_id: 'bench-proj',
      mode: 'review',
      profile: 'standard',
      status: 'verified_ready_to_apply',
      run_attempts: [{ id: '1.1', status: 'succeeded_pending_verify', duration_ms: 1500, usage: null }],
      final_text: '短',
    });

    const report = buildBenchmarkReport({ stateDir, projectId: 'bench-proj' });
    assert.equal(report.total_tasks, 3);
    assert.equal(report.percentile_method, 'nearest_rank');

    const implGroup = report.groups.find((g) => g.mode === 'implement' && g.profile === 'light');
    assert.ok(implGroup);
    assert.equal(implGroup.task_count, 2);
    assert.equal(implGroup.delivered_count, 1); // only 'applied' counts as delivered for implement
    assert.equal(implGroup.attempt_count, 3);
    assert.equal(implGroup.launches_per_delivered_task, 3);
    assert.equal(implGroup.attempt_timeout_rate, 0.333);
    // Durations sorted: [1000, 2000, 5000] -> nearest-rank p50=2000, p90=5000, max=5000
    assert.deepEqual(implGroup.codex_duration, { sample_count: 3, p50_ms: 2000, p90_ms: 5000, max_ms: 5000 });
    assert.deepEqual(implGroup.verification_duration, { sample_count: 2, p50_ms: 200, p90_ms: 400, max_ms: 400 });
    assert.deepEqual(implGroup.tokens.input_tokens, { known_total: 1000, known_count: 2, missing_count: 1 });
    assert.deepEqual(implGroup.tokens.cached_input_tokens, { known_total: 0, known_count: 2, missing_count: 1 });
    assert.ok(implGroup.handoff_bytes.saved_bytes > 0);

    const revGroup = report.groups.find((g) => g.mode === 'review' && g.profile === 'standard');
    assert.ok(revGroup);
    assert.equal(revGroup.delivered_count, 1);
    assert.deepEqual(revGroup.tokens.input_tokens, { known_total: null, known_count: 0, missing_count: 1 });
    assert.equal(typeof revGroup.handoff_bytes.saved_bytes, 'number');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
