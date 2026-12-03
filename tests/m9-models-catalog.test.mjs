import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { executeRunOrder } from '../src/cli.mjs';
import { buildCodexArgs, classifyFailure } from '../src/codex-runner.mjs';
import { ORCH_ROOT } from '../src/config.mjs';
import { loadTestRuntime } from './helpers/test-runtime.mjs';
import { runDoctor } from '../src/doctor.mjs';
import {
  assertValidEffort,
  discoverCodexModels,
  normalizeModelAliases,
  parseCodexModelsJson,
  resolveModelAlias,
  validateModelSlug,
} from '../src/models.mjs';
import { getQuotaStatus, quotaStatePath, readQuotaState, resolveExecutionProfile } from '../src/policy.mjs';
import { runGit } from '../src/workspace-manager.mjs';

const realRuntime = loadTestRuntime();

function createGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.mjs'), 'export const v = 1;\n', 'utf8');
  assert.equal(runGit(realRuntime.git_exe, dir, ['init', '-q']).status, 0);
  assert.equal(runGit(realRuntime.git_exe, dir, ['config', 'user.name', 'Test']).status, 0);
  assert.equal(runGit(realRuntime.git_exe, dir, ['config', 'user.email', 'test@local']).status, 0);
  assert.equal(runGit(realRuntime.git_exe, dir, ['add', '-A']).status, 0);
  assert.equal(runGit(realRuntime.git_exe, dir, ['commit', '-q', '-m', 'init']).status, 0);
  return runGit(realRuntime.git_exe, dir, ['rev-parse', 'HEAD']).stdout.trim();
}

function writeModelsMockCodex(dir) {
  const mockPath = path.join(dir, 'mock-codex-models.mjs');
  const script = `
const args = process.argv.slice(2);
if (args[0] === 'debug' && args[1] === 'models') {
  const isBundled = args.includes('--bundled');
  const mode = process.env.MOCK_MODELS_MODE || 'live_and_bundled';
  if (!isBundled && mode === 'live_fail') {
    process.stderr.write('Error: Failed to read config file\\n');
    process.exit(1);
  }
  if (mode === 'all_fail') {
    process.stderr.write('not supported\\n');
    process.exit(1);
  }
  const payload = {
    models: [
      {
        slug: 'gpt-6.2-sol',
        display_name: 'GPT-6.2-Sol',
        description: 'Fast coding model',
        visibility: 'list',
        priority: 1,
        supported_in_api: true,
        context_window: 500000,
        default_reasoning_level: 'low',
        supported_reasoning_levels: [
          { effort: 'low' }, { effort: 'medium' }, { effort: 'high' }, { effort: 'xhigh' }, { effort: 'max' }, { effort: 'ultra' }
        ],
        model_messages: { huge: 'strip_me' }
      },
      {
        slug: 'gpt-6.2-astra',
        display_name: 'GPT-6.2-Astra',
        description: 'Most capable model',
        visibility: 'list',
        priority: 2,
        supported_in_api: true,
        context_window: 272000,
        default_reasoning_level: 'low',
        supported_reasoning_levels: [
          { effort: 'high' }, { effort: 'xhigh' }, { effort: 'max' }, { effort: 'ultra' }
        ]
      },
      {
        slug: 'codex-hidden-internal',
        display_name: 'Hidden Model',
        visibility: 'hide',
        priority: 20,
        supported_reasoning_levels: [{ effort: 'medium' }]
      }
    ]
  };
  process.stdout.write('WARNING: benign banner\\n' + JSON.stringify(payload) + '\\n');
  process.exit(0);
}

let stdinData = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { stdinData += c; });
process.stdin.on('end', () => {
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr-m9-001' }));
  console.log(JSON.stringify({ type: 'turn.started' }));
  if (process.env.MOCK_UNSUPPORTED_MODEL === '1') {
    console.log(JSON.stringify({ type: 'error', message: "The 'gpt-99-unknown' model is not supported when using Codex with a ChatGPT account." }));
    process.exit(1);
  }
  console.log(JSON.stringify({ type: 'item.completed', item: { id: '1', type: 'agent_message', text: 'OK:' + stdinData.trim() } }));
  console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 12, output_tokens: 4 } }));
  process.exit(0);
});
`;
  fs.writeFileSync(mockPath, script, 'utf8');
  return mockPath;
}

