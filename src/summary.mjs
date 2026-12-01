import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson, validateTaskId } from './workspace-manager.mjs';

const ATTEMPT_ID_RE = /^([1-9]\d*\.[1-9]\d*|v[1-9]\d*)$/;
const MAX_COMPACT_FILES = 30;
const MAX_REVIEW_EXCERPT_CHARS = 1200;
const MAX_ERROR_CHARS = 400;
const MAX_FILE_LOCATIONS = 5;

const SECRET_PATTERNS = [
  /\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*/gi,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
];

const ERROR_LINE_RE =
  /(?:AssertionError|TypeError|ReferenceError|SyntaxError|RangeError|Error:|ERR_|FAIL|✖|✗|not ok|expected|received|violation|denied|timed out)/i;
const FILE_LOC_RE = /(?:[A-Za-z]:\\|\/)?[A-Za-z0-9_./\\-]+\.(?:mjs|cjs|js|ts|tsx|jsx|json|py|go|rs|java|cs|md):\d+(?::\d+)?/g;

export function validateAttemptId(attemptId) {
  if (typeof attemptId !== 'string' || !ATTEMPT_ID_RE.test(attemptId.trim())) {
    throw new Error(`Invalid attempt_id '${attemptId}': expected '<n>.<m>' or 'v<n>'`);
  }
  return attemptId.trim();
}

export function attemptDetailPath(stateDir, taskId, attemptId) {
  validateTaskId(taskId);
  const safeAttempt = validateAttemptId(attemptId);
  return path.join(stateDir, 'tasks', `${taskId}.attempts`, `${safeAttempt}.json`);
}

export function redactText(text, secretValues = []) {
  if (typeof text !== 'string' || !text) return text;
  let out = text;
  for (const secret of secretValues) {
    if (typeof secret === 'string' && secret.length >= 6) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, '[REDACTED]');
  }
  return out;
}

export function sanitizeValue(value, secretValues = []) {
  if (typeof value === 'string') return redactText(value, secretValues);
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, secretValues));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = sanitizeValue(v, secretValues);
    }
    return out;
  }
  return value;
}

export function writeAttemptDetail(stateDir, taskId, attemptId, detail, secretValues = []) {
  const filePath = attemptDetailPath(stateDir, taskId, attemptId);
  const sanitized = sanitizeValue(
    {
      schema_version: 1,
      task_id: taskId,
      attempt_id: attemptId,
      saved_at: new Date().toISOString(),
      ...detail,
    },
    secretValues
  );
  atomicWriteJson(filePath, sanitized);
  return { attempt_id: attemptId, path: filePath };
}

export function readAttemptDetail(stateDir, taskId, attemptId) {
  const filePath = attemptDetailPath(stateDir, taskId, attemptId);
  if (!fs.existsSync(filePath)) {
    return {
      ok: false,
      missing_detail: true,
      task_id: taskId,
      attempt_id: attemptId,
      message: `No persisted attempt detail found for task '${taskId}' attempt '${attemptId}'`,
    };
  }
  const raw = fs.readFileSync(filePath, 'utf8');
  const detail = JSON.parse(raw);
  return {
    ok: true,
    missing_detail: false,
    task_id: taskId,
    attempt_id: attemptId,
    detail,
  };
}

export function extractFirstActionableError(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (!lines.length) return null;
  const matched = lines.find((l) => ERROR_LINE_RE.test(l)) || lines[0];
  return matched.length > MAX_ERROR_CHARS ? `${matched.slice(0, MAX_ERROR_CHARS)}...` : matched;
}

export function extractFileLocations(text, max = MAX_FILE_LOCATIONS) {
  if (typeof text !== 'string' || !text) return [];
  const seen = new Set();
  const out = [];
  for (const m of text.matchAll(FILE_LOC_RE)) {
    const loc = m[0];
    if (!seen.has(loc)) {
      seen.add(loc);
      out.push(loc);
      if (out.length >= max) break;
    }
  }
  return out;
}

function summarizeChangedFiles(audit) {
  const changes = Array.isArray(audit?.changes) ? audit.changes : [];
  const list = changes.slice(0, MAX_COMPACT_FILES).map((c) => ({ kind: c.kind, path: c.path }));
  return {
    changed_files: list,
    changed_files_total: changes.length,
    changed_files_omitted: Math.max(0, changes.length - list.length),
  };
}

