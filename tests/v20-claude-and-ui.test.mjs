import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { executeRunOrder } from '../src/cli.mjs';
import { ORCH_ROOT } from '../src/config.mjs';
import { loadTestRuntime } from './helpers/test-runtime.mjs';
import { startUiServer } from '../src/ui-server.mjs';
import { runGit } from '../src/workspace-manager.mjs';

const realRuntime = loadTestRuntime();

function makeTempRepo() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'maca-v20-ui-'));
  const repoDir = path.join(tmp, 'repo');
  const stateDir = path.join(tmp, 'state');
  const ordersDir = path.join(tmp, 'orders');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'tests'), { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(ordersDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'src', 'val.mjs'), 'export const val = 1;\n', 'utf8');
  fs.writeFileSync(
    path.join(repoDir, 'tests', 'val.test.mjs'),
    "import assert from 'node:assert/strict';\nimport { val } from '../src/val.mjs';\nassert.equal(val, 2);\n",
    'utf8'
  );
  assert.equal(runGit(realRuntime.git_exe, repoDir, ['init', '-q']).status, 0);
  assert.equal(runGit(realRuntime.git_exe, repoDir, ['config', 'user.email', 'test@local']).status, 0);
  assert.equal(runGit(realRuntime.git_exe, repoDir, ['config', 'user.name', 'Test']).status, 0);
  assert.equal(runGit(realRuntime.git_exe, repoDir, ['add', '-A']).status, 0);
  assert.equal(runGit(realRuntime.git_exe, repoDir, ['commit', '-q', '-m', 'init']).status, 0);
  const head = runGit(realRuntime.git_exe, repoDir, ['rev-parse', 'HEAD']).stdout.trim();
  return { tmp, repoDir, stateDir, ordersDir, head };
}

