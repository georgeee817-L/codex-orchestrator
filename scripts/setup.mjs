import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  loadProjectsConfig,
  loadRuntimeConfig,
  ORCH_ROOT,
  resolveDefaultConfigDir,
  resolveDefaultHomeDir,
} from '../src/config.mjs';
import { runDoctor } from '../src/doctor.mjs';
import { assertDirRealNoLinks, normalizeRelPath } from '../src/path-guard.mjs';
import { DEFAULT_AUTH, DEFAULT_MODEL_ALIASES, DEFAULT_PROFILES, DEFAULT_QUOTA } from '../src/policy.mjs';
import { atomicWriteJson, validateTaskId } from '../src/workspace-manager.mjs';

function runDirect(cmd, args, opts = {}) {
  return spawnSync(cmd, args, {
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    ...opts,
  });
}

function firstExistingFile(candidates) {
  for (const p of candidates) {
    if (!p) continue;
    try {
      if (fs.existsSync(p) && fs.statSync(p).isFile()) return fs.realpathSync(p);
    } catch {
      // ignore
    }
  }
  return null;
}

export function detectGitExe() {
  const whereCmd = process.platform === 'win32' ? 'where.exe' : 'which';
  const r = runDirect(whereCmd, ['git']);
  const fromPath = !r.error && r.status === 0
    ? (r.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
    : [];

  const winCandidates = [];
  if (process.platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const wingetPkgDir = path.join(localApp, 'Microsoft', 'WinGet', 'Packages');
    if (fs.existsSync(wingetPkgDir)) {
      for (const ent of fs.readdirSync(wingetPkgDir)) {
        if (ent.startsWith('Git.MinGit')) {
          winCandidates.push(path.join(wingetPkgDir, ent, 'cmd', 'git.exe'));
        }
      }
    }
    winCandidates.push(
      'C:\\Program Files\\Git\\cmd\\git.exe',
      'C:\\Program Files (x86)\\Git\\cmd\\git.exe',
      'D:\\Git\\cmd\\git.exe',
      path.join(localApp, 'Programs', 'Git', 'cmd', 'git.exe')
    );
  }
  return firstExistingFile([...fromPath, ...winCandidates]);
}

function resolveNpmCmd(nodeExe) {
  if (process.platform === 'win32') {
    const sibling = path.join(path.dirname(nodeExe), 'npm.cmd');
    if (fs.existsSync(sibling)) return sibling;
    return 'npm.cmd';
  }
  const sibling = path.join(path.dirname(nodeExe), 'npm');
  if (fs.existsSync(sibling)) return sibling;
  return 'npm';
}

export function detectCodexExe(nodeExe) {
  const candidates = [];
  const npmCmd = resolveNpmCmd(nodeExe);
  const npmPrefixRes = process.platform === 'win32'
    ? runDirect('cmd.exe', ['/d', '/c', npmCmd, 'prefix', '-g'])
    : runDirect(npmCmd, ['prefix', '-g']);

  if (!npmPrefixRes.error && npmPrefixRes.status === 0) {
    const prefix = (npmPrefixRes.stdout || '').trim();
    if (prefix) {
      const codexPkgRoot = path.join(prefix, 'node_modules', '@openai', 'codex', 'node_modules', '@openai');
      if (process.platform === 'win32') {
        const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
        const triple = process.arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc';
        candidates.push(path.join(codexPkgRoot, `codex-win32-${arch}`, 'vendor', triple, 'bin', 'codex.exe'));
      } else if (process.platform === 'darwin') {
        const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
        const triple = process.arch === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin';
        candidates.push(path.join(codexPkgRoot, `codex-darwin-${arch}`, 'vendor', triple, 'codex', 'codex'));
      } else {
        const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
        const triple = process.arch === 'arm64' ? 'aarch64-unknown-linux-musl' : 'x86_64-unknown-linux-musl';
        candidates.push(path.join(codexPkgRoot, `codex-linux-${arch}`, 'vendor', triple, 'codex', 'codex'));
      }
    }
  }

  const whereCmd = process.platform === 'win32' ? 'where.exe' : 'which';
  const r = runDirect(whereCmd, ['codex']);
  if (!r.error && r.status === 0) {
    for (const line of (r.stdout || '').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed && !trimmed.toLowerCase().endsWith('.ps1')) {
        candidates.push(trimmed);
      }
    }
  }
  return firstExistingFile(candidates);
}

