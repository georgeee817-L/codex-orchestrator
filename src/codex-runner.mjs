import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { assertValidEffort, validateModelSlug } from './models.mjs';
import { isPidAlive } from './workspace-manager.mjs';

const AUTH_ERR_RE = /(not logged in|login required|auth(?:entication)? (?:failed|expired|required)|invalid[_ ]token|token expired|\b401\b|unauthorized)/i;
const RATE_ERR_RE = /(\b429\b|rate[_ -]?limit|too many requests|usage limit|quota exceeded|insufficient_quota)/i;
const MODEL_ERR_RE = /(model (?:metadata for [^\n]+ )?(?:not found|is not supported|does not exist|is unavailable)|unsupported model|unknown model|invalid model)/i;

const SAFE_ENV_KEYS = [
  'SystemRoot',
  'SystemDrive',
  'COMSPEC',
  'USERPROFILE',
  'HOME',
  'TEMP',
  'TMP',
  'TMPDIR',
  'APPDATA',
  'LOCALAPPDATA',
  'CODEX_HOME',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'LANG',
  'LC_ALL',
  'SHELL',
  'USER',
  'LOGNAME',
  'PATHEXT',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'OS',
];

export function buildSanitizedEnv({ gitExe = null, proxyUrl = null, extra = null } = {}) {
  const env = {};
  for (const k of SAFE_ENV_KEYS) {
    if (process.env[k] !== undefined) env[k] = process.env[k];
  }
  const gitDir = gitExe ? path.dirname(gitExe) : null;
  const sysPath = process.env.PATH || process.env.Path || '';
  env.PATH = gitDir ? (sysPath ? `${gitDir}${path.delimiter}${sysPath}` : gitDir) : sysPath;
  if (proxyUrl) {
    env.HTTP_PROXY = proxyUrl;
    env.HTTPS_PROXY = proxyUrl;
  }
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (v !== undefined) env[k] = v;
    }
  }
  return env;
}

/** Kill a process tree on Windows using taskkill /T /F with explicit timeout. */
export function killProcessTree(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) {
    return { ok: false, reason: 'invalid_pid' };
  }
  if (process.platform === 'win32') {
    const res = spawnSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(pid), '/T', '/F'], {
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 5000,
    });
    const aliveAfter = isPidAlive(pid);
    return {
      ok: !res.error && res.status === 0 && !aliveAfter,
      status: res.status ?? -1,
      alive_after: aliveAfter,
      stderr: (res.error ? String(res.error.message || res.error) : (res.stderr || '')).trim(),
    };
  }
  try {
    process.kill(-pid, 'SIGKILL');
    return { ok: true, alive_after: false };
  } catch (err) {
    if (err?.code === 'ESRCH') {
      return { ok: true, alive_after: false };
    }
    try {
      process.kill(pid, 'SIGKILL');
      return { ok: true, alive_after: false };
    } catch (e2) {
      if (e2?.code === 'ESRCH') {
        return { ok: true, alive_after: false };
      }
      return { ok: false, alive_after: isPidAlive(pid), stderr: String(e2 || err) };
    }
  }
}

export function classifyFailure(combinedErrorText, exitCode, turnCompleted, turnFailed = false) {
  if (exitCode === 0 && turnCompleted && !turnFailed) {
    return 'succeeded_pending_verify';
  }
  if (AUTH_ERR_RE.test(combinedErrorText)) return 'auth_required';
  if (RATE_ERR_RE.test(combinedErrorText)) return 'rate_limited';
  if (MODEL_ERR_RE.test(combinedErrorText)) return 'model_unsupported';
  return 'failed';
}

export function validateTimeoutSec(rawTimeout) {
  const val = Number(rawTimeout);
  if (!Number.isFinite(val) || val <= 0 || val > 3600) {
    throw new Error(`Invalid timeout_sec '${rawTimeout}': must be finite and between 0 and 3600`);
  }
  return val;
}

export function buildCodexArgs({ runtime, order, sandboxMode, auth = null }) {
  const effort = assertValidEffort(order.reasoning_effort || runtime.default_reasoning_effort || 'high');
  const summary = order.reasoning_summary || runtime.default_reasoning_summary || 'detailed';
  const winSandbox = runtime.windows_sandbox || 'elevated';
  const forcedLogin = auth?.forced_login_method || 'chatgpt';
  const commonFlags = [
    '--json',
    '--ignore-user-config',
    '--ignore-rules',
  ];
  if (process.platform === 'win32') {
    commonFlags.push('-c', `windows.sandbox="${winSandbox}"`);
  }
  commonFlags.push(
    '-c',
    `model_reasoning_effort="${effort}"`,
    '-c',
    `model_reasoning_summary="${summary}"`,
    '-c',
    `forced_login_method="${forcedLogin}"`,
  );
  if (order.model) {
    commonFlags.push('-m', validateModelSlug(order.model));
  }

  if (order.session_id) {
    return [
      ...(runtime.codex_prefix_args || []),
      'exec',
      '-C',
      order.workspace_dir,
      'resume',
      ...commonFlags,
      '-c',
      `sandbox_mode="${sandboxMode}"`,
      String(order.session_id),
      '-',
    ];
  }

  return [
    ...(runtime.codex_prefix_args || []),
    'exec',
    ...commonFlags,
    '--sandbox',
    sandboxMode,
    '-C',
    order.workspace_dir,
    '-',
  ];
}

