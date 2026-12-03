import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  computeWindowDelta,
  detectOverlappingChatgptAttempt,
  normalizeAccountWindow,
  readAccountRateLimits,
} from '../src/account-quota.mjs';
import { executeUsageEstimate } from '../src/cli.mjs';
import { loadTestRuntime } from './helpers/test-runtime.mjs';
import {
  backtestOrderEstimates,
  estimateOrderUsage,
  estimateProjectMilestones,
} from '../src/usage-estimate.mjs';
import { runGit, writeTaskRecord } from '../src/workspace-manager.mjs';

const realRuntime = loadTestRuntime();

function createGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.mjs'), 'export const x = 1;\n', 'utf8');
  assert.equal(runGit(realRuntime.git_exe, dir, ['init', '-q']).status, 0);
  assert.equal(runGit(realRuntime.git_exe, dir, ['config', 'user.name', 'Test']).status, 0);
  assert.equal(runGit(realRuntime.git_exe, dir, ['config', 'user.email', 'test@local']).status, 0);
  assert.equal(runGit(realRuntime.git_exe, dir, ['add', '-A']).status, 0);
  assert.equal(runGit(realRuntime.git_exe, dir, ['commit', '-q', '-m', 'init']).status, 0);
}

function writeMockAppServer(dir) {
  const mockPath = path.join(dir, 'mock-app-server.mjs');
  const script = `
import readline from 'node:readline';

const mode = process.env.MOCK_APP_SERVER_MODE || 'ok';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.id === 1) {
    process.stdout.write(JSON.stringify({ id: 1, result: { codexHome: 'C:\\\\secret\\\\home' } }) + '\\n');
    return;
  }
  if (msg.id === 2) {
    if (mode === 'timeout') return; // intentionally hang
    if (mode === 'rpc_error') {
      process.stdout.write(JSON.stringify({ id: 2, error: { code: -32000, message: 'secret C:\\\\secret\\\\home failure' } }) + '\\n');
      return;
    }
    const futurePrimary = Math.floor(Date.now() / 1000) + 7200;
    const futureSecondary = Math.floor(Date.now() / 1000) + 360000;
    process.stdout.write(JSON.stringify({
      id: 2,
      result: {
        ordinaryUsageAllowed: true,
        accountId: 'acct-secret-id-must-strip',
        rateLimits: {
          planType: 'plus',
          primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: futurePrimary },
          secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: futureSecondary },
        },
      },
    }) + '\\n');
    if (mode === 'hang_after_reply') {
      setInterval(() => {}, 1000);
    }
  }
});
`;
  fs.writeFileSync(mockPath, script, 'utf8');
  return mockPath;
}

