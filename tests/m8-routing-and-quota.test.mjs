import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { executeRunOrder } from '../src/cli.mjs';
import { buildCodexArgs, runCodex } from '../src/codex-runner.mjs';
import { ORCH_ROOT } from '../src/config.mjs';
import { loadTestRuntime } from './helpers/test-runtime.mjs';
import { runDoctor } from '../src/doctor.mjs';
import {
  clearQuotaCooldown,
  getQuotaStatus,
  parseRetryAfterSec,
  quotaStatePath,
  resolveAuthStrategy,
  resolveExecutionProfile,
} from '../src/policy.mjs';
import { runGit, writeTaskRecord } from '../src/workspace-manager.mjs';

const realRuntime = loadTestRuntime();

function createGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.mjs'), 'export const v = 1;\n', 'utf8');
  assert.equal(runGit(realRuntime.git_exe, dir, ['init', '-q']).status, 0);
  assert.equal(runGit(realRuntime.git_exe, dir, ['config', 'user.name', 'Test']).status, 0);
  assert.equal(runGit(realRuntime.git_exe, dir, ['config', 'user.email', 'test@local']).status, 0);
  assert.equal(runGit(realRuntime.git_exe, dir, ['add', '-A']).status, 0);
  assert.equal(runGit(realRuntime.git_exe, dir, ['commit', '-q', '-m', 'init']).status, 0);
  const head = runGit(realRuntime.git_exe, dir, ['rev-parse', 'HEAD']).stdout.trim();
  return head;
}

function writePolicyMockCodex(dir) {
  const mockPath = path.join(dir, 'mock-codex-policy.mjs');
  const script = `
import fs from 'node:fs';

let stdinData = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { stdinData += c; });
process.stdin.on('end', () => {
  const countFile = process.env.MOCK_CALL_COUNT_FILE;
  if (countFile) {
    const prev = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, 'utf8') || '0') : 0;
    fs.writeFileSync(countFile, String(prev + 1), 'utf8');
  }

  const args = process.argv.slice(2);
  const hasApiForced = args.some((a) => a.includes('forced_login_method="api"'));
  const hasChatgptForced = args.some((a) => a.includes('forced_login_method="chatgpt"'));
  const envLog = process.env.MOCK_ENV_LOG;
  if (envLog) {
    fs.writeFileSync(envLog, JSON.stringify({
      hasApiForced,
      hasChatgptForced,
      hasOpenAiKey: typeof process.env.OPENAI_API_KEY === 'string' && process.env.OPENAI_API_KEY.length > 0,
      keyLen: (process.env.OPENAI_API_KEY || '').length,
      args,
    }), 'utf8');
  }

  const mode = process.env.MOCK_BEHAVIOR || 'ok';
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr-m8-001' }));
  console.log(JSON.stringify({ type: 'turn.started' }));

  if (mode === 'rate_limit_always') {
    console.log(JSON.stringify({ type: 'error', message: '429 usage limit exceeded, retry after 12 minutes' }));
    process.exit(1);
  }

  if (mode === 'chatgpt_429_api_ok') {
    if (!hasApiForced) {
      console.log(JSON.stringify({ type: 'error', message: '429 usage limit reached on chatgpt plan' }));
      process.exit(1);
    }
    console.log(JSON.stringify({ type: 'item.completed', item: { id: '1', type: 'agent_message', text: 'API_FALLBACK_OK' } }));
    console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 20, cached_input_tokens: 4, output_tokens: 8 } }));
    process.exit(0);
  }

  console.log(JSON.stringify({ type: 'item.completed', item: { id: '1', type: 'agent_message', text: 'REVIEW_OK:' + stdinData.trim() } }));
  console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }));
  process.exit(0);
});
`;
  fs.writeFileSync(mockPath, script, 'utf8');
  return mockPath;
}

