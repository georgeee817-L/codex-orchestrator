import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { generateHostConfig } from '../scripts/setup.mjs';
import { resolveOpenAiCompatConfig } from '../src/adapters/openai-compat.mjs';
import { executeRunOrder } from '../src/cli.mjs';
import { ORCH_ROOT } from '../src/config.mjs';
import { loadTestRuntime } from './helpers/test-runtime.mjs';
import { ROLE_PRESETS, resolveExecutionProfile, resolveRoleBinding } from '../src/policy.mjs';
import { runGit } from '../src/workspace-manager.mjs';

const realRuntime = loadTestRuntime();

function makeTempRepo() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'maca-v20-'));
  const repoDir = path.join(tmp, 'repo');
  const stateDir = path.join(tmp, 'state');
  const ordersDir = path.join(tmp, 'orders');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(ordersDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'src', 'app.mjs'), 'export const ok = true;\n', 'utf8');
  assert.equal(runGit(realRuntime.git_exe, repoDir, ['init', '-q']).status, 0);
  assert.equal(runGit(realRuntime.git_exe, repoDir, ['config', 'user.email', 'test@local']).status, 0);
  assert.equal(runGit(realRuntime.git_exe, repoDir, ['config', 'user.name', 'Test']).status, 0);
  assert.equal(runGit(realRuntime.git_exe, repoDir, ['add', '-A']).status, 0);
  assert.equal(runGit(realRuntime.git_exe, repoDir, ['commit', '-q', '-m', 'init']).status, 0);
  const head = runGit(realRuntime.git_exe, repoDir, ['rev-parse', 'HEAD']).stdout.trim();
  return { tmp, repoDir, stateDir, ordersDir, head };
}