export function registerProject({
  projectId,
  rootPath,
  modes = ['review', 'implement', 'integrate'],
  bins = [],
  promptRoots = [],
  sharedDeps = [],
  configDir = null,
}) {
  validateTaskId(projectId);
  const realRoot = assertDirRealNoLinks(rootPath);
  const runtime = loadRuntimeConfig(configDir ? { configDir } : {});
  const topRes = runDirect(runtime.git_exe, ['-c', 'core.quotepath=false', 'rev-parse', '--show-toplevel'], {
    cwd: realRoot,
  });
  if (topRes.error || topRes.status !== 0) {
    throw new Error(`Directory is not a git repository: ${realRoot}`);
  }
  const canonical = (p) => (fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p));
  const top = canonical(topRes.stdout.trim());
  const canonRoot = canonical(realRoot);
  const eq = process.platform === 'win32'
    ? top.toLowerCase() === canonRoot.toLowerCase()
    : top === canonRoot;
  if (!eq) {
    throw new Error(`Project root must be git repository toplevel (${top}), not subdirectory (${canonRoot})`);
  }

  const defaultHome = resolveDefaultHomeDir();
  const projectsPath = configDir
    ? path.join(path.resolve(configDir), 'projects.json')
    : path.join(resolveDefaultConfigDir(), 'projects.json');
  let cfg = { projects: [] };
  if (fs.existsSync(projectsPath)) {
    cfg = loadProjectsConfig({ projectsPath });
  }

  const resolvedBins = Array.from(new Set([runtime.node_exe, ...bins].map((b) => fs.realpathSync(path.resolve(b)))));
  const resolvedPromptRoots = [];
  for (const r of promptRoots.length ? promptRoots : [path.join(defaultHome, 'scratch'), path.join(defaultHome, 'orders')]) {
    if (fs.existsSync(r)) resolvedPromptRoots.push(assertDirRealNoLinks(r));
  }

  const resolvedSharedDeps = Array.from(new Set((sharedDeps || []).map((rel) => normalizeRelPath(rel))));

  const entry = {
    project_id: projectId,
    root_path: realRoot,
    allowed_modes: modes,
    sandbox_mode: modes.includes('implement') ? 'workspace-write' : 'read-only',
    allowed_command_bins: resolvedBins,
    allowed_prompt_roots: resolvedPromptRoots,
    shared_readonly_dirs: resolvedSharedDeps,
  };

  const idx = cfg.projects.findIndex((p) => p.project_id === projectId);
  if (idx >= 0) {
    const previous = cfg.projects[idx];
    if (previous.root_path === realRoot && Array.isArray(previous.mcp_check_argv)) {
      entry.mcp_check_argv = previous.mcp_check_argv;
    }
    cfg.projects[idx] = entry;
  } else {
    cfg.projects.push(entry);
  }
  atomicWriteJson(projectsPath, cfg);
  return entry;
}

export function installPlugin({ nodeExe, repoRoot = ORCH_ROOT, pluginBaseDir = null }) {
  const targetDir = pluginBaseDir
    ? path.resolve(pluginBaseDir)
    : path.join(os.homedir(), '.gemini', 'config', 'plugins', 'codex-orchestrator');
  const srcPluginDir = path.join(repoRoot, 'plugin');

  fs.mkdirSync(path.join(targetDir, 'skills', 'codex-orchestrator'), { recursive: true });
  fs.copyFileSync(path.join(srcPluginDir, 'plugin.json'), path.join(targetDir, 'plugin.json'));
  fs.copyFileSync(
    path.join(srcPluginDir, 'skills', 'codex-orchestrator', 'SKILL.md'),
    path.join(targetDir, 'skills', 'codex-orchestrator', 'SKILL.md')
  );

  const template = fs.readFileSync(path.join(srcPluginDir, 'mcp_config.template.json'), 'utf8');
  const mcpObj = JSON.parse(template);
  const adapterPath = path.join(repoRoot, 'src', 'mcp-adapter.mjs');
  mcpObj.mcpServers['codex-orchestrator'].command = nodeExe;
  mcpObj.mcpServers['codex-orchestrator'].args = [adapterPath];
  atomicWriteJson(path.join(targetDir, 'mcp_config.json'), mcpObj);

  return { plugin_dir: targetDir, adapter_js: adapterPath };
}

