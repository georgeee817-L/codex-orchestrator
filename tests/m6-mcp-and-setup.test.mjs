import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { installPlugin, registerProject } from '../scripts/setup.mjs';
import { ORCH_ROOT } from '../src/config.mjs';
import { loadTestRuntime } from './helpers/test-runtime.mjs';
import { runGit } from '../src/workspace-manager.mjs';

const realRuntime = loadTestRuntime();

function writeMockCodex(dir) {
  const mockPath = path.join(dir, 'mock-codex.mjs');
  const script = `
let stdinData = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { stdinData += c; });
process.stdin.on('end', () => {
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr-mcp-001' }));
  console.log(JSON.stringify({ type: 'turn.started' }));
  console.log(JSON.stringify({ type: 'item.completed', item: { id: '1', type: 'agent_message', text: 'MCP_REVIEW_OK:' + stdinData.trim() } }));
  console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 15, output_tokens: 6 } }));
  process.exit(0);
});
`;
  fs.writeFileSync(mockPath, script, 'utf8');
  return mockPath;
}

test('M6: stdio MCP adapter handles initialize, tools/list, codex_list_projects, codex_review, and codex_status', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm6-mcp-'));
  const cfgDir = path.join(tmp, 'config');
  const stateDir = path.join(tmp, 'state');
  const repoDir = path.join(tmp, 'repo');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });

  let child;
  try {
    fs.writeFileSync(path.join(repoDir, 'app.mjs'), 'export const x = 1;\n', 'utf8');
    assert.equal(runGit(realRuntime.git_exe, repoDir, ['init', '-q']).status, 0);
    assert.equal(runGit(realRuntime.git_exe, repoDir, ['config', 'user.name', 'Test']).status, 0);
    assert.equal(runGit(realRuntime.git_exe, repoDir, ['config', 'user.email', 'test@local']).status, 0);
    assert.equal(runGit(realRuntime.git_exe, repoDir, ['add', '-A']).status, 0);
    assert.equal(runGit(realRuntime.git_exe, repoDir, ['commit', '-q', '-m', 'init']).status, 0);

    const mockCodex = writeMockCodex(tmp);
    fs.writeFileSync(
      path.join(cfgDir, 'runtime.json'),
      JSON.stringify({
        node_exe: realRuntime.node_exe,
        git_exe: realRuntime.git_exe,
        codex_exe: realRuntime.node_exe,
        codex_prefix_args: [mockCodex],
        codex_cli_version: '0.172.0-mock',
        windows_sandbox: 'elevated',
        default_reasoning_effort: 'high',
        default_reasoning_summary: 'detailed',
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
            project_id: 'mcp-demo',
            root_path: repoDir,
            allowed_modes: ['review', 'implement', 'integrate'],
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
    assert.equal(initRes.result.serverInfo.name, 'codex-orchestrator');
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

    const pingRes = await rpc(2, 'ping', {});
    assert.deepEqual(pingRes.result, {});

    const listRes = await rpc(3, 'tools/list', {});
    const toolNames = listRes.result.tools.map((t) => t.name);
    for (const expected of [
      'codex_list_projects',
      'codex_review',
      'codex_implement',
      'codex_apply',
      'codex_integrate',
      'codex_status',
      'codex_cancel',
    ]) {
      assert.ok(toolNames.includes(expected), `Missing MCP tool ${expected}`);
    }

    const projsRes = await rpc(4, 'tools/call', { name: 'codex_list_projects', arguments: {} });
    assert.equal(projsRes.result.isError, false);
    const projsData = JSON.parse(projsRes.result.content[0].text);
    assert.equal(projsData.projects[0].project_id, 'mcp-demo');

    const revRes = await rpc(5, 'tools/call', {
      name: 'codex_review',
      arguments: { task_id: 'T-MCP-REV-1', project_id: 'mcp-demo', prompt: '中文评审' },
    });
    assert.equal(revRes.result.isError, false);
    const revData = JSON.parse(revRes.result.content[0].text);
    assert.equal(revData.record.status, 'verified_ready_to_apply');
    assert.equal(revData.record.session_id, 'thr-mcp-001');
    assert.equal(revData.record.final_text, 'MCP_REVIEW_OK:中文评审');

    const statusRes = await rpc(6, 'tools/call', {
      name: 'codex_status',
      arguments: { task_id: 'T-MCP-REV-1' },
    });
    assert.equal(statusRes.result.isError, false);
    const statusData = JSON.parse(statusRes.result.content[0].text);
    assert.equal(statusData.record.task_id, 'T-MCP-REV-1');

    child.stdin.end();
    await new Promise((r) => child.on('close', r));
  } finally {
    if (child) child.kill();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M6: setup registerProject & installPlugin validate git toplevel and render portable plugin', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm6-setup-'));
  const cfgDir = path.join(tmp, 'config');
  const repoDir = path.join(tmp, 'my-repo');
  const subDir = path.join(repoDir, 'nested');
  const nonGitDir = path.join(tmp, 'not-git');
  const pluginDest = path.join(tmp, 'plugin-dest');

  fs.mkdirSync(cfgDir, { recursive: true });
  fs.mkdirSync(subDir, { recursive: true });
  fs.mkdirSync(nonGitDir, { recursive: true });

  try {
    fs.writeFileSync(path.join(repoDir, 'index.mjs'), 'export const a = 1;\n', 'utf8');
    assert.equal(runGit(realRuntime.git_exe, repoDir, ['init', '-q']).status, 0);
    assert.equal(runGit(realRuntime.git_exe, repoDir, ['config', 'user.name', 'Test']).status, 0);
    assert.equal(runGit(realRuntime.git_exe, repoDir, ['config', 'user.email', 'test@local']).status, 0);
    assert.equal(runGit(realRuntime.git_exe, repoDir, ['add', '-A']).status, 0);
    assert.equal(runGit(realRuntime.git_exe, repoDir, ['commit', '-q', '-m', 'init']).status, 0);

    fs.writeFileSync(
      path.join(cfgDir, 'runtime.json'),
      JSON.stringify({
        node_exe: realRuntime.node_exe,
        git_exe: realRuntime.git_exe,
        codex_exe: realRuntime.codex_exe,
        state_dir: path.join(tmp, 'state'),
      }),
      'utf8'
    );

    assert.throws(() => registerProject({ projectId: 'bad1', rootPath: nonGitDir, configDir: cfgDir }), /not a git repository/);
    assert.throws(() => registerProject({ projectId: 'bad2', rootPath: subDir, configDir: cfgDir }), /toplevel/);

    const entry = registerProject({
      projectId: 'valid-proj',
      rootPath: repoDir,
      modes: ['review', 'implement', 'integrate'],
      configDir: cfgDir,
    });
    assert.equal(entry.project_id, 'valid-proj');
    const saved = JSON.parse(fs.readFileSync(path.join(cfgDir, 'projects.json'), 'utf8'));
    assert.equal(saved.projects[0].project_id, 'valid-proj');

    installPlugin({ nodeExe: realRuntime.node_exe, repoRoot: ORCH_ROOT, pluginBaseDir: pluginDest });
    const mcpCfg = JSON.parse(fs.readFileSync(path.join(pluginDest, 'mcp_config.json'), 'utf8'));
    assert.equal(mcpCfg.mcpServers['codex-orchestrator'].command, realRuntime.node_exe);
    assert.equal(mcpCfg.mcpServers['codex-orchestrator'].timeoutSeconds, 960);
    assert.ok(fs.existsSync(path.join(pluginDest, 'plugin.json')));
    assert.ok(fs.existsSync(path.join(pluginDest, 'skills', 'codex-orchestrator', 'SKILL.md')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