function summarizeVerify(verify) {
  if (!verify || typeof verify !== 'object') return null;
  const results = Array.isArray(verify.results) ? verify.results : [];
  const passedCount = results.filter((r) => r.passed).length;
  const failedCount = results.length - passedCount;
  return {
    passed: Boolean(verify.passed),
    total: results.length,
    passed_count: passedCount,
    failed_count: failedCount,
    candidate_error: verify.candidate_error || null,
  };
}

function latestAttemptIdFromRecord(rec) {
  const attempts = Array.isArray(rec?.run_attempts) ? rec.run_attempts : [];
  const lastAttempt = attempts.length ? attempts[attempts.length - 1] : null;
  const verifyRuns = Array.isArray(rec?.verify_runs) ? rec.verify_runs : [];
  const lastVerify = verifyRuns.length ? verifyRuns[verifyRuns.length - 1] : null;
  if (lastVerify && (lastVerify.detail_ref || lastVerify.id)) {
    const aTime = Date.parse(lastAttempt?.finished_at || lastAttempt?.started_at || '') || 0;
    const vTime = Date.parse(lastVerify.finished_at || '') || 0;
    if (!lastAttempt || vTime >= aTime) {
      return lastVerify.detail_ref || lastVerify.id;
    }
  }
  return lastAttempt?.detail_ref || lastAttempt?.id || null;
}

/**
 * Deterministically project a full orchestrator result into a bounded compact summary
 * without invoking any model. Preserves control flags, actionable failure context,
 * and on-demand detail references (`codex_status` with `attempt_id`).
 */
