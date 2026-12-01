import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runBoundedCommand } from './codex-runner.mjs';
import { assertDirRealNoLinks, assertNoCaseCollisions, normalizeRelPath } from './path-guard.mjs';
import { assertAllowedCommandBin } from './registry.mjs';
import { buildSnapshotMetrics, copySharedDirs, copyWorkspaceSnapshot } from './verifier-applier.mjs';
import { runGit } from './workspace-manager.mjs';

function walkProjectTree(rootDir, skipSet, curDir = rootDir, relPrefix = '', out = []) {
  const entries = fs.readdirSync(curDir, { withFileTypes: true });
  for (const ent of entries) {
    const abs = path.join(curDir, ent.name);
    const relRaw = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
    if (!relPrefix && ent.name === '.git') continue;

    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink()) {
      throw new Error(`Symlink or junction forbidden in integration candidate: ${relRaw}`);
    }
    if (ent.name.toLowerCase() === '.git') {
      throw new Error(`Nested .git forbidden in integration candidate: ${relRaw}`);
    }
    const norm = normalizeRelPath(relRaw);
    const key = process.platform === 'win32' ? norm.toLowerCase() : norm;
    if (skipSet.has(key)) {
      if (!st.isDirectory()) {
        throw new Error(`shared_readonly_dirs entry must be a directory: ${norm}`);
      }
    }

    if (st.isDirectory()) {
      walkProjectTree(rootDir, skipSet, abs, norm, out);
    } else if (st.isFile()) {
      const bytes = fs.readFileSync(abs);
      const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
      out.push({ path: norm, type: 'file', size: bytes.length, sha256 });
    } else {
      throw new Error(`Non-regular filesystem object in integration candidate: ${norm}`);
    }
  }
  return out;
}

/**
 * Compute deterministic content identity over HEAD + complete filesystem tree
 * (including tracked, untracked, and gitignored files), including declared
 * dependencies and lockfiles.
 */
export function computeCandidateIdentity({ gitExe, projectRoot, skipDirs = [] }) {
  const realRoot = assertDirRealNoLinks(projectRoot);
  const skipSet = new Set(skipDirs.map((s) => (process.platform === 'win32' ? normalizeRelPath(s).toLowerCase() : normalizeRelPath(s))));
  const headRes = runGit(gitExe, realRoot, ['rev-parse', 'HEAD']);
  if (headRes.status !== 0) {
    throw new Error(`Failed to resolve project HEAD: ${headRes.stderr}`);
  }
  const head = headRes.stdout.trim();
  const files = walkProjectTree(realRoot, skipSet).sort((a, b) => a.path.localeCompare(b.path));
  assertNoCaseCollisions(files.map((f) => f.path));

  const digest = crypto
    .createHash('sha256')
    .update(JSON.stringify({ version: 1, head, files }))
    .digest('hex');

  return { head, candidate_digest: digest, file_count: files.length };
}

/**
 * Execute cross-module integration cases against an isolated snapshot of projectRoot
 * using only whitelisted command executables and optional shared_readonly_dirs.
 */
export async function runIntegrationGate({
  gitExe,
  projectRoot,
  integrationCases = [],
  allowedCommandBins = [],
  sharedReadonlyDirs = [],
  defaultTimeoutSec = 180,
}) {
  if (!Array.isArray(integrationCases) || integrationCases.length === 0) {
    throw new Error('integration_cases must be a non-empty array');
  }

  for (let i = 0; i < integrationCases.length; i++) {
    const spec = integrationCases[i];
    if (!spec || !Array.isArray(spec.argv) || spec.argv.length === 0 || typeof spec.argv[0] !== 'string') {
      throw new Error(`Invalid integration_cases[${i}]: must provide non-empty argv string array`);
    }
    assertAllowedCommandBin(spec.argv[0], allowedCommandBins);
  }

  const before = computeCandidateIdentity({ gitExe, projectRoot, skipDirs: sharedReadonlyDirs });
  const snapDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-int-snap-'));
  const caseResults = [];
  let allPassed = true;
  let snapshotMetrics = null;

  try {
    const wsStats = copyWorkspaceSnapshot(projectRoot, snapDir, { skipDirs: sharedReadonlyDirs });
    let sharedStats = null;
    if (sharedReadonlyDirs.length > 0) {
      sharedStats = copySharedDirs({ projectRoot, snapDir, sharedDirs: sharedReadonlyDirs });
    }
    snapshotMetrics = buildSnapshotMetrics(wsStats, sharedStats);
    for (let i = 0; i < integrationCases.length; i++) {
      const spec = integrationCases[i];
      const [cmd, ...args] = spec.argv;
      const r = await runBoundedCommand({
        cmd,
        args,
        cwd: snapDir,
        timeoutSec: spec.timeout_sec || defaultTimeoutSec,
      });
      if (!r.passed) allPassed = false;
      caseResults.push({
        name: spec.name || `integration_${i + 1}`,
        argv: spec.argv,
        ...r,
      });
    }
  } finally {
    fs.rmSync(snapDir, { recursive: true, force: true });
  }

  const after = computeCandidateIdentity({ gitExe, projectRoot, skipDirs: sharedReadonlyDirs });
  const mutatedDuringTest = after.candidate_digest !== before.candidate_digest;
  if (mutatedDuringTest) allPassed = false;

  return {
    passed: allPassed,
    head: before.head,
    candidate_digest: before.candidate_digest,
    post_test_digest: after.candidate_digest,
    mutated_during_test: mutatedDuringTest,
    cases: caseResults,
    snapshot_metrics: snapshotMetrics,
    timestamp: new Date().toISOString(),
  };
}

/**
 * Final delivery confirmation: verifies integration passed AND the current
 * candidate content identity matches the tested integrationReport.candidate_digest.
 */
export function confirmDelivery({ gitExe, projectRoot, integrationReport, skipDirs = [] }) {
  if (!integrationReport || !integrationReport.passed) {
    return { confirmed: false, reason: 'integration_gate_failed' };
  }
  const current = computeCandidateIdentity({ gitExe, projectRoot, skipDirs });
  if (current.candidate_digest !== integrationReport.candidate_digest) {
    return {
      confirmed: false,
      reason: 'candidate_digest_mismatch',
      expected: integrationReport.candidate_digest,
      actual: current.candidate_digest,
    };
  }
  return {
    confirmed: true,
    candidate_digest: current.candidate_digest,
    head: current.head,
  };
}