test('M9.1: validateModelSlug, normalizeModelAliases, and resolveModelAlias accept slugs/aliases and reject invalid input', () => {
  assert.equal(validateModelSlug('gpt-6.2-sol'), 'gpt-6.2-sol');
  assert.equal(validateModelSlug('  gpt-6.2-astra  '), 'gpt-6.2-astra');
  assert.throws(() => validateModelSlug('--bad-flag'), /Invalid model slug/);
  assert.throws(() => validateModelSlug('bad model'), /Invalid model slug/);
  assert.throws(() => validateModelSlug('bad\nline'), /Invalid model slug/);

  const aliases = normalizeModelAliases({ custom: 'gpt-6.1-terra' });
  assert.equal(aliases.sol, 'gpt-6.2-sol');
  assert.equal(aliases.astra, 'gpt-6.2-astra');
  assert.equal(aliases.custom, 'gpt-6.1-terra');

  assert.equal(resolveModelAlias('sol', aliases), 'gpt-6.2-sol');
  assert.equal(resolveModelAlias('ASTRA', aliases), 'gpt-6.2-astra');
  assert.equal(resolveModelAlias('custom', aliases), 'gpt-6.1-terra');
  assert.equal(resolveModelAlias('gpt-6-luna', aliases), 'gpt-6-luna');
  assert.equal(resolveModelAlias(null, aliases), null);
});

test('M9.2: reasoning effort unlocks max, blocks ultra, and passes resolved model to Codex CLI args', () => {
  assert.equal(assertValidEffort('max'), 'max');
  assert.throws(
    () => assertValidEffort('ultra', 'test context'),
    /Reasoning effort 'ultra' is disabled by orchestrator policy/
  );

  const deepMax = resolveExecutionProfile({
    runtime: {},
    order: { mode: 'review', profile: 'deep', reasoning_effort: 'max' },
  });
  assert.equal(deepMax.model, 'gpt-6.2-astra');
  assert.equal(deepMax.reasoning_effort, 'max');

  const aliased = resolveExecutionProfile({
    runtime: {},
    order: { mode: 'implement', profile: 'light', model: 'astra', reasoning_effort: 'max' },
  });
  assert.equal(aliased.model, 'gpt-6.2-astra');
  assert.equal(aliased.reasoning_effort, 'max');

  assert.throws(
    () => resolveExecutionProfile({ runtime: {}, order: { mode: 'review', reasoning_effort: 'ultra' } }),
    /disabled by orchestrator policy/
  );

  const cliArgs = buildCodexArgs({
    runtime: realRuntime,
    order: { workspace_dir: ORCH_ROOT, model: 'gpt-6.2-sol', reasoning_effort: 'max' },
    sandboxMode: 'read-only',
  });
  assert.ok(cliArgs.includes('-m'));
  assert.equal(cliArgs[cliArgs.indexOf('-m') + 1], 'gpt-6.2-sol');
  assert.ok(cliArgs.includes('model_reasoning_effort="max"'));

  assert.throws(
    () => buildCodexArgs({ runtime: realRuntime, order: { workspace_dir: ORCH_ROOT, reasoning_effort: 'ultra' }, sandboxMode: 'read-only' }),
    /disabled by orchestrator policy/
  );
});

