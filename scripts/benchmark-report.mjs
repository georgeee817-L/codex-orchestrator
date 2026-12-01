import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRuntimeConfig } from '../src/config.mjs';
import { buildCompactResult } from '../src/summary.mjs';

function nearestRankPercentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[idx];
}

function summarizeDurations(values) {
  if (!values.length) {
    return { sample_count: 0, p50_ms: null, p90_ms: null, max_ms: null };
  }
  const sorted = [...values].sort((a, b) => a - b);
  return {
    sample_count: sorted.length,
    p50_ms: nearestRankPercentile(sorted, 0.5),
    p90_ms: nearestRankPercentile(sorted, 0.9),
    max_ms: sorted[sorted.length - 1],
  };
}

function summarizeTokenField(recordsAttempts, field) {
  let knownTotal = 0;
  let knownCount = 0;
  let missingCount = 0;
  for (const a of recordsAttempts) {
    const val = a?.usage?.[field];
    if (Number.isSafeInteger(val) && val >= 0) {
      knownTotal += val;
      knownCount += 1;
    } else {
      missingCount += 1;
    }
  }
  return {
    known_total: knownCount > 0 ? knownTotal : null,
    known_count: knownCount,
    missing_count: missingCount,
  };
}

function isDelivered(record) {
  if (!record) return false;
  if (record.mode === 'review') return record.status === 'verified_ready_to_apply';
  if (record.mode === 'implement') return record.status === 'applied';
  return false;
}

function extractAttemptsSingleLevel(record) {
  if (Array.isArray(record?.run_attempts) && record.run_attempts.length > 0) {
    return record.run_attempts;
  }
  // Legacy fallback: only when run_attempts is absent (never double-count)
  return [
    {
      id: 'legacy',
      status: record?.status || 'unknown',
      profile: record?.profile || null,
      model: record?.model || null,
      duration_ms: record?.duration_ms ?? null,
      usage: record?.usage ?? null,
    },
  ];
}

function isValidSnapshotMetrics(m) {
  return Boolean(
    m &&
      typeof m === 'object' &&
      Number.isFinite(Number(m.total_duration_ms)) &&
      Number(m.total_duration_ms) >= 0 &&
      Number.isFinite(Number(m.total_files)) &&
      Number(m.total_files) >= 0
  );
}

function extractVerifySnapshotSamples(record) {
  const samples = [];
  if (Array.isArray(record?.run_attempts)) {
    for (const a of record.run_attempts) {
      if (isValidSnapshotMetrics(a?.snapshot_metrics)) {
        samples.push({
          metrics: a.snapshot_metrics,
          verify_duration_ms:
            Number.isFinite(Number(a.verification_duration_ms)) && Number(a.verification_duration_ms) > 0
              ? Number(a.verification_duration_ms)
              : null,
        });
      }
    }
  }
  if (Array.isArray(record?.verify_runs)) {
    for (const vr of record.verify_runs) {
      if (isValidSnapshotMetrics(vr?.snapshot_metrics)) {
        samples.push({
          metrics: vr.snapshot_metrics,
          verify_duration_ms:
            Number.isFinite(Number(vr.verification_duration_ms)) && Number(vr.verification_duration_ms) > 0
              ? Number(vr.verification_duration_ms)
              : null,
        });
      }
    }
  }
  // Legacy fallback only when neither run_attempts nor verify_runs carried snapshot_metrics
  if (samples.length === 0 && isValidSnapshotMetrics(record?.verify?.snapshot_metrics)) {
    samples.push({
      metrics: record.verify.snapshot_metrics,
      verify_duration_ms:
        Number.isFinite(Number(record.verification_duration_ms)) && Number(record.verification_duration_ms) > 0
          ? Number(record.verification_duration_ms)
          : null,
    });
  }
  return samples;
}

