import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { executeApplyTask, executeIntegrateProject, executeRunOrder } from '../../src/cli.mjs';
import { loadTestRuntime } from '../../tests/helpers/test-runtime.mjs';
import { confirmDelivery } from '../../src/integration-gate.mjs';
import { runGit } from '../../src/workspace-manager.mjs';

function writeDemoMockWorker(dir) {
  const mockPath = path.join(dir, 'demo-mock-worker.mjs');
  const script = `
import fs from 'node:fs';
import path from 'node:path';

let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { prompt += c; });
process.stdin.on('end', () => {
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'demo-thr-001' }));
  console.log(JSON.stringify({ type: 'turn.started' }));

  const step = process.env.DEMO_STEP;
  if (step === 'wo1_producer') {
    fs.writeFileSync(
      path.join(process.cwd(), 'src', 'producer.mjs'),
      'export function buildInvoice(items) {\\n  const totalCents = items.reduce((sum, x) => sum + x.cents, 0);\\n  return { currency: "USD", totalCents };\\n}\\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(process.cwd(), 'tests', 'producer.test.mjs'),
      'import assert from "node:assert/strict";\\nimport { buildInvoice } from "../src/producer.mjs";\\nconst inv = buildInvoice([{ cents: 1200 }, { cents: 350 }]);\\nassert.equal(inv.totalCents, 1550);\\nconsole.log("PRODUCER_UNIT_OK");\\n',
      'utf8'
    );
  } else if (step === 'wo2_consumer') {
    // Consumer assumes snake_case total_cents while Producer emits camelCase totalCents
    fs.writeFileSync(
      path.join(process.cwd(), 'src', 'consumer.mjs'),
      'export function formatInvoiceLabel(invoice) {\\n  if (typeof invoice?.total_cents !== "number") {\\n    throw new TypeError("CONTRACT_MISMATCH: expected numeric invoice.total_cents");\\n  }\\n  return "$" + (invoice.total_cents / 100).toFixed(2);\\n}\\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(process.cwd(), 'tests', 'consumer.test.mjs'),
      'import assert from "node:assert/strict";\\nimport { formatInvoiceLabel } from "../src/consumer.mjs";\\nassert.equal(formatInvoiceLabel({ total_cents: 1550 }), "$15.50");\\nconsole.log("CONSUMER_UNIT_OK");\\n',
      'utf8'
    );
  } else if (step === 'wo3_contract_fix') {
    fs.writeFileSync(
      path.join(process.cwd(), 'src', 'consumer.mjs'),
      'export function formatInvoiceLabel(invoice) {\\n  if (typeof invoice?.totalCents !== "number") {\\n    throw new TypeError("CONTRACT_MISMATCH: expected numeric invoice.totalCents");\\n  }\\n  return "$" + (invoice.totalCents / 100).toFixed(2);\\n}\\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(process.cwd(), 'tests', 'consumer.test.mjs'),
      'import assert from "node:assert/strict";\\nimport { formatInvoiceLabel } from "../src/consumer.mjs";\\nassert.equal(formatInvoiceLabel({ totalCents: 1550 }), "$15.50");\\nconsole.log("CONSUMER_UNIT_OK");\\n',
      'utf8'
    );
  } else {
    console.log(JSON.stringify({ type: 'error', message: 'Unknown DEMO_STEP: ' + step }));
    process.exit(1);
  }

  console.log(JSON.stringify({ type: 'item.completed', item: { id: '1', type: 'agent_message', text: 'Completed ' + step } }));
  console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 120, cached_input_tokens: 60, output_tokens: 40 } }));
  process.exit(0);
});
`;
  fs.writeFileSync(mockPath, script, 'utf8');
  return mockPath;
}

function initDemoRepo(repoDir, gitExe) {
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'tests'), { recursive: true });

  fs.writeFileSync(path.join(repoDir, 'src', 'producer.mjs'), 'export function buildInvoice() { return {}; }\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'src', 'consumer.mjs'), 'export function formatInvoiceLabel() { return ""; }\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'tests', 'producer.test.mjs'), 'console.log("INIT");\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'tests', 'consumer.test.mjs'), 'console.log("INIT");\n', 'utf8');
  fs.writeFileSync(
    path.join(repoDir, 'tests', 'integration.test.mjs'),
    `import assert from 'node:assert/strict';
import { buildInvoice } from '../src/producer.mjs';
import { formatInvoiceLabel } from '../src/consumer.mjs';

const invoice = buildInvoice([{ cents: 1200 }, { cents: 350 }]);
const label = formatInvoiceLabel(invoice);
assert.equal(label, '$15.50');
console.log('INTEGRATION_CONTRACT_OK:' + label);
`,
    'utf8'
  );

  assert.equal(runGit(gitExe, repoDir, ['init', '-q']).status, 0);
  assert.equal(runGit(gitExe, repoDir, ['config', 'user.name', 'Demo']).status, 0);
  assert.equal(runGit(gitExe, repoDir, ['config', 'user.email', 'demo@local']).status, 0);
  assert.equal(runGit(gitExe, repoDir, ['add', '-A']).status, 0);
  assert.equal(runGit(gitExe, repoDir, ['commit', '-q', '-m', 'initial scaffold']).status, 0);
  return runGit(gitExe, repoDir, ['rev-parse', 'HEAD']).stdout.trim();
}

