import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSnapshotMetrics, copySharedDirs, copyWorkspaceSnapshot } from '../src/verifier-applier.mjs';

export const TASK_CLASSES = ['single_file_fix', 'cross_module_contract', 'failure_rework'];
export const ARMS = ['direct_codex', 'orchestrated_dual'];
const MIN_MATCHED_ROUNDS = 3;
const COMPLETION_MARGIN = 0.15;
const DURATION_TIE_MARGIN = 0.1;

function nearestRankPercentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[idx];
}

function round3(n) {
  return Math.round(n * 1000) / 1000;
}

function normalizeOptionalNonNegInt(val, fieldName) {
  if (val === null || val === undefined) return null;
  if (!Number.isSafeInteger(val) || val < 0) {
    throw new Error(`Invalid trial field '${fieldName}': expected null or non-negative integer, got ${JSON.stringify(val)}`);
  }
  return val;
}

/**
 * Generate an alternating AB/BA trial schedule across all 3 task classes,
 * rotating the starting arm across fixtures to balance order bias.
 */
export function planComparisonSchedule({ rounds = 3, taskClasses = TASK_CLASSES } = {}) {
  if (!Number.isSafeInteger(rounds) || rounds < 1) {
    throw new Error(`rounds must be a positive integer (got ${rounds})`);
  }
  const schedule = [];
  for (let c = 0; c < taskClasses.length; c++) {
    const taskClass = taskClasses[c];
    for (let r = 1; r <= rounds; r++) {
      const directFirst = (c + r - 1) % 2 === 0;
      const orderedArms = directFirst ? ['direct_codex', 'orchestrated_dual'] : ['orchestrated_dual', 'direct_codex'];
      schedule.push({
        task_class: taskClass,
        round: r,
        order_in_round: 1,
        arm: orderedArms[0],
        reset_before_run: 'git reset --hard <base_commit> && git clean -fd && fresh session',
      });
      schedule.push({
        task_class: taskClass,
        round: r,
        order_in_round: 2,
        arm: orderedArms[1],
        reset_before_run: 'git reset --hard <base_commit> && git clean -fd && fresh session',
      });
    }
  }
  return {
    rounds,
    min_recommended_rounds: MIN_MATCHED_ROUNDS,
    task_classes: [...taskClasses],
    arms: [...ARMS],
    total_trials: schedule.length,
    schedule,
  };
}

/**
 * Validate and normalize a single raw trial record. Missing token fields remain null (never coerced to 0).
 */
export function validateTrialRecord(raw) {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Trial record must be a JSON object');
  }
  if (!TASK_CLASSES.includes(raw.task_class)) {
    throw new Error(`Invalid task_class '${raw.task_class}' (expected one of: ${TASK_CLASSES.join(', ')})`);
  }
  if (!ARMS.includes(raw.arm)) {
    throw new Error(`Invalid arm '${raw.arm}' (expected one of: ${ARMS.join(', ')})`);
  }
  if (!Number.isSafeInteger(raw.round) || raw.round < 1) {
    throw new Error(`Invalid round '${raw.round}' (expected positive integer)`);
  }
  if (raw.order_in_round !== 1 && raw.order_in_round !== 2) {
    throw new Error(`Invalid order_in_round '${raw.order_in_round}' (expected 1 or 2)`);
  }
  if (typeof raw.base_commit !== 'string' || !raw.base_commit.trim()) {
    throw new Error('base_commit must be a non-empty string');
  }
  if (typeof raw.completed !== 'boolean') {
    throw new Error('completed must be a boolean');
  }
  const timedOut = raw.timed_out === undefined ? false : raw.timed_out;
  if (typeof timedOut !== 'boolean') {
    throw new Error('timed_out must be a boolean when provided');
  }
  if (!Number.isSafeInteger(raw.manual_interventions) || raw.manual_interventions < 0) {
    throw new Error('manual_interventions must be a non-negative integer');
  }
  if (typeof raw.total_duration_ms !== 'number' || !Number.isFinite(raw.total_duration_ms) || raw.total_duration_ms < 0) {
    throw new Error('total_duration_ms must be a finite non-negative number');
  }
  if (!Number.isSafeInteger(raw.retry_count) || raw.retry_count < 0) {
    throw new Error('retry_count must be a non-negative integer');
  }

  return {
    task_class: raw.task_class,
    round: raw.round,
    order_in_round: raw.order_in_round,
    arm: raw.arm,
    base_commit: raw.base_commit.trim(),
    model: typeof raw.model === 'string' ? raw.model : null,
    reasoning_effort: typeof raw.reasoning_effort === 'string' ? raw.reasoning_effort : null,
    completed: raw.completed,
    timed_out: timedOut,
    manual_interventions: raw.manual_interventions,
    total_duration_ms: raw.total_duration_ms,
    retry_count: raw.retry_count,
    codex_input_tokens: normalizeOptionalNonNegInt(raw.codex_input_tokens, 'codex_input_tokens'),
    codex_output_tokens: normalizeOptionalNonNegInt(raw.codex_output_tokens, 'codex_output_tokens'),
    antigravity_input_tokens: normalizeOptionalNonNegInt(raw.antigravity_input_tokens, 'antigravity_input_tokens'),
    antigravity_output_tokens: normalizeOptionalNonNegInt(raw.antigravity_output_tokens, 'antigravity_output_tokens'),
    handoff_bytes: normalizeOptionalNonNegInt(raw.handoff_bytes, 'handoff_bytes'),
  };
}