/**
 * Execute Codex CLI cleanly with UTF-8 stdin, bounded JSONL parsing,
 * verified Windows process-tree kill on timeout/cancel, and strict outcome states.
 */
export async function runCodex({
  runtime,
  order,
  sandboxMode,
  workspaceDir,
  promptText,
  prevRecord = null,
  auth = null,
  onPid = null,
  onProgress = null,
  progressIntervalMs = 15000,
  signal = null,
}) {
  if (order.session_id) {
    if (!prevRecord) {
      throw new Error(`Cannot resume session '${order.session_id}': missing previous task record`);
    }
    if (prevRecord.session_id !== order.session_id) {
      throw new Error(`Resume session_id mismatch: expected '${prevRecord.session_id}', got '${order.session_id}'`);
    }
    if (prevRecord.workspace_dir !== workspaceDir) {
      throw new Error(`Resume workspace mismatch: '${prevRecord.workspace_dir}' !== '${workspaceDir}'`);
    }
    if (prevRecord.base_commit !== order.base_commit) {
      throw new Error(`Resume base_commit mismatch: '${prevRecord.base_commit}' !== '${order.base_commit}'`);
    }
    if (prevRecord.mode !== order.mode) {
      throw new Error(`Resume mode mismatch: '${prevRecord.mode}' !== '${order.mode}'`);
    }
  }

  const effectiveAuth = auth || {
    method: 'chatgpt',
    forced_login_method: 'chatgpt',
    api_key_env_var: null,
  };

  const timeoutSec = validateTimeoutSec(order.timeout_sec ?? runtime.default_timeouts_sec?.[order.mode] ?? 300);
  const timeoutMs = Math.max(100, Math.floor(timeoutSec * 1000));
  const args = buildCodexArgs({
    runtime,
    order: { ...order, workspace_dir: workspaceDir },
    sandboxMode,
    auth: effectiveAuth,
  });

  const env = buildSanitizedEnv({
    gitExe: runtime.git_exe,
    proxyUrl: runtime.proxy_url,
    extra: runtime.codex_env_extra || null,
  });

  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'OPENAI_API_KEY') delete env[key];
  }
  if (effectiveAuth.method === 'api_key') {
    const varName = effectiveAuth.api_key_env_var || 'OPENAI_API_KEY';
    const keyVal = process.env[varName];
    if (typeof keyVal !== 'string' || !keyVal.trim()) {
      throw new Error(`API key env var '${varName}' is missing or empty`);
    }
    env.OPENAI_API_KEY = keyVal;
  }

  return new Promise((resolve) => {
    const apiKey = env.OPENAI_API_KEY;
    const redact = (value) => apiKey ? String(value).split(apiKey).join('[REDACTED]') : String(value);
    const startedAt = new Date().toISOString();
    const t0 = Date.now();
    let child;
    try {
      child = spawn(runtime.codex_exe, args, {
        cwd: workspaceDir,
        env,
        shell: false,
        detached: process.platform !== 'win32',
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({
        status: 'failed',
        exit_code: -1,
        duration_ms: Date.now() - t0,
        started_at: startedAt,
        finished_at: new Date().toISOString(),
        session_id: order.session_id || null,
        final_text: '',
        usage: null,
        mcp_tool_calls: 0,
        command_executions: 0,
        error_summary: String(err?.message || err),
        stderr_tail: '',
      });
      return;
    }

    if (onPid && child.pid) {
      try {
        onPid(child.pid);
      } catch {
        // Non-fatal lock pid update error
      }
    }

    const MAX_LINE_BUF = 4 * 1024 * 1024;
    const MAX_STDERR = 32 * 1024;
    const MAX_MSG_LEN = 1024 * 1024;
    let stdoutBuf = '';
    let stderrTail = '';
    let threadId = order.session_id || null;
    let resumeThreadMismatch = false;
    let turnCompleted = false;
    let turnFailed = false;
    let usage = null;
    let lastAgentMessage = '';
    const errorMessages = [];
    let mcpToolCalls = 0;
    let commandExecutions = 0;

    let terminatedReason = null; // 'timed_out' | 'cancelled'
    let treeKillConfirmed = false;
    let killGraceTimer = null;
    let progressTimer = null;
    let settled = false;
    let lastEventType = 'spawned';
    let lastPhase = 'starting';
    let lastPreview = '';

    const emitProgress = (phase, eventType, preview = '') => {
      if (phase) lastPhase = phase;
      if (eventType) lastEventType = eventType;
      if (preview !== undefined && preview !== null && preview !== '') {
        lastPreview = redact(preview).replace(/\s+/g, ' ').trim().slice(0, 160);
      }
      if (!onProgress || settled) return;
      try {
        onProgress({
          task_id: order.task_id,
          elapsed_ms: Date.now() - t0,
          phase: lastPhase,
          command_executions: commandExecutions,
          mcp_tool_calls: mcpToolCalls,
          last_event_type: lastEventType,
          preview: lastPreview,
        });
      } catch {
        // Non-fatal progress callback error
      }
    };

    if (onProgress && Number.isFinite(progressIntervalMs) && progressIntervalMs > 0) {
      progressTimer = setInterval(() => {
        emitProgress(lastPhase, 'heartbeat', lastPreview);
      }, progressIntervalMs);
    }

    const finish = (status, exitCode) => {
      if (settled) return;
      settled = true;
      clearTimeout(execTimer);
      clearTimeout(killGraceTimer);
      clearInterval(progressTimer);
      if (signal && abortHandler) {
        signal.removeEventListener('abort', abortHandler);
      }
      process.removeListener('SIGINT', sigintHandler);
      process.removeListener('SIGTERM', sigtermHandler);

      resolve({
        status,
        exit_code: exitCode,
        duration_ms: Date.now() - t0,
        started_at: startedAt,
        finished_at: new Date().toISOString(),
        session_id: threadId,
        final_text: lastAgentMessage,
        usage,
        mcp_tool_calls: mcpToolCalls,
        command_executions: commandExecutions,
        error_summary: redact(errorMessages.join(' | ')).slice(0, 1500),
        stderr_tail: apiKey ? '' : stderrTail.slice(-4000),
      });
    };

    const triggerKill = (reason) => {
      if (terminatedReason || settled) return;
      terminatedReason = reason;
      if (child.exitCode === null && child.signalCode === null) {
        const kill = killProcessTree(child.pid);
        treeKillConfirmed = kill.ok;
        if (!kill.ok) errorMessages.push(`Could not confirm process-tree termination: ${kill.stderr || kill.reason || kill.status || 'unknown reason'}`);
      }
      killGraceTimer = setTimeout(() => {
        try { child.stdout?.destroy(); } catch {}
        try { child.stderr?.destroy(); } catch {}
        try { child.stdin?.destroy(); } catch {}
        try { child.unref(); } catch {}
        errorMessages.push(`Process ${child.pid} did not close cleanly after ${reason}`);
        finish('unknown_needs_reconcile', -1);
      }, 5000);
    };

    const execTimer = setTimeout(() => triggerKill('timed_out'), timeoutMs);
    const abortHandler = () => triggerKill('cancelled');
    const sigintHandler = () => triggerKill('cancelled');
    const sigtermHandler = () => triggerKill('cancelled');

    if (signal) {
      if (signal.aborted) {
        triggerKill('cancelled');
      } else {
        signal.addEventListener('abort', abortHandler, { once: true });
      }
    }
    process.once('SIGINT', sigintHandler);
    process.once('SIGTERM', sigtermHandler);

    const handleJsonLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let ev;
      try {
        ev = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (ev.type === 'thread.started' && ev.thread_id) {
        if (order.session_id && ev.thread_id !== order.session_id) {
          resumeThreadMismatch = true;
          errorMessages.push(`Resumed thread_id mismatch: ${ev.thread_id} !== ${order.session_id}`);
        }
        threadId = ev.thread_id;
        emitProgress('connected', 'thread.started', `session ${ev.thread_id}`);
      } else if (ev.type === 'turn.started') {
        emitProgress('reasoning', 'turn.started', 'Codex turn started');
      } else if (ev.type === 'turn.completed') {
        turnCompleted = true;
        if (ev.usage) usage = ev.usage;
        emitProgress('completed', 'turn.completed', 'Codex turn completed');
      } else if (ev.type === 'turn.failed') {
        turnFailed = true;
        const msg = ev.error?.message || ev.message || 'turn.failed';
        errorMessages.push(redact(msg));
        emitProgress('failed', 'turn.failed', String(msg));
      } else if (ev.type === 'error' && ev.message) {
        errorMessages.push(redact(ev.message));
        emitProgress(lastPhase, 'error', String(ev.message));
      } else if (ev.type === 'item.started' && ev.item) {
        if (ev.item.type === 'command_execution') {
          emitProgress('running_command', 'item.started', ev.item.command || 'shell command');
        }
      } else if (ev.type === 'item.completed' && ev.item) {
        if (ev.item.type === 'agent_message' && typeof ev.item.text === 'string') {
          lastAgentMessage = redact(ev.item.text).slice(-MAX_MSG_LEN);
          emitProgress('responding', 'agent_message', lastAgentMessage);
        } else if (ev.item.type === 'error' && ev.item.message) {
          errorMessages.push(redact(ev.item.message));
        } else if (ev.item.type === 'mcp_tool_call') {
          mcpToolCalls++;
        } else if (ev.item.type === 'command_execution') {
          commandExecutions++;
          emitProgress('reasoning', 'command_completed', ev.item.command || 'command finished');
        }
      }
    };

    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdoutBuf += chunk;
      if (stdoutBuf.length > MAX_LINE_BUF && !stdoutBuf.includes('\n')) {
        errorMessages.push('stdout JSONL line exceeded 4MB cap');
        stdoutBuf = '';
        return;
      }
      let idx;
      while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, idx);
        stdoutBuf = stdoutBuf.slice(idx + 1);
        handleJsonLine(line);
      }
    });

    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderrTail += chunk;
      if (stderrTail.length > MAX_STDERR) {
        stderrTail = stderrTail.slice(-MAX_STDERR);
      }
    });

    child.on('error', (err) => {
      errorMessages.push(String(err?.message || err));
      finish('failed', -1);
    });

    child.on('close', (code) => {
      if (stdoutBuf.trim()) handleJsonLine(stdoutBuf);
      if (terminatedReason) {
        if (!treeKillConfirmed || isPidAlive(child.pid)) {
          finish('unknown_needs_reconcile', code ?? -1);
        } else {
          finish(terminatedReason, code ?? -1);
        }
        return;
      }
      if (resumeThreadMismatch) {
        finish('failed', code ?? -1);
        return;
      }
      const combined = `${errorMessages.join('\n')}\n${stderrTail}`;
      let status = classifyFailure(combined, code, turnCompleted, turnFailed);
      if (status === 'succeeded_pending_verify' && order.mode === 'review' && !lastAgentMessage.trim()) {
        errorMessages.push('empty_review_output');
        status = 'failed';
      }
      finish(status, code ?? -1);
    });

    child.stdin.on('error', () => {
      // Ignore EPIPE if child exited early
    });
    child.stdin.end(promptText, 'utf8');
  });
}