export async function runContractMismatchDemo({ runtime = null } = {}) {
  const realRuntime = runtime || loadTestRuntime();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-orch-contract-demo-'));
  const repoDir = path.join(tmp, 'repo');
  const stateDir = path.join(tmp, 'state');
  const ordersDir = path.join(tmp, 'orders');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(ordersDir, { recursive: true });

  try {
    const initialHead = initDemoRepo(repoDir, realRuntime.git_exe);
    const mockWorker = writeDemoMockWorker(tmp);

    const makeRuntime = (demoStep) => ({
      node_exe: realRuntime.node_exe,
      git_exe: realRuntime.git_exe,
      codex_exe: realRuntime.node_exe,
      codex_prefix_args: [mockWorker],
      codex_cli_version: 'demo-mock-1.0',
      windows_sandbox: 'elevated',
      state_dir: stateDir,
      auth: { primary: 'chatgpt', allow_api_key_fallback: false, api_key_env_var: 'OPENAI_API_KEY' },
      quota: { default_cooldown_sec: 900, require_elevated_approval: true, max_deep_runs_24h: 4, sample_account_window: false },
      codex_env_extra: { DEMO_STEP: demoStep },
    });

    const projectsConfig = {
      projects: [
        {
          project_id: 'contract-demo',
          root_path: repoDir,
          allowed_modes: ['review', 'implement', 'integrate'],
          sandbox_mode: 'workspace-write',
          allowed_command_bins: [realRuntime.node_exe],
          allowed_prompt_roots: [tmp],
        },
      ],
    };

    const integrationSpecPath = path.join(ordersDir, 'integration.json');
    fs.writeFileSync(
      integrationSpecPath,
      JSON.stringify({
        integration_cases: [
          { name: 'producer_consumer_contract', argv: [realRuntime.node_exe, 'tests/integration.test.mjs'], timeout_sec: 30 },
        ],
      }),
      'utf8'
    );

    // Step 1: WO-1 Producer passes unit test and applies
    const wo1Path = path.join(ordersDir, 'WO-1-PRODUCER.order.json');
    fs.writeFileSync(
      wo1Path,
      JSON.stringify({
        task_id: 'WO-1-PRODUCER',
        project_id: 'contract-demo',
        mode: 'implement',
        base_commit: initialHead,
        profile: 'light',
        allowed_changes: { modify: ['src/producer.mjs', 'tests/producer.test.mjs'], create: [], delete: [] },
        verify_commands: [{ name: 'producer_unit', argv: [realRuntime.node_exe, 'tests/producer.test.mjs'] }],
        prompt: 'Implement invoice producer emitting totalCents',
      }),
      'utf8'
    );
    const wo1Run = await executeRunOrder(wo1Path, { runtime: makeRuntime('wo1_producer'), projectsConfig });
    assert.equal(wo1Run.record.status, 'verified_ready_to_apply');
    const wo1Apply = executeApplyTask('WO-1-PRODUCER', { runtime: makeRuntime('wo1_producer'), projectsConfig });
    assert.equal(wo1Apply.record.status, 'applied');
    assert.equal(runGit(realRuntime.git_exe, repoDir, ['add', '-A']).status, 0);
    assert.equal(runGit(realRuntime.git_exe, repoDir, ['commit', '-q', '-m', 'apply WO-1 producer']).status, 0);
    const headAfterWo1 = runGit(realRuntime.git_exe, repoDir, ['rev-parse', 'HEAD']).stdout.trim();

    // Step 2: WO-2 Consumer passes its own unit test (assuming total_cents) and applies
    const wo2Path = path.join(ordersDir, 'WO-2-CONSUMER.order.json');
    fs.writeFileSync(
      wo2Path,
      JSON.stringify({
        task_id: 'WO-2-CONSUMER',
        project_id: 'contract-demo',
        mode: 'implement',
        base_commit: headAfterWo1,
        profile: 'light',
        allowed_changes: { modify: ['src/consumer.mjs', 'tests/consumer.test.mjs'], create: [], delete: [] },
        verify_commands: [{ name: 'consumer_unit', argv: [realRuntime.node_exe, 'tests/consumer.test.mjs'] }],
        prompt: 'Implement invoice consumer formatting label',
      }),
      'utf8'
    );
    const wo2Run = await executeRunOrder(wo2Path, { runtime: makeRuntime('wo2_consumer'), projectsConfig });
    assert.equal(wo2Run.record.status, 'verified_ready_to_apply');
    const wo2Apply = executeApplyTask('WO-2-CONSUMER', { runtime: makeRuntime('wo2_consumer'), projectsConfig });
    assert.equal(wo2Apply.record.status, 'applied');
    assert.equal(runGit(realRuntime.git_exe, repoDir, ['add', '-A']).status, 0);
    assert.equal(runGit(realRuntime.git_exe, repoDir, ['commit', '-q', '-m', 'apply WO-2 consumer']).status, 0);
    const headAfterWo2 = runGit(realRuntime.git_exe, repoDir, ['rev-parse', 'HEAD']).stdout.trim();

    // Step 3: Cross-module integration gate MUST fail on the exact contract mismatch
    const gateFail = await executeIntegrateProject('contract-demo', integrationSpecPath, {
      runtime: makeRuntime('integrate_fail'),
      projectsConfig,
    });
    assert.equal(gateFail.report.passed, false);
    assert.equal(gateFail.confirm.confirmed, false);
    const failErrText = `${gateFail.report.cases[0]?.stderr_head || ''}\n${gateFail.report.cases[0]?.stderr_tail || ''}`;
    assert.ok(failErrText.includes('CONTRACT_MISMATCH: expected numeric invoice.total_cents'));

    // Step 4: WO-3 Contract fix aligns consumer with totalCents, passes unit test, and applies
    const wo3Path = path.join(ordersDir, 'WO-3-FIX.order.json');
    fs.writeFileSync(
      wo3Path,
      JSON.stringify({
        task_id: 'WO-3-FIX',
        project_id: 'contract-demo',
        mode: 'implement',
        base_commit: headAfterWo2,
        profile: 'light',
        allowed_changes: { modify: ['src/consumer.mjs', 'tests/consumer.test.mjs'], create: [], delete: [] },
        verify_commands: [{ name: 'consumer_unit', argv: [realRuntime.node_exe, 'tests/consumer.test.mjs'] }],
        prompt: 'Align consumer with producer totalCents contract',
      }),
      'utf8'
    );
    const wo3Run = await executeRunOrder(wo3Path, { runtime: makeRuntime('wo3_contract_fix'), projectsConfig });
    assert.equal(wo3Run.record.status, 'verified_ready_to_apply');
    const wo3Apply = executeApplyTask('WO-3-FIX', { runtime: makeRuntime('wo3_contract_fix'), projectsConfig });
    assert.equal(wo3Apply.record.status, 'applied');

    // Step 5: Identical integration gate now PASSES with confirmed digest
    const gatePass = await executeIntegrateProject('contract-demo', integrationSpecPath, {
      runtime: makeRuntime('integrate_pass'),
      projectsConfig,
    });
    assert.equal(gatePass.report.passed, true);
    assert.equal(gatePass.confirm.confirmed, true);
    assert.equal(gatePass.confirm.candidate_digest, gatePass.report.candidate_digest);

    // Step 6: Post-gate tamper on src/consumer.mjs causes confirmDelivery to REJECT
    fs.appendFileSync(path.join(repoDir, 'src', 'consumer.mjs'), '// post-gate tamper\n', 'utf8');
    const tamperConfirm = confirmDelivery({
      gitExe: realRuntime.git_exe,
      projectRoot: repoDir,
      integrationReport: gatePass.report,
    });
    assert.equal(tamperConfirm.confirmed, false);
    assert.equal(tamperConfirm.reason, 'candidate_digest_mismatch');
    assert.equal(tamperConfirm.expected, gatePass.report.candidate_digest);
    assert.notEqual(tamperConfirm.actual, tamperConfirm.expected);

    return {
      ok: true,
      steps: {
        wo1_producer_applied: wo1Apply.record.status === 'applied',
        wo2_consumer_applied: wo2Apply.record.status === 'applied',
        integration_caught_mismatch: !gateFail.report.passed,
        wo3_fix_applied: wo3Apply.record.status === 'applied',
        integration_passed_digest: gatePass.report.candidate_digest,
        post_gate_tamper_rejected: !tamperConfirm.confirmed && tamperConfirm.reason === 'candidate_digest_mismatch',
      },
    };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  runContractMismatchDemo()
    .then((summary) => {
      process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    })
    .catch((err) => {
      process.stderr.write(`${err?.stack || err}\n`);
      process.exitCode = 1;
    });
}