export function buildCompactResult(rawResult, { attemptId = null } = {}) {
  if (!rawResult || typeof rawResult !== 'object') return rawResult;

  const rec = rawResult.record || null;
  const resolvedAttemptId = attemptId || latestAttemptIdFromRecord(rec);
  const hasDetailRef = Boolean(
    rec &&
      resolvedAttemptId &&
      ((Array.isArray(rec.run_attempts) && rec.run_attempts.some((a) => a.detail_ref === resolvedAttemptId)) ||
        (Array.isArray(rec.verify_runs) && rec.verify_runs.some((v) => v.detail_ref === resolvedAttemptId)))
  );

  const detailRef =
    rec && resolvedAttemptId
      ? {
          task_id: rec.task_id,
          attempt_id: resolvedAttemptId,
          persisted: hasDetailRef,
          tool: 'codex_status',
        }
      : null;

  // Control flags always take precedence over historical record status
  const controlFlags = {};
  for (const flag of [
    'idempotent',
    'busy',
    'reconcile_required',
    'cooldown_blocked',
    'elevated_approval_required',
    'deep_budget_exceeded',
    'launch_budget_exceeded',
    'profile_not_allowed',
  ]) {
    if (rawResult[flag] !== undefined) controlFlags[flag] = rawResult[flag];
  }

  const isControlBlocked = Boolean(
    rawResult.busy ||
      rawResult.cooldown_blocked ||
      rawResult.elevated_approval_required ||
      rawResult.launch_budget_exceeded ||
      rawResult.profile_not_allowed
  );

  if (isControlBlocked && !rec) {
    return {
      compact: true,
      ...controlFlags,
      outcome: 'interrupted_or_blocked',
      unverified: true,
      last_completed_stage: 'preflight',
      termination_reason: rawResult.stop_reason || rawResult.approval_hint || rawResult.fallback_hint || 'blocked_before_launch',
      pending_checks: ['codex_run', 'audit', 'verify'],
      requested: rawResult.requested || null,
      launch_budget: rawResult.launch_budget || null,
      allowed_profiles: rawResult.allowed_profiles || null,
      completed_work: rawResult.completed_work || null,
      next_action: rawResult.next_action || rawResult.approval_hint || rawResult.fallback_hint || null,
    };
  }

  if (!rec) {
    return { compact: true, ...rawResult };
  }

  const status = rec.status || 'unknown';
  const base = {
    compact: true,
    ...controlFlags,
    task_id: rec.task_id,
    project_id: rec.project_id,
    mode: rec.mode,
    status,
    attempt_id: resolvedAttemptId,
    attempt_count: Number(rec.attempt_count || 0),
    launch_count: Number(rec.launch_count || (Array.isArray(rec.run_attempts) ? rec.run_attempts.length : 0)),
    max_launches: rec.max_launches ?? null,
    profile: rec.profile || null,
    model: rec.model || null,
    reasoning_effort: rec.reasoning_effort || null,
    auth_method: rec.auth_method || null,
    usage: rec.usage || null,
    duration_ms: rec.duration_ms ?? null,
    detail_ref: detailRef,
  };

  if (isControlBlocked) {
    return {
      ...base,
      outcome: 'interrupted_or_blocked',
      unverified: !rec.candidate_ref && status !== 'verified_ready_to_apply' && status !== 'applied',
      last_completed_stage: rec.verify ? 'verify' : rec.audit ? 'audit' : rec.finished_at ? 'codex_run' : 'preflight',
      termination_reason: redactText(rawResult.stop_reason || rec.error_summary || status),
      pending_checks: rec.mode === 'implement' && !rec.verify?.passed ? ['audit', 'verify'] : [],
      launch_budget: rawResult.launch_budget || null,
      completed_work: rawResult.completed_work || null,
      next_action: rawResult.next_action || rawResult.approval_hint || rawResult.fallback_hint || null,
    };
  }

  // 1. Passed
  if (status === 'verified_ready_to_apply' || status === 'applied') {
    if (rec.mode === 'review') {
      const fullText = redactText(typeof rec.final_text === 'string' ? rec.final_text : '');
      const totalBytes = Buffer.byteLength(fullText, 'utf8');
      const truncated = fullText.length > MAX_REVIEW_EXCERPT_CHARS;
      return {
        ...base,
        outcome: 'passed',
        verified: true,
        review_excerpt: truncated ? `${fullText.slice(0, MAX_REVIEW_EXCERPT_CHARS)}...` : fullText,
        review_truncated: truncated,
        review_total_bytes: totalBytes,
        file_locations: extractFileLocations(fullText),
      };
    }

    return {
      ...base,
      outcome: 'passed',
      candidate_ref: rec.candidate_ref || null,
      ...summarizeChangedFiles(rec.audit),
      verify_summary: summarizeVerify(rec.verify),
    };
  }

  // 2. Failed
  if (status === 'verify_failed' || status === 'failed' || status === 'timed_out') {
    let failureStage = 'codex';
    let failedCommand = null;
    let errorSourceText = rec.error_summary || '';

    if (status === 'timed_out') {
      failureStage = 'timeout';
    } else if (status === 'verify_failed') {
      if (rec.audit && !rec.audit.passed) {
        failureStage = 'audit';
        const violations = Array.isArray(rec.audit.violations) ? rec.audit.violations : [];
        errorSourceText = violations.map((v) => `${v.reason}: ${v.path || ''}`).join('\n') || 'Allowlist audit failed';
      } else {
        failureStage = 'verify';
        const results = Array.isArray(rec.verify?.results) ? rec.verify.results : [];
        const firstFail = results.find((r) => !r.passed) || null;
        if (firstFail) {
          failedCommand = {
            name: firstFail.name || null,
            exit_code: firstFail.exit_code ?? null,
            timed_out: Boolean(firstFail.timed_out),
          };
          errorSourceText = [
            firstFail.stderr_head || '',
            firstFail.stdout_head || '',
            firstFail.stderr_tail || '',
            firstFail.stdout_tail || '',
          ]
            .filter(Boolean)
            .join('\n');
        } else if (rec.verify?.candidate_error) {
          errorSourceText = rec.verify.candidate_error;
        }
      }
    }

    return {
      ...base,
      outcome: 'failed',
      unverified: true,
      candidate_ref: null,
      failure_stage: failureStage,
      failed_command: failedCommand,
      first_actionable_error: extractFirstActionableError(errorSourceText),
      file_locations: extractFileLocations(errorSourceText),
      ...summarizeChangedFiles(rec.audit),
      verify_summary: summarizeVerify(rec.verify),
    };
  }

  // 3. Interrupted / Unverified
  const pendingChecks = [];
  if (!rec.finished_at) pendingChecks.push('codex_run');
  if (rec.mode === 'implement') {
    if (!rec.audit) pendingChecks.push('audit');
    if (!rec.verify) pendingChecks.push('verify');
  }

  return {
    ...base,
    outcome: 'interrupted_or_unverified',
    unverified: true,
    candidate_ref: null,
    last_completed_stage: rec.verify ? 'verify' : rec.audit ? 'audit' : rec.finished_at ? 'codex_run' : 'starting',
    termination_reason: rec.error_summary || status,
    pending_checks: pendingChecks,
    live_progress: rawResult.live_progress || null,
  };
}
