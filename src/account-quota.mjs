import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { killProcessTree } from './codex-runner.mjs';

function stripSecretEnvKeys(baseEnv, secretKeyNames = []) {
  const deny = new Set(['openai_api_key', ...secretKeyNames.filter(Boolean).map((k) => String(k).toLowerCase())]);
  const out = {};
  for (const [k, v] of Object.entries(baseEnv || {})) {
    if (deny.has(k.toLowerCase())) continue;
    out[k] = v;
  }
  return out;
}

function normalizeWindowEntry(raw, sampledAtMs) {
  if (!raw || typeof raw !== 'object') return null;
  const used = Number(raw.usedPercent ?? raw.used_percent);
  const durationMins = Number(raw.windowDurationMins ?? raw.window_duration_mins);
  const resetsAtSec = Number(raw.resetsAt ?? raw.resets_at_epoch_sec);
  if (!Number.isFinite(used) || used < 0 || used > 100) return null;
  if (!Number.isFinite(durationMins) || durationMins <= 0) return null;
  if (!Number.isFinite(resetsAtSec) || resetsAtSec <= 0) return null;
  const resetsAtMs = resetsAtSec * 1000;
  return {
    used_percent: used,
    remaining_percent: Math.max(0, 100 - used),
    window_duration_mins: durationMins,
    resets_at: new Date(resetsAtMs).toISOString(),
    resets_at_epoch_sec: resetsAtSec,
    reset_in_future: resetsAtMs > sampledAtMs,
  };
}

/**
 * Normalize raw `account/rateLimits/read` result into an anonymous, PII-free snapshot.
 */
export function normalizeAccountWindow(rawResult, sampledAtIso = new Date().toISOString()) {
  if (!rawResult || typeof rawResult !== 'object') return null;
  const sampledAtMs = Date.parse(sampledAtIso);
  if (!Number.isFinite(sampledAtMs)) return null;

  const rl = rawResult.rateLimits || rawResult;
  const primary = normalizeWindowEntry(rl.primary, sampledAtMs);
  const secondary = normalizeWindowEntry(rl.secondary, sampledAtMs);
  if (!primary && !secondary) return null;

  return {
    ok: true,
    source: rawResult.source || 'codex_app_server',
    sampled_at: sampledAtIso,
    plan_type: typeof rl.planType === 'string' ? rl.planType : (typeof rawResult.plan_type === 'string' ? rawResult.plan_type : null),
    ordinary_usage_allowed:
      typeof rawResult.ordinaryUsageAllowed === 'boolean'
        ? rawResult.ordinaryUsageAllowed
        : (typeof rawResult.ordinary_usage_allowed === 'boolean' ? rawResult.ordinary_usage_allowed : null),
    primary,
    secondary,
  };
}

/**
 * Query live ChatGPT/Codex account rate-limit windows via `codex app-server --listen stdio://`.
 * Never leaks PII (`accountId`, `codexHome`, `installationId`) or raw stderr on failure.
 */
