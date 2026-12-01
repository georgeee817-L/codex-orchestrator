import fs from 'node:fs';
import path from 'node:path';
import { taskRecordPath, validateTaskId } from './workspace-manager.mjs';

const MIN_SAMPLES = 3;
const SUCCESS = new Set(['verified_ready_to_apply', 'applied']);
const TIGHT_HEADROOM_PCT = 10;

function round1(val) {
  return Math.round(val * 10) / 10;
}

function attemptObservedTokens(attempt) {
  const usage = attempt?.usage;
  if (!attempt?.finished_at || !Number.isSafeInteger(usage?.input_tokens) || usage.input_tokens < 0 ||
      !Number.isSafeInteger(usage?.output_tokens) || usage.output_tokens < 0) {
    return null;
  }
  return usage.input_tokens + usage.output_tokens;
}

function totalObservedTokens(record) {
  const attempts = record?.run_attempts;
  // Legacy tasks can have a latest usage value even when earlier attempts are missing.
  if (!Array.isArray(attempts) || !attempts.some((attempt) => attempt.id === '1.1')) return null;
  let total = 0;
  for (const attempt of attempts) {
    const t = attemptObservedTokens(attempt);
    if (t === null) return null;
    total += t;
  }
  return total;
}

function loadProjectRecords(stateDir, projectId) {
  const tasksDir = path.join(stateDir, 'tasks');
  const entries = fs.existsSync(tasksDir) ? fs.readdirSync(tasksDir, { withFileTypes: true }) : [];
  const records = [];
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith('.json') || ent.name.endsWith('.progress.json')) continue;
    const file = path.join(tasksDir, ent.name);
    let record;
    try {
      record = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      continue;
    }
    if (record?.project_id === projectId) {
      records.push({ file, record });
    }
  }
  return records;
}

function collectCalibrationRates(records, { model, reasoningEffort, windowKey }) {
  const samples = [];
  for (const { record } of records) {
    const attempts = Array.isArray(record?.run_attempts) ? record.run_attempts : [];
    for (const a of attempts) {
      if (a.auth_method !== 'chatgpt') continue;
      if (a.model !== model || a.reasoning_effort !== reasoningEffort) continue;
      const tokens = attemptObservedTokens(a);
      if (tokens === null || tokens <= 0) continue;
      const win = a.account_window_delta?.[windowKey];
      if (!win || win.calibratable !== true || !Number.isFinite(win.delta_pct) || win.delta_pct < 0) continue;
      samples.push({ tokens, delta_pct: win.delta_pct });
    }
  }
  return samples;
}

function evaluateWindowFeasibility(winSnap, remainingTokens, calSamples) {
  if (!winSnap || winSnap.reset_in_future === false || !Number.isFinite(winSnap.remaining_percent)) {
    return { status: 'unknown', estimated_pct: null, sample_count: calSamples.length, reason: 'window_unavailable' };
  }
  if (!remainingTokens) {
    return { status: 'unknown', estimated_pct: null, sample_count: calSamples.length, reason: 'remaining_tokens_unknown' };
  }
  if (remainingTokens.max === 0) {
    return {
      status: 'sufficient',
      estimated_pct: { min: 0, max: 0 },
      remaining_percent: winSnap.remaining_percent,
      resets_at: winSnap.resets_at,
      sample_count: calSamples.length,
      reason: null,
    };
  }
  if (calSamples.length < MIN_SAMPLES) {
    return {
      status: 'unknown',
      estimated_pct: null,
      remaining_percent: winSnap.remaining_percent,
      resets_at: winSnap.resets_at,
      sample_count: calSamples.length,
      reason: 'insufficient_calibration_samples',
    };
  }
  const hasPositiveDelta = calSamples.some((s) => s.delta_pct > 0);
  if (!hasPositiveDelta) {
    return {
      status: 'unknown',
      estimated_pct: null,
      remaining_percent: winSnap.remaining_percent,
      resets_at: winSnap.resets_at,
      sample_count: calSamples.length,
      reason: 'unresolved_zero_pct_delta',
    };
  }

  let minRate = Infinity;
  let maxRate = 0;
  for (const s of calSamples) {
    const lo = Math.max(0, s.delta_pct - 0.5) / s.tokens;
    const hi = (s.delta_pct + 0.5) / s.tokens;
    if (lo < minRate) minRate = lo;
    if (hi > maxRate) maxRate = hi;
  }

  const estMin = round1(Math.max(0, remainingTokens.min * minRate));
  const estMax = round1(Math.max(estMin, remainingTokens.max * maxRate));
  let status = 'sufficient';
  if (winSnap.remaining_percent < estMin) {
    status = 'insufficient';
  } else if (winSnap.remaining_percent < estMax + TIGHT_HEADROOM_PCT) {
    status = 'tight';
  }

  return {
    status,
    estimated_pct: { min: estMin, max: estMax },
    remaining_percent: winSnap.remaining_percent,
    resets_at: winSnap.resets_at,
    sample_count: calSamples.length,
    reason: null,
  };
}