function summarizeSnapshotSamples(samples) {
  const totalDurations = [];
  const sharedDurations = [];
  let maxFiles = 0;
  let maxBytes = 0;
  let maxSharedFiles = 0;
  let maxSharedBytes = 0;
  let copyShareCopySum = 0;
  let copyShareVerifySum = 0;
  let sharedSampleCount = 0;

  for (const s of samples) {
    const m = s.metrics;
    const totalMs = Number(m.total_duration_ms);
    const sharedMs = Number.isFinite(Number(m.shared_duration_ms)) && Number(m.shared_duration_ms) >= 0 ? Number(m.shared_duration_ms) : 0;
    const totalFiles = Number(m.total_files) || 0;
    const totalBytes = Number(m.total_bytes) || 0;
    const sharedFiles = Number(m.shared_files) || 0;
    const sharedBytes = Number(m.shared_bytes) || 0;

    totalDurations.push(totalMs);
    if (Array.isArray(m.shared_dirs) && m.shared_dirs.length > 0) {
      sharedDurations.push(sharedMs);
      sharedSampleCount += 1;
    }
    if (totalFiles > maxFiles) maxFiles = totalFiles;
    if (totalBytes > maxBytes) maxBytes = totalBytes;
    if (sharedFiles > maxSharedFiles) maxSharedFiles = sharedFiles;
    if (sharedBytes > maxSharedBytes) maxSharedBytes = sharedBytes;

    if (s.verify_duration_ms && s.verify_duration_ms > 0) {
      copyShareCopySum += totalMs;
      copyShareVerifySum += s.verify_duration_ms;
    }
  }

  const totalDur = summarizeDurations(totalDurations);
  const sharedDur = summarizeDurations(sharedDurations);
  const copySharePct =
    copyShareVerifySum > 0 ? Math.round((copyShareCopySum / copyShareVerifySum) * 1000) / 10 : null;

  // Gate caching on repeatable production cost (>= 3 samples), never a single outlier
  const cacheRecommended =
    (sharedSampleCount >= 3 && sharedDur.p90_ms !== null && sharedDur.p90_ms >= 1000) ||
    (totalDur.sample_count >= 3 && totalDur.p90_ms !== null && totalDur.p90_ms >= 1500 && (copySharePct === null || copySharePct >= 25));

  return {
    sample_count: totalDur.sample_count,
    shared_sample_count: sharedSampleCount,
    total_duration: totalDur,
    shared_duration: sharedDur,
    max_files: totalDur.sample_count > 0 ? maxFiles : null,
    max_bytes: totalDur.sample_count > 0 ? maxBytes : null,
    max_shared_files: sharedSampleCount > 0 ? maxSharedFiles : null,
    max_shared_bytes: sharedSampleCount > 0 ? maxSharedBytes : null,
    copy_share_of_verify_pct: copySharePct,
    cache_optimization_recommended: cacheRecommended,
  };
}

/**
 * Aggregate local workflow timing, timeout, token, compact-handoff, and snapshot-copy metrics
 * from state/tasks/*.json and state/integrations/*.json with zero model calls.
 */
