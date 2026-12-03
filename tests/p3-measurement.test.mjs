import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildBenchmarkReport } from '../scripts/benchmark-report.mjs';
import {
  planComparisonSchedule,
  runSnapshotBenchmark,
  summarizeComparisonTrials,
} from '../scripts/compare-workflows.mjs';
import { executeUsageEstimate } from '../src/cli.mjs';
import { loadTestRuntime } from './helpers/test-runtime.mjs';
import { runIntegrationGate } from '../src/integration-gate.mjs';
import { releaseDeepRunSlot, reserveDeepRunSlot } from '../src/policy.mjs';
import { buildCompactResult } from '../src/summary.mjs';
import { runVerifyCommands } from '../src/verifier-applier.mjs';
import { runGit } from '../src/workspace-manager.mjs';

const realRuntime = loadTestRuntime();

function makeTempRepo() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-p3-test-'));
  const repoDir = path.join(tmp, 'repo');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'node_modules', 'dep'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'src', 'index.mjs'), 'export const val = 42;\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'node_modules', 'dep', 'lib.mjs'), 'export const dep = "orig";\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, '.gitignore'), 'node_modules/\n', 'utf8');
  assert.equal(runGit(realRuntime.git_exe, repoDir, ['init', '-q']).status, 0);
  assert.equal(runGit(realRuntime.git_exe, repoDir, ['config', 'user.email', 'test@local']).status, 0);
  assert.equal(runGit(realRuntime.git_exe, repoDir, ['config', 'user.name', 'Test']).status, 0);
  assert.equal(runGit(realRuntime.git_exe, repoDir, ['add', '-A']).status, 0);
  assert.equal(runGit(realRuntime.git_exe, repoDir, ['commit', '-q', '-m', 'init']).status, 0);
  return { tmp, repoDir };
}