function combineWindowStatuses(primaryEval, secondaryEval, ordinaryAllowed) {
  if (ordinaryAllowed === false) {
    return { status: 'insufficient', limiting_window: 'account_ordinary_usage_disallowed' };
  }
  const rank = { insufficient: 3, tight: 2, unknown: 1, sufficient: 0 };
  const pRank = rank[primaryEval?.status ?? 'unknown'];
  const sRank = rank[secondaryEval?.status ?? 'unknown'];
  if (pRank >= sRank) {
    return {
      status: primaryEval?.status ?? 'unknown',
      limiting_window: primaryEval?.status && primaryEval.status !== 'unknown' ? 'primary' : null,
    };
  }
  return {
    status: secondaryEval?.status ?? 'unknown',
    limiting_window: secondaryEval?.status && secondaryEval.status !== 'unknown' ? 'secondary' : null,
  };
}

export function estimateOrderUsage({
  stateDir,
  projectId,
  taskId,
  mode,
  profile,
  model,
  reasoningEffort,
  authMethod,
  accountWindow = null,
}) {
  const match = { profile, model, reasoning_effort: reasoningEffort, auth_method: authMethod };
  const samples = [];
  let current = null;
  const currentPath = taskId ? taskRecordPath(stateDir, taskId) : null;
  const projectRecords = loadProjectRecords(stateDir, projectId);
  const matchFields = Object.entries(match);
  const matches = (record) =>
    Array.isArray(record.run_attempts) &&
    record.run_attempts.every((attempt) => matchFields.every(([field, value]) => attempt[field] === value));

  for (const { file, record } of projectRecords) {
    if (record.mode !== mode) continue;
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
  const uncertaintyFactors = ['external_account_activity_not_observable'];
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
    limiting_window: null,
    estimated_quota_pct: null,
    uncertainty_factors: uncertaintyFactors,
  };

  if (samples.length < MIN_SAMPLES) {
    estimate.reason = model ? 'insufficient_samples' : 'model_not_specified';
    uncertaintyFactors.push(estimate.reason);
  } else {
    samples.sort((a, b) => a - b);
    const min = samples[0];
    const max = samples.at(-1);
    estimate.estimated_total_tokens = { min, max };
    if (!estimate.estimated_remaining_tokens) {
      if (observed === null) {
        estimate.reason = 'incomplete_current_usage';
        uncertaintyFactors.push('incomplete_current_usage');
      } else if (current && !matches(current)) {
        estimate.reason = 'execution_profile_changed';
        uncertaintyFactors.push('execution_profile_changed');
      } else if (current && observed >= max) {
        estimate.reason = 'exceeded_comparable_usage';
        uncertaintyFactors.push('exceeded_comparable_usage');
      } else {
        estimate.estimated_remaining_tokens = { min: Math.max(0, min - observed), max: max - observed };
      }
    }
  }

  if (authMethod !== 'chatgpt') {
    uncertaintyFactors.push('non_chatgpt_auth');
    return estimate;
  }

  if (!accountWindow?.ok) {
    uncertaintyFactors.push('missing_account_window');
    return estimate;
  }

  const primaryCal = collectCalibrationRates(projectRecords, { model, reasoningEffort, windowKey: 'primary' });
  const secondaryCal = collectCalibrationRates(projectRecords, { model, reasoningEffort, windowKey: 'secondary' });
  const primaryEval = evaluateWindowFeasibility(accountWindow.primary, estimate.estimated_remaining_tokens, primaryCal);
  const secondaryEval = evaluateWindowFeasibility(accountWindow.secondary, estimate.estimated_remaining_tokens, secondaryCal);
  const combined = combineWindowStatuses(primaryEval, secondaryEval, accountWindow.ordinary_usage_allowed);

  estimate.account_quota_status = combined.status;
  estimate.limiting_window = combined.limiting_window;
  estimate.estimated_quota_pct = {
    primary: primaryEval,
    secondary: secondaryEval,
  };
  if (primaryEval.reason) uncertaintyFactors.push(`primary:${primaryEval.reason}`);
  if (secondaryEval.reason) uncertaintyFactors.push(`secondary:${secondaryEval.reason}`);

  return estimate;
}

/**
 * Aggregate token and account-window quota estimates across multiple project milestones.
 */