export function readAccountRateLimits({ runtime, timeoutMs = 5000, apiKeyEnvVar = 'OPENAI_API_KEY' }) {
  if (!runtime?.codex_exe) {
    return Promise.resolve({ ok: false, source: 'unavailable', error: 'missing_codex_exe' });
  }
  const safeTimeout = Math.max(500, Math.min(15000, Number(timeoutMs) || 5000));
  const env = {
    ...stripSecretEnvKeys(process.env, [apiKeyEnvVar]),
    ...stripSecretEnvKeys(runtime.codex_env_extra || {}, [apiKeyEnvVar]),
  };

  return new Promise((resolve) => {
    let settled = false;
    let child = null;
    let rl = null;
    let timer = null;
    let killGrace = null;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (killGrace) clearTimeout(killGrace);
      try { rl?.close(); } catch {}
      try { child?.stdin?.end(); } catch {}
      if (child && child.exitCode === null && !child.killed) {
        try {
          if (process.platform === 'win32' && child.pid) {
            killProcessTree(child.pid);
          } else {
            child.kill('SIGTERM');
          }
        } catch {}
        killGrace = setTimeout(() => {
          try { child?.kill('SIGKILL'); } catch {}
          try { child?.unref(); } catch {}
        }, 500);
        killGrace.unref();
      }
    };

    const finish = (payload) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(payload);
    };

    try {
      const args = [...(runtime.codex_prefix_args || []), 'app-server', '--listen', 'stdio://'];
      child = spawn(runtime.codex_exe, args, {
        env,
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'ignore'],
      });
    } catch {
      return finish({ ok: false, source: 'unavailable', error: 'spawn_error' });
    }

    timer = setTimeout(() => {
      finish({ ok: false, source: 'unavailable', error: 'timeout' });
    }, safeTimeout);
    timer.unref();

    rl = readline.createInterface({ input: child.stdout });
    let initializedSent = false;

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (msg.id === 1 && !initializedSent) {
        if (msg.error) {
          return finish({ ok: false, source: 'unavailable', error: 'rpc_error' });
        }
        initializedSent = true;
        try {
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} })}\n`);
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'account/rateLimits/read', params: {} })}\n`);
        } catch {
          return finish({ ok: false, source: 'unavailable', error: 'write_error' });
        }
        return;
      }
      if (msg.id === 2) {
        if (msg.error) {
          return finish({ ok: false, source: 'unavailable', error: 'rpc_error' });
        }
        const snap = normalizeAccountWindow(msg.result);
        if (!snap) {
          return finish({ ok: false, source: 'unavailable', error: 'invalid_response' });
        }
        return finish(snap);
      }
    });

    child.on('error', () => finish({ ok: false, source: 'unavailable', error: 'spawn_error' }));
    child.on('close', () => finish({ ok: false, source: 'unavailable', error: 'process_exited' }));

    try {
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { clientInfo: { name: 'codex-orchestrator', version: '1.3.0' } },
        })}\n`
      );
    } catch {
      finish({ ok: false, source: 'unavailable', error: 'write_error' });
    }
  });
}

function computeSingleWindowDelta(beforeWin, afterWin, { authMethod, concurrentDetected }) {
  if (!beforeWin || !afterWin) return null;
  const validBounds =
    Number.isFinite(beforeWin.resets_at_epoch_sec) &&
    Number.isFinite(afterWin.resets_at_epoch_sec) &&
    beforeWin.window_duration_mins > 0 &&
    afterWin.window_duration_mins > 0 &&
    beforeWin.window_duration_mins === afterWin.window_duration_mins &&
    beforeWin.reset_in_future !== false &&
    afterWin.reset_in_future !== false;

  if (!validBounds) {
    return {
      before_used_percent: beforeWin.used_percent,
      after_used_percent: afterWin.used_percent,
      delta_pct: null,
      crossed_reset: false,
      calibratable: false,
      exclusion_reason: 'invalid_window_metadata',
      window_duration_mins: afterWin.window_duration_mins ?? null,
      resets_at: afterWin.resets_at ?? null,
    };
  }

  const crossedReset =
    beforeWin.resets_at_epoch_sec !== afterWin.resets_at_epoch_sec ||
    afterWin.used_percent < beforeWin.used_percent;

  if (crossedReset) {
    return {
      before_used_percent: beforeWin.used_percent,
      after_used_percent: afterWin.used_percent,
      delta_pct: null,
      crossed_reset: true,
      calibratable: false,
      exclusion_reason: 'crossed_reset',
      window_duration_mins: afterWin.window_duration_mins,
      resets_at: afterWin.resets_at,
    };
  }

  const deltaPct = afterWin.used_percent - beforeWin.used_percent;
  let exclusionReason = null;
  if (authMethod !== 'chatgpt') exclusionReason = 'non_chatgpt_auth';
  else if (concurrentDetected) exclusionReason = 'concurrent_task_overlap';

  return {
    before_used_percent: beforeWin.used_percent,
    after_used_percent: afterWin.used_percent,
    delta_pct: deltaPct,
    crossed_reset: false,
    calibratable: exclusionReason === null,
    exclusion_reason: exclusionReason,
    window_duration_mins: afterWin.window_duration_mins,
    resets_at: afterWin.resets_at,
  };
}

/**
 * Compute per-window account quota deltas between pre-run and post-run snapshots.
 */
export function computeWindowDelta(beforeSnap, afterSnap, { authMethod = 'chatgpt', concurrentDetected = false } = {}) {
  if (!beforeSnap?.ok || !afterSnap?.ok) return null;
  return {
    source: afterSnap.source || beforeSnap.source || 'codex_app_server',
    before_sampled_at: beforeSnap.sampled_at,
    after_sampled_at: afterSnap.sampled_at,
    auth_method: authMethod,
    concurrent_detected: Boolean(concurrentDetected),
    primary: computeSingleWindowDelta(beforeSnap.primary, afterSnap.primary, { authMethod, concurrentDetected }),
    secondary: computeSingleWindowDelta(beforeSnap.secondary, afterSnap.secondary, { authMethod, concurrentDetected }),
  };
}

/**
 * Scan persisted task records across all projects to detect whether any other ChatGPT attempt
 * overlapped the [intervalStartIso, intervalEndIso] sampling window.
 */
export function detectOverlappingChatgptAttempt(stateDir, { currentTaskId, currentAttemptId, intervalStartIso, intervalEndIso }) {
  const startMs = Date.parse(intervalStartIso);
  const endMs = Date.parse(intervalEndIso);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return true;

  const tasksDir = path.join(stateDir, 'tasks');
  if (!fs.existsSync(tasksDir)) return false;

  for (const ent of fs.readdirSync(tasksDir, { withFileTypes: true })) {
    if (!ent.isFile() || !ent.name.endsWith('.json') || ent.name.endsWith('.progress.json')) continue;
    let rec;
    try {
      rec = JSON.parse(fs.readFileSync(path.join(tasksDir, ent.name), 'utf8'));
    } catch {
      continue;
    }
    const attempts = Array.isArray(rec?.run_attempts) ? rec.run_attempts : [];
    for (const a of attempts) {
      if (rec.task_id === currentTaskId && a.id === currentAttemptId) continue;
      if (a.auth_method && a.auth_method !== 'chatgpt') continue;
      const aStart = Date.parse(a.started_at);
      const aEnd = a.finished_at ? Date.parse(a.finished_at) : Infinity;
      if (!Number.isFinite(aStart)) continue;
      if (aStart <= endMs && aEnd >= startMs) {
        return true;
      }
    }
  }
  return false;
}