test('P1.1: readAccountRateLimits strips PII, handles timeouts/errors safely, and computeWindowDelta excludes resets/API/overlap', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-acct-'));
  const stateDir = path.join(tmp, 'state');
  fs.mkdirSync(stateDir, { recursive: true });

  try {
    const mockPath = writeMockAppServer(tmp);

    // 1. Live reply + hung child exits cleanly and strips PII
    const snap = await readAccountRateLimits({
      runtime: {
        codex_exe: realRuntime.node_exe,
        codex_prefix_args: [mockPath],
        codex_env_extra: { MOCK_APP_SERVER_MODE: 'hang_after_reply' },
      },
      timeoutMs: 3000,
    });
    assert.equal(snap.ok, true);
    assert.equal(snap.primary.used_percent, 12);
    assert.equal(snap.primary.remaining_percent, 88);
    assert.equal(snap.secondary.used_percent, 40);
    assert.equal(JSON.stringify(snap).includes('acct-secret-id'), false);
    assert.equal(JSON.stringify(snap).includes('C:\\secret'), false);

    // 2. RPC error returns fixed code without leaking raw message
    const errSnap = await readAccountRateLimits({
      runtime: {
        codex_exe: realRuntime.node_exe,
        codex_prefix_args: [mockPath],
        codex_env_extra: { MOCK_APP_SERVER_MODE: 'rpc_error' },
      },
      timeoutMs: 3000,
    });
    assert.equal(errSnap.ok, false);
    assert.equal(errSnap.error, 'rpc_error');
    assert.equal(JSON.stringify(errSnap).includes('secret'), false);

    // 3. Timeout returns fixed code
    const toSnap = await readAccountRateLimits({
      runtime: {
        codex_exe: realRuntime.node_exe,
        codex_prefix_args: [mockPath],
        codex_env_extra: { MOCK_APP_SERVER_MODE: 'timeout' },
      },
      timeoutMs: 600,
    });
    assert.equal(toSnap.ok, false);
    assert.equal(toSnap.error, 'timeout');

    // 4. Window delta rules: same window vs crossed reset vs api_key vs concurrent overlap
    const futureA = Math.floor(Date.now() / 1000) + 10000;
    const futureB = futureA + 18000;
    const before = normalizeAccountWindow(
      {
        ordinaryUsageAllowed: true,
        rateLimits: {
          planType: 'plus',
          primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: futureA },
          secondary: { usedPercent: 50, windowDurationMins: 10080, resetsAt: futureB },
        },
      },
      '2026-12-01T10:00:00.000Z'
    );
    const afterSame = normalizeAccountWindow(
      {
        ordinaryUsageAllowed: true,
        rateLimits: {
          planType: 'plus',
          primary: { usedPercent: 14, windowDurationMins: 300, resetsAt: futureA },
          secondary: { usedPercent: 51, windowDurationMins: 10080, resetsAt: futureB },
        },
      },
      '2026-12-01T10:05:00.000Z'
    );
    const dOk = computeWindowDelta(before, afterSame, { authMethod: 'chatgpt', concurrentDetected: false });
    assert.equal(dOk.primary.delta_pct, 4);
    assert.equal(dOk.primary.calibratable, true);
    assert.equal(dOk.secondary.delta_pct, 1);
    assert.equal(dOk.secondary.calibratable, true);

    const dApi = computeWindowDelta(before, afterSame, { authMethod: 'api_key', concurrentDetected: false });
    assert.equal(dApi.primary.calibratable, false);
    assert.equal(dApi.primary.exclusion_reason, 'non_chatgpt_auth');

    const afterReset = normalizeAccountWindow(
      {
        ordinaryUsageAllowed: true,
        rateLimits: {
          planType: 'plus',
          primary: { usedPercent: 2, windowDurationMins: 300, resetsAt: futureA + 18000 },
          secondary: { usedPercent: 51, windowDurationMins: 10080, resetsAt: futureB },
        },
      },
      '2026-12-01T10:05:00.000Z'
    );
    const dCross = computeWindowDelta(before, afterReset, { authMethod: 'chatgpt', concurrentDetected: false });
    assert.equal(dCross.primary.crossed_reset, true);
    assert.equal(dCross.primary.delta_pct, null);
    assert.equal(dCross.primary.calibratable, false);
    assert.equal(dCross.secondary.calibratable, true);

    // Overlap detection catches an active/other ChatGPT attempt overlapping [10:00, 10:05]
    writeTaskRecord(stateDir, {
      task_id: 'other-running',
      project_id: 'other-proj',
      status: 'running',
      run_attempts: [{ id: '1.1', auth_method: 'chatgpt', started_at: '2026-12-01T10:02:00.000Z', finished_at: null }],
    });
    assert.equal(
      detectOverlappingChatgptAttempt(stateDir, {
        currentTaskId: 'my-task',
        currentAttemptId: '1.1',
        intervalStartIso: '2026-12-01T10:00:00.000Z',
        intervalEndIso: '2026-12-01T10:05:00.000Z',
      }),
      true
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P1.2: account feasibility handles sufficient, tight, insufficient, missing readings, zero-delta guard, and multi-milestone + holdout backtest', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-est-'));
  const stateDir = path.join(tmp, 'state');
  const repoDir = path.join(tmp, 'repo');
  fs.mkdirSync(stateDir, { recursive: true });

  try {
    createGitRepo(repoDir);
    const futureSec = Math.floor(Date.now() / 1000) + 20000;

    // Seed 4 chronological completed comparable review orders with calibrated window deltas
    const seeded = [
      { id: 'ord-1', tokens: 1000, pDelta: 4, sDelta: 1, start: '2026-12-01T01:00:00Z', end: '2026-12-01T01:05:00Z' },
      { id: 'ord-2', tokens: 1500, pDelta: 6, sDelta: 2, start: '2026-12-01T02:00:00Z', end: '2026-12-01T02:05:00Z' },
      { id: 'ord-3', tokens: 2000, pDelta: 8, sDelta: 2, start: '2026-12-01T03:00:00Z', end: '2026-12-01T03:05:00Z' },
      { id: 'ord-4', tokens: 1600, pDelta: 6, sDelta: 2, start: '2026-12-01T04:00:00Z', end: '2026-12-01T04:05:00Z' },
    ];
    for (const s of seeded) {
      writeTaskRecord(stateDir, {
        task_id: s.id,
        project_id: 'p1-proj',
        mode: 'review',
        status: 'verified_ready_to_apply',
        started_at: s.start,
        finished_at: s.end,
        run_attempts: [
          {
            id: '1.1',
            profile: 'standard',
            model: 'gpt-6.2-astra',
            reasoning_effort: 'medium',
            auth_method: 'chatgpt',
            started_at: s.start,
            finished_at: s.end,
            usage: { input_tokens: s.tokens - 100, output_tokens: 100 },
            account_window_delta: {
              primary: { delta_pct: s.pDelta, calibratable: true },
              secondary: { delta_pct: s.sDelta, calibratable: true },
            },
          },
        ],
      });
    }

    const mkWindow = (pUsed, sUsed, ordinary = true) =>
      normalizeAccountWindow({
        ordinaryUsageAllowed: ordinary,
        rateLimits: {
          planType: 'plus',
          primary: { usedPercent: pUsed, windowDurationMins: 300, resetsAt: futureSec },
          secondary: { usedPercent: sUsed, windowDurationMins: 10080, resetsAt: futureSec + 100000 },
        },
      });

    const baseQuery = {
      stateDir,
      projectId: 'p1-proj',
      mode: 'review',
      profile: 'standard',
      model: 'gpt-6.2-astra',
      reasoningEffort: 'medium',
      authMethod: 'chatgpt',
    };

    // 1. Sufficient
    const estSuff = estimateOrderUsage({ ...baseQuery, accountWindow: mkWindow(10, 20) });
    assert.equal(estSuff.account_quota_status, 'sufficient');
    assert.ok(estSuff.estimated_quota_pct.primary.estimated_pct.max > 0);

    // 2. Tight (primary remaining = 12%, max est ~ 9% + 10% headroom = 19% > 12%)
    const estTight = estimateOrderUsage({ ...baseQuery, accountWindow: mkWindow(88, 20) });
    assert.equal(estTight.account_quota_status, 'tight');
    assert.equal(estTight.limiting_window, 'primary');

    // 3. Insufficient (ordinaryUsageAllowed=false OR remaining < min)
    const estInsuff = estimateOrderUsage({ ...baseQuery, accountWindow: mkWindow(99, 20) });
    assert.equal(estInsuff.account_quota_status, 'insufficient');
    const estDisallowed = estimateOrderUsage({ ...baseQuery, accountWindow: mkWindow(10, 20, false) });
    assert.equal(estDisallowed.account_quota_status, 'insufficient');

    // 4. No account window readings -> unknown
    const estNoWin = estimateOrderUsage({ ...baseQuery, accountWindow: null });
    assert.equal(estNoWin.account_quota_status, 'unknown');

    // 5. Three 0%-delta samples must NOT produce false 'sufficient'
    const zeroState = path.join(tmp, 'zero-state');
    fs.mkdirSync(zeroState, { recursive: true });
    for (const i of [1, 2, 3]) {
      writeTaskRecord(zeroState, {
        task_id: `z-${i}`,
        project_id: 'p1-proj',
        mode: 'review',
        status: 'verified_ready_to_apply',
        run_attempts: [
          {
            id: '1.1',
            profile: 'standard',
            model: 'gpt-6.2-astra',
            reasoning_effort: 'medium',
            auth_method: 'chatgpt',
            started_at: '2026-12-01T01:00:00Z',
            finished_at: '2026-12-01T01:02:00Z',
            usage: { input_tokens: 500, output_tokens: 50 },
            account_window_delta: {
              primary: { delta_pct: 0, calibratable: true },
              secondary: { delta_pct: 0, calibratable: true },
            },
          },
        ],
      });
    }
    const estZero = estimateOrderUsage({ ...baseQuery, stateDir: zeroState, accountWindow: mkWindow(10, 20) });
    assert.equal(estZero.account_quota_status, 'unknown');
    assert.equal(estZero.estimated_quota_pct.primary.reason, 'unresolved_zero_pct_delta');

    // 6. Multi-milestone aggregation & bottleneck stage
    const projEst = estimateProjectMilestones({
      stateDir,
      projectId: 'p1-proj',
      accountWindow: mkWindow(85, 20), // primary remaining = 15% -> fits 1 review (~9% max), 2nd review hits bottleneck!
      milestones: [
        { name: 'stage2-review-1', mode: 'review', profile: 'standard' },
        { name: 'stage2-review-2', mode: 'review', profile: 'standard' },
      ],
      resolveMilestoneSpec: () => ({
        profile: 'standard',
        model: 'gpt-6.2-astra',
        reasoningEffort: 'medium',
        authMethod: 'chatgpt',
      }),
    });
    assert.equal(projEst.all_calibrated, true);
    assert.deepEqual(projEst.total_remaining_tokens, { min: 2000, max: 4000 });
    assert.deepEqual(projEst.completable_milestones, ['stage2-review-1']);
    assert.equal(projEst.first_bottleneck_stage, 'stage2-review-2');

    // 7. Mutual exclusion in executeUsageEstimate
    const projectsConfig = {
      projects: [
        {
          project_id: 'p1-proj',
          root_path: repoDir,
          allowed_modes: ['review', 'implement'],
          sandbox_mode: 'read-only',
          allowed_command_bins: [realRuntime.node_exe],
          allowed_prompt_roots: [tmp],
        },
      ],
    };
    await assert.rejects(
      () =>
        executeUsageEstimate(
          { project_id: 'p1-proj', mode: 'review', milestones: [{ name: 'm1', mode: 'review' }] },
          { runtime: { ...realRuntime, state_dir: stateDir }, projectsConfig }
        ),
      /not both/
    );

    // 8. Chronological leak-free backtest: ord-4 (1600) predicted from ord-1..ord-3 ([1000, 2000]) -> hit=true!
    const bt = backtestOrderEstimates(baseQuery);
    assert.equal(bt.evaluated_count, 1);
    assert.equal(bt.hit_rate, 1);
    assert.equal(bt.avg_width_tokens, 1000);
    assert.deepEqual(bt.evaluations[0].predicted_range, { min: 1000, max: 2000 });
    assert.equal(bt.evaluations[0].task_id, 'ord-4');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