export function estimateProjectMilestones({
  stateDir,
  projectId,
  milestones,
  resolveMilestoneSpec,
  accountWindow = null,
}) {
  if (!Array.isArray(milestones) || milestones.length === 0) {
    throw new Error('milestones must be a non-empty array');
  }
  const seenTaskIds = new Set();
  const breakdown = [];
  const uncalibratedMilestones = [];
  const uncertaintySet = new Set(['external_account_activity_not_observable']);

  let totalMin = 0;
  let totalMax = 0;
  let allTokensCalibrated = true;

  for (let i = 0; i < milestones.length; i++) {
    const m = milestones[i];
    if (!m || typeof m !== 'object' || Array.isArray(m)) {
      throw new Error(`Invalid milestone at index ${i}: must be an object`);
    }
    const name = typeof m.name === 'string' && m.name.trim() ? m.name.trim() : `milestone_${i + 1}`;
    if (m.mode !== 'review' && m.mode !== 'implement') {
      throw new Error(`Milestone '${name}' mode must be 'review' or 'implement'`);
    }
    if (m.task_id !== undefined && m.task_id !== null) {
      validateTaskId(m.task_id);
      if (seenTaskIds.has(m.task_id)) {
        throw new Error(`Duplicate milestone task_id '${m.task_id}'`);
      }
      seenTaskIds.add(m.task_id);
    }
    const count = m.count !== undefined && m.count !== null ? m.count : 1;
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > 100) {
      throw new Error(`Milestone '${name}' count must be an integer between 1 and 100`);
    }
    if (m.task_id && count !== 1) {
      throw new Error(`Milestone '${name}' cannot set count > 1 when bound to a specific task_id`);
    }

    const spec = resolveMilestoneSpec(m);
    const single = estimateOrderUsage({
      stateDir,
      projectId,
      taskId: m.task_id ?? null,
      mode: m.mode,
      profile: spec.profile,
      model: spec.model,
      reasoningEffort: spec.reasoningEffort,
      authMethod: spec.authMethod,
      accountWindow,
    });

    const scaledRemaining = single.estimated_remaining_tokens
      ? { min: single.estimated_remaining_tokens.min * count, max: single.estimated_remaining_tokens.max * count }
      : null;

    if (!scaledRemaining) {
      allTokensCalibrated = false;
      uncalibratedMilestones.push(name);
    } else {
      totalMin += scaledRemaining.min;
      totalMax += scaledRemaining.max;
    }

    const scaleWinPct = (w) =>
      w?.estimated_pct
        ? { min: round1(w.estimated_pct.min * count), max: round1(w.estimated_pct.max * count) }
        : null;

    for (const f of single.uncertainty_factors || []) uncertaintySet.add(f);

    breakdown.push({
      name,
      mode: m.mode,
      task_id: m.task_id ?? null,
      count,
      profile: spec.profile,
      model: spec.model,
      reasoning_effort: spec.reasoningEffort,
      auth_method: spec.authMethod,
      sample_count: single.sample_count,
      calibrated: Boolean(scaledRemaining),
      calibration_label: scaledRemaining ? 'calibrated' : '待校准',
      reason: single.reason,
      estimated_remaining_tokens: scaledRemaining,
      estimated_quota_pct: single.estimated_quota_pct
        ? {
            primary: scaleWinPct(single.estimated_quota_pct.primary),
            secondary: scaleWinPct(single.estimated_quota_pct.secondary),
          }
        : null,
      account_quota_status: single.account_quota_status,
    });
  }

  let accountQuotaStatus = 'unknown';
  let limitingWindow = null;
  let totalQuotaPct = null;
  let completableMilestones = null;
  let firstBottleneckStage = null;

  if (accountWindow?.ok) {
    if (accountWindow.ordinary_usage_allowed === false) {
      accountQuotaStatus = 'insufficient';
      limitingWindow = 'account_ordinary_usage_disallowed';
      completableMilestones = [];
      firstBottleneckStage = breakdown[0]?.name || null;
    } else {
      const checkWindow = (winKey) => {
        const winSnap = accountWindow[winKey];
        if (!winSnap || winSnap.reset_in_future === false) {
          return { status: 'unknown', total: null, completable: null, bottleneck: null };
        }
        let sumMin = 0;
        let sumMax = 0;
        let allHavePct = true;
        const completable = [];
        let bottleneck = null;

        for (const item of breakdown) {
          if (item.auth_method !== 'chatgpt') {
            completable.push(item.name);
            continue;
          }
          const pct = item.estimated_quota_pct?.[winKey];
          if (!pct) {
            allHavePct = false;
            continue;
          }
          sumMin = round1(sumMin + pct.min);
          sumMax = round1(sumMax + pct.max);
          if (bottleneck === null && sumMax <= winSnap.remaining_percent) {
            completable.push(item.name);
          } else if (bottleneck === null) {
            bottleneck = item.name;
          }
        }

        if (!allHavePct) {
          return { status: 'unknown', total: null, completable: null, bottleneck: null };
        }
        let status = 'sufficient';
        if (winSnap.remaining_percent < sumMin) status = 'insufficient';
        else if (winSnap.remaining_percent < sumMax + TIGHT_HEADROOM_PCT) status = 'tight';

        return {
          status,
          total: { min: sumMin, max: sumMax, remaining_percent: winSnap.remaining_percent, resets_at: winSnap.resets_at },
          completable,
          bottleneck,
        };
      };

      const pRes = checkWindow('primary');
      const sRes = checkWindow('secondary');
      totalQuotaPct = { primary: pRes.total, secondary: sRes.total };

      const combined = combineWindowStatuses(
        { status: pRes.status },
        { status: sRes.status },
        accountWindow.ordinary_usage_allowed
      );
      accountQuotaStatus = combined.status;
      limitingWindow = combined.limiting_window;

      if (pRes.completable !== null && sRes.completable !== null) {
        if (pRes.completable.length <= sRes.completable.length) {
          completableMilestones = pRes.completable;
          firstBottleneckStage = pRes.bottleneck;
        } else {
          completableMilestones = sRes.completable;
          firstBottleneckStage = sRes.bottleneck;
        }
      } else if (pRes.completable !== null) {
        completableMilestones = pRes.completable;
        firstBottleneckStage = pRes.bottleneck;
      } else if (sRes.completable !== null) {
        completableMilestones = sRes.completable;
        firstBottleneckStage = sRes.bottleneck;
      }
    }
  } else {
    uncertaintySet.add('missing_account_window');
  }

  return {
    project_id: projectId,
    method: 'multi_milestone_range_aggregation',
    milestone_count: breakdown.length,
    all_calibrated: allTokensCalibrated,
    uncalibrated_milestones: uncalibratedMilestones,
    total_remaining_tokens: allTokensCalibrated ? { min: totalMin, max: totalMax } : null,
    total_estimated_quota_pct: totalQuotaPct,
    account_quota_status: accountQuotaStatus,
    limiting_window: limitingWindow,
    completable_milestones: completableMilestones,
    first_bottleneck_stage: firstBottleneckStage,
    uncertainty_factors: Array.from(uncertaintySet),
    milestones: breakdown,
  };
}