test('M8.1: resolveExecutionProfile handles v1.0 defaults, profiles, overrides, and invalid profile', () => {
  const baseRt = {
    default_reasoning_effort: 'high',
    default_reasoning_summary: 'detailed',
    default_timeouts_sec: { review: 300, implement: 900 },
  };

  // v1.0 compatibility when profile is omitted
  const v1 = resolveExecutionProfile({ runtime: baseRt, order: { mode: 'review' } });
  assert.equal(v1.profile, null);
  assert.equal(v1.model, null);
  assert.equal(v1.reasoning_effort, 'high');
  assert.equal(v1.reasoning_summary, 'detailed');
  assert.equal(v1.timeout_sec, 300);

  // Profiles
  const light = resolveExecutionProfile({ runtime: baseRt, order: { mode: 'implement', profile: 'light' } });
  assert.equal(light.profile, 'light');
  assert.equal(light.model, 'gpt-6.2-sol');
  assert.equal(light.reasoning_effort, 'high');
  assert.equal(light.reasoning_summary, 'concise');
  assert.equal(light.timeout_sec, 420);

  const standard = resolveExecutionProfile({ runtime: baseRt, order: { mode: 'implement', profile: 'standard' } });
  assert.equal(standard.profile, 'standard');
  assert.equal(standard.model, 'gpt-6.2-sol');
  assert.equal(standard.reasoning_effort, 'xhigh');
  assert.equal(standard.timeout_sec, 720);

  // Review layer uses gpt-6.2-astra medium for light/standard and high for deep
  const reviewLight = resolveExecutionProfile({ runtime: baseRt, order: { mode: 'review', profile: 'light' } });
  assert.equal(reviewLight.model, 'gpt-6.2-astra');
  assert.equal(reviewLight.reasoning_effort, 'medium');

  const reviewStd = resolveExecutionProfile({ runtime: baseRt, order: { mode: 'review', profile: 'standard' } });
  assert.equal(reviewStd.model, 'gpt-6.2-astra');
  assert.equal(reviewStd.reasoning_effort, 'medium');

  const deep = resolveExecutionProfile({ runtime: baseRt, order: { mode: 'review', profile: 'deep' } });
  assert.equal(deep.profile, 'deep');
  assert.equal(deep.model, 'gpt-6.2-astra');
  assert.equal(deep.reasoning_effort, 'high');
  assert.equal(deep.timeout_sec, 480);

  const deepImpl = resolveExecutionProfile({ runtime: baseRt, order: { mode: 'implement', profile: 'deep' } });
  assert.equal(deepImpl.profile, 'deep');
  assert.equal(deepImpl.model, 'gpt-6.2-astra');
  assert.equal(deepImpl.reasoning_effort, 'medium');
  assert.equal(deepImpl.timeout_sec, 900);

  // Order overrides win over profile
  const overridden = resolveExecutionProfile({
    runtime: baseRt,
    order: { mode: 'review', profile: 'light', model: 'gpt-5-codex', reasoning_effort: 'high', timeout_sec: 420 },
  });
  assert.equal(overridden.profile, 'light');
  assert.equal(overridden.model, 'gpt-5-codex');
  assert.equal(overridden.reasoning_effort, 'high');
  assert.equal(overridden.timeout_sec, 420);

  assert.throws(
    () => resolveExecutionProfile({ runtime: baseRt, order: { mode: 'review', profile: 'turbo' } }),
    /Unknown profile 'turbo'/
  );
});

