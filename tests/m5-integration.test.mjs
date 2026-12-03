import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { executeApplyTask, executeIntegrateProject, executeVerifyTask } from '../src/cli.mjs';
import { loadTestRuntime } from './helpers/test-runtime.mjs';
import { computeCandidateIdentity, confirmDelivery, runIntegrationGate } from '../src/integration-gate.mjs';
import { acquireWorkspaceLock, releaseWorkspaceLock, runGit, writeTaskRecord } from '../src/workspace-manager.mjs';

const runtime = loadTestRuntime();
const gitExe = runtime.git_exe;

test('M5: catches producer/consumer mismatch, hashes gitignored files, runs in isolated snapshot, and respects locks', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm5-int-'));
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm5-state-'));
  try {
    fs.writeFileSync(path.join(dir, '.gitignore'), 'runtime.cfg.json\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'runtime.cfg.json'), '{"mode":"prod"}\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'producer.mjs'), 'export function produce() { return { user_id: 7 }; }\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'consumer.mjs'),
      'export function consume(p) { if (!("userId" in p)) throw new Error("missing userId"); return p.userId; }\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'integration.mjs'),
      'import { produce } from "./producer.mjs"; import { consume } from "./consumer.mjs"; console.log(consume(produce()));\n',
      'utf8'
    );
    assert.equal(runGit(gitExe, dir, ['init', '-q']).status, 0);
    assert.equal(runGit(gitExe, dir, ['config', 'user.name', 'Test']).status, 0);
    assert.equal(runGit(gitExe, dir, ['config', 'user.email', 'test@local']).status, 0);
    assert.equal(runGit(gitExe, dir, ['add', '-A']).status, 0);
    assert.equal(runGit(gitExe, dir, ['commit', '-q', '-m', 'init']).status, 0);

    const cases = [{ name: 'producer->consumer', argv: [runtime.node_exe, 'integration.mjs'] }];
    const failReport = await runIntegrationGate({
      gitExe,
      projectRoot: dir,
      integrationCases: cases,
      allowedCommandBins: [runtime.node_exe],
    });
    assert.equal(failReport.passed, false);
    assert.match(failReport.cases[0].stderr_tail, /missing userId/);
    assert.equal(confirmDelivery({ gitExe, projectRoot: dir, integrationReport: failReport }).confirmed, false);

    // Fix contract in producer.mjs -> integration passes & delivery confirmed
    fs.writeFileSync(path.join(dir, 'producer.mjs'), 'export function produce() { return { userId: 7 }; }\n', 'utf8');
    const passReport = await runIntegrationGate({
      gitExe,
      projectRoot: dir,
      integrationCases: cases,
      allowedCommandBins: [runtime.node_exe],
    });
    assert.equal(passReport.passed, true);
    assert.equal(confirmDelivery({ gitExe, projectRoot: dir, integrationReport: passReport }).confirmed, true);

    // Mutate gitignored config file -> computeCandidateIdentity & confirmDelivery MUST detect it!
    fs.writeFileSync(path.join(dir, 'runtime.cfg.json'), '{"mode":"hacked"}\n', 'utf8');
    const staleConfirm = confirmDelivery({ gitExe, projectRoot: dir, integrationReport: passReport });
    assert.equal(staleConfirm.confirmed, false);
    assert.equal(staleConfirm.reason, 'candidate_digest_mismatch');

    // Lock contention across verify / apply / integrate
    const projectsConfig = {
      projects: [
        {
          project_id: 'm5-proj',
          root_path: dir,
          allowed_modes: ['review', 'implement', 'integrate'],
          allowed_command_bins: [runtime.node_exe],
        },
      ],
    };
    const testRuntime = { ...runtime, state_dir: stateDir };
    writeTaskRecord(stateDir, {
      task_id: 'T-LOCKED',
      project_id: 'm5-proj',
      mode: 'implement',
      status: 'verified_ready_to_apply',
    });

    const lock = acquireWorkspaceLock(stateDir, 'm5-proj', 'OTHER-TASK');
    assert.equal(lock.acquired, true);

    const verifyBusy = await executeVerifyTask('T-LOCKED', { runtime: testRuntime, projectsConfig });
    assert.equal(verifyBusy.busy, true);

    const applyBusy = executeApplyTask('T-LOCKED', { runtime: testRuntime, projectsConfig });
    assert.equal(applyBusy.busy, true);

    const specPath = path.join(stateDir, 'spec.json');
    fs.writeFileSync(specPath, JSON.stringify({ integration_cases: cases }), 'utf8');
    const intBusy = await executeIntegrateProject('m5-proj', specPath, { runtime: testRuntime, projectsConfig });
    assert.equal(intBusy.busy, true);

    releaseWorkspaceLock(stateDir, 'm5-proj', 'OTHER-TASK', lock.run_token);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