const VALID_HOSTS = new Set(['antigravity', 'codex', 'claude', 'cursor']);

function renderMacaHostInstructions(host) {
  return `# MACA (Multi-Agent Cooperative Architects) — ${host} Controller Guide

Use the \`maca\` MCP server (\`maca_*\` or \`codex_*\` tools) to run isolated, verified multi-agent coding workflows:

1. **Discover Projects**: Call \`maca_list_projects\` before dispatching any work order.
2. **Adversarial Review**: Use \`maca_review\` (with \`compact: true\`) for blind design/diff review. If \`roles.reviewer.adapter === "controller_self"\`, perform the read-only review directly as controller without spawning an extra worker.
3. **Isolated Implementation**: Dispatch scoped 1–4 file modules via \`maca_implement\` with explicit \`allowed_changes\` and registered \`verify_commands\`. Pass \`adapter\` / \`provider\` / \`profile\` as configured in \`config/runtime.json\`.
4. **Transactional Apply**: Only call \`maca_apply\` when \`status === "verified_ready_to_apply"\`.
5. **Cross-Module Integration Gate**: Run \`maca_integrate\` across combined modules and verify \`confirm.confirmed === true\` before final delivery.
6. **Cleanup**: Run \`maca_cleanup\` periodically to prune finished worktrees.
`;
}

/**
 * Generate portable MCP + instruction configs for any supported controller host
 * (antigravity, codex, claude, cursor).
 */
export function generateHostConfig({ host, repoRoot = ORCH_ROOT, outDir = null, nodeExe = null, pluginBaseDir = null }) {
  const targetHost = String(host || '').trim().toLowerCase();
  if (!VALID_HOSTS.has(targetHost)) {
    throw new Error(`Unsupported host '${host}': expected one of ${[...VALID_HOSTS].join(', ')}`);
  }
  const resolvedNode = nodeExe || fs.realpathSync(process.execPath);
  const adapterPath = path.join(repoRoot, 'src', 'mcp-adapter.mjs');

  if (targetHost === 'antigravity') {
    return {
      host: 'antigravity',
      ...installPlugin({ repoRoot, nodeExe: resolvedNode, pluginBaseDir }),
    };
  }

  const dest = path.resolve(outDir || path.join(repoRoot, 'scratch', `host-${targetHost}`));
  fs.mkdirSync(dest, { recursive: true });
  const instructions = renderMacaHostInstructions(targetHost);
  const files = [];

  if (targetHost === 'codex') {
    const escapedNode = resolvedNode.replace(/\\/g, '\\\\');
    const escapedAdapter = adapterPath.replace(/\\/g, '\\\\');
    const toml = [
      '# Add this block to ~/.codex/config.toml to use Codex (GPT) as MACA controller',
      '[mcp_servers.maca]',
      `command = "${escapedNode}"`,
      `args = ["${escapedAdapter}"]`,
      'startup_timeout_sec = 30',
      'tool_timeout_sec = 960',
      '',
    ].join('\n');
    const tomlPath = path.join(dest, 'codex-mcp.toml');
    const agentsPath = path.join(dest, 'AGENTS.md');
    fs.writeFileSync(tomlPath, toml, 'utf8');
    fs.writeFileSync(agentsPath, instructions, 'utf8');
    files.push(tomlPath, agentsPath);
  } else if (targetHost === 'claude') {
    const mcpPath = path.join(dest, '.mcp.json');
    const claudeMdPath = path.join(dest, 'CLAUDE.md');
    atomicWriteJson(mcpPath, {
      mcpServers: {
        maca: {
          command: resolvedNode,
          args: [adapterPath],
        },
      },
    });
    fs.writeFileSync(claudeMdPath, instructions, 'utf8');
    files.push(mcpPath, claudeMdPath);
  } else if (targetHost === 'cursor') {
    const cursorDir = path.join(dest, '.cursor');
    const rulesDir = path.join(cursorDir, 'rules');
    fs.mkdirSync(rulesDir, { recursive: true });
    const mcpPath = path.join(cursorDir, 'mcp.json');
    const rulePath = path.join(rulesDir, 'maca.mdc');
    atomicWriteJson(mcpPath, {
      mcpServers: {
        maca: {
          command: resolvedNode,
          args: [adapterPath],
        },
      },
    });
    fs.writeFileSync(
      rulePath,
      `---\ndescription: MACA Multi-Agent Cooperative Architects workflow rules\nalwaysApply: false\n---\n\n${instructions}`,
      'utf8'
    );
    files.push(mcpPath, rulePath);
  }

  return {
    host: targetHost,
    out_dir: dest,
    adapter_js: adapterPath,
    files,
  };
}

