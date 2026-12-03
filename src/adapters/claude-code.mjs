import { spawn } from 'node:child_process';
import { buildSanitizedEnv, killProcessTree } from '../codex-runner.mjs';
import { redactText } from '../summary.mjs';

export const DEFAULT_CLAUDE_ADAPTER_CONFIG = Object.freeze({
  claude_exe: null,
  claude_prefix_args: Object.freeze([]),
  api_key_env_var: 'ANTHROPIC_API_KEY',
  allowed_models: Object.freeze(['claude-haiku-4-5', 'claude-sonnet-4-6', 'claude-opus-4-6']),
});

export const CLAUDE_TIER_DEFAULTS = Object.freeze({
  light: Object.freeze({ model: 'claude-haiku-4-5' }),
  standard: Object.freeze({ model: 'claude-sonnet-4-6' }),
  deep: Object.freeze({ model: 'claude-opus-4-6' }),
});

export function resolveClaudeConfig(runtime = {}) {
  const raw = runtime?.adapters?.claude_code || {};
  return {
    claude_exe:
      typeof raw.claude_exe === 'string' && raw.claude_exe.trim()
        ? raw.claude_exe.trim()
        : (runtime?.claude_exe || null),
    claude_prefix_args: Array.isArray(raw.claude_prefix_args)
      ? raw.claude_prefix_args.map((a) => String(a))
      : (Array.isArray(runtime?.claude_prefix_args) ? runtime.claude_prefix_args.map((a) => String(a)) : []),
    api_key_env_var:
      typeof raw.api_key_env_var === 'string' && raw.api_key_env_var.trim()
        ? raw.api_key_env_var.trim()
        : DEFAULT_CLAUDE_ADAPTER_CONFIG.api_key_env_var,
    allowed_models: Array.isArray(raw.allowed_models) && raw.allowed_models.length > 0
      ? raw.allowed_models.map((m) => String(m).trim()).filter(Boolean)
      : [...DEFAULT_CLAUDE_ADAPTER_CONFIG.allowed_models],
  };
}