function summarizeArm(rows) {
  const n = rows.length;
  if (n === 0) {
    return {
      n: 0,
      completion_rate: null,
      timeout_rate: null,
      avg_manual_interventions: null,
      p50_duration_ms: null,
      avg_duration_ms: null,
      avg_retries: null,
      codex_tokens: { observed_n: 0, missing_n: 0, coverage: null, avg_total: null },
      antigravity_tokens: { observed_n: 0, missing_n: 0, coverage: null, avg_total: null },
      handoff_bytes: { observed_n: 0, missing_n: 0, avg: null },
    };
  }
  const completedCount = rows.filter((r) => r.completed).length;
  const timedOutCount = rows.filter((r) => r.timed_out).length;
  const durations = rows.map((r) => r.total_duration_ms);
  const avgDuration = durations.reduce((a, b) => a + b, 0) / n;
  const avgInterventions = rows.reduce((a, r) => a + r.manual_interventions, 0) / n;
  const avgRetries = rows.reduce((a, r) => a + r.retry_count, 0) / n;

  const summarizeTokenPair = (inField, outField) => {
    let sum = 0;
    let obs = 0;
    for (const r of rows) {
      if (r[inField] !== null && r[outField] !== null) {
        sum += r[inField] + r[outField];
        obs += 1;
      }
    }
    return {
      observed_n: obs,
      missing_n: n - obs,
      coverage: round3(obs / n),
      avg_total: obs > 0 ? Math.round(sum / obs) : null,
    };
  };

  const handoffVals = rows.map((r) => r.handoff_bytes).filter((v) => v !== null);
  return {
    n,
    completion_rate: round3(completedCount / n),
    timeout_rate: round3(timedOutCount / n),
    avg_manual_interventions: round3(avgInterventions),
    p50_duration_ms: nearestRankPercentile(durations, 0.5),
    avg_duration_ms: Math.round(avgDuration),
    avg_retries: round3(avgRetries),
    codex_tokens: summarizeTokenPair('codex_input_tokens', 'codex_output_tokens'),
    antigravity_tokens: summarizeTokenPair('antigravity_input_tokens', 'antigravity_output_tokens'),
    handoff_bytes: {
      observed_n: handoffVals.length,
      missing_n: n - handoffVals.length,
      avg: handoffVals.length > 0 ? Math.round(handoffVals.reduce((a, b) => a + b, 0) / handoffVals.length) : null,
    },
  };
}

function decideClassVerdict(matchedPairs, directSummary, orchSummary) {
  if (matchedPairs < MIN_MATCHED_ROUNDS) {
    return {
      verdict: 'insufficient_data',
      reason: `Need at least ${MIN_MATCHED_ROUNDS} matched AB/BA rounds (found ${matchedPairs})`,
    };
  }
  const compDelta = orchSummary.completion_rate - directSummary.completion_rate;
  if (compDelta >= COMPLETION_MARGIN) {
    return {
      verdict: 'orchestrated_dual',
      reason: `Higher completion rate (+${round3(compDelta * 100)} percentage points)`,
    };
  }
  if (compDelta <= -COMPLETION_MARGIN) {
    return {
      verdict: 'direct_codex',
      reason: `Higher completion rate (+${round3(-compDelta * 100)} percentage points)`,
    };
  }

  const directDur = directSummary.p50_duration_ms;
  const orchDur = orchSummary.p50_duration_ms;
  const relDurDiff = directDur > 0 ? (orchDur - directDur) / directDur : 0;
  const interventionDelta = orchSummary.avg_manual_interventions - directSummary.avg_manual_interventions;

  if (interventionDelta <= -0.5 && relDurDiff <= 0.25) {
    return {
      verdict: 'orchestrated_dual',
      reason: 'Comparable completion rate with materially fewer manual interventions',
    };
  }
  if (interventionDelta >= 0.5 && relDurDiff >= -0.25) {
    return {
      verdict: 'direct_codex',
      reason: 'Comparable completion rate with materially fewer manual interventions',
    };
  }
  if (relDurDiff <= -DURATION_TIE_MARGIN && interventionDelta <= 0) {
    return {
      verdict: 'orchestrated_dual',
      reason: `Comparable completion rate and >=${DURATION_TIE_MARGIN * 100}% faster median duration`,
    };
  }
  if (relDurDiff >= DURATION_TIE_MARGIN && interventionDelta >= 0) {
    return {
      verdict: 'direct_codex',
      reason: `Comparable completion rate and >=${DURATION_TIE_MARGIN * 100}% faster median duration`,
    };
  }
  return {
    verdict: 'inconclusive',
    reason: 'Minimum matched rounds met, but arms fall within the practical tie margin',
  };
}

