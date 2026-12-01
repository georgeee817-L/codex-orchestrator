import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { assertDirRealNoLinks, assertInsideRoot, normalizeRelPath } from '../path-guard.mjs';
import { redactText } from '../summary.mjs';

export const DEEPSEEK_TIER_DEFAULTS = Object.freeze({
  light: Object.freeze({
    model: 'deepseek-chat',
    max_turns: 15,
    max_completion_tokens_per_turn: 4096,
  }),
  standard: Object.freeze({
    model: 'deepseek-reasoner',
    max_turns: 25,
    max_completion_tokens_per_turn: 8192,
  }),
  deep: Object.freeze({
    model: 'deepseek-reasoner',
    max_turns: 35,
    max_completion_tokens_per_turn: 16384,
  }),
});

export const DEFAULT_DEEPSEEK_ADAPTER_CONFIG = Object.freeze({
  enabled: false,
  base_url: 'https://api.deepseek.com',
  api_key_env_var: 'DEEPSEEK_API_KEY',
  allow_private_endpoint: false,
  max_turns: 25,
  max_tool_calls_per_turn: 8,
  max_tool_output_bytes: 32768,
  max_response_bytes: 2 * 1024 * 1024,
  max_total_tokens_per_task: 400000,
  max_completion_tokens_per_turn: 8192,
  max_file_read_bytes: 256 * 1024,
  max_search_files: 500,
  allowed_models: Object.freeze(['deepseek-chat', 'deepseek-reasoner']),
});

const SENSITIVE_BASENAME_RE = /^(?:\.env(?:\..+)?|.*\.pem|.*\.key|id_rsa(?:\.pub)?|id_ed25519(?:\.pub)?)$/i;

function isPrivateOrLocalIp(ip) {
  const family = net.isIP(ip);
  if (family === 4) {
    const parts = ip.split('.').map((p) => Number(p));
    if (parts[0] === 10 || parts[0] === 127 || parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
    return false;
  }
  if (family === 6) {
    const norm = ip.toLowerCase();
    if (norm === '::1' || norm === '::' || norm.startsWith('fe80:') || norm.startsWith('fc') || norm.startsWith('fd')) {
      return true;
    }
    if (norm.startsWith('::ffff:')) {
      return isPrivateOrLocalIp(norm.slice('::ffff:'.length));
    }
    return false;
  }
  return true;
}

export async function validateEndpointUrl(baseUrl, { allowPrivate = false } = {}) {
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error(`Invalid deepseek_harness.base_url: '${baseUrl}'`);
  }
  const isHttps = parsed.protocol === 'https:';
  const isHttp = parsed.protocol === 'http:';
  if (!isHttps && !(isHttp && allowPrivate)) {
    throw new Error(`deepseek_harness.base_url must use https:// (got '${parsed.protocol}')`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('deepseek_harness.base_url must not contain embedded credentials');
  }
  const host = parsed.hostname;
  if (!allowPrivate) {
    if (host === 'localhost' || host.endsWith('.local')) {
      throw new Error(`Refusing private/local endpoint host '${host}' (set allow_private_endpoint=true for local models)`);
    }
    if (net.isIP(host)) {
      if (isPrivateOrLocalIp(host)) {
        throw new Error(`Refusing private/local endpoint IP '${host}'`);
      }
    } else {
      const addrs = await dns.lookup(host, { all: true });
      if (!addrs.length) {
        throw new Error(`DNS lookup returned no addresses for '${host}'`);
      }
      for (const a of addrs) {
        if (isPrivateOrLocalIp(a.address)) {
          throw new Error(`Refusing endpoint '${host}' resolving to private/local IP '${a.address}'`);
        }
      }
    }
  }
  const basePath = parsed.pathname.replace(/\/+$/, '');
  const endpoint = `${parsed.origin}${basePath}/chat/completions`;
  return endpoint;
}

function isSensitiveRelPath(normPath) {
  const base = path.posix.basename(normPath);
  return SENSITIVE_BASENAME_RE.test(base);
}

function walkSafeFiles(realRoot, { maxFiles = 500 } = {}) {
  const out = [];
  const walk = (curDir, relPrefix) => {
    if (out.length >= maxFiles) return;
    let entries;
    try {
      entries = fs.readdirSync(curDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (out.length >= maxFiles) break;
      if (ent.name === '.git' || ent.name === 'node_modules') continue;
      const abs = path.join(curDir, ent.name);
      const relRaw = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      let st;
      try {
        st = fs.lstatSync(abs);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      let norm;
      try {
        norm = normalizeRelPath(relRaw);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        walk(abs, norm);
      } else if (st.isFile()) {
        out.push({ path: norm, abs, size: st.size });
      }
    }
  };
  walk(realRoot, '');
  return out;
}

function checkAllowedWrite(normPath, kind, allowedChanges) {
  if (!allowedChanges || typeof allowedChanges !== 'object') return;
  const list = Array.isArray(allowedChanges[kind]) ? allowedChanges[kind] : [];
  if (!list.includes(normPath)) {
    throw new Error(`Unauthorized ${kind} outside allowed_changes: ${normPath}`);
  }
}

function buildToolDefinitions(mode) {
  const readTools = [
    {
      type: 'function',
      function: {
        name: 'list_files',
        description: 'List regular files in the isolated workspace (excluding .git and node_modules).',
        parameters: {
          type: 'object',
          properties: {
            subdir: { type: 'string', description: 'Optional relative subdirectory' },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'read_file',
        description: 'Read lines from a regular UTF-8 file inside the workspace.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative path inside workspace' },
            start_line: { type: 'integer', minimum: 1 },
            end_line: { type: 'integer', minimum: 1 },
          },
          required: ['path'],
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'search_text',
        description: 'Literal substring search across workspace files (case-sensitive or insensitive).',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Non-empty literal string to search for' },
            case_insensitive: { type: 'boolean' },
          },
          required: ['query'],
          additionalProperties: false,
        },
      },
    },
  ];

  if (mode !== 'implement') {
    return readTools;
  }

  return [
    ...readTools,
    {
      type: 'function',
      function: {
        name: 'write_file',
        description: 'Create or overwrite an allowed file inside the workspace.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            content: { type: 'string' },
          },
          required: ['path', 'content'],
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'edit_file',
        description: 'Replace an exact substring inside an allowed existing file.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            target: { type: 'string' },
            replacement: { type: 'string' },
          },
          required: ['path', 'target', 'replacement'],
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'delete_file',
        description: 'Delete an allowed file inside the workspace.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string' },
          },
          required: ['path'],
          additionalProperties: false,
        },
      },
    },
  ];
}

