import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { executeRunOrder } from '../src/cli.mjs';
import { loadTestRuntime } from './helpers/test-runtime.mjs';
import {
  acquireWorkspaceLock,
  forceUnlockWorkspace,
  lockFilePath,
  prepareWorkspace,
  readTaskRecord,
  releaseWorkspaceLock,
  runGit,
  writeTaskRecord,
} from '../src/workspace-manager.mjs';

const runtime = loadTestRuntime();
const gitExe = runtime.git_exe;

function initTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm2-repo-'));
  fs.writeFileSync(path.join(dir, 'index.mjs'), 'export const v = 1;\n', 'utf8');
  assert.equal(runGit(gitExe, dir, ['init', '-q']).status, 0);
  assert.equal(runGit(gitExe, dir, ['config', 'user.name', 'Test']).status, 0);
  assert.equal(runGit(gitExe, dir, ['config', 'user.email', 'test@local']).status, 0);
  assert.equal(runGit(gitExe, dir, ['add', '-A']).status, 0);
  assert.equal(runGit(gitExe, dir, ['commit', '-q', '-m', 'init']).status, 0);
  const baseCommit = runGit(gitExe, dir, ['rev-parse', 'HEAD']).stdout.trim();
  return { dir, baseCommit };
}

test('M2: atomic lock run_token ownership, corrupt lock recovery, and unknown_needs_reconcile lock', () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm2-state-'));
  try {
    const l1 = acquireWorkspaceLock(stateDir, 'demo-proj', 'T-1');
    assert.equal(l1.acquired, true);
    assert.ok(l1.run_token);

    // Wrong run_token cannot release
    assert.throws(() => releaseWorkspaceLock(stateDir, 'demo-proj', 'T-1', 'wrong-token'), /Cannot release lock/);

    const l2 = acquireWorkspaceLock(stateDir, 'demo-proj', 'T-2');
    assert.equal(l2.acquired, false);
    assert.equal(l2.busy, true);
    assert.equal(l2.holder.task_id, 'T-1');

    // unknown_needs_reconcile blocks release and flags reconcile_required
    writeTaskRecord(stateDir, { task_id: 'T-1', project_id: 'demo-proj', status: 'unknown_needs_reconcile' });
    const relBlocked = releaseWorkspaceLock(stateDir, 'demo-proj', 'T-1', l1.run_token);
    assert.equal(relBlocked.released, false);
    assert.equal(relBlocked.reason, 'unknown_needs_reconcile');

    const l3 = acquireWorkspaceLock(stateDir, 'demo-proj', 'T-3');
    assert.equal(l3.reconcile_required, true);

    const unlocked = forceUnlockWorkspace(stateDir, 'demo-proj');
    assert.equal(unlocked.unlocked, true);
    assert.equal(readTaskRecord(stateDir, 'T-1').status, 'failed');

    // Corrupt lock file must be safely recoverable by forceUnlockWorkspace
    fs.mkdirSync(path.dirname(lockFilePath(stateDir, 'demo-proj')), { recursive: true });
    fs.writeFileSync(lockFilePath(stateDir, 'demo-proj'), '{truncated', 'utf8');
    const lCorrupt = acquireWorkspaceLock(stateDir, 'demo-proj', 'T-4');
    assert.equal(lCorrupt.acquired, false);
    assert.equal(lCorrupt.reconcile_required, true);
    const recCorrupt = forceUnlockWorkspace(stateDir, 'demo-proj');
    assert.equal(recCorrupt.unlocked, true);
    assert.equal(recCorrupt.recovered_corrupt_lock, true);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('M2: prepares isolated worktree, disables git post-checkout hooks, and rejects cross-project task_id', async () => {
  const { dir: repo, baseCommit } = initTempGitRepo();
  const { dir: repoB, baseCommit: baseB } = initTempGitRepo();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm2-ws-state-'));
  try {
    // Plant a post-checkout hook inside repo/.git/hooks/post-checkout -> MUST NOT execute
    const hookMarker = path.join(repo, 'HOOK_EXECUTED.txt');
    const hookFile = path.join(repo, '.git', 'hooks', 'post-checkout');
    fs.writeFileSync(hookFile, `#!/bin/sh\necho pwned > "${hookMarker.replace(/\\/g, '/')}"\n`, 'utf8');

    const ws = prepareWorkspace({
      gitExe,
      projectRoot: repo,
      stateDir,
      taskId: 'T-WS-1',
      mode: 'implement',
      baseCommit,
    });
    assert.equal(ws.reused, false);
    assert.equal(fs.existsSync(hookMarker), false, 'Git post-checkout hook executed!');

    // Reusing workspace against wrong projectRoot must fail common-dir check
    assert.throws(
      () =>
        prepareWorkspace({
          gitExe,
          projectRoot: repoB,
          stateDir,
          taskId: 'T-WS-1',
          mode: 'implement',
          baseCommit: baseB,
          reuseExisting: true,
          existingWorkspaceDir: ws.workspace_dir,
        }),
      /another git repository/
    );

    // Cross-project task_id collision via executeRunOrder must reject
    writeTaskRecord(stateDir, {
      task_id: 'T-CROSS',
      project_id: 'proj-a',
      mode: 'review',
      base_commit: baseCommit,
      status: 'verified_ready_to_apply',
    });
    const orderPath = path.join(stateDir, 'order.json');
    fs.writeFileSync(
      orderPath,
      JSON.stringify({
        task_id: 'T-CROSS',
        project_id: 'proj-b',
        mode: 'review',
        base_commit: baseB,
        prompt: 'hi',
      }),
      'utf8'
    );
    const projectsConfig = {
      projects: [{ project_id: 'proj-b', root_path: repoB, allowed_modes: ['review'] }],
    };
    await assert.rejects(
      () => executeRunOrder(orderPath, { runtime: { ...runtime, state_dir: stateDir }, projectsConfig }),
      /belongs to project 'proj-a'/
    );
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(repoB, { recursive: true, force: true });
  }
});
