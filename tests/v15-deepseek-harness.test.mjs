import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { validateEndpointUrl } from '../src/adapters/deepseek-harness.mjs';
import { getAdapter, listAdapters } from '../src/adapters/index.mjs';
import { executeApplyTask, executeCancelTask, executeRunOrder } from '../src/cli.mjs';
import { loadTestRuntime } from './helpers/test-runtime.mjs';
import { getQuotaStatus, recordRunOutcome, resolveExecutionProfile } from '../src/policy.mjs';
import { runGit } from '../src/workspace-manager.mjs';

const realRuntime = loadTestRuntime();

function createFixtureRepo() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-v15-ds-'));
  const repoDir = path.join(tmp, 'repo');
  const stateDir = path.join(tmp, 'state');
  const ordersDir = path.join(tmp, 'orders');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'tests'), { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(ordersDir, { recursive: true });

  fs.writeFileSync(path.join(repoDir, 'src', 'math.mjs'), 'export function add(a, b) { return a - b; }\n', 'utf8');
  fs.writeFileSync(
    path.join(repoDir, 'tests', 'math.test.mjs'),
    "import assert from 'node:assert/strict';\nimport { add } from '../src/math.mjs';\nassert.equal(add(2, 3), 5);\n",
    'utf8'
  );
  fs.writeFileSync(path.join(repoDir, '.env'), 'SECRET_TOKEN=super-secret-env-value\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, '.gitignore'), '.env\n', 'utf8');

  assert.equal(runGit(realRuntime.git_exe, repoDir, ['init', '-q']).status, 0);
  assert.equal(runGit(realRuntime.git_exe, repoDir, ['config', 'user.email', 'test@local']).status, 0);
  assert.equal(runGit(realRuntime.git_exe, repoDir, ['config', 'user.name', 'Test']).status, 0);
  assert.equal(runGit(realRuntime.git_exe, repoDir, ['add', '-A']).status, 0);
  assert.equal(runGit(realRuntime.git_exe, repoDir, ['commit', '-q', '-m', 'init']).status, 0);
  const head = runGit(realRuntime.git_exe, repoDir, ['rev-parse', 'HEAD']).stdout.trim();
  return { tmp, repoDir, stateDir, ordersDir, head };
}

function startMockServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

test('V14.1: WorkerAdapter registry, mixed role routing, tier defaults, and adapter-isolated cooldown', () => {
  const adapters = listAdapters().map((a) => a.id);
  assert.ok(adapters.includes('codex-cli'));
  assert.ok(adapters.includes('deepseek-harness'));
  assert.throws(() => getAdapter('nonexistent-adapter'), /Unknown adapter/);

  const mixedRuntime = {
    profiles: {
      light: {
        review: { adapter: 'codex-cli', model: 'gpt-6.2-astra', reasoning_effort: 'medium' },
        implement: { adapter: 'deepseek-harness', model: 'deepseek-chat' },
      },
      standard: {
        review: { adapter: 'codex-cli', model: 'gpt-6.2-astra', reasoning_effort: 'medium' },
        implement: { adapter: 'deepseek-harness', model: 'deepseek-reasoner' },
      },
    },
  };

  const rev = resolveExecutionProfile({ runtime: mixedRuntime, order: { mode: 'review', profile: 'standard' } });
  assert.equal(rev.adapter, 'codex-cli');
  assert.equal(rev.model, 'gpt-6.2-astra');

  const implLight = resolveExecutionProfile({ runtime: mixedRuntime, order: { mode: 'implement', profile: 'light' } });
  assert.equal(implLight.adapter, 'deepseek-harness');
  assert.equal(implLight.model, 'deepseek-chat');
  assert.equal(implLight.elevated, false);

  const implOverride = resolveExecutionProfile({
    runtime: {},
    order: { mode: 'implement', profile: 'light', adapter: 'deepseek-harness' },
  });
  assert.equal(implOverride.adapter, 'deepseek-harness');
  assert.equal(implOverride.model, 'deepseek-chat');

  // DeepSeek rate_limited must NOT arm ChatGPT cooldown
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-v14-quota-'));
  try {
    recordRunOutcome(tmp, {
      task_id: 'ds-429',
      adapter: 'deepseek-harness',
      mode: 'implement',
      profile: 'standard',
      model: 'deepseek-reasoner',
      auth_method: 'api_key',
      status: 'rate_limited',
      error_summary: 'HTTP 429',
    });
    const qs = getQuotaStatus(tmp);
    assert.equal(qs.in_cooldown, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('V15.1: DeepSeek harness runs multi-turn thinking-mode tool loop, blocks .env/out-of-scope writes, passes M4 verify & apply, and supports stateless rework', async () => {
  const { tmp, repoDir, stateDir, ordersDir, head } = createFixtureRepo();
  const seenRequests = [];
  let reqCount = 0;

  const mock = await startMockServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const parsed = JSON.parse(body);
      seenRequests.push(parsed);
      reqCount += 1;

      if (reqCount === 1) {
        // Turn 1: try reading .env (must be blocked by tool), try editing unauthorized file (blocked), and edit allowed src/math.mjs
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            usage: { prompt_tokens: 200, completion_tokens: 80, prompt_cache_hit_tokens: 50 },
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: '',
                  reasoning_content: 'INTERNAL_THINKING_TRACE_1',
                  tool_calls: [
                    { id: 'c1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: '.env' }) } },
                    { id: 'c2', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'src/unauth.mjs', content: 'x' }) } },
                    {
                      id: 'c3',
                      type: 'function',
                      function: {
                        name: 'edit_file',
                        arguments: JSON.stringify({ path: 'src/math.mjs', target: 'return a - b;', replacement: 'return a + b;' }),
                      },
                    },
                  ],
                },
              },
            ],
          })
        );
        return;
      }

      // Turn 2: verify reasoning_content was preserved in memory & tool_call_ids paired
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          usage: { prompt_tokens: 350, completion_tokens: 60 },
          choices: [
            {
              message: {
                role: 'assistant',
                content: 'Fixed add() in src/math.mjs.',
              },
            },
          ],
        })
      );
    });
  });

  const prevKey = process.env.TEST_DEEPSEEK_KEY;
  process.env.TEST_DEEPSEEK_KEY = 'local-fixture-deepseek-key-only';

  try {
    const runtime = {
      ...realRuntime,
      state_dir: stateDir,
      adapters: {
        deepseek_harness: {
          enabled: true,
          base_url: mock.baseUrl,
          api_key_env_var: 'TEST_DEEPSEEK_KEY',
          allow_private_endpoint: true,
          max_turns: 6,
          max_total_tokens_per_task: 50000,
          allowed_models: ['deepseek-chat', 'deepseek-reasoner'],
        },
      },
    };
    const projectsConfig = {
      projects: [
        {
          project_id: 'ds-demo',
          root_path: repoDir,
          allowed_modes: ['review', 'implement'],
          sandbox_mode: 'workspace-write',
          allowed_command_bins: [realRuntime.node_exe],
          shared_readonly_dirs: [],
        },
      ],
    };

    const orderPath = path.join(ordersDir, 'DS-1.order.json');
    fs.writeFileSync(
      orderPath,
      JSON.stringify({
        task_id: 'DS-1',
        project_id: 'ds-demo',
        mode: 'implement',
        adapter: 'deepseek-harness',
        profile: 'standard',
        base_commit: head,
        allowed_changes: { modify: ['src/math.mjs'], create: [], delete: [] },
        verify_commands: [{ name: 'math_test', argv: [realRuntime.node_exe, 'tests/math.test.mjs'] }],
        prompt: 'Fix add() in src/math.mjs so tests/math.test.mjs passes.',
      }),
      'utf8'
    );

    const runRes = await executeRunOrder(orderPath, { runtime, projectsConfig });
    assert.equal(runRes.record.status, 'verified_ready_to_apply');
    assert.equal(runRes.record.adapter, 'deepseek-harness');
    assert.equal(runRes.record.model, 'deepseek-reasoner');
    assert.equal(runRes.record.run_attempts[0].usage_source, 'deepseek_http_json');
    assert.equal(runRes.record.usage.input_tokens, 550);
    assert.equal(runRes.record.usage.output_tokens, 140);
    assert.ok(!runRes.record.final_text.includes('INTERNAL_THINKING_TRACE_1'));

    // Verify Turn 2 request preserved reasoning_content and blocked .env + unauth write
    assert.equal(seenRequests.length, 2);
    const turn2Msgs = seenRequests[1].messages;
    const asstMsg = turn2Msgs.find((m) => m.role === 'assistant');
    assert.equal(asstMsg.reasoning_content, 'INTERNAL_THINKING_TRACE_1');
    const c1Resp = turn2Msgs.find((m) => m.role === 'tool' && m.tool_call_id === 'c1');
    const c2Resp = turn2Msgs.find((m) => m.role === 'tool' && m.tool_call_id === 'c2');
    assert.ok(c1Resp.content.includes('Refusing to read sensitive file'));
    assert.ok(c2Resp.content.includes('Unauthorized create outside allowed_changes'));

    // Apply verified change to target repo
    const applyRes = executeApplyTask('DS-1', { runtime, projectsConfig });
    assert.equal(applyRes.record.status, 'applied');
    assert.ok(fs.readFileSync(path.join(repoDir, 'src', 'math.mjs'), 'utf8').includes('return a + b;'));
  } finally {
    if (prevKey === undefined) delete process.env.TEST_DEEPSEEK_KEY;
    else process.env.TEST_DEEPSEEK_KEY = prevKey;
    await mock.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('V15.2: DeepSeek harness enforces SSRF/redirect defense, streaming size cap, token budget, and PID-less run_token cancellation', async () => {
  // 1. SSRF / protocol checks
  await assert.rejects(() => validateEndpointUrl('http://api.deepseek.com', { allowPrivate: false }), /must use https/);
  await assert.rejects(() => validateEndpointUrl('https://127.0.0.1:8443', { allowPrivate: false }), /Refusing private/);
  await assert.rejects(() => validateEndpointUrl('https://localhost/v1', { allowPrivate: false }), /Refusing private/);
  const okLocal = await validateEndpointUrl('http://127.0.0.1:9999/v1', { allowPrivate: true });
  assert.equal(okLocal, 'http://127.0.0.1:9999/v1/chat/completions');

  // 2. Redirect rejection, response size cap, token budget, and live cancel
  const { tmp, repoDir, stateDir, ordersDir, head } = createFixtureRepo();
  let modeFlag = 'redirect';
  let holdTimer = null;

  const mock = await startMockServer((req, res) => {
    if (modeFlag === 'redirect') {
      res.writeHead(302, { Location: 'http://127.0.0.1:1/steal' });
      res.end();
      return;
    }
    if (modeFlag === 'oversize') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('x'.repeat(10000));
      return;
    }
    if (modeFlag === 'slow') {
      holdTimer = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'late' } }] }));
        }
      }, 10000);
      req.on('close', () => clearTimeout(holdTimer));
      return;
    }
  });

  const prevKey = process.env.TEST_DEEPSEEK_KEY;
  process.env.TEST_DEEPSEEK_KEY = 'local-fixture-deepseek-key-only';

  try {
    const mkRuntime = (overrides = {}) => ({
      ...realRuntime,
      state_dir: stateDir,
      adapters: {
        deepseek_harness: {
          enabled: true,
          base_url: mock.baseUrl,
          api_key_env_var: 'TEST_DEEPSEEK_KEY',
          allow_private_endpoint: true,
          max_response_bytes: 4096,
          max_total_tokens_per_task: 50000,
          allowed_models: ['deepseek-chat', 'deepseek-reasoner'],
          ...overrides,
        },
      },
    });
    const projectsConfig = {
      projects: [
        {
          project_id: 'ds-sec',
          root_path: repoDir,
          allowed_modes: ['review'],
          sandbox_mode: 'read-only',
          allowed_command_bins: [realRuntime.node_exe],
          shared_readonly_dirs: [],
        },
      ],
    };

    // Redirect rejected
    const p1 = path.join(ordersDir, 'DS-REDIR.order.json');
    fs.writeFileSync(p1, JSON.stringify({ task_id: 'DS-REDIR', project_id: 'ds-sec', mode: 'review', adapter: 'deepseek-harness', profile: 'light', base_commit: head, prompt: 'review' }), 'utf8');
    const r1 = await executeRunOrder(p1, { runtime: mkRuntime(), projectsConfig });
    assert.equal(r1.record.status, 'failed');

    // Oversize response body rejected before JSON.parse
    modeFlag = 'oversize';
    const p2 = path.join(ordersDir, 'DS-BIG.order.json');
    fs.writeFileSync(p2, JSON.stringify({ task_id: 'DS-BIG', project_id: 'ds-sec', mode: 'review', adapter: 'deepseek-harness', profile: 'light', base_commit: head, prompt: 'review' }), 'utf8');
    const r2 = await executeRunOrder(p2, { runtime: mkRuntime(), projectsConfig });
    assert.equal(r2.record.status, 'failed');
    assert.ok(r2.record.error_summary.includes('max_response_bytes'));

    // Token budget pre-request reservation stops before hitting server
    const p3 = path.join(ordersDir, 'DS-BUDGET.order.json');
    fs.writeFileSync(p3, JSON.stringify({ task_id: 'DS-BUDGET', project_id: 'ds-sec', mode: 'review', adapter: 'deepseek-harness', profile: 'light', base_commit: head, prompt: 'review' }), 'utf8');
    const r3 = await executeRunOrder(p3, {
      runtime: mkRuntime({ max_total_tokens_per_task: 1000, max_completion_tokens_per_turn: 2048 }),
      projectsConfig,
    });
    assert.equal(r3.record.status, 'failed');
    assert.ok(r3.record.error_summary.includes('token_budget_exceeded'));

    // PID-less HTTP cancel via executeCancelTask(run_token)
    modeFlag = 'slow';
    const p4 = path.join(ordersDir, 'DS-CANCEL.order.json');
    fs.writeFileSync(p4, JSON.stringify({ task_id: 'DS-CANCEL', project_id: 'ds-sec', mode: 'review', adapter: 'deepseek-harness', profile: 'light', base_commit: head, prompt: 'review' }), 'utf8');
    const rtSlow = mkRuntime();
    const runPromise = executeRunOrder(p4, { runtime: rtSlow, projectsConfig });
    await new Promise((r) => setTimeout(r, 350));
    const cancelRes = executeCancelTask('DS-CANCEL', { runtime: rtSlow });
    assert.equal(cancelRes.cancel_requested, true);
    const r4 = await runPromise;
    assert.equal(r4.record.status, 'cancelled');
  } finally {
    clearTimeout(holdTimer);
    if (prevKey === undefined) delete process.env.TEST_DEEPSEEK_KEY;
    else process.env.TEST_DEEPSEEK_KEY = prevKey;
    await mock.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('V15.3: dsh-cli adapter parses NDJSON events, maps MISSING_CREDENTIAL to auth_required, and supports session_id rework', async () => {
  const { tmp, repoDir, stateDir, ordersDir, head } = createFixtureRepo();
  const mockDsh = path.join(tmp, 'mock-dsh.mjs');
  fs.writeFileSync(
    mockDsh,
    `import fs from 'node:fs';
const args = process.argv.slice(2);
const permIdx = args.indexOf('--permission-mode');
const perm = permIdx >= 0 ? args[permIdx + 1] : '';
const sessIdx = args.indexOf('--session-id');
const sess = sessIdx >= 0 ? args[sessIdx + 1] : '';
const stdinText = fs.readFileSync(0, 'utf8');
if (stdinText.includes('TRIGGER_MISSING_CRED')) {
  console.log(JSON.stringify({ type: 'session', sessionId: 'session-err-1' }));
  console.log(JSON.stringify({ type: 'final', sessionId: 'session-err-1', reason: { kind: 'error', error: { code: 'MISSING_CREDENTIAL', message: 'missing key' } }, text: '' }));
  process.exit(1);
}
if (perm === 'workspace-write') {
  if (sess === 'session-dsh-1') {
    fs.writeFileSync('src/math.mjs', 'export function add(a, b) { return a + b; }\\n', 'utf8');
    console.log(JSON.stringify({ type: 'session', sessionId: 'session-dsh-1' }));
    console.log(JSON.stringify({ type: 'tool_call', name: 'edit_file' }));
    console.log(JSON.stringify({ type: 'final', sessionId: 'session-dsh-1', usage: { input_tokens: 120, output_tokens: 45 }, text: 'Fixed add()' }));
  } else {
    console.log(JSON.stringify({ type: 'session', sessionId: 'session-dsh-1' }));
    console.log(JSON.stringify({ type: 'final', sessionId: 'session-dsh-1', usage: { input_tokens: 100, output_tokens: 30 }, text: 'Incomplete first try' }));
  }
} else {
  console.log(JSON.stringify({ type: 'session', sessionId: 'session-rev-1' }));
  console.log(JSON.stringify({ type: 'final', sessionId: 'session-rev-1', usage: { input_tokens: 80, output_tokens: 20 }, text: 'Review OK (read-only)' }));
}
`,
    'utf8'
  );

  try {
    const runtime = {
      ...realRuntime,
      state_dir: stateDir,
      adapters: {
        dsh_cli: {
          dsh_exe: realRuntime.node_exe,
          dsh_prefix_args: [mockDsh],
          allowed_models: ['deepseek-flash', 'deepseek-chat', 'deepseek-reasoner'],
        },
      },
    };
    const projectsConfig = {
      projects: [
        {
          project_id: 'dsh-proj',
          root_path: repoDir,
          allowed_modes: ['review', 'implement'],
          sandbox_mode: 'workspace-write',
          allowed_command_bins: [realRuntime.node_exe],
          shared_readonly_dirs: [],
        },
      ],
    };

    // 1. MISSING_CREDENTIAL -> auth_required
    const pAuth = path.join(ordersDir, 'DSH-AUTH.order.json');
    fs.writeFileSync(pAuth, JSON.stringify({ task_id: 'DSH-AUTH', project_id: 'dsh-proj', mode: 'review', adapter: 'dsh-cli', profile: 'light', base_commit: head, prompt: 'TRIGGER_MISSING_CRED' }), 'utf8');
    const rAuth = await executeRunOrder(pAuth, { runtime, projectsConfig });
    assert.equal(rAuth.record.status, 'auth_required');

    // 2. Implement initial (fails verify) -> rework with session_id (passes verify & applies)
    const pImpl = path.join(ordersDir, 'DSH-IMPL.order.json');
    fs.writeFileSync(
      pImpl,
      JSON.stringify({
        task_id: 'DSH-IMPL',
        project_id: 'dsh-proj',
        mode: 'implement',
        adapter: 'dsh-cli',
        profile: 'standard',
        base_commit: head,
        allowed_changes: { modify: ['src/math.mjs'], create: [], delete: [] },
        verify_commands: [{ name: 'math_test', argv: [realRuntime.node_exe, 'tests/math.test.mjs'] }],
        prompt: 'Fix add()',
      }),
      'utf8'
    );
    const r1 = await executeRunOrder(pImpl, { runtime, projectsConfig });
    assert.equal(r1.record.status, 'verify_failed');
    assert.equal(r1.record.session_id, 'session-dsh-1');

    fs.writeFileSync(
      pImpl,
      JSON.stringify({
        task_id: 'DSH-IMPL',
        project_id: 'dsh-proj',
        mode: 'implement',
        adapter: 'dsh-cli',
        profile: 'standard',
        rework: true,
        session_id: 'session-dsh-1',
        base_commit: head,
        allowed_changes: { modify: ['src/math.mjs'], create: [], delete: [] },
        verify_commands: [{ name: 'math_test', argv: [realRuntime.node_exe, 'tests/math.test.mjs'] }],
        prompt: 'Retry and fix add()',
      }),
      'utf8'
    );
    const r2 = await executeRunOrder(pImpl, { runtime, projectsConfig });
    assert.equal(r2.record.status, 'verified_ready_to_apply');
    assert.equal(r2.record.adapter, 'dsh-cli');
    assert.equal(r2.record.run_attempts[1].usage_source, 'dsh_headless_json');
  } finally {
    delete process.env.MOCK_MISSING_CRED;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