function executeBoundedTool({ name, args, realCwd, mode, allowedChanges, cfg, signal }) {
  if (signal?.aborted) {
    throw new Error('CANCELLED');
  }
  const writeTools = new Set(['write_file', 'edit_file', 'delete_file']);
  if (writeTools.has(name) && mode !== 'implement') {
    throw new Error(`Write tool '${name}' is forbidden in '${mode}' mode`);
  }

  if (name === 'list_files') {
    let baseDir = realCwd;
    if (args?.subdir && typeof args.subdir === 'string' && args.subdir.trim()) {
      const checked = assertInsideRoot(realCwd, args.subdir.trim());
      baseDir = assertDirRealNoLinks(checked.resolved);
    }
    const files = walkSafeFiles(baseDir, { maxFiles: cfg.max_search_files })
      .filter((f) => !isSensitiveRelPath(f.path))
      .map((f) => f.path);
    return JSON.stringify({ files, truncated: files.length >= cfg.max_search_files });
  }

  if (name === 'read_file') {
    if (typeof args?.path !== 'string' || !args.path.trim()) {
      throw new Error('read_file requires a non-empty path');
    }
    const { norm, resolved } = assertInsideRoot(realCwd, args.path);
    if (isSensitiveRelPath(norm)) {
      throw new Error(`Refusing to read sensitive file: ${norm}`);
    }
    const st = fs.lstatSync(resolved);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`Not a regular file: ${norm}`);
    }
    if (st.size > cfg.max_file_read_bytes) {
      throw new Error(`File exceeds max_file_read_bytes (${st.size} > ${cfg.max_file_read_bytes}): ${norm}`);
    }
    const lines = fs.readFileSync(resolved, 'utf8').split(/\r?\n/);
    const start = Math.max(1, Number.isInteger(args.start_line) ? args.start_line : 1);
    const end = Math.min(lines.length, Number.isInteger(args.end_line) ? args.end_line : start + 249);
    const slice = lines.slice(start - 1, end).map((l, idx) => `${start + idx}: ${l}`).join('\n');
    return JSON.stringify({ path: norm, total_lines: lines.length, start_line: start, end_line: end, content: slice });
  }

  if (name === 'search_text') {
    if (typeof args?.query !== 'string' || !args.query) {
      throw new Error('search_text requires a non-empty literal query');
    }
    const ci = Boolean(args.case_insensitive);
    const needle = ci ? args.query.toLowerCase() : args.query;
    const files = walkSafeFiles(realCwd, { maxFiles: cfg.max_search_files });
    const matches = [];
    for (const f of files) {
      if (signal?.aborted) throw new Error('CANCELLED');
      if (isSensitiveRelPath(f.path) || f.size > cfg.max_file_read_bytes) continue;
      let text;
      try {
        text = fs.readFileSync(f.abs, 'utf8');
      } catch {
        continue;
      }
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const hay = ci ? lines[i].toLowerCase() : lines[i];
        if (hay.includes(needle)) {
          matches.push({ path: f.path, line: i + 1, text: lines[i].slice(0, 240) });
          if (matches.length >= 50) break;
        }
      }
      if (matches.length >= 50) break;
    }
    return JSON.stringify({ matches, truncated: matches.length >= 50 });
  }

  if (name === 'write_file') {
    if (typeof args?.path !== 'string' || typeof args?.content !== 'string') {
      throw new Error('write_file requires string path and content');
    }
    const { norm, resolved } = assertInsideRoot(realCwd, args.path);
    const exists = fs.existsSync(resolved);
    if (exists) {
      const st = fs.lstatSync(resolved);
      if (st.isSymbolicLink() || !st.isFile() || st.nlink > 1) {
        throw new Error(`Refusing to overwrite symlink/special/hardlinked file: ${norm}`);
      }
      checkAllowedWrite(norm, 'modify', allowedChanges);
    } else {
      checkAllowedWrite(norm, 'create', allowedChanges);
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
    }
    if (Buffer.byteLength(args.content, 'utf8') > cfg.max_file_read_bytes) {
      throw new Error(`write_file content exceeds limit (${cfg.max_file_read_bytes} bytes)`);
    }
    fs.writeFileSync(resolved, args.content, 'utf8');
    return JSON.stringify({ ok: true, kind: exists ? 'modify' : 'create', path: norm });
  }

  if (name === 'edit_file') {
    if (typeof args?.path !== 'string' || typeof args?.target !== 'string' || typeof args?.replacement !== 'string') {
      throw new Error('edit_file requires string path, target, and replacement');
    }
    const { norm, resolved } = assertInsideRoot(realCwd, args.path);
    const st = fs.lstatSync(resolved);
    if (st.isSymbolicLink() || !st.isFile() || st.nlink > 1) {
      throw new Error(`Refusing to edit symlink/special/hardlinked file: ${norm}`);
    }
    checkAllowedWrite(norm, 'modify', allowedChanges);
    const orig = fs.readFileSync(resolved, 'utf8');
    if (!orig.includes(args.target)) {
      throw new Error(`edit_file target not found in ${norm}`);
    }
    const next = orig.split(args.target).join(args.replacement);
    if (Buffer.byteLength(next, 'utf8') > cfg.max_file_read_bytes) {
      throw new Error(`edit_file output exceeds limit (${cfg.max_file_read_bytes} bytes)`);
    }
    fs.writeFileSync(resolved, next, 'utf8');
    return JSON.stringify({ ok: true, kind: 'modify', path: norm });
  }

  if (name === 'delete_file') {
    if (typeof args?.path !== 'string') {
      throw new Error('delete_file requires string path');
    }
    const { norm, resolved } = assertInsideRoot(realCwd, args.path);
    const st = fs.lstatSync(resolved);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`Refusing to delete non-regular file: ${norm}`);
    }
    checkAllowedWrite(norm, 'delete', allowedChanges);
    fs.unlinkSync(resolved);
    return JSON.stringify({ ok: true, kind: 'delete', path: norm });
  }

  throw new Error(`Unknown tool '${name}'`);
}

