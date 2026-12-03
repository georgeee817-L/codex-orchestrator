import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildCodexArgs, runCodex } from '../src/codex-runner.mjs';
import { loadTestRuntime } from './helpers/test-runtime.mjs';

const realRuntime = loadTestRuntime();

function writeMockCodex(dir) {
  const mockPath = path.join(dir, 'mock-codex.mjs');
  const script = `
import { spawn } from 'node:child_process';
import fs from 'node:fs';

let stdinData = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { stdinData += c; });
process.stdin.on('end', () => {
  const scenario = process.env.MOCK_SCENARIO || 'ok';
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr-mock-123' }));
  console.log(JSON.stringify({ type: 'turn.started' }));
  if (scenario === 'ok') {
    console.log(JSON.stringify({ type: 'item.completed', item: { id: '1', type: 'agent_message', text: 'ECHO:' + stdinData.trim() } }));
    console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }));
    process.exit(0);
  } else if (scenario === 'transient_429_then_ok') {
    console.log(JSON.stringify({ type: 'error', message: 'Reconnecting after 429 rate limit' }));
    console.log(JSON.stringify({ type: 'item.completed', item: { id: '2', type: 'agent_message', text: 'DONE' } }));
    console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 12, output_tokens: 4 } }));
    process.exit(0);
  } else if (scenario === 'turn_failed') {
    console.log(JSON.stringify({ type: 'turn.failed', error: { message: 'model execution error' } }));
    process.exit(0);
  } else if (scenario === 'empty_review') {
    console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 5, output_tokens: 0 } }));
    process.exit(0);
  } else if (scenario === 'auth') {
    console.error('401 Unauthorized: login required');
    process.exit(1);
  } else if (scenario === 'rate') {
    console.log(JSON.stringify({ type: 'error', message: '429 rate limit exceeded' }));
    process.exit(1);
  } else if (scenario === 'hang_with_child') {
    const probe = process.env.MOCK_PROBE_FILE;
    const childCode = [
      'const fs = require("node:fs")',
      'const probe = process.argv[1]',
      'setTimeout(() => process.exit(0), 8000).unref()',
      'setInterval(() => {',
      '  if (fs.existsSync(probe + ".stop")) process.exit(0)',
      '  fs.appendFileSync(probe, "tick")',
      '}, 50)',
    ].join('\\n');
    spawn(process.execPath, ['-e', childCode, probe], { stdio: 'ignore' });
    setTimeout(() => process.exit(0), 8000).unref();
    setInterval(() => { if (fs.existsSync(probe + '.stop')) process.exit(0); }, 50);
  }
});
`;
  fs.writeFileSync(mockPath, script, 'utf8');
  return mockPath;
}

