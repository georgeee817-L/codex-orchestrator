import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { buildSanitizedEnv, killProcessTree } from '../codex-runner.mjs';
import { redactText } from '../summary.mjs';

export const DEFAULT_DSH_ADAPTER_CONFIG = Object.freeze({
  dsh_exe: null,
  dsh_prefix_args: Object.freeze([]),
  api_key_env_var: 'DEEPSEEK_API_KEY',
  disable_subagents: true,
  allowed_models: Object.freeze(['deepseek-flash', 'deepseek-chat', 'deepseek-reasoner']),
});

export const DSH_TIER_DEFAULTS = Object.freeze({
  light: Object.freeze({ model: 'deepseek-flash' }),
  standard: Object.freeze({ model: 'deepseek-reasoner' }),
  deep: Object.freeze({ model: 'deepseek-reasoner' }),
});

export function resolveDshConfig(runtime = {}) {
  const raw = runtime?.adapters?.dsh_cli || {};
  return {
    dsh_exe: typeof raw.dsh_exe === 'string' && raw.dsh_exe.trim() ? raw.dsh_exe.trim() : (runtime?.dsh_exe || null),
    dsh_prefix_args: Array.isArray(raw.dsh_prefix_args)
      ? raw.dsh_prefix_args.map((a) => String(a))
      : (Array.isArray(runtime?.dsh_prefix_args) ? runtime.dsh_prefix_args.map((a) => String(a)) : []),
    api_key_env_var:
      typeof raw.api_key_env_var === 'string' && raw.api_key_env_var.trim()
        ? raw.api_key_env_var.trim()
        : DEFAULT_DSH_ADAPTER_CONFIG.api_key_env_var,
    disable_subagents: raw.disable_subagents === undefined ? true : Boolean(raw.disable_subagents),
    allowed_models: Array.isArray(raw.allowed_models) && raw.allowed_models.length > 0
      ? raw.allowed_models.map((m) => String(m).trim()).filter(Boolean)
      : [...DEFAULT_DSH_ADAPTER_CONFIG.allowed_models],
  };
}

/**
 * Resolve dsh.cmd into direct Electron-as-Node invocation (shell: false) so
 * process-tree cancellation and argument boundaries stay exact on Windows.
 */
