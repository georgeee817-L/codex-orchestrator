import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { executeRunOrder, executeStatusTask, executeVerifyTask } from '../src/cli.mjs';
import { ORCH_ROOT } from '../src/config.mjs';
import { loadTestRuntime } from './helpers/test-runtime.mjs';
import { buildCompactResult, readAttemptDetail, validateAttemptId } from '../src/summary.mjs';
import { runGit } from '../src/workspace-manager.mjs';

const realRuntime = loadTestRuntime();

function createGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'app.mjs'), 'export const answer = 1;\n', 'utf8');
  fs.writeFileSync(
    path.join(dir, 'check.mjs'),
    `import { answer } from './app.mjs';
if (answer !== 42) {
  console.error('AssertionError: expected answer to equal 42 at app.mjs:1:14 (secret=sk-testsecretvalue1234567890)');
  for (let i = 0; i < 200; i++) console.log('noisy filler line ' + i + ' ' + 'x'.repeat(60));
  process.exit(1);
}
console.log('ALL_CHECKS_PASSED');
`,
    'utf8'
  );
  assert.equal(runGit(realRuntime.git_exe, dir, ['init', '-q']).status, 0);
  assert.equal(runGit(realRuntime.git_exe, dir, ['config', 'user.name', 'Test']).status, 0);
  assert.equal(runGit(realRuntime.git_exe, dir, ['config', 'user.email', 'test@local']).status, 0);
  assert.equal(runGit(realRuntime.git_exe, dir, ['add', '-A']).status, 0);
  assert.equal(runGit(realRuntime.git_exe, dir, ['commit', '-q', '-m', 'init']).status, 0);
  return runGit(realRuntime.git_exe, dir, ['rev-parse', 'HEAD']).stdout.trim();
}

function writeP2MockCodex(dir) {
  const mockPath = path.join(dir, 'mock-codex-p2.mjs');
  const script = `
import fs from 'node:fs';
import path from 'node:path';

let stdinData = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { stdinData += c; });
process.stdin.on('end', () => {
  const countFile = process.env.MOCK_CALL_COUNT_FILE;
  let callNum = 1;
  if (countFile) {
    const prev = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, 'utf8') || '0') : 0;
    callNum = prev + 1;
    fs.writeFileSync(countFile, String(callNum), 'utf8');
  }

  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr-p2-001' }));
  console.log(JSON.stringify({ type: 'turn.started' }));

  const behavior = process.env.MOCK_P2_MODE || 'implement_fail_then_pass';
  if (behavior === 'long_review') {
    const longReport = 'Conclusion: Found issue at src/cli.mjs:142.\\n' + 'Detailed evidence line.\\n'.repeat(500);
    console.log(JSON.stringify({ type: 'item.completed', item: { id: '1', type: 'agent_message', text: longReport } }));
    console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 50 } }));
    process.exitCode = 0;
    return;
  }
  if (behavior === 'rate_limit') {
    console.log(JSON.stringify({ type: 'error', message: '429 usage limit exceeded' }));
    process.exitCode = 1;
    return;
  }

  const target = path.join(process.cwd(), 'app.mjs');
  if (callNum === 1) {
    fs.writeFileSync(target, 'export const answer = 2;\\n', 'utf8');
    console.log(JSON.stringify({ type: 'item.completed', item: { id: '1', type: 'agent_message', text: 'First attempt updated app.mjs to 2' } }));
  } else {
    fs.writeFileSync(target, 'export const answer = 42;\\n', 'utf8');
    console.log(JSON.stringify({ type: 'item.completed', item: { id: '1', type: 'agent_message', text: 'Rework fixed app.mjs to 42' } }));
  }
  console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 50, output_tokens: 20 } }));
  process.exitCode = 0;
});
`;
  fs.writeFileSync(mockPath, script, 'utf8');
  return mockPath;
}