/**
 * Chronological leak-free holdout backtest over completed comparable orders.
 * Each held-out order is predicted strictly from orders finished BEFORE the held-out order started.
 */
export function backtestOrderEstimates({
  stateDir,
  projectId,
  mode,
  profile,
  model,
  reasoningEffort,
  authMethod,
}) {
  const match = { profile, model, reasoning_effort: reasoningEffort, auth_method: authMethod };
  const matchFields = Object.entries(match);
  const projectRecords = loadProjectRecords(stateDir, projectId);

  const eligible = [];
  for (const { record } of projectRecords) {
    if (record.mode !== mode || !SUCCESS.has(record.status)) continue;
    const attempts = record.run_attempts;
    if (!Array.isArray(attempts) || !attempts.every((a) => matchFields.every(([k, v]) => a[k] === v))) continue;
    const tokens = totalObservedTokens(record);
    const startMs = Date.parse(record.started_at || attempts[0]?.started_at);
    const finishMs = Date.parse(record.finished_at || attempts[attempts.length - 1]?.finished_at);
    if (tokens === null || !Number.isFinite(startMs) || !Number.isFinite(finishMs)) continue;
    eligible.push({ task_id: record.task_id, tokens, startMs, finishMs });
  }

  eligible.sort((a, b) => a.startMs - b.startMs || a.task_id.localeCompare(b.task_id));

  const evaluations = [];
  let hits = 0;
  let totalWidth = 0;

  for (let i = 0; i < eligible.length; i++) {
    const target = eligible[i];
    const prior = eligible
      .slice(0, i)
      .filter((p) => p.finishMs <= target.startMs)
      .map((p) => p.tokens);
    if (prior.length < MIN_SAMPLES) continue;
    prior.sort((a, b) => a - b);
    const min = prior[0];
    const max = prior[prior.length - 1];
    const hit = target.tokens >= min && target.tokens <= max;
    if (hit) hits += 1;
    const width = max - min;
    totalWidth += width;
    evaluations.push({
      task_id: target.task_id,
      train_sample_count: prior.length,
      predicted_range: { min, max },
      actual_tokens: target.tokens,
      hit,
      width_tokens: width,
    });
  }

  return {
    project_id: projectId,
    mode,
    ...match,
    eligible_orders: eligible.length,
    evaluated_count: evaluations.length,
    hit_rate: evaluations.length ? round1((hits / evaluations.length) * 100) / 100 : null,
    avg_width_tokens: evaluations.length ? Math.round(totalWidth / evaluations.length) : null,
    evaluations,
  };
}