export function resolveDshLaunchTarget(dshExe, prefixArgs = []) {
  if (!dshExe) {
    throw new Error('dsh-cli requires adapters.dsh_cli.dsh_exe (or runtime.dsh_exe) pointing to dsh.cmd or DeepSeek Harness.exe');
  }
  const base = path.basename(dshExe).toLowerCase();
  if (base === 'dsh.cmd') {
    const binDir = path.dirname(dshExe);
    const resourcesDir = path.resolve(binDir, '..', '..', '..');
    const appRoot = path.resolve(resourcesDir, '..');
    const hostExe = path.join(appRoot, 'DeepSeek Harness.exe');
    const appArchive = path.join(resourcesDir, 'app.asar');
    const cliJs = path.join(appArchive, 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js');
    // Plain Node cannot see paths inside the archive. Electron resolves them at launch.
    const hasCli = fs.statSync(appArchive, { throwIfNoEntry: false })?.isFile() || fs.existsSync(cliJs);
    if (fs.existsSync(hostExe) && hasCli) {
      return {
        exe: hostExe,
        prefixArgs: ['--expose-internals', cliJs, ...prefixArgs],
        extraEnv: { ELECTRON_RUN_AS_NODE: '1' },
      };
    }
  }
  return {
    exe: dshExe,
    prefixArgs: [...prefixArgs],
    extraEnv: {},
  };
}

export const dshCliAdapter = Object.freeze({
  id: 'dsh-cli',
  capabilities: Object.freeze({
    supports_resume: true,
    supports_native_sandbox: true,
    supports_reasoning_effort: false,
    supports_account_window: false,
    uses_child_pid: true,
  }),

  listModels({ runtime }) {
    const cfg = resolveDshConfig(runtime);
    return {
      ok: true,
      source: 'adapter_config',
      adapter: 'dsh-cli',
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
    const cfg = resolveDshConfig(runtime);
    const apiKey = typeof process.env[cfg.api_key_env_var] === 'string' ? process.env[cfg.api_key_env_var].trim() : '';
    const secrets = [...secretValues];
    if (apiKey) secrets.push(apiKey);

    const makeResult = (overrides) => ({
      adapter: 'dsh-cli',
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

    const target = resolveDshLaunchTarget(cfg.dsh_exe, cfg.dsh_prefix_args);
    const resolvedModel = model || DSH_TIER_DEFAULTS[profile]?.model || 'deepseek-reasoner';
    if (!cfg.allowed_models.includes(resolvedModel)) {
      return makeResult({
        status: 'model_unsupported',
        error_summary: `Model '${resolvedModel}' is not in adapters.dsh_cli.allowed_models (${cfg.allowed_models.join(', ')})`,
      });
    }

    const args = [...target.prefixArgs, '--profile', 'headless', '--json'];
    const permMode = mode === 'review' ? 'read-only' : 'workspace-write';
    args.push('--permission-mode', permMode, '--approval-policy', 'never');

    const resumeId = order?.rework ? (order?.session_id || prevRecord?.session_id || null) : null;
    if (resumeId) {
      args.push('--session-id', resumeId);
    }
    args.push('-');

    const extraEnv = {
      ...target.extraEnv,
      DSH_PERMISSION_MODE: permMode,
    };
    if (apiKey) {
      extraEnv[cfg.api_key_env_var] = apiKey;
    }
    const env = buildSanitizedEnv({
      gitExe: runtime?.git_exe || null,
      proxyUrl: runtime?.proxy_url || null,
      extra: extraEnv,
    });

    const effectivePrompt =
      resolvedModel && !resumeId
        ? `[Requested model: ${resolvedModel}]\n${promptText}`
        : promptText;

    return new Promise((resolve) => {
      const child = spawn(target.exe, args, {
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
      let toolCalls = 0;
      let usage = null;
      let errorCode = null;
      let errorMessage = '';
      let eventCount = 0;
      let timedOut = false;
      let aborted = false;
      let settled = false;
      let killResult = null;

      const finish = (statusOverride = null, exitCode = null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);

        let status = statusOverride;
        if (!status) {
          if (aborted) {
            status = killResult && !killResult.ok ? 'unknown_needs_reconcile' : 'cancelled';
          } else if (timedOut) {
            status = killResult && !killResult.ok ? 'unknown_needs_reconcile' : 'timed_out';
          } else if (errorCode === 'MISSING_CREDENTIAL' || /MISSING_CREDENTIAL|401|unauthorized/i.test(errorMessage + stderrText)) {
            status = 'auth_required';
          } else if (/429|rate[_ -]?limit|too many requests|quota/i.test(errorMessage + stderrText)) {
            status = 'rate_limited';
          } else if (exitCode === 0 && (mode !== 'review' || finalText.trim().length > 0)) {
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
            usage_source: usage ? 'dsh_headless_json' : null,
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
        if (typeof ev.sessionId === 'string' && ev.sessionId) {
          sessionId = ev.sessionId;
        }
        if (ev.type === 'tool_call' || ev.phase === 'tool_start') {
          toolCalls += 1;
        }
        if (ev.usage && typeof ev.usage === 'object') {
          const inTok = Number(ev.usage.input_tokens ?? ev.usage.prompt_tokens);
          const outTok = Number(ev.usage.output_tokens ?? ev.usage.completion_tokens);
          if (Number.isFinite(inTok) && Number.isFinite(outTok)) {
            usage = {
              input_tokens: inTok,
              cached_input_tokens: Number(ev.usage.cached_input_tokens ?? ev.usage.prompt_cache_hit_tokens ?? 0) || 0,
              cache_write_input_tokens: 0,
              output_tokens: outTok,
              reasoning_output_tokens: Number(ev.usage.reasoning_output_tokens ?? 0) || 0,
            };
          }
        }
        if (ev.reason?.kind === 'error' && ev.reason?.error) {
          errorCode = ev.reason.error.code || errorCode;
          errorMessage = ev.reason.error.message || errorMessage;
        }
        if (ev.type === 'final') {
          if (typeof ev.text === 'string' && ev.text) {
            finalText = ev.text;
          }
          if (ev.usage && typeof ev.usage === 'object') {
            const inTok = Number(ev.usage.input_tokens ?? ev.usage.prompt_tokens);
            const outTok = Number(ev.usage.output_tokens ?? ev.usage.completion_tokens);
            if (Number.isFinite(inTok) && Number.isFinite(outTok)) {
              usage = {
                input_tokens: inTok,
                cached_input_tokens: Number(ev.usage.cached_input_tokens ?? ev.usage.prompt_cache_hit_tokens ?? 0) || 0,
                cache_write_input_tokens: 0,
                output_tokens: outTok,
                reasoning_output_tokens: Number(ev.usage.reasoning_output_tokens ?? 0) || 0,
              };
            }
          }
        }
        if (typeof onProgress === 'function') {
          onProgress({
            event_count: eventCount,
            tool_calls: toolCalls,
            last_event_type: ev.type || 'dsh_event',
            last_detail: ev.phase || ev.type || 'dsh',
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

      child.stdin.write(effectivePrompt, 'utf8');
      child.stdin.end();
    });
  },
});