test('M3: UTF-8 stdin, transient 429 + turn.completed succeeds, turn.failed/empty review fail, and resume binds -C', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm3-test-'));
  try {
    const mockPath = writeMockCodex(tmp);
    const mockRuntime = {
      ...realRuntime,
      codex_exe: realRuntime.node_exe,
      codex_prefix_args: [mockPath],
      codex_env_extra: { MOCK_SCENARIO: 'ok' },
    };
    const prompt = `中文测试 '单引号' "双引号" $美元\n第二行`;

    const resOk = await runCodex({
      runtime: mockRuntime,
      order: { task_id: 'T-M3-1', mode: 'review', base_commit: 'abc1234', timeout_sec: 10 },
      sandboxMode: 'read-only',
      workspaceDir: tmp,
      promptText: prompt,
    });
    assert.equal(resOk.status, 'succeeded_pending_verify');
    assert.equal(resOk.session_id, 'thr-mock-123');
    assert.equal(resOk.final_text, `ECHO:${prompt}`);

    // Transient 429 warning followed by turn.completed exit 0 MUST succeed
    const resTransient = await runCodex({
      runtime: { ...mockRuntime, codex_env_extra: { MOCK_SCENARIO: 'transient_429_then_ok' } },
      order: { task_id: 'T-M3-T429', mode: 'review', base_commit: 'abc1234', timeout_sec: 10 },
      sandboxMode: 'read-only',
      workspaceDir: tmp,
      promptText: 'hi',
    });
    assert.equal(resTransient.status, 'succeeded_pending_verify');

    // turn.failed must fail even if exit 0
    const resTurnFailed = await runCodex({
      runtime: { ...mockRuntime, codex_env_extra: { MOCK_SCENARIO: 'turn_failed' } },
      order: { task_id: 'T-M3-TF', mode: 'review', base_commit: 'abc1234', timeout_sec: 10 },
      sandboxMode: 'read-only',
      workspaceDir: tmp,
      promptText: 'hi',
    });
    assert.equal(resTurnFailed.status, 'failed');
    assert.match(resTurnFailed.error_summary, /model execution error/);

    // Empty review output must fail
    const resEmptyRev = await runCodex({
      runtime: { ...mockRuntime, codex_env_extra: { MOCK_SCENARIO: 'empty_review' } },
      order: { task_id: 'T-M3-ER', mode: 'review', base_commit: 'abc1234', timeout_sec: 10 },
      sandboxMode: 'read-only',
      workspaceDir: tmp,
      promptText: 'hi',
    });
    assert.equal(resEmptyRev.status, 'failed');
    assert.match(resEmptyRev.error_summary, /empty_review_output/);

    // Non-finite timeout_sec must be rejected
    await assert.rejects(
      () =>
        runCodex({
          runtime: mockRuntime,
          order: { task_id: 'T-M3-BADTO', mode: 'review', base_commit: 'abc1234', timeout_sec: NaN },
          sandboxMode: 'read-only',
          workspaceDir: tmp,
          promptText: 'hi',
        }),
      /Invalid timeout_sec/
    );

    // Resume args must include -C <workspace_dir> before resume
    const resumeArgs = buildCodexArgs({
      runtime: realRuntime,
      order: { workspace_dir: tmp, session_id: 'thr-mock-123' },
      sandboxMode: 'workspace-write',
    });
    const cIdx = resumeArgs.indexOf('-C');
    const rIdx = resumeArgs.indexOf('resume');
    assert.ok(cIdx >= 0 && rIdx > cIdx && resumeArgs[cIdx + 1] === tmp);

    const resAuth = await runCodex({
      runtime: { ...mockRuntime, codex_env_extra: { MOCK_SCENARIO: 'auth' } },
      order: { task_id: 'T-M3-2', mode: 'review', base_commit: 'abc1234', timeout_sec: 10 },
      sandboxMode: 'read-only',
      workspaceDir: tmp,
      promptText: 'hi',
    });
    assert.equal(resAuth.status, 'auth_required');

    const resRate = await runCodex({
      runtime: { ...mockRuntime, codex_env_extra: { MOCK_SCENARIO: 'rate' } },
      order: { task_id: 'T-M3-3', mode: 'review', base_commit: 'abc1234', timeout_sec: 10 },
      sandboxMode: 'read-only',
      workspaceDir: tmp,
      promptText: 'hi',
    });
    assert.equal(resRate.status, 'rate_limited');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function setupTreeFixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm3-tree-'));
  const probeFile = path.join(tmp, 'probe.txt');
  const mockPath = writeMockCodex(tmp);
  t.after(async () => {
    fs.unwatchFile(probeFile);
    fs.writeFileSync(`${probeFile}.stop`, '');
    await new Promise(resolve => setTimeout(resolve, 150));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });
  return {
    tmp,
    probeFile,
    runtime: {
      ...realRuntime,
      codex_exe: realRuntime.node_exe,
      codex_prefix_args: [mockPath],
      codex_env_extra: { MOCK_SCENARIO: 'hang_with_child', MOCK_PROBE_FILE: probeFile },
    },
  };
}

async function assertTreeStopped(probeFile, result) {
  assert.equal(fs.existsSync(probeFile), true, 'Child did not start writing its heartbeat');
  const sizeAfterExit = fs.statSync(probeFile).size;
  assert.ok(sizeAfterExit > 0, 'Heartbeat file is empty');
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(fs.statSync(probeFile).size, sizeAfterExit, `Child kept writing (${result.status}): ${result.error_summary}`);
}

test('M3: timeout stops an observed child heartbeat', async t => {
  const { tmp, probeFile, runtime } = setupTreeFixture(t);
  const res = await runCodex({
    runtime,
    order: { task_id: 'T-M3-TIMEOUT', mode: 'review', base_commit: 'abc1234', timeout_sec: 2 },
    sandboxMode: 'read-only',
    workspaceDir: tmp,
    promptText: 'hang',
  });
  await assertTreeStopped(probeFile, res);
  assert.equal(res.status, 'timed_out', res.error_summary);
});

test('M3: AbortSignal stops an observed child heartbeat and validates resume preconditions', async t => {
  const { tmp, probeFile, runtime } = setupTreeFixture(t);
  const ac = new AbortController();
  fs.watchFile(probeFile, { interval: 20 }, stat => {
    if (stat.size > 0) ac.abort();
  });
  const res = await runCodex({
    runtime,
    order: { task_id: 'T-M3-ABORT', mode: 'review', base_commit: 'abc1234', timeout_sec: 3 },
    sandboxMode: 'read-only',
    workspaceDir: tmp,
    promptText: 'hang',
    signal: ac.signal,
  });
  await assertTreeStopped(probeFile, res);
  assert.equal(res.status, 'cancelled', res.error_summary);

  await assert.rejects(
    () => runCodex({
      runtime,
      order: { task_id: 'T-M3-RES', mode: 'implement', base_commit: 'abc1234', session_id: 'thr-1' },
      sandboxMode: 'workspace-write',
      workspaceDir: tmp,
      promptText: 'retry',
      prevRecord: { session_id: 'thr-1', workspace_dir: path.join(os.tmpdir(), 'm3-other-workspace'), base_commit: 'abc1234', mode: 'implement' },
    }),
    /workspace mismatch/
  );
});
