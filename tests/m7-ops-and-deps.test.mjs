import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { installPlugin } from '../scripts/setup.mjs';
import { ORCH_ROOT } from '../src/config.mjs';
import { loadTestRuntime } from './helpers/test-runtime.mjs';
import { runDoctor } from '../src/doctor.mjs';
import { confirmDelivery, runIntegrationGate } from '../src/integration-gate.mjs';
import { runVerifyCommands } from '../src/verifier-applier.mjs';
import {
  acquireWorkspaceLock,
  cleanupWorkspaces,
  prepareWorkspace,
  readTaskRecord,
  releaseWorkspaceLock,
  runGit,
  writeTaskRecord,
} from '../src/workspace-manager.mjs';

const realRuntime = loadTestRuntime();
const gitExe = realRuntime.git_exe;

function initRepo(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.writeFileSync(path.join(dir, 'index.mjs'), 'export const x = 1;\n', 'utf8');
  assert.equal(runGit(gitExe, dir, ['init', '-q']).status, 0);
  assert.equal(runGit(gitExe, dir, ['config', 'user.name', 'Test']).status, 0);
  assert.equal(runGit(gitExe, dir, ['config', 'user.email', 'test@local']).status, 0);
  assert.equal(runGit(gitExe, dir, ['add', '-A']).status, 0);
  assert.equal(runGit(gitExe, dir, ['commit', '-q', '-m', 'init']).status, 0);
  const head = runGit(gitExe, dir, ['rev-parse', 'HEAD']).stdout.trim();
  return { dir, head };
}