test('M8.2: resolveAuthStrategy and runCodex isolate OPENAI_API_KEY safely', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm8-auth-'));
  const prevKey = process.env.OPENAI_API_KEY;
  const prevCustom = process.env.TEST_M8_SECRET;
  const dummySecret = 'local-fixture-dummySecret-only';
  process.env.OPENAI_API_KEY = dummySecret;
  process.env.TEST_M8_SECRET = dummySecret;

  try {
    // Disabled by default: refuses explicit api_key
    assert.throws(
      () => resolveAuthStrategy({
        runtime: { auth: { primary: 'chatgpt', allow_api_key_fallback: false } },
        order: { auth_mode: 'api_key' },
        env: { OPENAI_API_KEY: dummySecret },
      }),
      /API key auth is disabled/
    );

    // Enabled opt-in works
    const apiAuth = resolveAuthStrategy({
      runtime: { auth: { primary: 'chatgpt', allow_api_key_fallback: true, api_key_env_var: 'TEST_M8_SECRET' } },
      order: { auth_mode: 'api_key' },
      env: { TEST_M8_SECRET: dummySecret },
    });
    assert.equal(apiAuth.method, 'api_key');
    assert.equal(apiAuth.forced_login_method, 'api');
    assert.equal(apiAuth.fallback_used, true);
    assert.equal(JSON.stringify(apiAuth).includes(dummySecret), false);

    // ChatGPT args & stripped env even if codex_env_extra or process.env contains OPENAI_API_KEY
    const chatgptArgs = buildCodexArgs({
      runtime: realRuntime,
      order: { workspace_dir: tmp },
      sandboxMode: 'read-only',
      auth: { method: 'chatgpt', forced_login_method: 'chatgpt', api_key_env_var: null },
    });
    assert.ok(chatgptArgs.includes('forced_login_method="chatgpt"'));

    const mockPath = writePolicyMockCodex(tmp);
    const envLogChatgpt = path.join(tmp, 'env-chatgpt.json');
    const resChatgpt = await runCodex({
      runtime: {
        ...realRuntime,
        codex_exe: realRuntime.node_exe,
        codex_prefix_args: [mockPath],
        codex_env_extra: { MOCK_ENV_LOG: envLogChatgpt, OPENAI_API_KEY: dummySecret },
      },
      order: { task_id: 'T-M8-AUTH-CG', mode: 'review', base_commit: 'abc1234', timeout_sec: 10 },
      sandboxMode: 'read-only',
      workspaceDir: tmp,
      promptText: 'check chatgpt env isolation',
      auth: { method: 'chatgpt', forced_login_method: 'chatgpt', api_key_env_var: null },
    });
    assert.equal(resChatgpt.status, 'succeeded_pending_verify');
    const seenChatgpt = JSON.parse(fs.readFileSync(envLogChatgpt, 'utf8'));
    assert.equal(seenChatgpt.hasChatgptForced, true);
    assert.equal(seenChatgpt.hasOpenAiKey, false);

    // API fallback injects OPENAI_API_KEY and sets forced_login_method="api"
    const envLogApi = path.join(tmp, 'env-api.json');
    const resApi = await runCodex({
      runtime: {
        ...realRuntime,
        codex_exe: realRuntime.node_exe,
        codex_prefix_args: [mockPath],
        codex_env_extra: { MOCK_ENV_LOG: envLogApi },
      },
      order: { task_id: 'T-M8-AUTH-API', mode: 'review', base_commit: 'abc1234', timeout_sec: 10 },
      sandboxMode: 'read-only',
      workspaceDir: tmp,
      promptText: 'check api env injection',
      auth: apiAuth,
    });
    assert.equal(resApi.status, 'succeeded_pending_verify');
    const seenApi = JSON.parse(fs.readFileSync(envLogApi, 'utf8'));
    assert.equal(seenApi.hasApiForced, true);
    assert.equal(seenApi.hasOpenAiKey, true);
    assert.equal(seenApi.keyLen, dummySecret.length);
  } finally {
    if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevKey;
    if (prevCustom === undefined) delete process.env.TEST_M8_SECRET;
    else process.env.TEST_M8_SECRET = prevCustom;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M8.3: parseRetryAfterSec and ChatGPT quota cooldown circuit breaker + early probe', async () => {
  assert.equal(parseRetryAfterSec('try again in 1h 30m', 900), 5400);
  assert.equal(parseRetryAfterSec('retry after 12 minutes', 900), 720);
  assert.equal(parseRetryAfterSec('wait 20 seconds', 900), 60); // clamped to min 60s
  assert.equal(parseRetryAfterSec('no hint here', 900), 900);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm8-cooldown-'));
  const stateDir = path.join(tmp, 'state');
  const repoDir = path.join(tmp, 'repo');
  const ordersDir = path.join(tmp, 'orders');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(ordersDir, { recursive: true });

  try {
    const head = createGitRepo(repoDir);
    const mockPath = writePolicyMockCodex(tmp);
    const countFile = path.join(tmp, 'call-count.txt');

    const { profiles: _localProfiles, ...runtimeWithoutProfiles } = realRuntime;
    const baseRuntime = {
      ...runtimeWithoutProfiles,
      codex_exe: realRuntime.node_exe,
      codex_prefix_args: [mockPath],
      state_dir: stateDir,
      codex_env_extra: { MOCK_CALL_COUNT_FILE: countFile, MOCK_BEHAVIOR: 'rate_limit_always' },
    };
    const projectsConfig = {
      projects: [
        {
          project_id: 'm8-proj',
          root_path: repoDir,
          allowed_modes: ['review', 'implement', 'integrate'],
          sandbox_mode: 'workspace-write',
          allowed_command_bins: [realRuntime.node_exe],
          allowed_prompt_roots: [tmp],
        },
      ],
    };

    const order1Path = path.join(ordersDir, 'T-M8-CD-1.order.json');
    fs.writeFileSync(order1Path, JSON.stringify({
      task_id: 'T-M8-CD-1',
      project_id: 'm8-proj',
      mode: 'review',
      base_commit: head,
      profile: 'light',
      prompt: 'trigger rate limit',
    }), 'utf8');

    const r1 = await executeRunOrder(order1Path, { runtime: baseRuntime, projectsConfig });
    assert.equal(r1.record.status, 'rate_limited');
    assert.equal(r1.record.profile, 'light');
    assert.equal(r1.record.model, 'gpt-6.2-astra');
    assert.equal(r1.record.reasoning_effort, 'medium');
    assert.equal(fs.readFileSync(countFile, 'utf8'), '1');

    const q1 = getQuotaStatus(stateDir);
    assert.equal(q1.in_cooldown, true);
    assert.ok(q1.cooldown_remaining_sec > 600);
    assert.equal(q1.consecutive_rate_limits, 1);

    // Second order should be short-circuited WITHOUT invoking mock Codex
    const order2Path = path.join(ordersDir, 'T-M8-CD-2.order.json');
    fs.writeFileSync(order2Path, JSON.stringify({
      task_id: 'T-M8-CD-2',
      project_id: 'm8-proj',
      mode: 'review',
      base_commit: head,
      prompt: 'should be blocked by cooldown',
    }), 'utf8');

    const r2 = await executeRunOrder(order2Path, { runtime: baseRuntime, projectsConfig });
    assert.equal(r2.cooldown_blocked, true);
    assert.equal(r2.busy, false);
    assert.equal(fs.readFileSync(countFile, 'utf8'), '1');

    // ignore_cooldown=true probes and clears cooldown when ChatGPT succeeds
    const okRuntime = {
      ...baseRuntime,
      codex_env_extra: { MOCK_CALL_COUNT_FILE: countFile, MOCK_BEHAVIOR: 'ok' },
    };
    const order3Path = path.join(ordersDir, 'T-M8-CD-3.order.json');
    fs.writeFileSync(order3Path, JSON.stringify({
      task_id: 'T-M8-CD-3',
      project_id: 'm8-proj',
      mode: 'review',
      base_commit: head,
      ignore_cooldown: true,
      prompt: 'probe early',
    }), 'utf8');

    const r3 = await executeRunOrder(order3Path, { runtime: okRuntime, projectsConfig });
    assert.equal(r3.record.status, 'verified_ready_to_apply');
    assert.equal(fs.readFileSync(countFile, 'utf8'), '2');

    const q3 = getQuotaStatus(stateDir);
    assert.equal(q3.in_cooldown, false);
    assert.equal(q3.consecutive_rate_limits, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M8.4: Tier 3 automatic fallback succeeds once on rate_limited without leaking API key', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm8-tier3-'));
  const stateDir = path.join(tmp, 'state');
  const repoDir = path.join(tmp, 'repo');
  const ordersDir = path.join(tmp, 'orders');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(ordersDir, { recursive: true });

  const prevVar = process.env.TEST_FALLBACK_KEY;
  const secretVal = 'local-fixture-secretVal-only';
  process.env.TEST_FALLBACK_KEY = secretVal;

  try {
    const head = createGitRepo(repoDir);
    const mockPath = writePolicyMockCodex(tmp);

    const runtime = {
      ...realRuntime,
      codex_exe: realRuntime.node_exe,
      codex_prefix_args: [mockPath],
      state_dir: stateDir,
      auth: {
        primary: 'chatgpt',
        allow_api_key_fallback: true,
        api_key_env_var: 'TEST_FALLBACK_KEY',
      },
      codex_env_extra: { MOCK_BEHAVIOR: 'chatgpt_429_api_ok' },
    };
    const projectsConfig = {
      projects: [
        {
          project_id: 'm8-t3-proj',
          root_path: repoDir,
          allowed_modes: ['review'],
          sandbox_mode: 'read-only',
          allowed_command_bins: [realRuntime.node_exe],
          allowed_prompt_roots: [tmp],
        },
      ],
    };

    const orderPath = path.join(ordersDir, 'T-M8-T3.order.json');
    fs.writeFileSync(orderPath, JSON.stringify({
      task_id: 'T-M8-T3',
      project_id: 'm8-t3-proj',
      mode: 'review',
      base_commit: head,
      profile: 'standard',
      prompt: 'test automatic tier3 fallback',
    }), 'utf8');

    const res = await executeRunOrder(orderPath, { runtime, projectsConfig });
    assert.equal(res.record.status, 'verified_ready_to_apply');
    assert.equal(res.record.auth_method, 'api_key');
    assert.equal(res.record.auth_fallback_used, true);
    assert.equal(res.record.final_text, 'API_FALLBACK_OK');
    assert.deepEqual(res.record.run_attempts.map(({ id, reason, status, auth_method }) => ({
      id, reason, status, auth_method,
    })), [
      { id: '1.1', reason: 'initial', status: 'rate_limited', auth_method: 'chatgpt' },
      { id: '1.2', reason: 'api_fallback', status: 'succeeded_pending_verify', auth_method: 'api_key' },
    ]);
    assert.equal(res.record.run_attempts[0].usage, null);
    assert.equal(res.record.run_attempts[1].usage.cached_input_tokens, 4);
    assert.equal(res.record.run_attempts[1].prompt_bytes, Buffer.byteLength('test automatic tier3 fallback'));
    assert.equal(res.record.run_attempts[1].usage_source, 'codex_exec_json');
    const duplicate = await executeRunOrder(orderPath, { runtime, projectsConfig });
    assert.equal(duplicate.idempotent, true);
    assert.equal(duplicate.record.run_attempts.length, 2);

    // Verify no secret leaked into task record or quota_state.json
    const taskRaw = fs.readFileSync(path.join(stateDir, 'tasks', 'T-M8-T3.json'), 'utf8');
    const quotaRaw = fs.readFileSync(quotaStatePath(stateDir), 'utf8');
    assert.equal(taskRaw.includes(secretVal), false);
    assert.equal(quotaRaw.includes(secretVal), false);

    // Doctor surfaces auth, cooldown warning (from the ChatGPT 429), and profiles cleanly without secrets
    const doc = runDoctor({
      runtime,
      projectsConfig,
      repoRoot: ORCH_ROOT,
      pluginBaseDir: path.join(tmp, 'nonexistent-plugin'),
    });
    assert.equal(doc.auth.allow_api_key_fallback, true);
    assert.equal(doc.auth.api_key_env_present, true);
    assert.equal(doc.quota.in_cooldown, true);
    assert.ok(doc.profiles.light && doc.profiles.standard && doc.profiles.deep);
    assert.equal(JSON.stringify(doc).includes(secretVal), false);

    const cleared = clearQuotaCooldown(stateDir);
    assert.equal(cleared.in_cooldown, false);

    const reworkOrder = JSON.parse(fs.readFileSync(orderPath, 'utf8'));
    fs.writeFileSync(orderPath, JSON.stringify({ ...reworkOrder, rework: true, prompt: '复查' }));
    const reworkRuntime = { ...runtime, codex_env_extra: { MOCK_BEHAVIOR: 'ok' } };
    const rework = await executeRunOrder(orderPath, { runtime: reworkRuntime, projectsConfig });
    assert.equal(rework.record.status, 'verified_ready_to_apply');
    assert.equal(rework.record.run_attempts.length, 3);
    const lastAttempt = rework.record.run_attempts.at(-1);
    assert.equal(lastAttempt.id, '2.1');
    assert.equal(lastAttempt.reason, 'rework');
    assert.equal(lastAttempt.prompt_bytes, 6);
    assert.equal(lastAttempt.usage.cached_input_tokens, undefined);

    const quota = getQuotaStatus(stateDir);
    assert.equal(quota.totals_24h.usage_missing_runs, 1);
    assert.equal(quota.totals_24h.cached_input_tokens_missing_runs, 1);
    assert.equal(quota.cache_stats_24h.cached_share, 4 / 20);
    assert.equal(quota.cache_stats_24h.known_input_coverage, 20 / 30);
  } finally {
    if (prevVar === undefined) delete process.env.TEST_FALLBACK_KEY;
    else process.env.TEST_FALLBACK_KEY = prevVar;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M8.5: MCP adapter exposes v1.1 schema fields and marks cooldown_blocked as isError=true', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm8-mcp-'));
  const cfgDir = path.join(tmp, 'config');
  const stateDir = path.join(tmp, 'state');
  const repoDir = path.join(tmp, 'repo');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  let child;
  try {
    createGitRepo(repoDir);
    const mockPath = writePolicyMockCodex(tmp);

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
        codex_env_extra: { MOCK_BEHAVIOR: 'rate_limit_always' },
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(cfgDir, 'projects.json'),
      JSON.stringify({
        projects: [
          {
            project_id: 'm8-mcp-demo',
            root_path: repoDir,
            allowed_modes: ['review', 'implement'],
            sandbox_mode: 'workspace-write',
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

    const initRes = await rpc(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {} });
    assert.equal(initRes.result.serverInfo.version, '2.0.0');
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

    const listRes = await rpc(2, 'tools/list', {});
    const revTool = listRes.result.tools.find((t) => t.name === 'codex_review');
    const impTool = listRes.result.tools.find((t) => t.name === 'codex_implement');
    for (const tool of [revTool, impTool]) {
      assert.ok(tool.inputSchema.properties.profile);
      assert.ok(tool.inputSchema.properties.auth_mode);
      assert.ok(tool.inputSchema.properties.ignore_cooldown);
    }

    // Trigger rate limit once
    const call1 = await rpc(3, 'tools/call', {
      name: 'codex_review',
      arguments: {
        task_id: 'T-M8-MCP-1',
        project_id: 'm8-mcp-demo',
        profile: 'light',
        prompt: 'first hit',
      },
    });
    assert.equal(call1.result.isError, true);
    const body1 = JSON.parse(call1.result.content[0].text);
    assert.equal(body1.record.status, 'rate_limited');
    assert.equal(body1.record.profile, 'light');
    assert.equal(body1.record.model, 'gpt-6.2-astra');
    assert.equal(body1.record.reasoning_effort, 'medium');

    // Subsequent call must return cooldown_blocked and isError=true
    const call2 = await rpc(4, 'tools/call', {
      name: 'codex_review',
      arguments: {
        task_id: 'T-M8-MCP-2',
        project_id: 'm8-mcp-demo',
        prompt: 'blocked hit',
      },
    });
    assert.equal(call2.result.isError, true);
    const body2 = JSON.parse(call2.result.content[0].text);
    assert.equal(body2.cooldown_blocked, true);

    const estimateArgs = { project_id: 'm8-mcp-demo', mode: 'review', profile: 'light' };
    const estimate = async (rpcId, taskId) => {
      const response = await rpc(rpcId, 'tools/call', {
        name: 'codex_estimate_usage',
        arguments: { ...estimateArgs, task_id: taskId },
      });
      assert.equal(response.result.isError, false);
      return JSON.parse(response.result.content[0].text);
    };
    const cold = await estimate(5);
    assert.equal(cold.reason, 'insufficient_samples');
    assert.equal(cold.estimated_total_tokens, null);
    const record = {
      project_id: estimateArgs.project_id,
      mode: estimateArgs.mode,
      status: 'verified_ready_to_apply',
    };
    const attempt = {
      id: '1.1',
      profile: 'light',
      model: 'gpt-6.2-astra',
      reasoning_effort: 'medium',
      auth_method: 'chatgpt',
      finished_at: '2026-12-01T00:00:00Z',
    };
    for (const input_tokens of [90, 140, 190]) {
      writeTaskRecord(stateDir, {
        ...record,
        task_id: `sample-${input_tokens}`,
        run_attempts: [{ ...attempt, usage: { input_tokens, output_tokens: 10 } }],
      });
    }
    writeTaskRecord(stateDir, {
      ...record,
      task_id: 'legacy-missing',
      usage: { input_tokens: 9000, output_tokens: 10 },
    });
    const warm = await estimate(6);
    assert.equal(warm.sample_count, 3);
    assert.deepEqual(warm.estimated_total_tokens, { min: 100, max: 200 });
    assert.deepEqual(warm.estimated_remaining_tokens, { min: 100, max: 200 });
    assert.equal(warm.account_quota_status, 'unknown');

    const retry = { ...record, task_id: 'estimate-retry', status: 'verify_failed' };
    writeTaskRecord(stateDir, {
      ...retry,
      run_attempts: [{ ...attempt, usage: { input_tokens: 35, output_tokens: 5 } }],
    });
    const updated = await estimate(7, retry.task_id);
    assert.equal(updated.observed_tokens, 40);
    assert.deepEqual(updated.estimated_remaining_tokens, { min: 60, max: 160 });

    writeTaskRecord(stateDir, { ...retry, run_attempts: [{ ...attempt, usage: null }] });
    assert.equal((await estimate(8, retry.task_id)).reason, 'incomplete_current_usage');
    assert.equal(getQuotaStatus(stateDir).totals_24h.runs, 1);
  } finally {
    if (child) child.kill();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M8.6: max_launches_per_task=1 blocks implicit api_fallback and rework while duplicate submit stays idempotent', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm8-launch-cap-'));
  const stateDir = path.join(tmp, 'state');
  const repoDir = path.join(tmp, 'repo');
  const ordersDir = path.join(tmp, 'orders');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(ordersDir, { recursive: true });

  const prevVar = process.env.TEST_CAP_KEY;
  process.env.TEST_CAP_KEY = 'sk-cap-dummy-secret';

  try {
    const head = createGitRepo(repoDir);
    const mockPath = writePolicyMockCodex(tmp);
    const countFile = path.join(tmp, 'call-count.txt');
    const { profiles: _p, quota: _q, ...rtBase } = realRuntime;
    const runtime = {
      ...rtBase,
      codex_exe: realRuntime.node_exe,
      codex_prefix_args: [mockPath],
      state_dir: stateDir,
      auth: {
        primary: 'chatgpt',
        allow_api_key_fallback: true,
        api_key_env_var: 'TEST_CAP_KEY',
      },
      quota: {
        default_cooldown_sec: 900,
        require_elevated_approval: true,
        max_deep_runs_24h: 4,
        max_launches_per_task: 1,
      },
      codex_env_extra: { MOCK_CALL_COUNT_FILE: countFile, MOCK_BEHAVIOR: 'chatgpt_429_api_ok' },
    };
    const projectsConfig = {
      projects: [
        {
          project_id: 'm8-cap-proj',
          root_path: repoDir,
          allowed_modes: ['review'],
          sandbox_mode: 'read-only',
          allowed_command_bins: [realRuntime.node_exe],
          allowed_prompt_roots: [tmp],
        },
      ],
    };

    const orderPath = path.join(ordersDir, 'T-CAP-1.order.json');
    fs.writeFileSync(
      orderPath,
      JSON.stringify({
        task_id: 'T-CAP-1',
        project_id: 'm8-cap-proj',
        mode: 'review',
        base_commit: head,
        profile: 'standard',
        prompt: 'first run hits 429; api_fallback must be blocked by launch cap=1',
      }),
      'utf8'
    );

    const r1 = await executeRunOrder(orderPath, { runtime, projectsConfig });
    assert.equal(r1.launch_budget_exceeded, true);
    assert.equal(r1.record.status, 'rate_limited');
    assert.equal(r1.record.auth_method, 'chatgpt');
    assert.equal(r1.record.auth_fallback_used, false);
    assert.equal(r1.record.launch_count, 1);
    assert.deepEqual(r1.launch_budget, { used: 1, limit: 1, remaining: 0 });
    assert.equal(r1.completed_work.status, 'rate_limited');
    assert.ok(r1.stop_reason.includes('api_fallback'));
    assert.ok(r1.next_action.includes('status T-CAP-1'));
    assert.equal(fs.readFileSync(countFile, 'utf8'), '1');

    // Duplicate non-rework submit returns idempotent=true without launching or double-counting
    const rDup = await executeRunOrder(orderPath, { runtime, projectsConfig });
    assert.equal(rDup.idempotent, true);
    assert.equal(rDup.record.launch_count, 1);
    assert.equal(fs.readFileSync(countFile, 'utf8'), '1');

    // Rework (even with ignore_cooldown and higher order.max_launches) is blocked by policy cap=1
    fs.writeFileSync(
      orderPath,
      JSON.stringify({
        task_id: 'T-CAP-1',
        project_id: 'm8-cap-proj',
        mode: 'review',
        base_commit: head,
        profile: 'standard',
        rework: true,
        ignore_cooldown: true,
        max_launches: 5,
        prompt: 'rework must not bypass policy cap',
      }),
      'utf8'
    );
    const rRework = await executeRunOrder(orderPath, { runtime, projectsConfig });
    assert.equal(rRework.launch_budget_exceeded, true);
    assert.deepEqual(rRework.launch_budget, { used: 1, limit: 1, remaining: 0 });
    assert.equal(rRework.completed_work.launch_count, 1);
    assert.ok(rRework.next_action.includes('quota.max_launches_per_task'));
    assert.equal(fs.readFileSync(countFile, 'utf8'), '1');
  } finally {
    if (prevVar === undefined) delete process.env.TEST_CAP_KEY;
    else process.env.TEST_CAP_KEY = prevVar;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M8.7: order max_launches persists across omitted-cap rework and quota.allowed_profiles blocks disallowed profiles and model overrides', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm8-prof-cap-'));
  const stateDir = path.join(tmp, 'state');
  const repoDir = path.join(tmp, 'repo');
  const ordersDir = path.join(tmp, 'orders');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(ordersDir, { recursive: true });

  try {
    const head = createGitRepo(repoDir);
    const mockPath = writePolicyMockCodex(tmp);
    const countFile = path.join(tmp, 'call-count.txt');
    const { profiles: _p, quota: _q, ...rtBase } = realRuntime;
    const runtime = {
      ...rtBase,
      codex_exe: realRuntime.node_exe,
      codex_prefix_args: [mockPath],
      state_dir: stateDir,
      quota: {
        default_cooldown_sec: 900,
        require_elevated_approval: true,
        max_deep_runs_24h: 4,
        max_launches_per_task: null,
        allowed_profiles: ['light', 'standard'],
      },
      codex_env_extra: { MOCK_CALL_COUNT_FILE: countFile, MOCK_BEHAVIOR: 'ok' },
    };
    const projectsConfig = {
      projects: [
        {
          project_id: 'm8-prof-proj',
          root_path: repoDir,
          allowed_modes: ['review'],
          sandbox_mode: 'read-only',
          allowed_command_bins: [realRuntime.node_exe],
          allowed_prompt_roots: [tmp],
        },
      ],
    };

    // 1. Disallowed profile 'deep' blocked before spawn
    const deepOrder = path.join(ordersDir, 'T-DISALLOWED-DEEP.order.json');
    fs.writeFileSync(
      deepOrder,
      JSON.stringify({
        task_id: 'T-DISALLOWED-DEEP',
        project_id: 'm8-prof-proj',
        mode: 'review',
        base_commit: head,
        profile: 'deep',
        prompt: 'deep should be blocked',
      }),
      'utf8'
    );
    const rDeep = await executeRunOrder(deepOrder, { runtime, projectsConfig });
    assert.equal(rDeep.profile_not_allowed, true);
    assert.deepEqual(rDeep.allowed_profiles, ['light', 'standard']);
    assert.equal(fs.existsSync(countFile), false);

    // 2. Capability bypass (review profile='light' with effort='high' exceeding medium) blocked before spawn
    const bypassOrder = path.join(ordersDir, 'T-DISALLOWED-BYPASS.order.json');
    fs.writeFileSync(
      bypassOrder,
      JSON.stringify({
        task_id: 'T-DISALLOWED-BYPASS',
        project_id: 'm8-prof-proj',
        mode: 'review',
        base_commit: head,
        profile: 'light',
        reasoning_effort: 'high',
        prompt: 'effort override should be blocked',
      }),
      'utf8'
    );
    const rBypass = await executeRunOrder(bypassOrder, { runtime, projectsConfig });
    assert.equal(rBypass.profile_not_allowed, true);
    assert.equal(fs.existsSync(countFile), false);

    // 3. Allowed profile 'light' with order max_launches=1 runs once, blocks omitted-cap rework, succeeds with explicit max_launches=2
    const okOrder = path.join(ordersDir, 'T-ORDER-CAP.order.json');
    fs.writeFileSync(
      okOrder,
      JSON.stringify({
        task_id: 'T-ORDER-CAP',
        project_id: 'm8-prof-proj',
        mode: 'review',
        base_commit: head,
        profile: 'light',
        max_launches: 1,
        prompt: 'first allowed run',
      }),
      'utf8'
    );
    const rOk1 = await executeRunOrder(okOrder, { runtime, projectsConfig });
    assert.equal(rOk1.record.status, 'verified_ready_to_apply');
    assert.equal(rOk1.record.launch_count, 1);
    assert.equal(fs.readFileSync(countFile, 'utf8'), '1');

    fs.writeFileSync(
      okOrder,
      JSON.stringify({
        task_id: 'T-ORDER-CAP',
        project_id: 'm8-prof-proj',
        mode: 'review',
        base_commit: head,
        profile: 'light',
        rework: true,
        prompt: 'rework without max_launches inherits cap=1',
      }),
      'utf8'
    );
    const rBlocked = await executeRunOrder(okOrder, { runtime, projectsConfig });
    assert.equal(rBlocked.launch_budget_exceeded, true);
    assert.equal(fs.readFileSync(countFile, 'utf8'), '1');

    fs.writeFileSync(
      okOrder,
      JSON.stringify({
        task_id: 'T-ORDER-CAP',
        project_id: 'm8-prof-proj',
        mode: 'review',
        base_commit: head,
        profile: 'light',
        rework: true,
        max_launches: 2,
        prompt: 'rework with explicit max_launches=2 succeeds',
      }),
      'utf8'
    );
    const rOk2 = await executeRunOrder(okOrder, { runtime, projectsConfig });
    assert.equal(rOk2.record.status, 'verified_ready_to_apply');
    assert.equal(rOk2.record.launch_count, 2);
    assert.equal(fs.readFileSync(countFile, 'utf8'), '2');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