/**
 * Run a whitelisted verification/integration command with minimal sanitized env
 * and Windows process-tree kill on timeout.
 */
export function runBoundedCommand({ cmd, args, cwd, timeoutSec = 120 }) {
  const timeoutMs = Math.max(1000, Math.floor(validateTimeoutSec(timeoutSec) * 1000));
  const env = buildSanitizedEnv();
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(cmd, args, {
      cwd,
      env,
      shell: false,
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdoutHead = '';
    let stderrHead = '';
    let stdoutTail = '';
    let stderrTail = '';
    let timedOut = false;
    let settled = false;
    let grace = null;

    const done = (exitCode) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      resolve({
        passed: !timedOut && exitCode === 0,
        timed_out: timedOut,
        exit_code: exitCode,
        duration_ms: Date.now() - t0,
        stdout_head: stdoutHead,
        stderr_head: stderrHead,
        stdout_tail: stdoutTail.slice(-4000),
        stderr_tail: stderrTail.slice(-4000),
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child.pid);
      grace = setTimeout(() => {
        try { child.stdout?.destroy(); } catch {}
        try { child.stderr?.destroy(); } catch {}
        try { child.unref(); } catch {}
        stderrTail += '\nVerification command timed out and process tree did not close cleanly';
        done(-1);
      }, 3000);
    }, timeoutMs);

    child.stdout.setEncoding('utf8').on('data', (d) => {
      if (stdoutHead.length < 2000) stdoutHead = (stdoutHead + d).slice(0, 2000);
      stdoutTail += d;
      if (stdoutTail.length > 16384) stdoutTail = stdoutTail.slice(-16384);
    });
    child.stderr.setEncoding('utf8').on('data', (d) => {
      if (stderrHead.length < 2000) stderrHead = (stderrHead + d).slice(0, 2000);
      stderrTail += d;
      if (stderrTail.length > 16384) stderrTail = stderrTail.slice(-16384);
    });
    child.on('error', (err) => {
      stderrTail += `\n${err?.message || err}`;
      done(-1);
    });
    child.on('close', (code) => done(code ?? -1));
  });
}