function isUnmodifiedV11Profiles(profiles) {
  if (!profiles || typeof profiles !== 'object' || Array.isArray(profiles)) return false;
  const keys = Object.keys(profiles).sort();
  if (keys.length !== 3 || keys[0] !== 'deep' || keys[1] !== 'light' || keys[2] !== 'standard') {
    return false;
  }
  return (
    profiles.light?.model === null &&
    profiles.light?.reasoning_effort === 'medium' &&
    profiles.light?.timeouts_sec?.review === 180 &&
    profiles.light?.timeouts_sec?.implement === 300 &&
    profiles.standard?.model === null &&
    profiles.standard?.reasoning_effort === 'high' &&
    profiles.standard?.timeouts_sec?.review === 300 &&
    profiles.standard?.timeouts_sec?.implement === 600 &&
    profiles.deep?.model === null &&
    profiles.deep?.reasoning_effort === 'xhigh' &&
    profiles.deep?.timeouts_sec?.review === 480 &&
    profiles.deep?.timeouts_sec?.implement === 900
  );
}

function isUnmodifiedV12EarlyProfiles(profiles) {
  if (!profiles || typeof profiles !== 'object' || Array.isArray(profiles)) return false;
  const keys = Object.keys(profiles).sort();
  if (keys.length !== 3 || keys[0] !== 'deep' || keys[1] !== 'light' || keys[2] !== 'standard') {
    return false;
  }
  const hasModeSplit = Boolean(profiles.light?.review || profiles.standard?.review || profiles.deep?.review);
  if (hasModeSplit) {
    return (
      profiles.light?.review?.model === 'gpt-6.2-astra' &&
      profiles.light?.review?.reasoning_effort === 'medium' &&
      profiles.light?.implement?.model === 'gpt-6.2-sol' &&
      profiles.light?.implement?.reasoning_effort === 'medium' &&
      profiles.standard?.review?.model === 'gpt-6.2-astra' &&
      profiles.standard?.review?.reasoning_effort === 'medium' &&
      profiles.standard?.implement?.model === 'gpt-6.2-sol' &&
      profiles.standard?.implement?.reasoning_effort === 'high' &&
      profiles.deep?.review?.model === 'gpt-6.2-astra' &&
      profiles.deep?.review?.reasoning_effort === 'high' &&
      profiles.deep?.implement?.model === 'gpt-6.2-astra' &&
      (profiles.deep?.implement?.reasoning_effort === 'high' || profiles.deep?.implement?.reasoning_effort === 'medium')
    );
  }
  return (
    profiles.light?.model === 'gpt-6.2-sol' &&
    (profiles.light?.reasoning_effort === 'high' || profiles.light?.reasoning_effort === 'medium') &&
    profiles.light?.timeouts_sec?.review === 240 &&
    profiles.light?.timeouts_sec?.implement === 420 &&
    profiles.standard?.model === 'gpt-6.2-sol' &&
    (profiles.standard?.reasoning_effort === 'xhigh' || profiles.standard?.reasoning_effort === 'high') &&
    profiles.standard?.timeouts_sec?.review === 360 &&
    profiles.standard?.timeouts_sec?.implement === 720 &&
    profiles.deep?.model === 'gpt-6.2-astra' &&
    (profiles.deep?.reasoning_effort === 'xhigh' || profiles.deep?.reasoning_effort === 'high') &&
    profiles.deep?.timeouts_sec?.review === 480 &&
    profiles.deep?.timeouts_sec?.implement === 900
  );
}