/**
 * Pair and aggregate raw comparison trials across task classes.
 * Rejects duplicate (task_class, round, arm) keys and flags incomplete or base_commit-mismatched pairs.
 */
export function summarizeComparisonTrials(rawTrials) {
  const seenKeys = new Set();
  const normalized = [];
  for (const raw of rawTrials) {
    const rec = validateTrialRecord(raw);
    const dupKey = `${rec.task_class}:${rec.round}:${rec.arm}`;
    if (seenKeys.has(dupKey)) {
      throw new Error(`Duplicate trial key detected: ${dupKey}`);
    }
    seenKeys.add(dupKey);
    normalized.push(rec);
  }

  const byClass = {};
  const incompletePairs = [];
  let readyClasses = 0;

  for (const taskClass of TASK_CLASSES) {
    const classRows = normalized.filter((r) => r.task_class === taskClass);
    const roundsMap = new Map();
    for (const r of classRows) {
      if (!roundsMap.has(r.round)) roundsMap.set(r.round, {});
      roundsMap.get(r.round)[r.arm] = r;
    }

    const directMatched = [];
    const orchMatched = [];
    const pairedDiffs = [];
    let directFirstCount = 0;
    let orchFirstCount = 0;

    for (const [roundNum, pair] of [...roundsMap.entries()].sort((a, b) => a[0] - b[0])) {
      const d = pair.direct_codex;
      const o = pair.orchestrated_dual;
      if (!d || !o) {
        incompletePairs.push({
          task_class: taskClass,
          round: roundNum,
          reason: !d ? 'missing_direct_codex' : 'missing_orchestrated_dual',
        });
        continue;
      }
      if (d.base_commit !== o.base_commit) {
        incompletePairs.push({
          task_class: taskClass,
          round: roundNum,
          reason: 'base_commit_mismatch',
          direct_base_commit: d.base_commit,
          orchestrated_base_commit: o.base_commit,
        });
        continue;
      }
      directMatched.push(d);
      orchMatched.push(o);
      if (d.order_in_round === 1) directFirstCount += 1;
      if (o.order_in_round === 1) orchFirstCount += 1;
      pairedDiffs.push({
        round: roundNum,
        duration_delta_ms: Math.round(o.total_duration_ms - d.total_duration_ms),
        intervention_delta: o.manual_interventions - d.manual_interventions,
        retry_delta: o.retry_count - d.retry_count,
      });
    }

    const directSummary = summarizeArm(directMatched);
    const orchSummary = summarizeArm(orchMatched);
    const decision = decideClassVerdict(directMatched.length, directSummary, orchSummary);
    if (decision.verdict !== 'insufficient_data') readyClasses += 1;

    byClass[taskClass] = {
      matched_pairs: directMatched.length,
      order_balance: { direct_first: directFirstCount, orchestrated_first: orchFirstCount },
      direct_codex: directSummary,
      orchestrated_dual: orchSummary,
      paired_deltas_orchestrated_minus_direct: {
        p50_duration_delta_ms: nearestRankPercentile(pairedDiffs.map((p) => p.duration_delta_ms), 0.5),
        avg_intervention_delta:
          pairedDiffs.length > 0 ? round3(pairedDiffs.reduce((a, p) => a + p.intervention_delta, 0) / pairedDiffs.length) : null,
        avg_retry_delta:
          pairedDiffs.length > 0 ? round3(pairedDiffs.reduce((a, p) => a + p.retry_delta, 0) / pairedDiffs.length) : null,
      },
      verdict: decision.verdict,
      verdict_reason: decision.reason,
    };
  }

  return {
    total_trials: normalized.length,
    min_matched_rounds_required: MIN_MATCHED_ROUNDS,
    incomplete_pairs: incompletePairs,
    auto_routing_decision_ready: readyClasses === TASK_CLASSES.length && incompletePairs.length === 0,
    classes: byClass,
  };
}

export function loadTrialsJsonl(filePath) {
  const rawText = fs.readFileSync(path.resolve(filePath), 'utf8');
  const lines = rawText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.map((line, idx) => {
    try {
      return JSON.parse(line);
    } catch (err) {
      throw new Error(`Invalid JSON on line ${idx + 1}: ${err.message}`);
    }
  });
}

