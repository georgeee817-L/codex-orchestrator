import { executeCancelTask } from '../src/cli.mjs';
import { acquireWorkspaceLock, updateLockPid, readLockHolder, releaseWorkspaceLock, writeTaskRecord } from '../src/workspace-manager.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { copySharedDirs } from '../src/verifier-applier.mjs';
import { normalizeRuntimePolicy } from '../src/policy.mjs';
import { checkRegisteredCommands } from '../src/mcp-adapter.mjs';
import { runCodex } from '../src/codex-runner.mjs';

test('MCP verification accepts only registered argument vectors', () => {
  const approved = [process.execPath, '--test', 'contract.test.mjs'];
  checkRegisteredCommands([{ argv: [...approved] }], [approved]);
  assert.throws(() => checkRegisteredCommands([{ argv: [process.execPath] }], [approved]));
  assert.throws(() => checkRegisteredCommands([]));
});

test('billing and approval policy require JSON booleans', () => {
  assert.throws(() => normalizeRuntimePolicy({ auth: { allow_api_key_fallback: 'false' } }), /boolean/);
  assert.throws(() => normalizeRuntimePolicy({ quota: { require_elevated_approval: 0 } }), /boolean/);
  assert.equal(normalizeRuntimePolicy({ auth: { allow_api_key_fallback: false } }).auth.allow_api_key_fallback, false);
});

test('dependency edits in the snapshot leave the registered project untouched', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-copy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const original = path.join(dir, 'project');
  const snapshot = path.join(dir, 'snapshot');
  fs.mkdirSync(path.join(original, 'deps'), { recursive: true });
  fs.mkdirSync(snapshot);
  fs.writeFileSync(path.join(original, 'deps', 'version'), '1');
  copySharedDirs({ projectRoot: original, snapDir: snapshot, sharedDirs: ['deps'] });
  fs.writeFileSync(path.join(snapshot, 'deps', 'version'), '2');
  assert.equal(fs.readFileSync(path.join(original, 'deps', 'version'), 'utf8'), '1');
});

test('an echoed worker credential is removed from results and progress', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-output-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const worker = path.join(dir, 'mock.cjs');
  fs.writeFileSync(worker, [
    'process.stdin.resume();',
    'process.stdin.on("end", () => {',
    '  const message = process.env.OPENAI_API_KEY;',
    '  console.error(message);',
    '  console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:message}}));',
    '  console.log(JSON.stringify({type:"turn.failed",error:{message}}));',
    '});'
  ].join('\n'));
  const fixture = 'temporary-unit-test-marker';
  const saved = process.env.ORCH_TEST_KEY;
  process.env.ORCH_TEST_KEY = fixture;
  t.after(() => { if (saved === undefined) delete process.env.ORCH_TEST_KEY; else process.env.ORCH_TEST_KEY = saved; });
  const progress = [];
  const result = await runCodex({ runtime: { codex_exe: process.execPath, codex_prefix_args: [worker] },
    order: { task_id: 'sample', mode: 'review', timeout_sec: 10 }, workspaceDir: dir,
    sandboxMode: 'read-only', promptText: 'fixture', auth: { method: 'api_key', api_key_env_var: 'ORCH_TEST_KEY' },
    onProgress: event => progress.push(event) });
  assert.equal(result.status, 'failed');
  assert.equal(result.final_text, '[REDACTED]');
  assert.equal(JSON.stringify([progress, result]).includes(fixture), false);
});

test('a repeated cancel targets only the current run and leaves its lock intact', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cancel-owner-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const task = 'sample';
  const project = 'test';
  const first = acquireWorkspaceLock(dir, project, task);
  writeTaskRecord(dir, { task_id: task, project_id: project, status: 'running' });
  updateLockPid(dir, project, task, first.run_token, 99999999);
  for (let i = 0; i < 2; i++) {
    assert.equal(executeCancelTask(task, { runtime: { state_dir: dir } }).cancel_requested, true);
  }
  assert.equal(readLockHolder(dir, project).run_token, first.run_token);
  assert.equal(fs.existsSync(path.join(dir, 'locks', first.run_token + '.cancel')), true);
  releaseWorkspaceLock(dir, project, task, first.run_token);
  const second = acquireWorkspaceLock(dir, project, task);
  assert.equal(fs.existsSync(path.join(dir, 'locks', second.run_token + '.cancel')), false);
});