test('P2.1: failed first attempt and passing rework keep independent attempt details with redacted secrets and smaller compact payloads', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p2-summary-'));
  const stateDir = path.join(tmp, 'state');
  const repoDir = path.join(tmp, 'repo');
  const ordersDir = path.join(tmp, 'orders');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(ordersDir, { recursive: true });

  try {
    const head = createGitRepo(repoDir);
    const mockPath = writeP2MockCodex(tmp);
    const countFile = path.join(tmp, 'calls.txt');
    const { profiles: _p, quota: _q, ...rtBase } = realRuntime;
    const runtime = {
      ...rtBase,
      codex_exe: realRuntime.node_exe,
      codex_prefix_args: [mockPath],
      state_dir: stateDir,
      codex_env_extra: { MOCK_CALL_COUNT_FILE: countFile, MOCK_P2_MODE: 'implement_fail_then_pass' },
    };
    const projectsConfig = {
      projects: [
        {
          project_id: 'p2-proj',
          root_path: repoDir,
          allowed_modes: ['review', 'implement'],
          sandbox_mode: 'workspace-write',
          allowed_command_bins: [realRuntime.node_exe],
          allowed_prompt_roots: [tmp],
        },
      ],
    };

    const orderPath = path.join(ordersDir, 'T-P2-1.order.json');
    fs.writeFileSync(
      orderPath,
      JSON.stringify({
        task_id: 'T-P2-1',
        project_id: 'p2-proj',
        mode: 'implement',
        base_commit: head,
        profile: 'light',
        allowed_changes: { modify: ['app.mjs'], create: [], delete: [] },
        verify_commands: [{ name: 'unit_check', argv: [realRuntime.node_exe, 'check.mjs'] }],
        prompt: 'set answer to 42',
      }),
      'utf8'
    );

    // 1. First attempt fails verification
    const r1 = await executeRunOrder(orderPath, { runtime, projectsConfig });
    assert.equal(r1.record.status, 'verify_failed');
    const c1 = buildCompactResult(r1);
    assert.equal(c1.outcome, 'failed');
    assert.equal(c1.unverified, true);
    assert.equal(c1.failure_stage, 'verify');
    assert.equal(c1.failed_command.name, 'unit_check');
    assert.equal(c1.failed_command.exit_code, 1);
    assert.ok(c1.first_actionable_error.includes('AssertionError: expected answer to equal 42'));
    assert.equal(c1.first_actionable_error.includes('sk-testsecretvalue1234567890'), false);
    assert.ok(c1.file_locations.includes('app.mjs:1:14'));
    assert.equal(c1.detail_ref.attempt_id, '1.1');
    assert.equal(c1.detail_ref.persisted, true);
    assert.ok(
      Buffer.byteLength(JSON.stringify(c1), 'utf8') < Buffer.byteLength(JSON.stringify(r1), 'utf8'),
      'Compact summary must be strictly smaller than full result'
    );

    // 2. Rework succeeds
    fs.writeFileSync(
      orderPath,
      JSON.stringify({
        task_id: 'T-P2-1',
        project_id: 'p2-proj',
        mode: 'implement',
        base_commit: head,
        profile: 'light',
        rework: true,
        allowed_changes: { modify: ['app.mjs'], create: [], delete: [] },
        verify_commands: [{ name: 'unit_check', argv: [realRuntime.node_exe, 'check.mjs'] }],
        prompt: 'fix answer to 42',
      }),
      'utf8'
    );
    const r2 = await executeRunOrder(orderPath, { runtime, projectsConfig });
    assert.equal(r2.record.status, 'verified_ready_to_apply');
    const c2 = buildCompactResult(r2);
    assert.equal(c2.outcome, 'passed');
    assert.ok(c2.candidate_ref);
    assert.equal(c2.verify_summary.passed, true);
    assert.equal(c2.detail_ref.attempt_id, '2.1');

    // 3. Both 1.1 and 2.1 remain independently readable via executeStatusTask without launching Codex
    const d1 = executeStatusTask('T-P2-1', { runtime, attemptId: '1.1' });
    const d2 = executeStatusTask('T-P2-1', { runtime, attemptId: '2.1' });
    assert.equal(d1.ok, true);
    assert.equal(d1.detail.final_status, 'verify_failed');
    assert.equal(JSON.stringify(d1).includes('sk-testsecretvalue1234567890'), false);
    assert.equal(d2.ok, true);
    assert.equal(d2.detail.final_status, 'verified_ready_to_apply');
    assert.ok(d2.detail.candidate_ref);
    assert.equal(fs.readFileSync(countFile, 'utf8'), '2');

    // 4. Verify-only run stores v1 in verify_runs without incrementing launch_count
    const vRes = await executeVerifyTask('T-P2-1', { runtime, projectsConfig });
    assert.equal(vRes.record.status, 'verified_ready_to_apply');
    assert.equal(vRes.record.launch_count, 2);
    assert.equal(vRes.record.verify_runs.length, 1);
    assert.equal(vRes.record.verify_runs[0].id, 'v1');
    const dv1 = executeStatusTask('T-P2-1', { runtime, attemptId: 'v1' });
    assert.equal(dv1.ok, true);
    assert.equal(dv1.detail.kind, 'verify_only');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P2.2: MCP compact mode shrinks long reviews, preserves isError on failure, and validates attempt_id safely', async () => {
  assert.throws(() => validateAttemptId('../evil'), /Invalid attempt_id/);
  assert.throws(() => validateAttemptId('1.1/../../x'), /Invalid attempt_id/);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p2-mcp-'));
  const cfgDir = path.join(tmp, 'config');
  const stateDir = path.join(tmp, 'state');
  const repoDir = path.join(tmp, 'repo');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  let child;
  try {
    createGitRepo(repoDir);
    const mockPath = writeP2MockCodex(tmp);

    fs.writeFileSync(
      path.join(cfgDir, 'runtime.json'),
      JSON.stringify({
        node_exe: realRuntime.node_exe,
        git_exe: realRuntime.git_exe,
        codex_exe: realRuntime.node_exe,
        codex_prefix_args: [mockPath],
        codex_cli_version: '0.172.0-mock',
        windows_sandbox: 'elevated',
        state_dir: stateDir,
        codex_env_extra: { MOCK_P2_MODE: 'long_review' },
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(cfgDir, 'projects.json'),
      JSON.stringify({
        projects: [
          {
            project_id: 'p2-mcp-demo',
            root_path: repoDir,
            allowed_modes: ['review'],
            sandbox_mode: 'read-only',
            allowed_command_bins: [realRuntime.node_exe],
            allowed_prompt_roots: [tmp],
          },
        ],
      }),
      'utf8'
    );

    const adapterPath = path.join(ORCH_ROOT, 'src', 'mcp-adapter.mjs');
    child = spawn(
      realRuntime.node_exe,
      [adapterPath, '--config-dir', cfgDir, '--state-dir', stateDir],
      { cwd: ORCH_ROOT, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
    );

    const rl = readline.createInterface({ input: child.stdout });
    const pending = new Map();
    rl.on('line', (line) => {
      const msg = JSON.parse(line);
      const resolver = pending.get(msg.id);
      if (resolver) {
        pending.delete(msg.id);
        resolver(msg);
      }
    });

    const rpc = (id, method, params) =>
      new Promise((resolve) => {
        pending.set(id, resolve);
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });

    await rpc(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {} });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

    const compactCall = await rpc(2, 'tools/call', {
      name: 'codex_review',
      arguments: {
        task_id: 'T-P2-REV-LONG',
        project_id: 'p2-mcp-demo',
        profile: 'light',
        compact: true,
        prompt: 'long review',
      },
    });
    assert.equal(compactCall.result.isError, false, compactCall.result.content?.[0]?.text || 'unexpected MCP error');
    const compactText = compactCall.result.content[0].text;
    const compactBody = JSON.parse(compactText);
    assert.equal(compactBody.compact, true);
    assert.equal(compactBody.outcome, 'passed');
    assert.equal(compactBody.review_truncated, true);
    assert.ok(compactBody.review_total_bytes > 10000);
    assert.ok(compactBody.file_locations.includes('src/cli.mjs:142'));
    assert.equal(compactBody.detail_ref.attempt_id, '1.1');

    // On-demand detail lookup via codex_status returns full text
    const detailCall = await rpc(3, 'tools/call', {
      name: 'codex_status',
      arguments: { task_id: 'T-P2-REV-LONG', attempt_id: '1.1' },
    });
    assert.equal(detailCall.result.isError, false);
    const detailBody = JSON.parse(detailCall.result.content[0].text);
    assert.equal(detailBody.ok, true);
    assert.ok(detailBody.detail.final_text.length > 10000);
    assert.ok(Buffer.byteLength(compactText, 'utf8') < Buffer.byteLength(detailCall.result.content[0].text, 'utf8') / 4);

    // Missing attempt returns missing_detail=true + isError=true
    const missingCall = await rpc(4, 'tools/call', {
      name: 'codex_status',
      arguments: { task_id: 'T-P2-REV-LONG', attempt_id: '9.9' },
    });
    assert.equal(missingCall.result.isError, true);
    assert.equal(JSON.parse(missingCall.result.content[0].text).missing_detail, true);

    // Interrupted / blocked compact result sets unverified=true and preserves isError=true
    const interrupted = buildCompactResult({
      idempotent: false,
      busy: false,
      cooldown_blocked: true,
      fallback_hint: 'in cooldown',
    });
    assert.equal(interrupted.unverified, true);
    assert.equal(interrupted.outcome, 'interrupted_or_blocked');
    assert.equal(readAttemptDetail(stateDir, 'T-P2-REV-LONG', '8.8').missing_detail, true);
  } finally {
    if (child) child.kill();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
