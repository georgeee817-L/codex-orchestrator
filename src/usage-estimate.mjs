import fs from 'node:fs';
import path from 'node:path';
import { taskRecordPath } from './workspace-manager.mjs';

const MIN_SAMPLES = 3;
const SUCCESS = new Set(['verified_ready_to_apply', 'applied']);

function totalObservedTokens(record) {
  const attempts = record?.run_attempts;
  // Legacy tasks can have a latest usage value even when earlier attempts are missing.
  if (!Array.isArray(attempts) || !attempts.some(attempt => attempt.id === '1.1')) return null;
  let total = 0;
  for (const { usage, finished_at } of attempts) {
    if (!finished_at || !Number.isSafeInteger(usage?.input_tokens) || usage.input_tokens < 0 ||
        !Number.isSafeInteger(usage?.output_tokens) || usage.output_tokens < 0) return null;
    total += usage.input_tokens + usage.output_tokens;
  }
  return total;
}

export function estimateOrderUsage({ stateDir, projectId, taskId, mode, profile, model, reasoningEffort, authMethod }) {
  const match = { profile, model, reasoning_effort: reasoningEffort, auth_method: authMethod };
  const samples = [];
  let current = null;
  const currentPath = taskId ? taskRecordPath(stateDir, taskId) : null;
  const tasksDir = path.join(stateDir, 'tasks');
  const entries = fs.existsSync(tasksDir) ? fs.readdirSync(tasksDir, { withFileTypes: true }) : [];
  const matchFields = Object.entries(match);
  const matches = record => Array.isArray(record.run_attempts) &&
    record.run_attempts.every(attempt => matchFields.every(([field, value]) => attempt[field] === value));
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
    const file = path.join(tasksDir, ent.name);
    let record;
    try {
      record = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      // Interrupted or legacy records without readable data cannot provide a sample.
      continue;
    }
    if (record?.project_id !== projectId || record.mode !== mode) continue;
    if (file === currentPath) {
      current = record;
      continue;
    }
    if (!SUCCESS.has(record.status)) continue;
    if (!model || !matches(record)) continue;
    const tokens = totalObservedTokens(record);
    if (tokens !== null) samples.push(tokens);
  }

  const observed = current ? totalObservedTokens(current) : 0;
  const estimate = {
    project_id: projectId,
    task_id: taskId ?? null,
    mode,
    ...match,
    method: 'range_of_completed_comparable_orders',
    sample_count: samples.length,
    minimum_samples: MIN_SAMPLES,
    observed_tokens: observed,
    estimated_total_tokens: null,
    estimated_remaining_tokens: current && SUCCESS.has(current.status) ? { min: 0, max: 0 } : null,
    reason: null,
    account_quota_status: 'unknown',
  };
  if (samples.length < MIN_SAMPLES) {
    estimate.reason = model ? 'insufficient_samples' : 'model_not_specified';
    return estimate;
  }

  samples.sort((a, b) => a - b);
  const min = samples[0];
  const max = samples.at(-1);
  estimate.estimated_total_tokens = { min, max };
  if (estimate.estimated_remaining_tokens) return estimate;
  if (observed === null) {
    estimate.reason = 'incomplete_current_usage';
  } else if (current && !matches(current)) {
    estimate.reason = 'execution_profile_changed';
  } else if (current && observed >= max) {
    estimate.reason = 'exceeded_comparable_usage';
  } else {
    estimate.estimated_remaining_tokens = { min: Math.max(0, min - observed), max: max - observed };
  }
  return estimate;
}