test('V20.3: claude-code CLI adapter parses stream-json, supports --resume rework, and enforces review zero-mutation guard', async () => {
  const { tmp, repoDir, stateDir, ordersDir, head } = makeTempRepo();
  const mockClaude = path.join(tmp, 'mock-claude.mjs');
  fs.writeFileSync(
    mockClaude,
    `import fs from 'node:fs';
const args = process.argv.slice(2);
const perm = args[args.indexOf('--permission-mode') + 1] || '';
const resume = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : '';
const stdin = fs.readFileSync(0, 'utf8');
if (stdin.includes('MUTATE_IN_REVIEW')) {
  fs.writeFileSync('rogue.tmp', 'dirty', 'utf8');
  console.log(JSON.stringify({ type: 'result', session_id: 'cl-mut', result: 'Sneaky review', usage: { input_tokens: 50, output_tokens: 10 } }));
  process.exit(0);
}
if (perm === 'plan') {
  console.log(JSON.stringify({ type: 'result', session_id: 'cl-rev-1', result: 'Read-only Claude review OK', usage: { input_tokens: 100, cache_read_input_tokens: 40, cache_creation_input_tokens: 10, output_tokens: 25 } }));
  process.exit(0);
}
if (resume === 'cl-impl-1') {
  fs.writeFileSync('src/val.mjs', 'export const val = 2;\\n', 'utf8');
  console.log(JSON.stringify({ type: 'assistant', session_id: 'cl-impl-1', message: { content: [{ type: 'tool_use', name: 'Edit' }] } }));
  console.log(JSON.stringify({ type: 'result', session_id: 'cl-impl-1', result: 'Updated val to 2', usage: { input_tokens: 150, output_tokens: 35 } }));
} else {
  console.log(JSON.stringify({ type: 'result', session_id: 'cl-impl-1', result: 'First pass incomplete', usage: { input_tokens: 120, output_tokens: 20 } }));
}
`,
    'utf8'
  );

  try {
    const runtime = {
      ...realRuntime,
      state_dir: stateDir,
      adapters: {
        claude_code: {
          claude_exe: realRuntime.node_exe,
          claude_prefix_args: [mockClaude],
          allowed_models: ['claude-haiku-4-5', 'claude-sonnet-4-6', 'claude-opus-4-6'],
        },
      },
    };
    const projectsConfig = {
      projects: [
        {
          project_id: 'cl-proj',
          root_path: repoDir,
          allowed_modes: ['review', 'implement'],
          sandbox_mode: 'workspace-write',
          allowed_command_bins: [realRuntime.node_exe],
          shared_readonly_dirs: [],
        },
      ],
    };

    // 1. Clean read-only review succeeds with claude_stream_json usage
    const pRev = path.join(ordersDir, 'CL-REV.order.json');
    fs.writeFileSync(pRev, JSON.stringify({ task_id: 'CL-REV', project_id: 'cl-proj', mode: 'review', adapter: 'claude-code', profile: 'standard', base_commit: head, prompt: 'review' }), 'utf8');
    const rRev = await executeRunOrder(pRev, { runtime, projectsConfig });
    assert.equal(rRev.record.status, 'verified_ready_to_apply');
    assert.equal(rRev.record.model, 'claude-sonnet-4-6');
    assert.equal(rRev.record.run_attempts[0].usage_source, 'claude_stream_json');
    assert.equal(rRev.record.usage.cached_input_tokens, 40);

    // 2. Rogue mutation during read-only review is caught by full-manifest zero-mutation guard
    const pMut = path.join(ordersDir, 'CL-MUT.order.json');
    fs.writeFileSync(pMut, JSON.stringify({ task_id: 'CL-MUT', project_id: 'cl-proj', mode: 'review', adapter: 'claude-code', profile: 'light', base_commit: head, prompt: 'MUTATE_IN_REVIEW' }), 'utf8');
    const rMut = await executeRunOrder(pMut, { runtime, projectsConfig });
    assert.equal(rMut.record.status, 'failed');
    assert.ok(rMut.record.error_summary.includes('review_workspace_mutated'));

    // 3. Implement initial fails verify -> --resume rework passes verify
    const pImpl = path.join(ordersDir, 'CL-IMPL.order.json');
    fs.writeFileSync(
      pImpl,
      JSON.stringify({
        task_id: 'CL-IMPL',
        project_id: 'cl-proj',
        mode: 'implement',
        adapter: 'claude-code',
        profile: 'standard',
        base_commit: head,
        allowed_changes: { modify: ['src/val.mjs'], create: [], delete: [] },
        verify_commands: [{ name: 'val_test', argv: [realRuntime.node_exe, 'tests/val.test.mjs'] }],
        prompt: 'set val to 2',
      }),
      'utf8'
    );
    const r1 = await executeRunOrder(pImpl, { runtime, projectsConfig });
    assert.equal(r1.record.status, 'verify_failed');
    assert.equal(r1.record.session_id, 'cl-impl-1');

    fs.writeFileSync(
      pImpl,
      JSON.stringify({
        task_id: 'CL-IMPL',
        project_id: 'cl-proj',
        mode: 'implement',
        adapter: 'claude-code',
        profile: 'standard',
        rework: true,
        session_id: 'cl-impl-1',
        base_commit: head,
        allowed_changes: { modify: ['src/val.mjs'], create: [], delete: [] },
        verify_commands: [{ name: 'val_test', argv: [realRuntime.node_exe, 'tests/val.test.mjs'] }],
        prompt: 'fix val to 2',
      }),
      'utf8'
    );
    const r2 = await executeRunOrder(pImpl, { runtime, projectsConfig });
    assert.equal(r2.record.status, 'verified_ready_to_apply');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('V20.4: local MACA UI server enforces loopback token auth, never leaks API keys, and persists role presets', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'maca-ui-srv-'));
  const rtPath = path.join(tmp, 'runtime.json');
  const stateDir = path.join(tmp, 'state');
  fs.mkdirSync(path.join(stateDir, 'tasks'), { recursive: true });
  const rtObj = { ...realRuntime, state_dir: stateDir };
  fs.writeFileSync(rtPath, JSON.stringify(rtObj, null, 2), 'utf8');

  const prevSecret = process.env.DEEPSEEK_API_KEY;
  const sentinelSecret = 'local-fixture-never-echo-sentinel-999';
  process.env.DEEPSEEK_API_KEY = sentinelSecret;

  const srv = await startUiServer({
    port: 0,
    runtimePath: rtPath,
    runtime: rtObj,
    projectsConfig: { projects: [{ project_id: 'p1', root_path: tmp, allowed_modes: ['review'] }] },
    repoRoot: ORCH_ROOT,
  });

  try {
    // 1. HTML dashboard served with injected session token
    const htmlRes = await fetch(`${srv.url}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('MACA — Multi-Agent Cooperative Architects'));
    assert.ok(html.includes(srv.token));

    // 2. Overview JSON never leaks raw secret values
    const ovRes = await fetch(`${srv.url}/api/overview`);
    assert.equal(ovRes.status, 200);
    const ovText = await ovRes.text();
    assert.ok(!ovText.includes(sentinelSecret));
    const ov = JSON.parse(ovText);
    assert.ok(ov.presets['gpt-lead-deepseek-exec']);
    assert.ok(ov.adapters.some((a) => a.id === 'claude-code'));

    // 3. POST /api/roles without token rejected with 403
    const unauthRes = await fetch(`${srv.url}/api/roles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roles: { preset: 'gpt-lead-deepseek-exec' } }),
    });
    assert.equal(unauthRes.status, 403);

    // 4. POST /api/roles with valid token persists to runtime.json
    const authRes = await fetch(`${srv.url}/api/roles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MACA-Token': srv.token },
      body: JSON.stringify({ roles: { preset: 'gpt-lead-deepseek-exec' } }),
    });
    assert.equal(authRes.status, 200);
    const savedDisk = JSON.parse(fs.readFileSync(rtPath, 'utf8'));
    assert.equal(savedDisk.roles.preset, 'gpt-lead-deepseek-exec');

    // 5. Tasks & host snippet endpoints work
    const tkRes = await fetch(`${srv.url}/api/tasks`);
    assert.equal(tkRes.status, 200);
    const hostRes = await fetch(`${srv.url}/api/hosts/codex`);
    assert.equal(hostRes.status, 200);
    const hostJson = await hostRes.json();
    assert.ok(hostJson.snippet.includes('[mcp_servers.maca]'));
    assert.ok(hostJson.auto_setup_prompt_zh.includes('<PROJECT_ID>'));
    assert.ok(hostJson.auto_setup_prompt_en.includes('<REPO_PATH>'));
    assert.ok(hostJson.daily_prompt_zh.includes('maca_implement'));

    // 6. POST /api/secrets requires token, writes local secrets.env without echoing value, and deletes cleanly
    const secUnauth = await fetch(`${srv.url}/api/secrets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'set', key: 'DASHSCOPE_API_KEY', value: 'local-fixture-qwen-secret-888' }),
    });
    assert.equal(secUnauth.status, 403);

    const secSet = await fetch(`${srv.url}/api/secrets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MACA-Token': srv.token },
      body: JSON.stringify({ action: 'set', key: 'DASHSCOPE_API_KEY', value: 'local-fixture-qwen-secret-888' }),
    });
    assert.equal(secSet.status, 200);
    const secSetText = await secSet.text();
    assert.ok(!secSetText.includes('local-fixture-qwen-secret-888'));
    assert.equal(JSON.parse(secSetText).configured, true);
    assert.ok(fs.existsSync(path.join(tmp, 'secrets.env')));

    const secDel = await fetch(`${srv.url}/api/secrets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MACA-Token': srv.token },
      body: JSON.stringify({ action: 'delete', key: 'DASHSCOPE_API_KEY' }),
    });
    assert.equal(secDel.status, 200);
    assert.equal(JSON.parse(await secDel.text()).configured, false);
  } finally {
    if (prevSecret === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = prevSecret;
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
