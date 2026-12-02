import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveClaudeConfig } from './adapters/claude-code.mjs';
import { resolveDeepSeekConfig } from './adapters/deepseek-harness.mjs';
import { resolveDshConfig } from './adapters/dsh-cli.mjs';
import { listAdapters } from './adapters/index.mjs';
import { BUILTIN_OPENAI_COMPAT_PROVIDERS, resolveOpenAiCompatConfig } from './adapters/openai-compat.mjs';
import { loadProjectsConfig, loadRuntimeConfig, ORCH_ROOT } from './config.mjs';
import { getQuotaStatus, normalizeRuntimePolicy, resolveExecutionProfile, resolveRoleBinding, ROLE_PRESETS } from './policy.mjs';
import { buildCompactResult, readAttemptDetail } from './summary.mjs';
import { atomicWriteJson, validateTaskId } from './workspace-manager.mjs';

const UI_HTML_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'ui', 'index.html');
const MAX_BODY_BYTES = 64 * 1024;

function isEnvConfigured(envVar) {
  if (!envVar || typeof envVar !== 'string') return false;
  const val = process.env[envVar];
  return typeof val === 'string' && val.trim().length > 0;
}

function isAllowedHostHeader(hostHeader) {
  if (!hostHeader || typeof hostHeader !== 'string') return false;
  const normalized = hostHeader.trim().toLowerCase();
  return /^127\.0\.0\.1(?::\d+)?$/.test(normalized) || /^localhost(?::\d+)?$/.test(normalized);
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks, total).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${err.message}`));
      }
    });
    req.on('error', reject);
  });
}

function buildOverviewPayload({ runtime, projectsConfig }) {
  const policy = normalizeRuntimePolicy(runtime);
  const roles = resolveRoleBinding(runtime) || {
    preset: null,
    controller: 'antigravity',
    reviewer: { adapter: 'codex-cli', provider: null, model: policy.profiles.standard?.review?.model || 'gpt-6.2-astra' },
    executor: { adapter: 'codex-cli', provider: null, model: policy.profiles.standard?.implement?.model || 'gpt-6.2-sol' },
  };
  const quota = getQuotaStatus(runtime.state_dir);

  const dshCfg = resolveDshConfig(runtime);
  const claudeCfg = resolveClaudeConfig(runtime);
  const dsCfg = resolveDeepSeekConfig(runtime);

  const providerNames = new Set([
    ...Object.keys(BUILTIN_OPENAI_COMPAT_PROVIDERS),
    ...Object.keys(runtime?.adapters?.openai_compat?.providers || {}),
  ]);
  const compatProviders = [...providerNames].map((name) => {
    const c = resolveOpenAiCompatConfig(runtime, name);
    return {
      provider: name,
      enabled: c.enabled,
      base_url: c.base_url,
      api_key_env_var: c.api_key_env_var,
      api_key_configured: isEnvConfigured(c.api_key_env_var),
      allowed_models: c.allowed_models,
    };
  });

  const activeAdapterRoles = new Map();
  const addRoleTag = (adapterId, roleLabel) => {
    if (!adapterId || adapterId === 'controller_self') return;
    if (!activeAdapterRoles.has(adapterId)) activeAdapterRoles.set(adapterId, []);
    activeAdapterRoles.get(adapterId).push(roleLabel);
  };
  addRoleTag(roles.reviewer?.adapter || 'codex-cli', 'Reviewer');
  addRoleTag(roles.executor?.adapter || 'codex-cli', 'Executor');

  const resolveTier = (mode, tierName) => {
    try {
      const r = resolveExecutionProfile({ runtime, order: { mode, profile: tierName } });
      return {
        adapter: r.adapter,
        provider: r.provider || null,
        model: r.model || null,
        reasoning_effort: r.adapter === 'codex-cli' ? r.reasoning_effort : null,
        timeout_sec: r.timeout_sec,
      };
    } catch {
      return null;
    }
  };
  const roleTiers = {
    review: {
      light: resolveTier('review', 'light'),
      standard: resolveTier('review', 'standard'),
      deep: resolveTier('review', 'deep'),
    },
    implement: {
      light: resolveTier('implement', 'light'),
      standard: resolveTier('implement', 'standard'),
      deep: resolveTier('implement', 'deep'),
    },
  };

  const adapters = listAdapters().map((a) => {
    const activeRoles = activeAdapterRoles.get(a.id) || [];
    const baseMeta = { ...a, active: activeRoles.length > 0, active_roles: activeRoles };
    if (a.id === 'codex-cli') {
      return {
        ...baseMeta,
        configured: Boolean(runtime.codex_exe && fs.existsSync(runtime.codex_exe)),
        auth_summary: policy.auth.primary === 'chatgpt' ? 'ChatGPT Plus OAuth' : `API (${policy.auth.api_key_env_var})`,
        api_key_env_var: policy.auth.api_key_env_var,
        api_key_configured: isEnvConfigured(policy.auth.api_key_env_var),
      };
    }
    if (a.id === 'dsh-cli') {
      return {
        ...baseMeta,
        configured: Boolean(dshCfg.dsh_exe && fs.existsSync(dshCfg.dsh_exe)),
        auth_summary: `ENV ${dshCfg.api_key_env_var}`,
        api_key_env_var: dshCfg.api_key_env_var,
        api_key_configured: isEnvConfigured(dshCfg.api_key_env_var),
      };
    }
    if (a.id === 'claude-code') {
      return {
        ...baseMeta,
        configured: Boolean(claudeCfg.claude_exe && fs.existsSync(claudeCfg.claude_exe)),
        auth_summary: `Claude CLI / ${claudeCfg.api_key_env_var}`,
        api_key_env_var: claudeCfg.api_key_env_var,
        api_key_configured: isEnvConfigured(claudeCfg.api_key_env_var),
      };
    }
    if (a.id === 'deepseek-harness') {
      return {
        ...baseMeta,
        configured: dsCfg.enabled && isEnvConfigured(dsCfg.api_key_env_var),
        enabled: dsCfg.enabled,
        auth_summary: `ENV ${dsCfg.api_key_env_var}`,
        api_key_env_var: dsCfg.api_key_env_var,
        api_key_configured: isEnvConfigured(dsCfg.api_key_env_var),
      };
    }
    return {
      ...baseMeta,
      configured: compatProviders.some((p) => p.enabled && p.api_key_configured),
      auth_summary: `${compatProviders.filter((p) => p.enabled).length} enabled provider(s)`,
    };
  });

  const projects = (projectsConfig?.projects || []).map((p) => ({
    project_id: p.project_id,
    root_path: p.root_path,
    allowed_modes: p.allowed_modes || [],
    sandbox_mode: p.sandbox_mode || 'workspace-write',
    shared_readonly_dirs: p.shared_readonly_dirs || [],
  }));

  return {
    brand: 'MACA — Multi-Agent Cooperative Architects',
    roles,
    role_tiers: roleTiers,
    presets: ROLE_PRESETS,
    adapters,
    openai_compat_providers: compatProviders,
    quota,
    projects,
  };
}

function listRecentTasks(stateDir, limit = 30) {
  const tasksDir = path.join(stateDir, 'tasks');
  if (!fs.existsSync(tasksDir)) return [];
  const items = [];
  for (const ent of fs.readdirSync(tasksDir, { withFileTypes: true })) {
    if (!ent.isFile() || !ent.name.endsWith('.json') || ent.name.endsWith('.progress.json')) continue;
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(tasksDir, ent.name), 'utf8'));
      if (!rec || !rec.task_id) continue;
      const compact = buildCompactResult({ record: rec });
      const attemptIds = [
        ...(Array.isArray(rec.run_attempts) ? rec.run_attempts.map((a) => a.detail_ref || a.id).filter(Boolean) : []),
        ...(Array.isArray(rec.verify_runs) ? rec.verify_runs.map((v) => v.detail_ref || v.id).filter(Boolean) : []),
      ];
      items.push({
        task_id: rec.task_id,
        project_id: rec.project_id,
        mode: rec.mode,
        adapter: rec.adapter || 'codex-cli',
        provider: rec.provider || null,
        profile: rec.profile || null,
        model: rec.model || null,
        status: rec.status,
        started_at: rec.started_at || null,
        finished_at: rec.finished_at || null,
        duration_ms: rec.duration_ms ?? null,
        usage: rec.usage || null,
        attempt_ids: attemptIds,
        compact,
      });
    } catch {
      // Skip malformed task file
    }
  }
  items.sort((a, b) => (Date.parse(b.started_at || '') || 0) - (Date.parse(a.started_at || '') || 0));
  return items.slice(0, Math.max(1, Math.min(100, Number(limit) || 30)));
}

function buildHostSnippet(host, repoRoot, nodeExe) {
  const target = String(host || '').trim().toLowerCase();
  const adapterPath = path.join(repoRoot, 'src', 'mcp-adapter.mjs');
  const escapedNode = nodeExe.replace(/\\/g, '\\\\');
  const escapedAdapter = adapterPath.replace(/\\/g, '\\\\');

  if (target === 'codex') {
    const stepsZh = [
      '在「角色配方」页选择 gpt-lead-deepseek-exec 或 gpt-lead-deepseek-api 并保存。',
      '运行 node scripts/setup.mjs host codex 生成 codex-mcp.toml 与 AGENTS.md（或直接复制下方片段写入 ~/.codex/config.toml）。',
      '确保已注册目标仓库：node scripts/setup.mjs register <project_id> <repo_path> --modes review,implement,integrate。',
      '重启 Codex 会话，调用 maca_list_projects 确认 MCP 已挂载，即可开始由 GPT 主控派单给执行端。',
    ];
    const stepsEn = [
      'Pick gpt-lead-deepseek-exec or gpt-lead-deepseek-api in the Roles & Presets tab and save.',
      'Run node scripts/setup.mjs host codex to generate codex-mcp.toml & AGENTS.md (or paste the snippet below into ~/.codex/config.toml).',
      'Register your target repo: node scripts/setup.mjs register <project_id> <repo_path> --modes review,implement,integrate.',
      'Restart Codex and call maca_list_projects to confirm the MCP server is mounted.',
    ];
    return {
      host: 'codex',
      title: 'Codex CLI / App (GPT 主控)',
      title_zh: 'Codex CLI / App (GPT 主控)',
      title_en: 'Codex CLI / App (GPT Controller)',
      file_hint: '~/.codex/config.toml & AGENTS.md',
      command_hint: 'node scripts/setup.mjs host codex',
      steps: stepsZh,
      steps_zh: stepsZh,
      steps_en: stepsEn,
      snippet: `[mcp_servers.maca]\ncommand = "${escapedNode}"\nargs = ["${escapedAdapter}"]\nstartup_timeout_sec = 30\ntool_timeout_sec = 960\n`,
    };
  }
  if (target === 'claude') {
    const stepsZh = [
      '在「角色配方」页选择 claude-lead-codex-exec（或自定义角色）并保存。',
      '在目标项目根目录运行 node scripts/setup.mjs host claude --out <repo_path> 生成 .mcp.json 与 CLAUDE.md。',
      '确保目标仓库已通过 node scripts/setup.mjs register 完成注册，并配置允许的验证命令。',
      '重新打开 Claude Code，批准 maca MCP 服务后，执行 maca_list_projects 验证连通。',
    ];
    const stepsEn = [
      'Pick claude-lead-codex-exec (or custom roles) in the Roles & Presets tab and save.',
      'Run node scripts/setup.mjs host claude --out <repo_path> to generate .mcp.json & CLAUDE.md.',
      'Register your target repository via node scripts/setup.mjs register with approved verify binaries.',
      'Reopen Claude Code, approve the maca MCP server, and call maca_list_projects to verify.',
    ];
    return {
      host: 'claude',
      title: 'Claude Code (Claude 主控)',
      title_zh: 'Claude Code (Claude 主控)',
      title_en: 'Claude Code (Claude Controller)',
      file_hint: '.mcp.json & CLAUDE.md',
      command_hint: 'node scripts/setup.mjs host claude',
      steps: stepsZh,
      steps_zh: stepsZh,
      steps_en: stepsEn,
      snippet: JSON.stringify({ mcpServers: { maca: { command: nodeExe, args: [adapterPath] } } }, null, 2),
    };
  }
  if (target === 'cursor') {
    const stepsZh = [
      '在「角色配方」页选定 Reviewer 与 Executor 适配器并保存。',
      '运行 node scripts/setup.mjs host cursor --out <repo_path> 生成 .cursor/mcp.json 与规则文件。',
      '确认目标仓库已在 MACA 注册表中登记（可在「双端总览」查看已注册项目）。',
      '在 Cursor Settings → MCP 中刷新并启用 maca，随后在对话中直接调用 maca_* 工具。',
    ];
    const stepsEn = [
      'Choose your Reviewer and Executor adapters in the Roles & Presets tab and save.',
      'Run node scripts/setup.mjs host cursor --out <repo_path> to generate .cursor/mcp.json & maca.mdc.',
      'Confirm your target repo is registered (visible under Overview → Registered Projects).',
      'Refresh MCP servers in Cursor Settings → MCP, enable maca, and call maca_* tools.',
    ];
    return {
      host: 'cursor',
      title: 'Cursor (IDE 主控)',
      title_zh: 'Cursor (IDE 主控)',
      title_en: 'Cursor (IDE Controller)',
      file_hint: '.cursor/mcp.json & .cursor/rules/maca.mdc',
      command_hint: 'node scripts/setup.mjs host cursor',
      steps: stepsZh,
      steps_zh: stepsZh,
      steps_en: stepsEn,
      snippet: JSON.stringify({ mcpServers: { maca: { command: nodeExe, args: [adapterPath] } } }, null, 2),
    };
  }
  if (target === 'antigravity') {
    const stepsZh = [
      '运行 node scripts/setup.mjs（或 host antigravity）自动渲染插件目录与 SKILL.md。',
      '在「角色配方」页选择 antigravity-lead-gpt-exec 或 antigravity-lead-deepseek-exec 并保存。',
      '用 node scripts/setup.mjs register <project_id> <repo_path> 注册项目并运行 node scripts/setup.mjs doctor 检查健康度。',
      '在 Antigravity 新开对话并确认 Codex Orchestrator 插件已启用，即可使用 /codex-orchestrator 协作流。',
    ];
    const stepsEn = [
      'Run node scripts/setup.mjs (or host antigravity) to render the plugin bundle & SKILL.md.',
      'Select antigravity-lead-gpt-exec or antigravity-lead-deepseek-exec in Roles & Presets and save.',
      'Register your project with node scripts/setup.mjs register <project_id> <repo_path> and check doctor.',
      'Start a new Antigravity conversation with the plugin enabled and invoke /codex-orchestrator.',
    ];
    return {
      host: 'antigravity',
      title: 'Google Antigravity (Gemini 主控)',
      title_zh: 'Google Antigravity (Gemini 主控)',
      title_en: 'Google Antigravity (Gemini Controller)',
      file_hint: '~/.gemini/config/plugins/codex-orchestrator/mcp_config.json',
      command_hint: 'node scripts/setup.mjs host antigravity',
      steps: stepsZh,
      steps_zh: stepsZh,
      steps_en: stepsEn,
      snippet: JSON.stringify({ mcpServers: { 'codex-orchestrator': { command: nodeExe, args: [adapterPath], timeoutSeconds: 960 } } }, null, 2),
    };
  }
  throw new Error(`Unsupported host '${host}'`);
}

/**
 * Start the zero-dependency loopback-only MACA status & config dashboard server.
 */
export async function startUiServer({
  port = 4790,
  runtimePath = null,
  projectsPath = null,
  runtime = null,
  projectsConfig = null,
  repoRoot = ORCH_ROOT,
} = {}) {
  const token = crypto.randomBytes(32).toString('hex');
  const resolvedRuntimePath = runtimePath || path.join(repoRoot, 'config', 'runtime.json');
  const resolvedProjectsPath = projectsPath || path.join(repoRoot, 'config', 'projects.json');

  const getLiveConfig = () => {
    const rt = runtime || loadRuntimeConfig({ runtimePath: resolvedRuntimePath });
    const pj = projectsConfig || loadProjectsConfig({ projectsPath: resolvedProjectsPath });
    return { rt, pj };
  };

  const server = http.createServer(async (req, res) => {
    if (!isAllowedHostHeader(req.headers.host)) {
      return sendJson(res, 403, { error: 'Forbidden Host header (loopback only)' });
    }
    const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = urlObj.pathname;

    try {
      if (req.method === 'GET' && pathname === '/') {
        const html = fs.readFileSync(UI_HTML_PATH, 'utf8').replace('__MACA_SESSION_TOKEN__', token);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(html);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/overview') {
        const { rt, pj } = getLiveConfig();
        return sendJson(res, 200, buildOverviewPayload({ runtime: rt, projectsConfig: pj }));
      }

      if (req.method === 'GET' && pathname === '/api/tasks') {
        const { rt } = getLiveConfig();
        const limit = Number(urlObj.searchParams.get('limit') || 30);
        return sendJson(res, 200, { tasks: listRecentTasks(rt.state_dir, limit) });
      }

      const attemptMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/attempts\/([^/]+)$/);
      if (req.method === 'GET' && attemptMatch) {
        const { rt } = getLiveConfig();
        const taskId = decodeURIComponent(attemptMatch[1]);
        const attemptId = decodeURIComponent(attemptMatch[2]);
        validateTaskId(taskId);
        const detail = readAttemptDetail(rt.state_dir, taskId, attemptId);
        return sendJson(res, detail.ok ? 200 : 404, detail);
      }

      const hostMatch = pathname.match(/^\/api\/hosts\/([^/]+)$/);
      if (req.method === 'GET' && hostMatch) {
        const { rt } = getLiveConfig();
        const snippet = buildHostSnippet(decodeURIComponent(hostMatch[1]), repoRoot, rt.node_exe || process.execPath);
        return sendJson(res, 200, snippet);
      }

      if (req.method === 'POST' && pathname === '/api/roles') {
        const supplied = req.headers['x-maca-token'];
        if (typeof supplied !== 'string' || supplied !== token) {
          return sendJson(res, 403, { error: 'Invalid or missing X-MACA-Token' });
        }
        const body = await readJsonBody(req);
        const nextRoles = body?.roles;
        if (!nextRoles || typeof nextRoles !== 'object' || Array.isArray(nextRoles)) {
          return sendJson(res, 400, { error: 'Request body must include a roles object' });
        }
        const validated = resolveRoleBinding({ roles: nextRoles });
        let diskRuntime = {};
        if (fs.existsSync(resolvedRuntimePath)) {
          diskRuntime = JSON.parse(fs.readFileSync(resolvedRuntimePath, 'utf8'));
        }
        const updated = { ...diskRuntime, roles: nextRoles };
        atomicWriteJson(resolvedRuntimePath, updated);
        if (runtime) runtime.roles = nextRoles;
        return sendJson(res, 200, { ok: true, roles: validated });
      }

      return sendJson(res, 404, { error: `Not found: ${pathname}` });
    } catch (err) {
      return sendJson(res, 400, { error: String(err?.message || err) });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;

  return {
    server,
    port: actualPort,
    url: `http://127.0.0.1:${actualPort}`,
    token,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