export const claudeCodeAdapter = Object.freeze({
  id: 'claude-code',
  capabilities: Object.freeze({
    supports_resume: true,
    supports_native_sandbox: false,
    supports_reasoning_effort: false,
    supports_account_window: false,
    uses_child_pid: true,
  }),

  listModels({ runtime }) {
    const cfg = resolveClaudeConfig(runtime);
    return {
      ok: true,
      source: 'adapter_config',
      adapter: 'claude-code',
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
    order,
    cwd,
    promptText,
    mode,
    profile,
    model,
    prevRecord,
    secretValues = [],
    timeoutSec = 360,
    signal,
    onPid,
    onProgress,
  }) {
    const startedMs = Date.now();
    const startedIso = new Date(startedMs).toISOString();
    const cfg = resolveClaudeConfig(runtime);
    const apiKey = typeof process.env[cfg.api_key_env_var] === 'string' ? process.env[cfg.api_key_env_var].trim() : '';
    const secrets = [...secretValues];
    if (apiKey) secrets.push(apiKey);

    const makeResult = (overrides) => ({
      adapter: 'claude-code',
      status: 'failed',
      exit_code: 1,
      session_id: null,
      final_text: '',
      usage: null,
      usage_source: null,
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

    if (!cfg.claude_exe) {
      return makeResult({
        status: 'auth_required',
        error_summary: 'claude-code requires adapters.claude_code.claude_exe (or runtime.claude_exe) pointing to the claude binary',
      });
    }

    const resolvedModel = model || CLAUDE_TIER_DEFAULTS[profile]?.model || 'claude-sonnet-4-6';
    if (!cfg.allowed_models.includes(resolvedModel)) {
      return makeResult({
        status: 'model_unsupported',
        error_summary: `Model '${resolvedModel}' is not in adapters.claude_code.allowed_models (${cfg.allowed_models.join(', ')})`,
      });
    }

    const permMode = mode === 'review' ? 'plan' : 'acceptEdits';
    const args = [
      ...cfg.claude_prefix_args,
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--model',
      resolvedModel,
      '--permission-mode',
      permMode,
    ];
    if (mode === 'review') {
      args.push('--disallowedTools', 'Edit,Write,MultiEdit,Bash,NotebookEdit');
    }

    const resumeId = order?.rework ? (order?.session_id || prevRecord?.session_id || null) : null;
    if (resumeId) {
      args.push('--resume', resumeId);
    }

    const extraEnv = {};
    if (apiKey) {
      extraEnv[cfg.api_key_env_var] = apiKey;
    }
    const env = buildSanitizedEnv({
      gitExe: runtime?.git_exe || null,
      proxyUrl: runtime?.proxy_url || null,
      extra: extraEnv,
    });

    return new Promise((resolve) => {
      const child = spawn(cfg.claude_exe, args, {
        cwd,
        env,
        shell: false,
        detached: process.platform !== 'win32',
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      if (typeof onPid === 'function' && child.pid) {
        onPid(child.pid);
      }

      let stdoutBuf = '';
      let stdoutHead = '';
      let stderrText = '';
      let sessionId = resumeId;
      let finalText = '';
      let usage = null;
      let toolCalls = 0;
      let eventCount = 0;
      let isErrorResult = false;
      let errorMessage = '';
      let timedOut = false;
      let aborted = false;
      let settled = false;
      let killResult = null;

      const finish = (statusOverride = null, exitCode = null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);

        const combinedErr = `${errorMessage}\n${stderrText}`;
        let status = statusOverride;
        if (!status) {
          if (aborted) {
            status = killResult && !killResult.ok ? 'unknown_needs_reconcile' : 'cancelled';
          } else if (timedOut) {
            status = killResult && !killResult.ok ? 'unknown_needs_reconcile' : 'timed_out';
          } else if (/not logged in|invalid api key|authentication|401|unauthorized/i.test(combinedErr)) {
            status = 'auth_required';
          } else if (/429|rate[_ -]?limit|overloaded|quota/i.test(combinedErr)) {
            status = 'rate_limited';
          } else if (exitCode === 0 && !isErrorResult && (mode !== 'review' || finalText.trim().length > 0)) {
            status = 'succeeded_pending_verify';
          } else {
            status = 'failed';
          }
        }

        const errRaw = errorMessage || stderrText.trim();
        resolve(
          makeResult({
            status,
            exit_code: exitCode,
            session_id: sessionId,
            final_text: redactText(finalText, secrets),
            usage,
            usage_source: usage ? 'claude_stream_json' : null,
            tool_calls: toolCalls,
            mcp_tool_calls: toolCalls,
            stdout_head: redactText(stdoutHead.slice(0, 800), secrets),
            stderr_head: redactText(stderrText.slice(0, 800), secrets),
            error_summary: redactText(errRaw.slice(0, 800), secrets),
          })
        );
      };

      const terminateChild = (reason) => {
        if (reason === 'timeout') timedOut = true;
        if (reason === 'abort') aborted = true;
        if (child.pid) {
          killResult = killProcessTree(child.pid);
        }
        if (killResult && !killResult.ok) {
          finish('unknown_needs_reconcile', null);
        }
      };

      const onAbort = () => terminateChild('abort');
      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }
      const timer = setTimeout(() => terminateChild('timeout'), Math.max(5, Number(timeoutSec) || 360) * 1000);

      const extractUsage = (u) => {
        if (!u || typeof u !== 'object') return null;
        const inTok = Number(u.input_tokens);
        const outTok = Number(u.output_tokens);
        if (!Number.isFinite(inTok) || !Number.isFinite(outTok)) return null;
        return {
          input_tokens: inTok,
          cached_input_tokens: Number(u.cache_read_input_tokens ?? 0) || 0,
          cache_write_input_tokens: Number(u.cache_creation_input_tokens ?? 0) || 0,
          output_tokens: outTok,
          reasoning_output_tokens: 0,
        };
      };

      const handleLine = (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let ev;
        try {
          ev = JSON.parse(trimmed);
        } catch {
          return;
        }
        eventCount += 1;
        if (typeof ev.session_id === 'string' && ev.session_id) {
          sessionId = ev.session_id;
        }
        if (ev.type === 'assistant' && Array.isArray(ev.message?.content)) {
          for (const block of ev.message.content) {
            if (block?.type === 'tool_use') toolCalls += 1;
            else if (block?.type === 'text' && typeof block.text === 'string') {
              finalText = block.text;
            }
          }
          const u = extractUsage(ev.message?.usage);
          if (u) usage = u;
        }
        if (ev.type === 'result') {
          if (ev.is_error) {
            isErrorResult = true;
            errorMessage = typeof ev.result === 'string' ? ev.result : (ev.error || 'Claude CLI returned error result');
          } else if (typeof ev.result === 'string' && ev.result) {
            finalText = ev.result;
          }
          const u = extractUsage(ev.usage);
          if (u) usage = u;
        }
        if (typeof onProgress === 'function') {
          onProgress({
            event_count: eventCount,
            tool_calls: toolCalls,
            last_event_type: ev.type || 'claude_event',
            last_detail: ev.subtype || ev.type || 'claude',
          });
        }
      };

      child.stdout.on('data', (chunk) => {
        const s = chunk.toString('utf8');
        if (stdoutHead.length < 1600) stdoutHead += s.slice(0, 1600 - stdoutHead.length);
        stdoutBuf += s;
        let idx;
        while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
          const line = stdoutBuf.slice(0, idx);
          stdoutBuf = stdoutBuf.slice(idx + 1);
          handleLine(line);
        }
      });

      child.stderr.on('data', (chunk) => {
        if (stderrText.length < 8192) {
          stderrText += chunk.toString('utf8');
        }
      });

      child.on('error', (err) => {
        errorMessage = err?.message || String(err);
        finish('failed', null);
      });

      child.on('close', (code) => {
        if (stdoutBuf.trim()) handleLine(stdoutBuf);
        finish(null, code);
      });

      child.stdin.write(promptText, 'utf8');
      child.stdin.end();
    });
  },
});