test('P3.1: snapshot copy instrumentation tracks verify & integration metrics and gates cache recommendation on repeatable cost', async () => {
  const { tmp, repoDir } = makeTempRepo();
  try {
    // Empty verify skips snapshot creation -> snapshot_metrics must be null
    const emptyRes = await runVerifyCommands({
      workspaceDir: repoDir,
      projectRoot: repoDir,
      sharedReadonlyDirs: ['node_modules'],
      verifyCommands: [],
      allowedCommandBins: [realRuntime.node_exe],
      allowEmptyVerify: true,
    });
    assert.equal(emptyRes.passed, true);
    assert.equal(emptyRes.snapshot_metrics, null);

    // Failing verify command still retains snapshot_metrics and reports only actually copied shared dirs
    const failRes = await runVerifyCommands({
      workspaceDir: repoDir,
      projectRoot: repoDir,
      sharedReadonlyDirs: ['node_modules', 'missing_dep_dir'],
      verifyCommands: [{ name: 'fail_cmd', argv: [realRuntime.node_exe, '-e', 'process.exit(1)'] }],
      allowedCommandBins: [realRuntime.node_exe],
    });
    assert.equal(failRes.passed, false);
    assert.ok(failRes.snapshot_metrics);
    assert.deepEqual(failRes.snapshot_metrics.shared_dirs, ['node_modules']);
    assert.equal(failRes.snapshot_metrics.shared_files, 1);
    assert.ok(failRes.snapshot_metrics.workspace_files >= 2);
    assert.equal(
      failRes.snapshot_metrics.total_files,
      failRes.snapshot_metrics.workspace_files + failRes.snapshot_metrics.shared_files
    );

    // Integration gate attaches snapshot_metrics too
    const intReport = await runIntegrationGate({
      gitExe: realRuntime.git_exe,
      projectRoot: repoDir,
      sharedReadonlyDirs: ['node_modules'],
      integrationCases: [{ name: 'ok', argv: [realRuntime.node_exe, '-e', 'console.log("ok")'] }],
      allowedCommandBins: [realRuntime.node_exe],
    });
    assert.equal(intReport.passed, true);
    assert.ok(intReport.snapshot_metrics);
    assert.deepEqual(intReport.snapshot_metrics.shared_dirs, ['node_modules']);
    assert.equal(intReport.snapshot_metrics.shared_files, 1);

    // Benchmark report aggregates verify + integration without double-counting and requires >= 3 samples
    const stateDir = path.join(tmp, 'state');
    fs.mkdirSync(path.join(stateDir, 'tasks'), { recursive: true });
    fs.mkdirSync(path.join(stateDir, 'integrations'), { recursive: true });

    // Task 1: has snapshot_metrics on both run_attempts[0] and top-level verify (must NOT double-count!)
    fs.writeFileSync(
      path.join(stateDir, 'tasks', 't1.json'),
      JSON.stringify({
        task_id: 't1',
        project_id: 'p1',
        mode: 'implement',
        profile: 'standard',
        status: 'applied',
        verification_duration_ms: 4000,
        verify: {
          passed: true,
          snapshot_metrics: {
            workspace_files: 10,
            workspace_bytes: 1000,
            workspace_duration_ms: 100,
            shared_dirs: ['node_modules'],
            shared_files: 500,
            shared_bytes: 500000,
            shared_duration_ms: 1200,
            total_files: 510,
            total_bytes: 501000,
            total_duration_ms: 1300,
          },
        },
        run_attempts: [
          {
            id: '1.1',
            status: 'succeeded_pending_verify',
            duration_ms: 5000,
            verification_duration_ms: 4000,
            snapshot_metrics: {
              workspace_files: 10,
              workspace_bytes: 1000,
              workspace_duration_ms: 100,
              shared_dirs: ['node_modules'],
              shared_files: 500,
              shared_bytes: 500000,
              shared_duration_ms: 1200,
              total_files: 510,
              total_bytes: 501000,
              total_duration_ms: 1300,
            },
          },
        ],
        verify_runs: [
          {
            id: 'v1',
            status: 'verified_ready_to_apply',
            verification_duration_ms: 4000,
            snapshot_metrics: {
              workspace_files: 10,
              workspace_bytes: 1000,
              workspace_duration_ms: 100,
              shared_dirs: ['node_modules'],
              shared_files: 500,
              shared_bytes: 500000,
              shared_duration_ms: 1400,
              total_files: 510,
              total_bytes: 501000,
              total_duration_ms: 1500,
            },
          },
        ],
      }),
      'utf8'
    );

    // Only 2 verify samples so far -> cache_optimization_recommended must be false (requires >= 3)
    const rep2 = buildBenchmarkReport({ stateDir, projectId: 'p1' });
    assert.equal(rep2.snapshot_copy.verify.sample_count, 2);
    assert.equal(rep2.snapshot_copy.verify.cache_optimization_recommended, false);

    // Add 1 integration sample with shared_duration_ms = 1100 -> combined reaches 3 samples >= 1000ms
    fs.writeFileSync(
      path.join(stateDir, 'integrations', 'p1-1.json'),
      JSON.stringify({
        project_id: 'p1',
        report: {
          passed: true,
          cases: [{ duration_ms: 2000 }],
          snapshot_metrics: {
            workspace_files: 10,
            workspace_bytes: 1000,
            workspace_duration_ms: 100,
            shared_dirs: ['node_modules'],
            shared_files: 500,
            shared_bytes: 500000,
            shared_duration_ms: 1100,
            total_files: 510,
            total_bytes: 501000,
            total_duration_ms: 1200,
          },
        },
        confirm: { confirmed: true },
      }),
      'utf8'
    );

    const rep3 = buildBenchmarkReport({ stateDir, projectId: 'p1' });
    assert.equal(rep3.snapshot_copy.integration.sample_count, 1);
    assert.equal(rep3.snapshot_copy.combined.sample_count, 3);
    assert.equal(rep3.snapshot_copy.combined.shared_duration.p90_ms, 1400);
    assert.equal(rep3.snapshot_copy.combined.cache_optimization_recommended, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P3.2: comparison harness balances AB/BA schedule, pairs strictly, preserves null tokens, and verifies synthetic snapshot isolation', () => {
  const plan = planComparisonSchedule({ rounds: 3 });
  assert.equal(plan.total_trials, 18);
  const directFirstTotal = plan.schedule.filter((s) => s.order_in_round === 1 && s.arm === 'direct_codex').length;
  const orchFirstTotal = plan.schedule.filter((s) => s.order_in_round === 1 && s.arm === 'orchestrated_dual').length;
  assert.ok(Math.abs(directFirstTotal - orchFirstTotal) <= 1);

  const mkTrial = (overrides) => ({
    task_class: 'single_file_fix',
    round: 1,
    order_in_round: 1,
    arm: 'direct_codex',
    base_commit: 'abc1234',
    completed: true,
    timed_out: false,
    manual_interventions: 0,
    total_duration_ms: 10000,
    retry_count: 0,
    codex_input_tokens: 1000,
    codex_output_tokens: 200,
    antigravity_input_tokens: null,
    antigravity_output_tokens: null,
    handoff_bytes: null,
    ...overrides,
  });

  // Duplicate key must throw
  assert.throws(
    () => summarizeComparisonTrials([mkTrial({}), mkTrial({})]),
    /Duplicate trial key/
  );

  // Build 3 matched pairs for single_file_fix (direct faster -> direct_codex),
  // 3 matched pairs for cross_module_contract (orchestrated higher completion -> orchestrated_dual),
  // 3 matched pairs for failure_rework (within tie margin -> inconclusive),
  // plus 1 base_commit-mismatched round flagged in incomplete_pairs.
  const trials = [
    // single_file_fix: direct 100% @ 10s vs orch 100% @ 22s -> direct_codex
    ...[1, 2, 3].flatMap((r) => [
      mkTrial({ task_class: 'single_file_fix', round: r, order_in_round: r % 2 ? 1 : 2, arm: 'direct_codex', total_duration_ms: 10000 }),
      mkTrial({
        task_class: 'single_file_fix',
        round: r,
        order_in_round: r % 2 ? 2 : 1,
        arm: 'orchestrated_dual',
        total_duration_ms: 22000,
        codex_input_tokens: null,
        codex_output_tokens: null,
        handoff_bytes: 1200,
      }),
    ]),
    // cross_module_contract: direct 33% vs orch 100% -> orchestrated_dual
    ...[1, 2, 3].flatMap((r) => [
      mkTrial({
        task_class: 'cross_module_contract',
        round: r,
        order_in_round: r % 2 ? 2 : 1,
        arm: 'direct_codex',
        completed: r === 1,
        total_duration_ms: 30000,
      }),
      mkTrial({
        task_class: 'cross_module_contract',
        round: r,
        order_in_round: r % 2 ? 1 : 2,
        arm: 'orchestrated_dual',
        completed: true,
        total_duration_ms: 35000,
      }),
    ]),
    // failure_rework: both 100%, durations within 5% tie margin -> inconclusive
    ...[1, 2, 3].flatMap((r) => [
      mkTrial({ task_class: 'failure_rework', round: r, order_in_round: 1, arm: 'direct_codex', total_duration_ms: 20000 }),
      mkTrial({ task_class: 'failure_rework', round: r, order_in_round: 2, arm: 'orchestrated_dual', total_duration_ms: 20500 }),
    ]),
    // Round 4 with mismatched base_commit -> flagged as incomplete pair
    mkTrial({ task_class: 'failure_rework', round: 4, order_in_round: 1, arm: 'direct_codex', base_commit: 'aaa' }),
    mkTrial({ task_class: 'failure_rework', round: 4, order_in_round: 2, arm: 'orchestrated_dual', base_commit: 'bbb' }),
  ];

  const summary = summarizeComparisonTrials(trials);
  assert.equal(summary.classes.single_file_fix.verdict, 'direct_codex');
  assert.equal(summary.classes.single_file_fix.orchestrated_dual.codex_tokens.observed_n, 0);
  assert.equal(summary.classes.single_file_fix.orchestrated_dual.codex_tokens.missing_n, 3);
  assert.equal(summary.classes.single_file_fix.orchestrated_dual.codex_tokens.avg_total, null);
  assert.equal(summary.classes.cross_module_contract.verdict, 'orchestrated_dual');
  assert.equal(summary.classes.failure_rework.verdict, 'inconclusive');
  assert.equal(summary.incomplete_pairs.length, 1);
  assert.equal(summary.incomplete_pairs[0].reason, 'base_commit_mismatch');
  assert.equal(summary.auto_routing_decision_ready, false);

  // Synthetic snapshot benchmark verifies isolation and marks synthetic: true
  const bench = runSnapshotBenchmark({ fileCount: 20, sharedFileCount: 20, fileSizeBytes: 512 });
  assert.equal(bench.synthetic, true);
  assert.equal(bench.isolation_verified, true);
  assert.equal(bench.snapshot_metrics.workspace_files, 20);
  assert.equal(bench.snapshot_metrics.shared_files, 20);
});

test('P3.3: v1.3.0 release-audit fixes (atomic deep slot, compact secret redaction, verify_runs detail_ref, implement-only milestone estimate)', async () => {
  const { tmp, repoDir } = makeTempRepo();
  try {
    const stateDir = path.join(tmp, 'state');
    fs.mkdirSync(stateDir, { recursive: true });

    // 1. Atomic cross-project deep-run slot reservation prevents exceeding cap=1
    const r1 = reserveDeepRunSlot(stateDir, {
      maxDeepRuns24h: 1,
      approveElevated: false,
      reservationId: 'res-proj-a',
      taskId: 'task-a',
      profile: 'deep',
      model: 'gpt-6.2-astra',
      reasoningEffort: 'high',
    });
    assert.equal(r1.allowed, true);
    const r2 = reserveDeepRunSlot(stateDir, {
      maxDeepRuns24h: 1,
      approveElevated: false,
      reservationId: 'res-proj-b',
      taskId: 'task-b',
      profile: 'deep',
      model: 'gpt-6.2-astra',
      reasoningEffort: 'high',
    });
    assert.equal(r2.allowed, false);
    assert.equal(r2.quota.totals_24h.deep_runs, 1);
    releaseDeepRunSlot(stateDir, 'res-proj-a');
    const r3 = reserveDeepRunSlot(stateDir, {
      maxDeepRuns24h: 1,
      approveElevated: false,
      reservationId: 'res-proj-b-retry',
      taskId: 'task-b',
      profile: 'deep',
      model: 'gpt-6.2-astra',
      reasoningEffort: 'high',
    });
    assert.equal(r3.allowed, true);
    releaseDeepRunSlot(stateDir, 'res-proj-b-retry');

    // 2. Compact review redacts quoted Bearer & sk- credentials even without active API key
    const compactReview = buildCompactResult({
      record: {
        task_id: 'rev-secret',
        project_id: 'p1',
        mode: 'review',
        status: 'verified_ready_to_apply',
        final_text: 'Found leaked header Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abcdef123456 and sk-proj1234567890abcdef',
        run_attempts: [{ id: '1.1', detail_ref: '1.1', finished_at: '2026-12-01T10:00:00.000Z' }],
      },
    });
    assert.ok(!compactReview.review_excerpt.includes('eyJhbGciOiJIUzI1NiJ9'));
    assert.ok(!compactReview.review_excerpt.includes('sk-proj1234567890abcdef'));
    assert.ok(compactReview.review_excerpt.includes('[REDACTED]'));

    // 3. Compact status points detail_ref to newer standalone verify run (v1) instead of older 1.1
    const compactAfterVerify = buildCompactResult({
      record: {
        task_id: 'impl-verify',
        project_id: 'p1',
        mode: 'implement',
        status: 'verified_ready_to_apply',
        candidate_ref: 'abc',
        audit: { passed: true, changes: [] },
        verify: { passed: true, results: [] },
        run_attempts: [{ id: '1.1', detail_ref: '1.1', finished_at: '2026-12-01T10:00:00.000Z' }],
        verify_runs: [{ id: 'v1', detail_ref: 'v1', finished_at: '2026-12-01T10:05:00.000Z' }],
      },
    });
    assert.equal(compactAfterVerify.detail_ref.attempt_id, 'v1');
    assert.equal(compactAfterVerify.detail_ref.persisted, true);

    // 4. Implement-only project can estimate milestones without requiring 'review' mode permission
    const projectsConfig = {
      projects: [
        {
          project_id: 'impl-only',
          root_path: repoDir,
          allowed_modes: ['implement'],
          sandbox_mode: 'workspace-write',
          allowed_command_bins: [realRuntime.node_exe],
          shared_readonly_dirs: [],
        },
      ],
    };
    const est = await executeUsageEstimate(
      {
        project_id: 'impl-only',
        milestones: [{ name: 'M1', mode: 'implement', profile: 'standard' }],
      },
      { runtime: { ...realRuntime, state_dir: stateDir }, projectsConfig }
    );
    assert.equal(est.project_id, 'impl-only');
    assert.equal(est.milestones.length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