export function initSetup({
  repoRoot = ORCH_ROOT,
  homeDir = null,
  pluginBaseDir = null,
  resetProfiles = false,
} = {}) {
  const effectiveHome = homeDir
    ? path.resolve(homeDir)
    : (repoRoot !== ORCH_ROOT ? path.resolve(repoRoot) : resolveDefaultHomeDir());
  const nodeExe = fs.realpathSync(process.execPath);
  const gitExe = detectGitExe();
  if (!gitExe) {
    throw new Error('Could not locate git executable. Install Git for Windows / MinGit and re-run setup.');
  }
  const codexExe = detectCodexExe(nodeExe);
  if (!codexExe) {
    throw new Error('Could not locate @openai/codex binary. Run npm install -g @openai/codex and re-run setup.');
  }

  const verRes = runDirect(codexExe, ['--version']);
  const codexVersion = (verRes.stdout || '').trim().split(/\s+/).pop() || 'unknown';
  const loginRes = runDirect(codexExe, ['login', 'status']);
  const loginStatus = (loginRes.stdout || loginRes.stderr || '').trim();

  const runtimePath = path.join(effectiveHome, 'config', 'runtime.json');
  let prevRuntime = {};
  if (fs.existsSync(runtimePath)) {
    try {
      prevRuntime = JSON.parse(fs.readFileSync(runtimePath, 'utf8'));
    } catch {
      prevRuntime = {};
    }
  }

  const useDefaultProfiles =
    resetProfiles ||
    !prevRuntime.profiles ||
    isUnmodifiedV11Profiles(prevRuntime.profiles) ||
    isUnmodifiedV12EarlyProfiles(prevRuntime.profiles);

  const defaultEffort =
    useDefaultProfiles && (!prevRuntime.default_reasoning_effort || prevRuntime.default_reasoning_effort === 'xhigh')
      ? 'high'
      : (prevRuntime.default_reasoning_effort || 'high');

  const runtimeCfg = {
    node_exe: nodeExe,
    git_exe: gitExe,
    codex_exe: codexExe,
    codex_cli_version: codexVersion,
    windows_sandbox: prevRuntime.windows_sandbox || 'elevated',
    default_reasoning_effort: defaultEffort,
    default_reasoning_summary: prevRuntime.default_reasoning_summary || 'detailed',
    default_timeouts_sec: prevRuntime.default_timeouts_sec || { review: 300, implement: 900 },
    profiles: useDefaultProfiles ? DEFAULT_PROFILES : prevRuntime.profiles,
    model_aliases: {
      ...DEFAULT_MODEL_ALIASES,
      ...(prevRuntime.model_aliases && typeof prevRuntime.model_aliases === 'object' ? prevRuntime.model_aliases : {}),
    },
    auth: {
      primary: prevRuntime.auth?.primary || DEFAULT_AUTH.primary,
      allow_api_key_fallback: prevRuntime.auth?.allow_api_key_fallback ?? DEFAULT_AUTH.allow_api_key_fallback,
      api_key_env_var: prevRuntime.auth?.api_key_env_var || DEFAULT_AUTH.api_key_env_var,
    },
    quota: {
      default_cooldown_sec: prevRuntime.quota?.default_cooldown_sec || DEFAULT_QUOTA.default_cooldown_sec,
      require_elevated_approval:
        prevRuntime.quota?.require_elevated_approval ?? DEFAULT_QUOTA.require_elevated_approval,
      max_deep_runs_24h:
        prevRuntime.quota?.max_deep_runs_24h ?? DEFAULT_QUOTA.max_deep_runs_24h,
      max_launches_per_task:
        prevRuntime.quota?.max_launches_per_task ?? DEFAULT_QUOTA.max_launches_per_task,
      allowed_profiles:
        prevRuntime.quota?.allowed_profiles ?? DEFAULT_QUOTA.allowed_profiles,
      sample_account_window:
        prevRuntime.quota?.sample_account_window ?? true,
    },
    proxy_url: prevRuntime.proxy_url ?? null,
    state_dir: prevRuntime.state_dir || path.join(effectiveHome, 'state'),
  };

  fs.mkdirSync(path.join(effectiveHome, 'orders'), { recursive: true });
  fs.mkdirSync(path.join(effectiveHome, 'scratch'), { recursive: true });
  fs.mkdirSync(runtimeCfg.state_dir, { recursive: true });
  atomicWriteJson(runtimePath, runtimeCfg);

  const projectsPath = path.join(effectiveHome, 'config', 'projects.json');
  if (!fs.existsSync(projectsPath)) {
    const hasGitRoot = fs.existsSync(path.join(repoRoot, '.git'));
    const defaultProj = {
      projects: hasGitRoot
        ? [
            {
              project_id: 'orchestrator-self',
              root_path: repoRoot,
              allowed_modes: ['review'],
              sandbox_mode: 'read-only',
              allowed_command_bins: [nodeExe],
              allowed_prompt_roots: [path.join(effectiveHome, 'scratch'), path.join(effectiveHome, 'orders')],
            },
          ]
        : [],
    };
    atomicWriteJson(projectsPath, defaultProj);
  }

  const pluginInfo = installPlugin({ nodeExe, repoRoot, pluginBaseDir });
  return {
    runtime_path: runtimePath,
    projects_path: projectsPath,
    node_exe: nodeExe,
    git_exe: gitExe,
    codex_exe: codexExe,
    codex_version: codexVersion,
    login_status: loginStatus,
    plugin_dir: pluginInfo.plugin_dir,
  };
}