/**
 * Zero-cost local synthetic snapshot benchmark: measures NTFS/FS copy throughput for
 * workspace + shared_readonly_dirs and verifies dependency-mutation isolation.
 * Explicitly marked synthetic: true so it never gates production cache decisions on its own.
 */
export function runSnapshotBenchmark({ fileCount = 200, sharedFileCount = 200, fileSizeBytes = 2048 } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-snap-bench-'));
  try {
    const projectDir = path.join(tmp, 'project');
    const snapDir = path.join(tmp, 'snapshot');
    const srcDir = path.join(projectDir, 'src');
    const depDir = path.join(projectDir, 'node_modules', 'pkg');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.mkdirSync(depDir, { recursive: true });

    const payload = Buffer.alloc(fileSizeBytes, 'a');
    for (let i = 0; i < fileCount; i++) {
      fs.writeFileSync(path.join(srcDir, `mod_${i}.mjs`), payload);
    }
    const sentinelRel = path.join('node_modules', 'pkg', 'dep_0.mjs');
    const sentinelContent = 'export const SENTINEL = "original";\n';
    fs.writeFileSync(path.join(projectDir, sentinelRel), sentinelContent, 'utf8');
    for (let i = 1; i < sharedFileCount; i++) {
      fs.writeFileSync(path.join(depDir, `dep_${i}.mjs`), payload);
    }
    const origHash = crypto.createHash('sha256').update(fs.readFileSync(path.join(projectDir, sentinelRel))).digest('hex');

    const wsStats = copyWorkspaceSnapshot(projectDir, snapDir, { skipDirs: ['node_modules'] });
    const sharedStats = copySharedDirs({ projectRoot: projectDir, snapDir, sharedDirs: ['node_modules'] });
    const metrics = buildSnapshotMetrics(wsStats, sharedStats);

    // Verify isolation: mutating copied dependency in snapshot must leave projectDir untouched
    fs.writeFileSync(path.join(snapDir, sentinelRel), 'export const SENTINEL = "tampered";\n', 'utf8');
    const afterHash = crypto.createHash('sha256').update(fs.readFileSync(path.join(projectDir, sentinelRel))).digest('hex');

    const totalSec = metrics.total_duration_ms / 1000;
    return {
      synthetic: true,
      note: 'Synthetic local benchmark only; gate production caching on scripts/benchmark-report.mjs real task metrics.',
      config: { file_count: fileCount, shared_file_count: sharedFileCount, file_size_bytes: fileSizeBytes },
      snapshot_metrics: metrics,
      throughput_files_per_sec: totalSec > 0 ? Math.round(metrics.total_files / totalSec) : null,
      throughput_mb_per_sec: totalSec > 0 ? round3(metrics.total_bytes / (1024 * 1024) / totalSec) : null,
      isolation_verified: origHash === afterHash,
    };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function main() {
  const argv = process.argv.slice(2);
  let mode = null;
  let rounds = 3;
  let analyzePath = null;
  let benchFiles = 200;
  let benchSharedFiles = 200;

  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--plan') mode = 'plan';
    else if (argv[i] === '--rounds' && argv[i + 1]) rounds = Number(argv[++i]);
    else if (argv[i] === '--analyze' && argv[i + 1]) {
      mode = 'analyze';
      analyzePath = argv[++i];
    } else if (argv[i] === '--snapshot-bench') mode = 'snapshot-bench';
    else if (argv[i] === '--files' && argv[i + 1]) benchFiles = Number(argv[++i]);
    else if (argv[i] === '--shared-files' && argv[i + 1]) benchSharedFiles = Number(argv[++i]);
  }

  if (mode === 'plan') {
    process.stdout.write(`${JSON.stringify(planComparisonSchedule({ rounds }), null, 2)}\n`);
    return;
  }
  if (mode === 'analyze') {
    const trials = loadTrialsJsonl(analyzePath);
    process.stdout.write(`${JSON.stringify(summarizeComparisonTrials(trials), null, 2)}\n`);
    return;
  }
  if (mode === 'snapshot-bench') {
    process.stdout.write(
      `${JSON.stringify(runSnapshotBenchmark({ fileCount: benchFiles, sharedFileCount: benchSharedFiles }), null, 2)}\n`
    );
    return;
  }

  process.stderr.write(
    'Usage:\n' +
      '  node scripts/compare-workflows.mjs --plan [--rounds 3]\n' +
      '  node scripts/compare-workflows.mjs --analyze <trials.jsonl>\n' +
      '  node scripts/compare-workflows.mjs --snapshot-bench [--files 200] [--shared-files 200]\n'
  );
  process.exitCode = 1;
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  main();
}
