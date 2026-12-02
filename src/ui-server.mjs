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
import { getQuotaStatus, normalizeRuntimePolicy, resolveRoleBinding, ROLE_PRESETS } from './policy.mjs';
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

  const adapters = listAdapters().map((a) => {
    if (a.id === 'codex-cli') {
      return {
        ...a,
        configured: Boolean(runtime.codex_exe && fs.existsSync(runtime.codex_exe)),
        auth_summary: policy.auth.primary === 'chatgpt' ? 'ChatGPT Plus OAuth' : `API (${policy.auth.api_key_env_var})`,
        api_key_env_var: policy.auth.api_key_env_var,
        api_key_configured: isEnvConfigured(policy.auth.api_key_env_var),
      };
    }
    if (a.id === 'dsh-cli') {
      return {
        ...a,
        configured: Boolean(dshCfg.dsh_exe && fs.existsSync(dshCfg.dsh_exe)),
        auth_summary: `ENV ${dshCfg.api_key_env_var}`,
        api_key_env_var: dshCfg.api_key_env_var,
        api_key_configured: isEnvConfigured(dshCfg.api_key_env_var),
      };
    }
    if (a.id === 'claude-code') {
      return {
        ...a,
        configured: Boolean(claudeCfg.claude_exe && fs.existsSync(claudeCfg.claude_exe)),
        auth_summary: `Claude CLI / ${claudeCfg.api_key_env_var}`,
        api_key_env_var: claudeCfg.api_key_env_var,
        api_key_configured: isEnvConfigured(claudeCfg.api_key_env_var),
      };
    }
    if (a.id === 'deepseek-harness') {
      return {
        ...a,
        configured: dsCfg.enabled && isEnvConfigured(dsCfg.api_key_env_var),
        enabled: dsCfg.enabled,
        auth_summary: `ENV ${dsCfg.api_key_env_var}`,
        api_key_env_var: dsCfg.api_key_env_var,
        api_key_configured: isEnvConfigured(dsCfg.api_key_env_var),
      };
    }
    return {
      ...a,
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
    return {
      host: 'codex',
      file_hint: '~/.codex/config.toml',
      command_hint: 'node scripts/setup.mjs host codex',
      snippet: `[mcp_servers.maca]\ncommand = "${escapedNode}"\nargs = ["${escapedAdapter}"]\nstartup_timeout_sec = 30\ntool_timeout_sec = 960\n`,
    };
  }
  if (target === 'claude') {
    return {
      host: 'claude',
      file_hint: '.mcp.json',
      command_hint: 'node scripts/setup.mjs host claude',
      snippet: JSON.stringify({ mcpServers: { maca: { command: nodeExe, args: [adapterPath] } } }, null, 2),
    };
  }
  if (target === 'cursor') {
    return {
      host: 'cursor',
      file_hint: '.cursor/mcp.json',
      command_hint: 'node scripts/setup.mjs host cursor',
      snippet: JSON.stringify({ mcpServers: { maca: { command: nodeExe, args: [adapterPath] } } }, null, 2),
    };
  }
  if (target === 'antigravity') {
    return {
      host: 'antigravity',
      file_hint: '~/.gemini/config/plugins/codex-orchestrator/mcp_config.json',
      command_hint: 'node scripts/setup.mjs host antigravity',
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