async function readResponseTextBounded(res, maxBytes) {
  if (!res.body || typeof res.body.getReader !== 'function') {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error(`HTTP response body exceeded max_response_bytes (${maxBytes})`);
    }
    return text;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch { /* ignore */ }
      throw new Error(`HTTP response body exceeded max_response_bytes (${maxBytes})`);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

function estimateMessagesTokens(messages) {
  const bytes = Buffer.byteLength(JSON.stringify(messages), 'utf8');
  return Math.ceil(bytes / 3);
}

function truncateToolOutput(text, maxBytes) {
  const buf = Buffer.from(String(text || ''), 'utf8');
  if (buf.length <= maxBytes) return String(text || '');
  return `${buf.subarray(0, maxBytes).toString('utf8')}\n...[truncated]`;
}

export function resolveDeepSeekConfig(runtime = {}, profileName = null) {
  const raw = runtime?.adapters?.deepseek_harness || {};
  const tier = profileName && DEEPSEEK_TIER_DEFAULTS[profileName] ? DEEPSEEK_TIER_DEFAULTS[profileName] : null;
  return {
    enabled: Boolean(raw.enabled),
    base_url: typeof raw.base_url === 'string' && raw.base_url.trim() ? raw.base_url.trim() : DEFAULT_DEEPSEEK_ADAPTER_CONFIG.base_url,
    api_key_env_var:
      typeof raw.api_key_env_var === 'string' && raw.api_key_env_var.trim()
        ? raw.api_key_env_var.trim()
        : DEFAULT_DEEPSEEK_ADAPTER_CONFIG.api_key_env_var,
    allow_private_endpoint: Boolean(raw.allow_private_endpoint),
    max_turns: Number.isInteger(raw.max_turns) && raw.max_turns >= 1 ? raw.max_turns : (tier?.max_turns || DEFAULT_DEEPSEEK_ADAPTER_CONFIG.max_turns),
    max_tool_calls_per_turn:
      Number.isInteger(raw.max_tool_calls_per_turn) && raw.max_tool_calls_per_turn >= 1
        ? raw.max_tool_calls_per_turn
        : DEFAULT_DEEPSEEK_ADAPTER_CONFIG.max_tool_calls_per_turn,
    max_tool_output_bytes:
      Number.isInteger(raw.max_tool_output_bytes) && raw.max_tool_output_bytes >= 1024
        ? raw.max_tool_output_bytes
        : DEFAULT_DEEPSEEK_ADAPTER_CONFIG.max_tool_output_bytes,
    max_response_bytes:
      Number.isInteger(raw.max_response_bytes) && raw.max_response_bytes >= 4096
        ? raw.max_response_bytes
        : DEFAULT_DEEPSEEK_ADAPTER_CONFIG.max_response_bytes,
    max_total_tokens_per_task:
      Number.isInteger(raw.max_total_tokens_per_task) && raw.max_total_tokens_per_task >= 1000
        ? raw.max_total_tokens_per_task
        : DEFAULT_DEEPSEEK_ADAPTER_CONFIG.max_total_tokens_per_task,
    max_completion_tokens_per_turn:
      Number.isInteger(raw.max_completion_tokens_per_turn) && raw.max_completion_tokens_per_turn >= 256
        ? raw.max_completion_tokens_per_turn
        : (tier?.max_completion_tokens_per_turn || DEFAULT_DEEPSEEK_ADAPTER_CONFIG.max_completion_tokens_per_turn),
    max_file_read_bytes:
      Number.isInteger(raw.max_file_read_bytes) && raw.max_file_read_bytes >= 1024
        ? raw.max_file_read_bytes
        : DEFAULT_DEEPSEEK_ADAPTER_CONFIG.max_file_read_bytes,
    max_search_files:
      Number.isInteger(raw.max_search_files) && raw.max_search_files >= 10
        ? raw.max_search_files
        : DEFAULT_DEEPSEEK_ADAPTER_CONFIG.max_search_files,
    allowed_models: Array.isArray(raw.allowed_models) && raw.allowed_models.length > 0
      ? raw.allowed_models.map((m) => String(m).trim()).filter(Boolean)
      : [...DEFAULT_DEEPSEEK_ADAPTER_CONFIG.allowed_models],
  };
}

export const deepseekHarnessAdapter = Object.freeze({
  id: 'deepseek-harness',
  capabilities: Object.freeze({
    supports_resume: false,
    supports_native_sandbox: false,
    supports_reasoning_effort: false,
    supports_account_window: false,
    uses_child_pid: false,
  }),

  listModels({ runtime }) {
    const cfg = resolveDeepSeekConfig(runtime);
    return {
      ok: true,
      source: 'adapter_config',
      adapter: 'deepseek-harness',
      models: cfg.allowed_models.map((slug) => ({
        slug,
        visibility: 'list',
        supported_reasoning_levels: [],
      })),
    };
  },

  async probeQuota() {
    return null;
  },

  async run({
    runtime,
    cwd,
    prompt,
    mode,
    profile,
    model,
    allowedChanges,
    secretValues = [],
    timeoutSec = 360,
    signal,
    onProgress,
  }) {
    const startedMs = Date.now();
    const startedIso = new Date(startedMs).toISOString();
    const cfg = resolveDeepSeekConfig(runtime, profile);
    const apiKey = typeof process.env[cfg.api_key_env_var] === 'string' ? process.env[cfg.api_key_env_var].trim() : '';
    const secrets = [...secretValues];
    if (apiKey) secrets.push(apiKey);

    const makeResult = (overrides) => ({
      adapter: 'deepseek-harness',
      status: 'failed',
      exit_code: 1,
      session_id: null,
      final_text: '',
      usage: null,
      usage_source: 'none',
      tool_calls: 0,
      mcp_tool_calls: 0,
      command_executions: 0,
      stdout_head: '',
      stderr_head: '',
      error_summary: '',
      started_at: startedIso,
      finished_at: new Date().toISOString(),
      duration_ms: Date.now() - startedMs,
      ...overrides,
    });

    if (!cfg.enabled) {
      return makeResult({
        status: 'auth_required',
        error_summary: 'deepseek-harness adapter is disabled (set adapters.deepseek_harness.enabled=true in config/runtime.json)',
      });
    }
    if (!apiKey) {
      return makeResult({
        status: 'auth_required',
        error_summary: `Missing API key in environment variable '${cfg.api_key_env_var}' for deepseek-harness`,
      });
    }

    const resolvedModel = model || DEEPSEEK_TIER_DEFAULTS[profile]?.model || 'deepseek-reasoner';
    if (!cfg.allowed_models.includes(resolvedModel)) {
      return makeResult({
        status: 'model_unsupported',
        error_summary: `Model '${resolvedModel}' is not in adapters.deepseek_harness.allowed_models (${cfg.allowed_models.join(', ')})`,
      });
    }

    let endpoint;
    try {
      endpoint = await validateEndpointUrl(cfg.base_url, { allowPrivate: cfg.allow_private_endpoint });
    } catch (err) {
      return makeResult({
        status: 'failed',
        error_summary: redactText(err.message, secrets),
      });
    }

    const realCwd = assertDirRealNoLinks(cwd);
    const tools = buildToolDefinitions(mode);
    const systemPrompt =
      mode === 'review'
        ? 'You are a read-only code reviewer working inside an isolated repository snapshot. Inspect files with the provided read-only tools and return a concise, concrete review.'
        : 'You are a disciplined software engineer implementing a scoped work order inside an isolated git worktree. Use only the provided file tools, stay strictly within allowed_changes, and summarize your changes when done.';

    const messages = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: prompt },
    ];

    const deadlineMs = startedMs + Math.max(10, Number(timeoutSec) || 360) * 1000;
    let totalInput = 0;
    let totalCached = 0;
    let totalOutput = 0;
    let totalReasoning = 0;
    let anyUsageObserved = false;
    let reservedTokens = 0;
    let toolCallCount = 0;

    const currentUsage = () =>
      anyUsageObserved
        ? {
            input_tokens: totalInput,
            cached_input_tokens: totalCached,
            cache_write_input_tokens: 0,
            output_tokens: totalOutput,
            reasoning_output_tokens: totalReasoning,
          }
        : null;

    for (let turn = 1; turn <= cfg.max_turns; turn++) {
      if (signal?.aborted) {
        return makeResult({
          status: 'cancelled',
          exit_code: null,
          usage: currentUsage(),
          usage_source: anyUsageObserved ? 'deepseek_http_json' : 'none',
          tool_calls: toolCallCount,
          error_summary: 'Cancelled by user request',
        });
      }
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) {
        return makeResult({
          status: 'timed_out',
          exit_code: null,
          usage: currentUsage(),
          usage_source: anyUsageObserved ? 'deepseek_http_json' : 'none',
          tool_calls: toolCallCount,
          error_summary: `deepseek-harness timed out after ${timeoutSec}s`,
        });
      }

      // Reserve worst-case tokens BEFORE issuing the HTTP request
      const estReqTokens = estimateMessagesTokens(messages) + cfg.max_completion_tokens_per_turn;
      if (reservedTokens + estReqTokens > cfg.max_total_tokens_per_task) {
        return makeResult({
          status: 'failed',
          usage: currentUsage(),
          usage_source: anyUsageObserved ? 'deepseek_http_json' : 'none',
          tool_calls: toolCallCount,
          error_summary: `token_budget_exceeded: projected ${reservedTokens + estReqTokens} > max_total_tokens_per_task (${cfg.max_total_tokens_per_task})`,
        });
      }
      reservedTokens += estReqTokens;

      const reqCtrl = new AbortController();
      const onOuterAbort = () => reqCtrl.abort();
      if (signal) signal.addEventListener('abort', onOuterAbort, { once: true });
      const timer = setTimeout(() => reqCtrl.abort(), remainingMs);

      let res;
      let rawBody;
      try {
        res = await fetch(endpoint, {
          method: 'POST',
          redirect: 'error',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model: resolvedModel,
            messages,
            tools,
            max_tokens: cfg.max_completion_tokens_per_turn,
          }),
          signal: reqCtrl.signal,
        });
        rawBody = await readResponseTextBounded(res, cfg.max_response_bytes);
      } catch (err) {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onOuterAbort);
        if (signal?.aborted) {
          return makeResult({
            status: 'cancelled',
            exit_code: null,
            usage: currentUsage(),
            usage_source: anyUsageObserved ? 'deepseek_http_json' : 'none',
            tool_calls: toolCallCount,
            error_summary: 'Cancelled during HTTP request',
          });
        }
        if (Date.now() >= deadlineMs || err?.name === 'AbortError') {
          return makeResult({
            status: 'timed_out',
            exit_code: null,
            usage: currentUsage(),
            usage_source: anyUsageObserved ? 'deepseek_http_json' : 'none',
            tool_calls: toolCallCount,
            error_summary: `deepseek-harness timed out after ${timeoutSec}s`,
          });
        }
        return makeResult({
          status: 'failed',
          usage: currentUsage(),
          usage_source: anyUsageObserved ? 'deepseek_http_json' : 'none',
          tool_calls: toolCallCount,
          error_summary: redactText(`HTTP request failed: ${err?.message || err}`, secrets),
        });
      } finally {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onOuterAbort);
      }

      if (res.status === 401 || res.status === 403) {
        return makeResult({
          status: 'auth_required',
          usage: currentUsage(),
          usage_source: anyUsageObserved ? 'deepseek_http_json' : 'none',
          tool_calls: toolCallCount,
          error_summary: redactText(`Authentication failed (HTTP ${res.status}): ${rawBody.slice(0, 300)}`, secrets),
        });
      }
      if (res.status === 429) {
        return makeResult({
          status: 'rate_limited',
          usage: currentUsage(),
          usage_source: anyUsageObserved ? 'deepseek_http_json' : 'none',
          tool_calls: toolCallCount,
          error_summary: redactText(`Rate limited (HTTP 429): ${rawBody.slice(0, 300)}`, secrets),
        });
      }
      if (!res.ok) {
        return makeResult({
          status: 'failed',
          usage: currentUsage(),
          usage_source: anyUsageObserved ? 'deepseek_http_json' : 'none',
          tool_calls: toolCallCount,
          error_summary: redactText(`HTTP ${res.status}: ${rawBody.slice(0, 400)}`, secrets),
        });
      }

      let data;
      try {
        data = JSON.parse(rawBody);
      } catch (err) {
        return makeResult({
          status: 'failed',
          usage: currentUsage(),
          usage_source: anyUsageObserved ? 'deepseek_http_json' : 'none',
          tool_calls: toolCallCount,
          error_summary: `Invalid JSON response from endpoint: ${err.message}`,
        });
      }

      const u = data?.usage;
      if (u && typeof u === 'object' && Number.isFinite(Number(u.prompt_tokens)) && Number.isFinite(Number(u.completion_tokens))) {
        const promptTok = Number(u.prompt_tokens);
        const compTok = Number(u.completion_tokens);
        const cachedTok = Number(u.prompt_cache_hit_tokens ?? u.prompt_tokens_details?.cached_tokens ?? 0);
        const reasonTok = Number(u.completion_tokens_details?.reasoning_tokens ?? 0);
        totalInput += promptTok;
        totalOutput += compTok;
        totalCached += Number.isFinite(cachedTok) && cachedTok >= 0 ? cachedTok : 0;
        totalReasoning += Number.isFinite(reasonTok) && reasonTok >= 0 ? reasonTok : 0;
        anyUsageObserved = true;
        // Reconcile reservation to actual observed turn tokens
        reservedTokens = reservedTokens - estReqTokens + promptTok + compTok;
      }

      const choice = data?.choices?.[0];
      const msg = choice?.message;
      if (!msg || typeof msg !== 'object') {
        return makeResult({
          status: 'failed',
          usage: currentUsage(),
          usage_source: anyUsageObserved ? 'deepseek_http_json' : 'none',
          tool_calls: toolCallCount,
          error_summary: 'Missing choices[0].message in endpoint response',
        });
      }

      // Preserve DeepSeek thinking-mode reasoning_content strictly in memory for multi-turn tool calls
      const assistantMsg = {
        role: 'assistant',
        content: typeof msg.content === 'string' ? msg.content : '',
      };
      if (typeof msg.reasoning_content === 'string') {
        assistantMsg.reasoning_content = msg.reasoning_content;
      }
      if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        assistantMsg.tool_calls = msg.tool_calls;
      }
      messages.push(assistantMsg);

      const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      if (toolCalls.length === 0) {
        const finalText = redactText(assistantMsg.content || '', secrets);
        if (mode === 'review' && !finalText.trim()) {
          return makeResult({
            status: 'failed',
            usage: currentUsage(),
            usage_source: anyUsageObserved ? 'deepseek_http_json' : 'none',
            tool_calls: toolCallCount,
            error_summary: 'Review completed with empty response text',
          });
        }
        return makeResult({
          status: 'succeeded_pending_verify',
          exit_code: 0,
          final_text: finalText,
          usage: currentUsage(),
          usage_source: anyUsageObserved ? 'deepseek_http_json' : 'none',
          tool_calls: toolCallCount,
          stdout_head: finalText.slice(0, 800),
        });
      }

      if (toolCalls.length > cfg.max_tool_calls_per_turn) {
        return makeResult({
          status: 'failed',
          usage: currentUsage(),
          usage_source: anyUsageObserved ? 'deepseek_http_json' : 'none',
          tool_calls: toolCallCount,
          error_summary: `Tool call count (${toolCalls.length}) exceeded max_tool_calls_per_turn (${cfg.max_tool_calls_per_turn})`,
        });
      }

      for (const tc of toolCalls) {
        if (signal?.aborted) {
          return makeResult({
            status: 'cancelled',
            exit_code: null,
            usage: currentUsage(),
            usage_source: anyUsageObserved ? 'deepseek_http_json' : 'none',
            tool_calls: toolCallCount,
            error_summary: 'Cancelled before tool execution',
          });
        }
        toolCallCount += 1;
        const fnName = tc?.function?.name || '';
        const callId = tc?.id || `call_${turn}_${toolCallCount}`;
        let parsedArgs = {};
        let toolOut;
        try {
          parsedArgs = tc?.function?.arguments ? JSON.parse(tc.function.arguments) : {};
          toolOut = executeBoundedTool({
            name: fnName,
            args: parsedArgs,
            realCwd,
            mode,
            allowedChanges,
            cfg,
            signal,
          });
        } catch (err) {
          if (err?.message === 'CANCELLED' || signal?.aborted) {
            return makeResult({
              status: 'cancelled',
              exit_code: null,
              usage: currentUsage(),
              usage_source: anyUsageObserved ? 'deepseek_http_json' : 'none',
              tool_calls: toolCallCount,
              error_summary: 'Cancelled during tool execution',
            });
          }
          toolOut = JSON.stringify({ error: redactText(err?.message || String(err), secrets) });
        }

        messages.push({
          role: 'tool',
          tool_call_id: callId,
          content: truncateToolOutput(redactText(toolOut, secrets), cfg.max_tool_output_bytes),
        });
      }

      if (typeof onProgress === 'function') {
        onProgress({
          event_count: turn,
          tool_calls: toolCallCount,
          last_event_type: 'deepseek_turn',
          last_detail: `turn=${turn}/${cfg.max_turns} tools=${toolCallCount}`,
        });
      }
    }

    return makeResult({
      status: 'failed',
      usage: currentUsage(),
      usage_source: anyUsageObserved ? 'deepseek_http_json' : 'none',
      tool_calls: toolCallCount,
      error_summary: `max_turns_exceeded: reached ${cfg.max_turns} turns without final answer`,
    });
  },
});