export function buildBenchmarkReport({ stateDir, projectId = null }) {
  const tasksDir = path.join(stateDir, 'tasks');
  const integrationsDir = path.join(stateDir, 'integrations');
  const records = [];
  if (fs.existsSync(tasksDir)) {
    for (const ent of fs.readdirSync(tasksDir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith('.json') || ent.name.endsWith('.progress.json')) continue;
      let rec;
      try {
        rec = JSON.parse(fs.readFileSync(path.join(tasksDir, ent.name), 'utf8'));
      } catch {
        continue;
      }
      if (!rec || typeof rec !== 'object') continue;
      if (projectId && rec.project_id !== projectId) continue;
      records.push(rec);
    }
  }

  const integrationSnapshotSamples = [];
  if (fs.existsSync(integrationsDir)) {
    for (const ent of fs.readdirSync(integrationsDir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
      let doc;
      try {
        doc = JSON.parse(fs.readFileSync(path.join(integrationsDir, ent.name), 'utf8'));
      } catch {
        continue;
      }
      if (!doc || typeof doc !== 'object') continue;
      const docProject = doc.project_id || null;
      if (projectId && docProject !== projectId) continue;
      if (isValidSnapshotMetrics(doc.report?.snapshot_metrics)) {
        const casesMs = Array.isArray(doc.report?.cases)
          ? doc.report.cases.reduce((acc, c) => acc + (Number.isFinite(Number(c?.duration_ms)) ? Number(c.duration_ms) : 0), 0)
          : 0;
        const totalVerifyMs = Number(doc.report.snapshot_metrics.total_duration_ms) + casesMs;
        integrationSnapshotSamples.push({
          metrics: doc.report.snapshot_metrics,
          verify_duration_ms: totalVerifyMs > 0 ? totalVerifyMs : null,
        });
      }
    }
  }

  const groupsMap = new Map();
  const verifySnapshotSamples = [];
  let totalFullBytes = 0;
  let totalCompactBytes = 0;

  for (const rec of records) {
    verifySnapshotSamples.push(...extractVerifySnapshotSamples(rec));
    const mode = rec.mode || 'unknown';
    const profile = rec.profile || 'unset';
    const key = `${mode}:${profile}`;
    if (!groupsMap.has(key)) {
      groupsMap.set(key, {
        mode,
        profile,
        task_count: 0,
        delivered_count: 0,
        attempts: [],
        codex_durations: [],
        verify_durations: [],
        full_bytes: 0,
        compact_bytes: 0,
      });
    }
    const g = groupsMap.get(key);
    g.task_count += 1;
    if (isDelivered(rec)) g.delivered_count += 1;

    const attempts = extractAttemptsSingleLevel(rec);
    for (const a of attempts) {
      g.attempts.push(a);
      if (Number.isFinite(Number(a.duration_ms)) && Number(a.duration_ms) >= 0) {
        g.codex_durations.push(Number(a.duration_ms));
      }
    }
    if (Number.isFinite(Number(rec.verification_duration_ms)) && Number(rec.verification_duration_ms) >= 0) {
      g.verify_durations.push(Number(rec.verification_duration_ms));
    }

    const fullBytes = Buffer.byteLength(JSON.stringify({ record: rec }), 'utf8');
    const compactBytes = Buffer.byteLength(JSON.stringify(buildCompactResult({ record: rec })), 'utf8');
    g.full_bytes += fullBytes;
    g.compact_bytes += compactBytes;
    totalFullBytes += fullBytes;
    totalCompactBytes += compactBytes;
  }

  const groups = [];
  for (const g of groupsMap.values()) {
    const totalAttempts = g.attempts.length;
    const timedOutAttempts = g.attempts.filter((a) => a.status === 'timed_out').length;
    const rateLimitedAttempts = g.attempts.filter((a) => a.status === 'rate_limited').length;
    const byteDelta = g.full_bytes - g.compact_bytes;
    const reductionRatio = g.full_bytes > 0 ? Math.round((byteDelta / g.full_bytes) * 1000) / 1000 : null;

    groups.push({
      mode: g.mode,
      profile: g.profile,
      task_count: g.task_count,
      delivered_count: g.delivered_count,
      attempt_count: totalAttempts,
      launches_per_delivered_task: g.delivered_count > 0 ? Math.round((totalAttempts / g.delivered_count) * 100) / 100 : null,
      attempt_timeout_rate: totalAttempts > 0 ? Math.round((timedOutAttempts / totalAttempts) * 1000) / 1000 : null,
      rate_limited_attempts: rateLimitedAttempts,
      codex_duration: summarizeDurations(g.codex_durations),
      verification_duration: summarizeDurations(g.verify_durations),
      tokens: {
        input_tokens: summarizeTokenField(g.attempts, 'input_tokens'),
        cached_input_tokens: summarizeTokenField(g.attempts, 'cached_input_tokens'),
        output_tokens: summarizeTokenField(g.attempts, 'output_tokens'),
      },
      handoff_bytes: {
        full_utf8_bytes: g.full_bytes,
        compact_utf8_bytes: g.compact_bytes,
        saved_bytes: byteDelta,
        reduction_ratio: reductionRatio,
      },
    });
  }

  groups.sort((a, b) => a.mode.localeCompare(b.mode) || a.profile.localeCompare(b.profile));
  const totalSaved = totalFullBytes - totalCompactBytes;
  const combinedSnapshotSamples = [...verifySnapshotSamples, ...integrationSnapshotSamples];

  return {
    state_dir: stateDir,
    project_id: projectId,
    percentile_method: 'nearest_rank',
    total_tasks: records.length,
    handoff_bytes_total: {
      full_utf8_bytes: totalFullBytes,
      compact_utf8_bytes: totalCompactBytes,
      saved_bytes: totalSaved,
      reduction_ratio: totalFullBytes > 0 ? Math.round((totalSaved / totalFullBytes) * 1000) / 1000 : null,
    },
    snapshot_copy: {
      verify: summarizeSnapshotSamples(verifySnapshotSamples),
      integration: summarizeSnapshotSamples(integrationSnapshotSamples),
      combined: summarizeSnapshotSamples(combinedSnapshotSamples),
    },
    groups,
  };
}

function main() {
  const argv = process.argv.slice(2);
  let stateDir = null;
  let projectId = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--state-dir' && argv[i + 1]) stateDir = path.resolve(argv[++i]);
    else if (argv[i] === '--project' && argv[i + 1]) projectId = argv[++i];
  }
  if (!stateDir) {
    stateDir = loadRuntimeConfig().state_dir;
  }
  const report = buildBenchmarkReport({ stateDir, projectId });
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  main();
}