test('M9.3: parseCodexModelsJson & discoverCodexModels parse real bundled catalog, strip model_messages, and handle fallback', () => {
  if (realRuntime.has_real_codex) {
    const realCatalog = discoverCodexModels({ runtime: realRuntime, bundledOnly: true });
    assert.equal(realCatalog.ok, true);
    assert.equal(realCatalog.source, 'bundled');
    const slugs = realCatalog.models.map((m) => m.slug);
    assert.ok(slugs.includes('gpt-6.2-sol'), 'Real Codex bundled catalog must include gpt-6.2-sol');
    assert.ok(slugs.includes('gpt-6.2-astra'), 'Real Codex bundled catalog must include gpt-6.2-astra');
    const sol = realCatalog.models.find((m) => m.slug === 'gpt-6.2-sol');
    assert.equal('model_messages' in sol, false);
    assert.ok(sol.supported_reasoning_levels.includes('max'));
    assert.equal(sol.supported_reasoning_levels.includes('ultra'), false);
    assert.ok(sol.blocked_reasoning_levels.includes('ultra'));
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm9-cat-'));
  try {
    const mockCodex = writeModelsMockCodex(tmp);
    const liveFailFallback = discoverCodexModels({
      runtime: { codex_exe: realRuntime.node_exe, codex_prefix_args: [mockCodex] },
    });
    // Without MOCK_MODELS_MODE live succeeds; test parseCodexModelsJson on warning-prefixed JSON too
    assert.equal(liveFailFallback.ok, true);
    assert.equal(liveFailFallback.source, 'live');
    assert.equal(liveFailFallback.hidden_count, 1);

    const prevMode = process.env.MOCK_MODELS_MODE;
    process.env.MOCK_MODELS_MODE = 'live_fail';
    try {
      const fb = discoverCodexModels({
        runtime: { codex_exe: realRuntime.node_exe, codex_prefix_args: [mockCodex] },
      });
      assert.equal(fb.ok, true);
      assert.equal(fb.source, 'bundled_fallback');
      assert.ok(fb.live_error);

      process.env.MOCK_MODELS_MODE = 'all_fail';
      const unavail = discoverCodexModels({
        runtime: { codex_exe: realRuntime.node_exe, codex_prefix_args: [mockCodex] },
      });
      assert.equal(unavail.ok, false);
      assert.equal(unavail.source, 'unavailable');
    } finally {
      if (prevMode === undefined) delete process.env.MOCK_MODELS_MODE;
      else process.env.MOCK_MODELS_MODE = prevMode;
    }

    assert.equal(parseCodexModelsJson('plain text without json').ok, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M9.4: model_unsupported does not consume code retries and quota_state logs model and reasoning_effort', async () => {
  assert.equal(
    classifyFailure("ERROR: The 'gpt-99-unknown' model is not supported when using Codex with a ChatGPT account.", 1, false, false),
    'model_unsupported'
  );

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm9-unsup-'));
  const stateDir = path.join(tmp, 'state');
  const repoDir = path.join(tmp, 'repo');
  const ordersDir = path.join(tmp, 'orders');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(ordersDir, { recursive: true });

  try {
    const head = createGitRepo(repoDir);
    const mockPath = writeModelsMockCodex(tmp);
    const projectsConfig = {
      projects: [
        {
          project_id: 'm9-proj',
          root_path: repoDir,
          allowed_modes: ['review'],
          sandbox_mode: 'read-only',
          allowed_command_bins: [realRuntime.node_exe],
          allowed_prompt_roots: [tmp],
        },
      ],
    };

    const failRuntime = {
      ...realRuntime,
      codex_exe: realRuntime.node_exe,
      codex_prefix_args: [mockPath],
      state_dir: stateDir,
      codex_env_extra: { MOCK_UNSUPPORTED_MODEL: '1' },
    };
    const orderPath = path.join(ordersDir, 'T-M9-UNSUP.order.json');
    fs.writeFileSync(
      orderPath,
      JSON.stringify({
        task_id: 'T-M9-UNSUP',
        project_id: 'm9-proj',
        mode: 'review',
        base_commit: head,
        model: 'gpt-99-unknown',
        reasoning_effort: 'max',
        approve_elevated: true,
        max_code_retries: 0,
        prompt: 'test unsupported model',
      }),
      'utf8'
    );

    const res1 = await executeRunOrder(orderPath, { runtime: failRuntime, projectsConfig });
    assert.equal(res1.record.status, 'model_unsupported');
    assert.equal(res1.record.retry_count, 0);

    // Rework with valid model must NOT be blocked by max_code_retries=0
    const okRuntime = {
      ...failRuntime,
      codex_env_extra: { MOCK_UNSUPPORTED_MODEL: '0' },
    };
    fs.writeFileSync(
      orderPath,
      JSON.stringify({
        task_id: 'T-M9-UNSUP',
        project_id: 'm9-proj',
        mode: 'review',
        base_commit: head,
        rework: true,
        model: 'sol',
        reasoning_effort: 'max',
        approve_elevated: true,
        max_code_retries: 0,
        prompt: 'rework with supported model',
      }),
      'utf8'
    );
    const res2 = await executeRunOrder(orderPath, { runtime: okRuntime, projectsConfig });
    assert.equal(res2.record.status, 'verified_ready_to_apply');
    assert.equal(res2.record.model, 'gpt-6.2-sol');
    assert.equal(res2.record.reasoning_effort, 'max');
    assert.equal(res2.record.retry_count, 0);

    const qState = readQuotaState(stateDir);
    assert.equal(fs.existsSync(quotaStatePath(stateDir)), true);
    const lastRun = qState.recent_runs[qState.recent_runs.length - 1];
    assert.equal(lastRun.model, 'gpt-6.2-sol');
    assert.equal(lastRun.reasoning_effort, 'max');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M9.5: MCP adapter exposes codex_list_models, max effort enum (no ultra), and model_unsupported isError', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm9-mcp-'));
  const cfgDir = path.join(tmp, 'config');
  const stateDir = path.join(tmp, 'state');
  const repoDir = path.join(tmp, 'repo');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  let child;
  try {
    createGitRepo(repoDir);
    const mockPath = writeModelsMockCodex(tmp);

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
        codex_env_extra: { MOCK_UNSUPPORTED_MODEL: '1' },
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(cfgDir, 'projects.json'),
      JSON.stringify({
        projects: [
          {
            project_id: 'm9-mcp-demo',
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

    const listRes = await rpc(2, 'tools/list', {});
    const listModelsTool = listRes.result.tools.find((t) => t.name === 'codex_list_models');
    assert.ok(listModelsTool, 'MCP must expose codex_list_models');
    for (const toolName of ['codex_review', 'codex_implement']) {
      const tool = listRes.result.tools.find((t) => t.name === toolName);
      assert.deepEqual(tool.inputSchema.properties.reasoning_effort.enum, [
        'minimal',
        'low',
        'medium',
        'high',
        'xhigh',
        'max',
      ]);
    }

    const modelsCall = await rpc(3, 'tools/call', {
      name: 'codex_list_models',
      arguments: {},
    });
    assert.equal(modelsCall.result.isError, false);
    const modelsBody = JSON.parse(modelsCall.result.content[0].text);
    assert.equal(modelsBody.ok, true);
    assert.ok(modelsBody.models.some((m) => m.slug === 'gpt-6.2-sol'));
    assert.ok(modelsBody.models.some((m) => m.slug === 'gpt-6.2-astra'));
    assert.deepEqual(modelsBody.blocked_reasoning_efforts, ['ultra']);
    assert.equal(modelsBody.profiles.deep.model, 'gpt-6.2-astra');
    assert.equal(modelsBody.profiles.deep.reasoning_effort, 'high');

    const revCall = await rpc(4, 'tools/call', {
      name: 'codex_review',
      arguments: {
        task_id: 'T-M9-MCP-UNSUP',
        project_id: 'm9-mcp-demo',
        model: 'gpt-99-unknown',
        reasoning_effort: 'high',
        prompt: 'trigger unsupported',
      },
    });
    assert.equal(revCall.result.isError, true);
    const revBody = JSON.parse(revCall.result.content[0].text);
    assert.equal(revBody.record.status, 'model_unsupported');

    // Elevated tier via MCP without approve_elevated returns elevated_approval_required + isError=true
    const elevBlockedCall = await rpc(5, 'tools/call', {
      name: 'codex_review',
      arguments: {
        task_id: 'T-M9-MCP-ELEV',
        project_id: 'm9-mcp-demo',
        profile: 'deep',
        reasoning_effort: 'xhigh',
        prompt: 'needs user approval',
      },
    });
    assert.equal(elevBlockedCall.result.isError, true);
    const elevBlockedBody = JSON.parse(elevBlockedCall.result.content[0].text);
    assert.equal(elevBlockedBody.elevated_approval_required, true);
    assert.equal(elevBlockedBody.requested.model, 'gpt-6.2-astra');
    assert.equal(elevBlockedBody.requested.reasoning_effort, 'xhigh');
  } finally {
    if (child) child.kill();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M9.6: autonomous tiers (sol/medium, sol/high, astra/high) run freely while xhigh/max (including sol/xhigh) gate on approve_elevated', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm9-elev-'));
  const stateDir = path.join(tmp, 'state');
  const repoDir = path.join(tmp, 'repo');
  const ordersDir = path.join(tmp, 'orders');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(ordersDir, { recursive: true });

  try {
    const head = createGitRepo(repoDir);
    const mockPath = writeModelsMockCodex(tmp);
    const { profiles: _p, default_reasoning_effort: _de, ...rtBase } = realRuntime;
    const runtime = {
      ...rtBase,
      codex_exe: realRuntime.node_exe,
      codex_prefix_args: [mockPath],
      state_dir: stateDir,
    };
    const projectsConfig = {
      projects: [
        {
          project_id: 'm9-elev-proj',
          root_path: repoDir,
          allowed_modes: ['review'],
          sandbox_mode: 'read-only',
          allowed_command_bins: [realRuntime.node_exe],
          allowed_prompt_roots: [tmp],
        },
      ],
    };

    // 1. Autonomous review tiers (light=astra/medium, standard=astra/medium, deep=astra/high) succeed without approve_elevated
    for (const [id, prof, expModel, expEffort] of [
      ['T-LIGHT-AUTO', 'light', 'gpt-6.2-astra', 'medium'],
      ['T-STD-AUTO', 'standard', 'gpt-6.2-astra', 'medium'],
      ['T-DEEP-AUTO', 'deep', 'gpt-6.2-astra', 'high'],
    ]) {
      const p = path.join(ordersDir, `${id}.order.json`);
      fs.writeFileSync(
        p,
        JSON.stringify({
          task_id: id,
          project_id: 'm9-elev-proj',
          mode: 'review',
          base_commit: head,
          profile: prof,
          prompt: `autonomous ${prof} review`,
        }),
        'utf8'
      );
      const r = await executeRunOrder(p, { runtime, projectsConfig });
      assert.equal(r.record.status, 'verified_ready_to_apply');
      assert.equal(r.record.model, expModel);
      assert.equal(r.record.reasoning_effort, expEffort);
      assert.equal(r.record.elevated, false);
    }

    // 2. Autonomous sol + xhigh (standard implement tier) runs freely without approve_elevated
    const solXhOrder = path.join(ordersDir, 'T-AUTO-SOL-XH.order.json');
    fs.writeFileSync(
      solXhOrder,
      JSON.stringify({
        task_id: 'T-AUTO-SOL-XH',
        project_id: 'm9-elev-proj',
        mode: 'review',
        base_commit: head,
        profile: 'standard',
        model: 'gpt-6.2-sol',
        reasoning_effort: 'xhigh',
        prompt: 'autonomous sol xhigh',
      }),
      'utf8'
    );
    const rSolAuto = await executeRunOrder(solXhOrder, { runtime, projectsConfig });
    assert.equal(rSolAuto.record.status, 'verified_ready_to_apply');
    assert.equal(rSolAuto.record.model, 'gpt-6.2-sol');
    assert.equal(rSolAuto.record.reasoning_effort, 'xhigh');
    assert.equal(rSolAuto.record.elevated, false);

    // 3. Elevated astra + xhigh without approve_elevated blocks cleanly, then succeeds once approved
    const elevOrder = path.join(ordersDir, 'T-ELEV-ASTRA-XH.order.json');
    fs.writeFileSync(
      elevOrder,
      JSON.stringify({
        task_id: 'T-ELEV-ASTRA-XH',
        project_id: 'm9-elev-proj',
        mode: 'review',
        base_commit: head,
        profile: 'deep',
        reasoning_effort: 'xhigh',
        prompt: 'elevated review',
      }),
      'utf8'
    );
    const rBlocked = await executeRunOrder(elevOrder, { runtime, projectsConfig });
    assert.equal(rBlocked.elevated_approval_required, true);
    assert.equal(fs.existsSync(path.join(stateDir, 'tasks', 'T-ELEV-ASTRA-XH.json')), false);

    const rApproved = await executeRunOrder(elevOrder, { runtime, projectsConfig, approveElevated: true });
    assert.equal(rApproved.record.status, 'verified_ready_to_apply');
    assert.equal(rApproved.record.model, 'gpt-6.2-astra');
    assert.equal(rApproved.record.reasoning_effort, 'xhigh');
    assert.equal(rApproved.record.elevated, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M9.7: 24h deep/Astra budget enforces quota.max_deep_runs_24h while allowing standard/light and approved overrides', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm9-deep-budget-'));
  const stateDir = path.join(tmp, 'state');
  const repoDir = path.join(tmp, 'repo');
  const ordersDir = path.join(tmp, 'orders');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(ordersDir, { recursive: true });

  try {
    const head = createGitRepo(repoDir);
    const mockPath = writeModelsMockCodex(tmp);
    const { profiles: _p, quota: _q, default_reasoning_effort: _de, ...rtBase } = realRuntime;
    const runtime = {
      ...rtBase,
      codex_exe: realRuntime.node_exe,
      codex_prefix_args: [mockPath],
      state_dir: stateDir,
      quota: { default_cooldown_sec: 900, require_elevated_approval: true, max_deep_runs_24h: 2 },
    };
    const projectsConfig = {
      projects: [
        {
          project_id: 'm9-budget-proj',
          root_path: repoDir,
          allowed_modes: ['review'],
          sandbox_mode: 'read-only',
          allowed_command_bins: [realRuntime.node_exe],
          allowed_prompt_roots: [tmp],
        },
      ],
    };

    // 1. Run 2 deep tasks -> both succeed and deep_runs reaches 2
    for (const id of ['T-BUDGET-DEEP-1', 'T-BUDGET-DEEP-2']) {
      const p = path.join(ordersDir, `${id}.order.json`);
      fs.writeFileSync(
        p,
        JSON.stringify({
          task_id: id,
          project_id: 'm9-budget-proj',
          mode: 'review',
          base_commit: head,
          profile: 'deep',
          prompt: `deep run ${id}`,
        }),
        'utf8'
      );
      const r = await executeRunOrder(p, { runtime, projectsConfig });
      assert.equal(r.record.status, 'verified_ready_to_apply');
    }
    assert.equal(getQuotaStatus(stateDir).totals_24h.deep_runs, 2);

    // 2. 3rd deep task without approve_elevated is blocked cleanly before creating a task record
    const deep3Path = path.join(ordersDir, 'T-BUDGET-DEEP-3.order.json');
    fs.writeFileSync(
      deep3Path,
      JSON.stringify({
        task_id: 'T-BUDGET-DEEP-3',
        project_id: 'm9-budget-proj',
        mode: 'review',
        base_commit: head,
        profile: 'deep',
        prompt: 'should hit 24h deep budget',
      }),
      'utf8'
    );
    const r3Blocked = await executeRunOrder(deep3Path, { runtime, projectsConfig });
    assert.equal(r3Blocked.elevated_approval_required, true);
    assert.equal(r3Blocked.deep_budget_exceeded, true);
    assert.equal(fs.existsSync(path.join(stateDir, 'tasks', 'T-BUDGET-DEEP-3.json')), false);
    assert.equal(getQuotaStatus(stateDir).totals_24h.deep_runs, 2);

    // 3. standard review (gpt-6.2-astra/medium) still runs freely while heavy deep (astra/high) budget is exhausted
    const stdPath = path.join(ordersDir, 'T-BUDGET-STD.order.json');
    fs.writeFileSync(
      stdPath,
      JSON.stringify({
        task_id: 'T-BUDGET-STD',
        project_id: 'm9-budget-proj',
        mode: 'review',
        base_commit: head,
        profile: 'standard',
        prompt: 'standard astra medium review run',
      }),
      'utf8'
    );
    const rStd = await executeRunOrder(stdPath, { runtime, projectsConfig });
    assert.equal(rStd.record.status, 'verified_ready_to_apply');
    assert.equal(rStd.record.model, 'gpt-6.2-astra');
    assert.equal(rStd.record.reasoning_effort, 'medium');
    assert.equal(getQuotaStatus(stateDir).totals_24h.deep_runs, 2);

    // 4. runDoctor emits a warn hint when deep_runs >= max_deep_runs_24h
    const doc = runDoctor({
      runtime,
      projectsConfig,
      repoRoot: ORCH_ROOT,
      pluginBaseDir: path.join(tmp, 'nonexistent-plugin'),
    });
    assert.equal(doc.health, 'warn');
    assert.ok(doc.hints.some((h) => h.includes('24h autonomous deep/Astra budget reached (2/2)')));

    // 5. Re-running 3rd deep task with approveElevated=true succeeds and increments deep_runs to 3
    const r3Approved = await executeRunOrder(deep3Path, { runtime, projectsConfig, approveElevated: true });
    assert.equal(r3Approved.record.status, 'verified_ready_to_apply');
    assert.equal(getQuotaStatus(stateDir).totals_24h.deep_runs, 3);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