test('M7: cleanupWorkspaces dry-run, default safety, includeFailed, and running/reconcile protection', () => {
  const { dir: repo, head } = initRepo('m7-clean-repo-');
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm7-clean-state-'));
  const projectsConfig = {
    projects: [{ project_id: 'clean-proj', root_path: repo, allowed_modes: ['review', 'implement'] }],
  };
  try {
    const mk = (taskId, mode, status) => {
      const ws = prepareWorkspace({ gitExe, projectRoot: repo, stateDir, taskId, mode, baseCommit: head, allowDirtyTarget: true });
      writeTaskRecord(stateDir, {
        task_id: taskId,
        project_id: 'clean-proj',
        mode,
        base_commit: head,
        workspace_dir: ws.workspace_dir,
        status,
      });
      return ws.workspace_dir;
    };

    const wsApplied = mk('T-APPLIED', 'implement', 'applied');
    const wsReview = mk('T-REVIEW', 'review', 'verified_ready_to_apply');
    const wsVerifyFail = mk('T-VFAIL', 'implement', 'verify_failed');
    const wsRunning = mk('T-RUNNING', 'implement', 'running');
    const wsReconcile = mk('T-RECON', 'implement', 'unknown_needs_reconcile');

    const dry = cleanupWorkspaces({ gitExe, stateDir, projectsConfig, dryRun: true });
    assert.equal(dry.dry_run, true);
    assert.deepEqual(dry.candidates.map((c) => c.task_id).sort(), ['T-APPLIED', 'T-REVIEW']);
    assert.ok(fs.existsSync(wsApplied));

    const defRun = cleanupWorkspaces({ gitExe, stateDir, projectsConfig });
    assert.deepEqual(defRun.cleaned.map((c) => c.task_id).sort(), ['T-APPLIED', 'T-REVIEW']);
    assert.equal(fs.existsSync(wsApplied), false);
    assert.equal(fs.existsSync(wsReview), false);
    assert.ok(fs.existsSync(wsVerifyFail));
    assert.ok(fs.existsSync(wsRunning));
    assert.ok(fs.existsSync(wsReconcile));
    assert.ok(readTaskRecord(stateDir, 'T-APPLIED').workspace_cleaned_at);

    const incFail = cleanupWorkspaces({ gitExe, stateDir, projectsConfig, includeFailed: true });
    assert.deepEqual(incFail.cleaned.map((c) => c.task_id), ['T-VFAIL']);
    assert.equal(fs.existsSync(wsVerifyFail), false);
    // MUST still protect running and unknown_needs_reconcile
    assert.ok(fs.existsSync(wsRunning));
    assert.ok(fs.existsSync(wsReconcile));
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('M7: runDoctor reports ok on healthy setup and warns/fails on stale locks or reconcile tasks', () => {
  const { dir: repo } = initRepo('m7-doc-repo-');
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm7-doc-state-'));
  const pluginDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm7-doc-plugin-'));
  try {
    installPlugin({ nodeExe: realRuntime.node_exe, repoRoot: ORCH_ROOT, pluginBaseDir: pluginDir });
    const rt = { ...realRuntime, state_dir: stateDir };
    const pc = {
      projects: [
        {
          project_id: 'doc-proj',
          root_path: repo,
          allowed_modes: ['review', 'implement'],
          allowed_command_bins: [realRuntime.node_exe],
          allowed_prompt_roots: [ORCH_ROOT],
        },
      ],
    };

    const okDoc = runDoctor({ runtime: rt, projectsConfig: pc, repoRoot: ORCH_ROOT, pluginBaseDir: pluginDir });
    if (realRuntime.has_real_codex) {
      assert.equal(okDoc.health, 'ok');
    } else {
      assert.ok(okDoc.health === 'ok' || okDoc.health === 'warn', `Unexpected health without real Codex: ${okDoc.health}`);
    }
    assert.equal(okDoc.plugin.mcp_config_valid, true);

    // Inject unknown_needs_reconcile task + lock -> must report fail
    const lk = acquireWorkspaceLock(stateDir, 'doc-proj', 'T-BAD');
    assert.equal(lk.acquired, true);
    writeTaskRecord(stateDir, { task_id: 'T-BAD', project_id: 'doc-proj', status: 'unknown_needs_reconcile' });
    const badDoc = runDoctor({ runtime: rt, projectsConfig: pc, repoRoot: ORCH_ROOT, pluginBaseDir: pluginDir });
    assert.equal(badDoc.health, 'fail');
    assert.deepEqual(badDoc.state.reconcile_tasks, ['T-BAD']);

    // Cleanup lock reference in state
    writeTaskRecord(stateDir, { task_id: 'T-BAD', project_id: 'doc-proj', status: 'failed' });
    releaseWorkspaceLock(stateDir, 'doc-proj', 'T-BAD', lk.run_token);
  } finally {
    fs.rmSync(pluginDir, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('M7: MCP adapter emits notifications/progress when progressToken is provided', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm7-prog-'));
  const cfgDir = path.join(tmp, 'config');
  const stateDir = path.join(tmp, 'state');
  const { dir: repoDir } = initRepo('m7-prog-repo-');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  let child;
  try {
    const mockPath = path.join(tmp, 'mock-codex.mjs');
    fs.writeFileSync(
      mockPath,
      `
process.stdin.resume();
process.stdin.on('end', () => {
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr-prog-1' }));
  console.log(JSON.stringify({ type: 'turn.started' }));
  console.log(JSON.stringify({ type: 'item.started', item: { id: 'c1', type: 'command_execution', command: 'echo test' } }));
  console.log(JSON.stringify({ type: 'item.completed', item: { id: 'c1', type: 'command_execution', command: 'echo test', exit_code: 0 } }));
  console.log(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'PROGRESS_OK' } }));
  console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 5, output_tokens: 2 } }));
  process.exit(0);
});
`,
      'utf8'
    );

    fs.writeFileSync(
      path.join(cfgDir, 'runtime.json'),
      JSON.stringify({
        node_exe: realRuntime.node_exe,
        git_exe: realRuntime.git_exe,
        codex_exe: realRuntime.node_exe,
        codex_prefix_args: [mockPath],
        codex_cli_version: '0.172.0-mock',
        default_timeouts_sec: { review: 30, implement: 60 },
        state_dir: stateDir,
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(cfgDir, 'projects.json'),
      JSON.stringify({
        projects: [
          {
            project_id: 'prog-demo',
            root_path: repoDir,
            allowed_modes: ['review'],
            sandbox_mode: 'read-only',
            allowed_command_bins: [realRuntime.node_exe],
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
    const notifications = [];
    rl.on('line', (line) => {
      const msg = JSON.parse(line);
      if (msg.method === 'notifications/progress') {
        notifications.push(msg.params);
        return;
      }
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
    const listRes = await rpc(2, 'tools/list', {});
    const names = listRes.result.tools.map((t) => t.name);
    assert.ok(names.includes('codex_doctor'));
    assert.ok(names.includes('codex_cleanup'));

    const revRes = await rpc(3, 'tools/call', {
      name: 'codex_review',
      arguments: { task_id: 'T-MCP-PROG', project_id: 'prog-demo', prompt: 'check' },
      _meta: { progressToken: 'pt-1' },
    });
    assert.equal(revRes.result.isError, false);
    assert.ok(notifications.length >= 3, `Expected progress notifications, got ${notifications.length}`);
    assert.equal(notifications[0].progressToken, 'pt-1');

    child.stdin.end();
    await new Promise((r) => child.on('close', r));
  } finally {
    if (child) child.kill();
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('M7: shared_readonly_dirs mounts node_modules safely into verify and integration snapshots without harming projectRoot', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm7-deps-'));
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm7-deps-state-'));
  try {
    fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'app.mjs'),
      'import { magic } from "demo-lib"; export function val() { return magic; }\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'app.test.mjs'),
      'import assert from "node:assert/strict"; import { val } from "./app.mjs"; assert.equal(val(), 42);\n',
      'utf8'
    );
    assert.equal(runGit(gitExe, dir, ['init', '-q']).status, 0);
    assert.equal(runGit(gitExe, dir, ['config', 'user.name', 'Test']).status, 0);
    assert.equal(runGit(gitExe, dir, ['config', 'user.email', 'test@local']).status, 0);
    assert.equal(runGit(gitExe, dir, ['add', '-A']).status, 0);
    assert.equal(runGit(gitExe, dir, ['commit', '-q', '-m', 'init']).status, 0);
    const head = runGit(gitExe, dir, ['rev-parse', 'HEAD']).stdout.trim();

    // Create untracked/gitignored node_modules ONLY in projectRoot (not in worktree)
    const depDir = path.join(dir, 'node_modules', 'demo-lib');
    fs.mkdirSync(depDir, { recursive: true });
    fs.writeFileSync(path.join(depDir, 'package.json'), '{"name":"demo-lib","type":"module","main":"index.mjs"}\n', 'utf8');
    fs.writeFileSync(path.join(depDir, 'index.mjs'), 'export const magic = 42;\n', 'utf8');

    const { workspace_dir: ws } = prepareWorkspace({
      gitExe,
      projectRoot: dir,
      stateDir,
      taskId: 'T-DEPS-1',
      mode: 'implement',
      baseCommit: head,
    });
    assert.equal(fs.existsSync(path.join(ws, 'node_modules')), false);

    // Without shared_readonly_dirs, importing demo-lib inside snapshot fails; WITH it, passes!
    const verify = await runVerifyCommands({
      workspaceDir: ws,
      projectRoot: dir,
      sharedReadonlyDirs: ['node_modules'],
      verifyCommands: [{ name: 'unit-with-dep', argv: [realRuntime.node_exe, 'app.test.mjs'] }],
      allowedCommandBins: [realRuntime.node_exe],
    });
    assert.equal(verify.passed, true);

    const intReport = await runIntegrationGate({
      gitExe,
      projectRoot: dir,
      integrationCases: [{ name: 'int-with-dep', argv: [realRuntime.node_exe, 'app.test.mjs'] }],
      allowedCommandBins: [realRuntime.node_exe],
      sharedReadonlyDirs: ['node_modules'],
    });
    assert.equal(intReport.passed, true);

    const confirm = confirmDelivery({
      gitExe,
      projectRoot: dir,
      integrationReport: intReport,
      skipDirs: ['node_modules'],
    });
    assert.equal(confirm.confirmed, true);

    // Original node_modules in projectRoot MUST still be 100% intact after snapshot cleanup
    assert.equal(fs.readFileSync(path.join(depDir, 'index.mjs'), 'utf8'), 'export const magic = 42;\n');
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