test('V20.1: three-role presets, controller_self review short-circuit, and multi-provider openai-compat routing', async () => {
  assert.ok(ROLE_PRESETS['gpt-lead-deepseek-exec']);
  assert.ok(ROLE_PRESETS['gpt-lead-deepseek-api']);
  assert.ok(ROLE_PRESETS['claude-lead-codex-exec']);

  const rtPreset = { roles: { preset: 'gpt-lead-deepseek-api' } };
  const binding = resolveRoleBinding(rtPreset);
  assert.equal(binding.controller, 'codex');
  assert.equal(binding.reviewer.adapter, 'controller_self');
  assert.equal(binding.executor.adapter, 'openai-compat');
  assert.equal(binding.executor.provider, 'deepseek');

  const revProf = resolveExecutionProfile({ runtime: rtPreset, order: { mode: 'review', profile: 'standard' } });
  assert.equal(revProf.adapter, 'controller_self');
  const execProf = resolveExecutionProfile({ runtime: rtPreset, order: { mode: 'implement', profile: 'light' } });
  assert.equal(execProf.adapter, 'openai-compat');
  assert.equal(execProf.provider, 'deepseek');
  assert.equal(execProf.model, 'deepseek-chat');

  // Built-in qwen provider resolution
  const qwenCfg = resolveOpenAiCompatConfig({}, 'qwen', 'standard');
  assert.equal(qwenCfg.provider, 'qwen');
  assert.equal(qwenCfg.api_key_env_var, 'DASHSCOPE_API_KEY');
  assert.equal(qwenCfg.default_tier_model, 'qwen3-coder-plus');
  assert.throws(() => resolveOpenAiCompatConfig({}, 'unknown-provider'), /Unknown openai-compat provider/);

  // Live controller_self short-circuit + openai-compat (custom provider) review
  const { tmp, repoDir, stateDir, ordersDir, head } = makeTempRepo();
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(
        JSON.stringify({
          usage: { prompt_tokens: 90, completion_tokens: 25 },
          choices: [{ message: { role: 'assistant', content: 'Qwen review passed.' } }],
        })
      );
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const prevQwen = process.env.TEST_QWEN_KEY;
  process.env.TEST_QWEN_KEY = 'local-fixture-qwen-key-only';

  try {
    const projectsConfig = {
      projects: [
        {
          project_id: 'v20-demo',
          root_path: repoDir,
          allowed_modes: ['review', 'implement'],
          sandbox_mode: 'read-only',
          allowed_command_bins: [realRuntime.node_exe],
          shared_readonly_dirs: [],
        },
      ],
    };

    // 1. controller_self returns immediately without spawning a worker
    const selfOrder = path.join(ordersDir, 'SELF-REV.order.json');
    fs.writeFileSync(
      selfOrder,
      JSON.stringify({ task_id: 'SELF-REV', project_id: 'v20-demo', mode: 'review', profile: 'standard', base_commit: head, prompt: 'review' }),
      'utf8'
    );
    const selfRes = await executeRunOrder(selfOrder, {
      runtime: { ...realRuntime, state_dir: stateDir, roles: { preset: 'gpt-lead-deepseek-api' } },
      projectsConfig,
    });
    assert.equal(selfRes.controller_self_review, true);
    assert.equal(selfRes.adapter, 'controller_self');

    // 2. openai-compat with provider='qwen' runs cleanly
    const qwenOrder = path.join(ordersDir, 'QWEN-REV.order.json');
    fs.writeFileSync(
      qwenOrder,
      JSON.stringify({
        task_id: 'QWEN-REV',
        project_id: 'v20-demo',
        mode: 'review',
        adapter: 'openai-compat',
        provider: 'qwen',
        profile: 'light',
        base_commit: head,
        prompt: 'review src/app.mjs',
      }),
      'utf8'
    );
    const qwenRes = await executeRunOrder(qwenOrder, {
      runtime: {
        ...realRuntime,
        state_dir: stateDir,
        adapters: {
          openai_compat: {
            providers: {
              qwen: {
                enabled: true,
                base_url: baseUrl,
                api_key_env_var: 'TEST_QWEN_KEY',
                allow_private_endpoint: true,
              },
            },
          },
        },
      },
      projectsConfig,
    });
    assert.equal(qwenRes.record.status, 'verified_ready_to_apply');
    assert.equal(qwenRes.record.adapter, 'openai-compat');
    assert.equal(qwenRes.record.provider, 'qwen');
    assert.equal(qwenRes.record.run_attempts[0].usage_source, 'openai_compat_qwen_json');
  } finally {
    if (prevQwen === undefined) delete process.env.TEST_QWEN_KEY;
    else process.env.TEST_QWEN_KEY = prevQwen;
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('V20.2: MCP exposes canonical maca_* tools alongside codex_* aliases and setup host generates codex/claude/cursor configs', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'maca-v20-hosts-'));
  try {
    // 1. Host config generators for codex, claude, cursor
    for (const host of ['codex', 'claude', 'cursor']) {
      const outDir = path.join(tmp, `host-${host}`);
      const res = generateHostConfig({ host, repoRoot: ORCH_ROOT, outDir, nodeExe: realRuntime.node_exe });
      assert.equal(res.host, host);
      assert.ok(res.files.length === 2);
      for (const f of res.files) {
        assert.ok(fs.existsSync(f), `Expected generated file: ${f}`);
      }
    }
    const codexToml = fs.readFileSync(path.join(tmp, 'host-codex', 'codex-mcp.toml'), 'utf8');
    assert.ok(codexToml.includes('[mcp_servers.maca]'));
    const claudeMcp = JSON.parse(fs.readFileSync(path.join(tmp, 'host-claude', '.mcp.json'), 'utf8'));
    assert.ok(claudeMcp.mcpServers.maca.command);
    const cursorMcp = JSON.parse(fs.readFileSync(path.join(tmp, 'host-cursor', '.cursor', 'mcp.json'), 'utf8'));
    assert.ok(cursorMcp.mcpServers.maca.command);

    // 2. MCP server exposes maca_* tools and dispatches maca_list_projects identically to codex_list_projects
    const cfgDir = path.join(tmp, 'config');
    const stateDir = path.join(tmp, 'state');
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(cfgDir, 'runtime.json'), JSON.stringify({ ...realRuntime, state_dir: stateDir }), 'utf8');
    fs.writeFileSync(path.join(cfgDir, 'projects.json'), JSON.stringify({ projects: [] }), 'utf8');

    let child;
    try {
      child = spawn(realRuntime.node_exe, [path.join(ORCH_ROOT, 'src', 'mcp-adapter.mjs'), '--config-dir', cfgDir, '--state-dir', stateDir], {
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const responses = [];
      let buf = '';
      child.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line) responses.push(JSON.parse(line));
        }
      });
      const send = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`, 'utf8');
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
      send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
      send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'maca_list_projects', arguments: {} } });

      const deadline = Date.now() + 8000;
      while (responses.length < 3 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      child.kill();

      assert.equal(responses.length, 3);
      const toolNames = responses[1].result.tools.map((t) => t.name);
      assert.ok(toolNames.includes('codex_list_projects'));
      assert.ok(toolNames.includes('maca_list_projects'));
      assert.ok(toolNames.includes('maca_implement'));
      assert.equal(responses[2].result.isError, false);
      const listPayload = JSON.parse(responses[2].result.content[0].text);
      assert.ok(Array.isArray(listPayload.projects));
    } finally {
      if (child) child.kill();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
