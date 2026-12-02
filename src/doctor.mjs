import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ORCH_ROOT } from './config.mjs';
import { BLOCKED_EFFORTS, discoverCodexModels, VALID_EFFORTS } from './models.mjs';
import { assertInsideRoot } from './path-guard.mjs';
import { getQuotaStatus, normalizeRuntimePolicy } from './policy.mjs';
import { resolveProject } from './registry.mjs';
import { getGitStatusEntries, isPidAlive, readLockHolder } from './workspace-manager.mjs';

function checkBin(binPath, args = ['--version']) {
  if (!binPath || !fs.existsSync(binPath)) {
    return { ok: false, path: binPath || null, error: 'missing' };
  }
  const res = spawnSync(binPath, args, { encoding: 'utf8', shell: false, windowsHide: true, timeout: 10000 });
  return {
    ok: !res.error && res.status === 0,
    path: binPath,
    output: ((res.stdout || '') + (res.stderr || '')).trim().split(/\r?\n/)[0] || '',
  };
}

/**
 * Run a non-destructive health check across toolchain, login status (no secrets read),
 * Antigravity plugin installation, locks/reconcile tasks, and registered projects.
 */
export function runDoctor({ runtime, projectsConfig, repoRoot = ORCH_ROOT, pluginBaseDir = null }) {
  const hints = [];
  let health = 'ok';
  const bump = (level) => {
    if (level === 'fail') health = 'fail';
    else if (level === 'warn' && health === 'ok') health = 'warn';
  };

  const nodeChk = checkBin(runtime.node_exe, ['-v']);
  const gitChk = checkBin(runtime.git_exe, ['--version']);
  const codexChk = checkBin(runtime.codex_exe, ['--version']);
  const loginChk = checkBin(runtime.codex_exe, ['login', 'status']);
  if (!nodeChk.ok || !gitChk.ok || !codexChk.ok) {
    bump('fail');
    hints.push('One or more core binaries (node/git/codex) are missing or broken; run `node scripts/setup.mjs`.');
  }
  if (!loginChk.ok || !/logged in/i.test(loginChk.output || '')) {
    bump('warn');
    hints.push('Codex CLI does not appear logged in; run `codex login` in a terminal.');
  }

  // Plugin check
  const pluginDir = pluginBaseDir
    ? path.resolve(pluginBaseDir)
    : path.join(os.homedir(), '.gemini', 'config', 'plugins', 'codex-orchestrator');
  const pluginFiles = {
    plugin_json: fs.existsSync(path.join(pluginDir, 'plugin.json')),
    skill_md: fs.existsSync(path.join(pluginDir, 'skills', 'codex-orchestrator', 'SKILL.md')),
    mcp_config_json: fs.existsSync(path.join(pluginDir, 'mcp_config.json')),
  };
  let mcpConfigValid = false;
  if (pluginFiles.mcp_config_json) {
    try {
      const m = JSON.parse(fs.readFileSync(path.join(pluginDir, 'mcp_config.json'), 'utf8'));
      const srv = m?.mcpServers?.['codex-orchestrator'];
      const expectedAdapter = path.join(repoRoot, 'src', 'mcp-adapter.mjs');
      mcpConfigValid = Boolean(
        srv &&
        srv.command === runtime.node_exe &&
        Array.isArray(srv.args) &&
        path.resolve(srv.args[0] || '') === path.resolve(expectedAdapter) &&
        Number(srv.timeoutSeconds) >= 600
      );
    } catch {
      mcpConfigValid = false;
    }
  }
  if (!pluginFiles.plugin_json || !pluginFiles.skill_md || !pluginFiles.mcp_config_json || !mcpConfigValid) {
    bump('warn');
    hints.push('Antigravity plugin is missing or out of sync; run `node scripts/setup.mjs`.');
  }

  // Locks & reconcile tasks
  const stateDir = runtime.state_dir;
  const locksDir = path.join(stateDir, 'locks');
  const locks = [];
  if (fs.existsSync(locksDir)) {
    for (const f of fs.readdirSync(locksDir)) {
      if (!f.endsWith('.lock.json')) continue;
      const projId = f.replace(/\.lock\.json$/, '');
      const holder = readLockHolder(stateDir, projId);
      const alive = Boolean(
        holder && !holder.corrupt && (isPidAlive(holder.codex_pid) || isPidAlive(holder.pid))
      );
      locks.push({ project_id: projId, corrupt: Boolean(holder?.corrupt), alive, holder });
      if (holder?.corrupt || !alive) {
        bump('warn');
        hints.push(`Stale or corrupt lock detected for '${projId}'; inspect and run \`node src/cli.mjs unlock ${projId} --force-reconciled\`.`);
      }
    }
  }

  const tasksDir = path.join(stateDir, 'tasks');
  const reconcileTasks = [];
  if (fs.existsSync(tasksDir)) {
    for (const f of fs.readdirSync(tasksDir)) {
      if (!f.endsWith('.json') || f.endsWith('.progress.json')) continue;
      try {
        const rec = JSON.parse(fs.readFileSync(path.join(tasksDir, f), 'utf8'));
        if (rec.status === 'unknown_needs_reconcile') {
          reconcileTasks.push(rec.task_id);
        }
      } catch {
        // ignore unreadable
      }
    }
  }
  if (reconcileTasks.length > 0) {
    bump('fail');
    hints.push(`Tasks in unknown_needs_reconcile: ${reconcileTasks.join(', ')}. Inspect workspaces before unlocking.`);
  }

  const wsRoot = path.join(stateDir, 'workspaces');
  const workspaceCount = fs.existsSync(wsRoot) ? fs.readdirSync(wsRoot).length : 0;
  if (workspaceCount > 0) {
    hints.push(`${workspaceCount} workspace(s) present under state/workspaces; run \`node src/cli.mjs cleanup\` when ready.`);
  }

  // Policy, auth & quota checks (never read or expose secret values)
  const policy = normalizeRuntimePolicy(runtime);
  const quota = getQuotaStatus(stateDir);
  const rawApiKey = process.env[policy.auth.api_key_env_var];
  const apiKeyEnvPresent = typeof rawApiKey === 'string' && rawApiKey.trim().length > 0;

  if (quota.in_cooldown) {
    bump('warn');
    hints.push(
      `ChatGPT quota is in cooldown (${quota.cooldown_remaining_sec}s remaining). Use Antigravity Degraded Local Mode (Tier 2), wait, or run \`node src/cli.mjs quota --reset\` to clear early.`
    );
  }
  if (policy.quota.max_deep_runs_24h > 0 && quota.totals_24h.deep_runs >= policy.quota.max_deep_runs_24h) {
    bump('warn');
    hints.push(
      `24h autonomous deep/Astra budget reached (${quota.totals_24h.deep_runs}/${policy.quota.max_deep_runs_24h}). Prefer 'standard'/'light' (gpt-6.2-sol) or request user approval (approve_elevated=true).`
    );
  }
  if (policy.auth.primary === 'api_key' && !apiKeyEnvPresent) {
    bump('fail');
    hints.push(`auth.primary is 'api_key', but env var '${policy.auth.api_key_env_var}' is not set.`);
  } else if (policy.auth.allow_api_key_fallback && !apiKeyEnvPresent) {
    bump('warn');
    hints.push(
      `auth.allow_api_key_fallback is enabled, but env var '${policy.auth.api_key_env_var}' is not currently set.`
    );
  }

  // Offline bundled model catalog check (fast, never blocks on network)
  const fullCatalog = discoverCodexModels({ runtime, includeHidden: true, bundledOnly: true });
  const visibleModels = fullCatalog.ok ? fullCatalog.models.filter((m) => m.visibility === 'list') : [];
  if (fullCatalog.ok) {
    const knownSlugs = new Set(fullCatalog.models.map((m) => m.slug));
    for (const [profileName, p] of Object.entries(policy.profiles)) {
      if (p.model && !knownSlugs.has(p.model)) {
        bump('warn');
        hints.push(`Profile '${profileName}' references model '${p.model}' which is not in the Codex bundled catalog.`);
      }
    }
  }

  // Projects check
  const projects = [];
  for (const p of projectsConfig?.projects || []) {
    try {
      const modeToCheck = (p.allowed_modes && p.allowed_modes[0]) || 'review';
      const resolved = resolveProject(p.project_id, modeToCheck, projectsConfig, null, runtime);
      const dirtyCount = getGitStatusEntries(runtime.git_exe, resolved.root_path, stateDir).length;
      const missingShared = [];
      for (const rel of resolved.shared_readonly_dirs) {
        const { resolved: absDep } = assertInsideRoot(resolved.root_path, rel);
        if (!fs.existsSync(absDep)) missingShared.push(rel);
      }
      if (missingShared.length > 0) {
        bump('warn');
        hints.push(`Project '${p.project_id}' missing shared_readonly_dirs: ${missingShared.join(', ')}`);
      }
      projects.push({
        project_id: p.project_id,
        ok: true,
        root_path: resolved.root_path,
        dirty_count: dirtyCount,
        shared_readonly_dirs: resolved.shared_readonly_dirs,
        missing_shared_dirs: missingShared,
      });
    } catch (err) {
      bump('fail');
      projects.push({ project_id: p.project_id, ok: false, error: err.message });
      hints.push(`Project '${p.project_id}' check failed: ${err.message}`);
    }
  }

  return {
    health,
    toolchain: {
      node: nodeChk,
      git: gitChk,
      codex: codexChk,
      codex_login: loginChk,
    },
    plugin: {
      dir: pluginDir,
      ...pluginFiles,
      mcp_config_valid: mcpConfigValid,
    },
    state: {
      locks,
      reconcile_tasks: reconcileTasks,
      workspace_count: workspaceCount,
    },
    auth: {
      primary: policy.auth.primary,
      allow_api_key_fallback: policy.auth.allow_api_key_fallback,
      api_key_env_var: policy.auth.api_key_env_var,
      api_key_env_present: apiKeyEnvPresent,
      secrets_env_exists: fs.existsSync(path.join(repoRoot, 'config', 'secrets.env')),
      deepseek_api_key_present: Boolean(process.env.DEEPSEEK_API_KEY && process.env.DEEPSEEK_API_KEY.trim().length > 0),
    },
    quota,
    models: {
      ok: fullCatalog.ok,
      source: fullCatalog.source,
      available_count: visibleModels.length,
      visible_slugs: visibleModels.map((m) => m.slug),
      allowed_reasoning_efforts: Array.from(VALID_EFFORTS),
      blocked_reasoning_efforts: Array.from(BLOCKED_EFFORTS),
      aliases: policy.model_aliases,
    },
    profiles: Object.fromEntries(
      Object.entries(policy.profiles).map(([k, v]) => [
        k,
        {
          model: v.model,
          reasoning_effort: v.reasoning_effort,
          review: v.review,
          implement: v.implement,
          timeouts_sec: v.timeouts_sec,
        },
      ])
    ),
    projects,
    hints,
  };
}