function main() {
  const argv = process.argv.slice(2);
  const sub = argv[0];

  if (!sub || sub === 'init' || sub === '--reset-profiles') {
    const summary = initSetup({ resetProfiles: argv.includes('--reset-profiles') });
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return;
  }

  if (sub === 'register' && argv[1] && argv[2]) {
    const projectId = argv[1];
    const rootPath = argv[2];
    let modes = ['review', 'implement', 'integrate'];
    const bins = [];
    const sharedDeps = [];
    for (let i = 3; i < argv.length; i++) {
      if (argv[i] === '--modes' && argv[i + 1]) {
        modes = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
      } else if (argv[i] === '--bin' && argv[i + 1]) {
        bins.push(argv[++i]);
      } else if (argv[i] === '--shared-dep' && argv[i + 1]) {
        sharedDeps.push(argv[++i]);
      }
    }
    const entry = registerProject({ projectId, rootPath, modes, bins, sharedDeps });
    process.stdout.write(`${JSON.stringify({ registered: entry }, null, 2)}\n`);
    return;
  }

  if (sub === 'doctor') {
    const runtime = loadRuntimeConfig();
    const projectsConfig = loadProjectsConfig();
    const report = runDoctor({ runtime, projectsConfig, repoRoot: ORCH_ROOT });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    if (report.health === 'fail') process.exitCode = 1;
    return;
  }

  if (sub === 'host' && argv[1]) {
    let outDir = null;
    for (let i = 2; i < argv.length; i++) {
      if (argv[i] === '--out' && argv[i + 1]) outDir = argv[++i];
    }
    const res = generateHostConfig({ host: argv[1], outDir });
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return;
  }

  if (sub === 'uninstall-plugin') {
    const targetDir = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'codex-orchestrator');
    if (fs.existsSync(targetDir)) {
      fs.rmSync(targetDir, { recursive: true, force: true });
      process.stdout.write(`${JSON.stringify({ removed: true, plugin_dir: targetDir }, null, 2)}\n`);
    } else {
      process.stdout.write(`${JSON.stringify({ removed: false, reason: 'not_installed' }, null, 2)}\n`);
    }
    return;
  }

  process.stderr.write('Usage:\n  node scripts/setup.mjs [init]\n  node scripts/setup.mjs doctor\n  node scripts/setup.mjs register <project_id> <root_path> [--modes review,implement,integrate] [--bin <abs_exe>] [--shared-dep node_modules]\n  node scripts/setup.mjs uninstall-plugin\n');
  process.exitCode = 1;
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  main();
}
