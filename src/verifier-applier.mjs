import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runBoundedCommand } from './codex-runner.mjs';
import {
  assertDirRealNoLinks,
  assertInsideRoot,
  assertNoCaseCollisions,
  normalizeRelPath,
} from './path-guard.mjs';
import { assertAllowedCommandBin } from './registry.mjs';
import { runGit } from './workspace-manager.mjs';

function gitBlobSha1(bytes) {
  const header = Buffer.from(`blob ${bytes.length}\0`, 'utf8');
  return crypto.createHash('sha1').update(header).update(bytes).digest('hex');
}

function getWorkingTreeBlobSha1(gitExe, repoDir, relPath, rawBytes) {
  const rawSha = gitBlobSha1(rawBytes);
  // Check raw SHA first; if different (e.g. Windows CRLF checkout via core.autocrlf),
  // compute Git's filtered object hash directly from the file on disk.
  const res = spawnSync(gitExe, ['-c', 'core.quotepath=false', 'hash-object', '--', relPath], {
    cwd: repoDir,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });
  if (!res.error && res.status === 0) {
    return res.stdout.trim();
  }
  return rawSha;
}

function getBaselineTreeMap(gitExe, workspaceDir, baseCommit) {
  const res = runGit(gitExe, workspaceDir, ['ls-tree', '-r', '-z', baseCommit]);
  if (res.status !== 0) {
    throw new Error(`git ls-tree failed on ${baseCommit}: ${res.stderr}`);
  }
  const map = new Map();
  const records = (res.stdout || '').split('\0');
  for (const rec of records) {
    if (!rec) continue;
    const tabIdx = rec.indexOf('\t');
    if (tabIdx < 0) continue;
    const meta = rec.slice(0, tabIdx).split(' ');
    const mode = meta[0];
    const type = meta[1];
    const sha1 = meta[2];
    const filePath = normalizeRelPath(rec.slice(tabIdx + 1));
    if (mode === '120000' || mode === '160000' || type !== 'blob') {
      throw new Error(`Unsupported baseline entry mode/type (${mode} ${type}) at ${filePath}`);
    }
    map.set(filePath, { mode, sha1 });
  }
  return map;
}

function walkCandidateFiles(rootDir, curDir = rootDir, relPrefix = '', out = [], violations = []) {
  const entries = fs.readdirSync(curDir, { withFileTypes: true });
  for (const ent of entries) {
    const abs = path.join(curDir, ent.name);
    const relRaw = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;

    // Skip ONLY the top-level .git file/directory of the worktree
    if (!relPrefix && ent.name === '.git') {
      continue;
    }

    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink()) {
      violations.push(`Symlink or junction forbidden in workspace: ${relRaw}`);
      continue;
    }

    if (ent.name.toLowerCase() === '.git') {
      violations.push(`Nested .git entry forbidden in workspace: ${relRaw}`);
      continue;
    }

    let norm;
    try {
      norm = normalizeRelPath(relRaw);
    } catch (err) {
      violations.push(err.message);
      continue;
    }

    if (st.isDirectory()) {
      walkCandidateFiles(rootDir, abs, norm, out, violations);
    } else if (st.isFile()) {
      out.push({ path: norm, abs });
    } else {
      violations.push(`Non-regular filesystem object forbidden: ${norm}`);
    }
  }
  return { files: out, violations };
}

/**
 * Independent filesystem-vs-baseline audit:
 * Reads actual files on disk (including gitignored/untracked/staged/committed),
 * rejects symlinks/junctions, nested .git, assume-unchanged flags, case collisions,
 * and dir/file replacements, and classifies modify/create/delete strictly from baseline.
 */
export function auditWorkspace({ gitExe, workspaceDir, order }) {
  const realWs = assertDirRealNoLinks(workspaceDir);
  const headRes = runGit(gitExe, realWs, ['rev-parse', 'HEAD']);
  if (headRes.status !== 0) {
    throw new Error(`Failed to resolve worktree HEAD: ${headRes.stderr}`);
  }
  const worktreeHead = headRes.stdout.trim();

  const violations = [];
  const lsFlagsRes = runGit(gitExe, realWs, ['ls-files', '-v', '-z']);
  if (lsFlagsRes.status === 0 && lsFlagsRes.stdout) {
    for (const entry of lsFlagsRes.stdout.split('\0')) {
      if (!entry) continue;
      const tag = entry[0];
      if (tag === 'h' || tag === 'S') {
        violations.push(`Git index flag '${tag}' (assume-unchanged/skip-worktree) forbidden: ${entry.slice(2)}`);
      }
    }
  }

  const baselineMap = getBaselineTreeMap(gitExe, realWs, order.base_commit);
  const { files: candidateFiles } = walkCandidateFiles(realWs, realWs, '', [], violations);

  try {
    assertNoCaseCollisions(candidateFiles.map((f) => f.path));
  } catch (err) {
    violations.push(err.message);
  }

  const candidateMap = new Map();
  for (const f of candidateFiles) {
    candidateMap.set(f.path, f.abs);
  }

  // Detect directory-to-file or file-to-directory replacement against baseline
  for (const candPath of candidateMap.keys()) {
    for (const basePath of baselineMap.keys()) {
      if (basePath.startsWith(`${candPath}/`) || candPath.startsWith(`${basePath}/`)) {
        violations.push(`Directory/file replacement unsupported: '${candPath}' vs baseline '${basePath}'`);
      }
    }
  }

  const changes = [];
  for (const [candPath, abs] of candidateMap.entries()) {
    const baseEntry = baselineMap.get(candPath);
    if (!baseEntry) {
      changes.push({ kind: 'create', path: candPath });
    } else {
      const bytes = fs.readFileSync(abs);
      if (gitBlobSha1(bytes) !== baseEntry.sha1 && getWorkingTreeBlobSha1(gitExe, realWs, candPath, bytes) !== baseEntry.sha1) {
        changes.push({ kind: 'modify', path: candPath });
      }
    }
  }

  for (const basePath of baselineMap.keys()) {
    if (!candidateMap.has(basePath)) {
      changes.push({ kind: 'delete', path: basePath });
    }
  }

  changes.sort((a, b) => a.path.localeCompare(b.path));

  // Enforce exact case-preserving allowlist membership
  const allowModify = new Set(order.allowed_changes?.modify || []);
  const allowCreate = new Set(order.allowed_changes?.create || []);
  const allowDelete = new Set(order.allowed_changes?.delete || []);

  for (const ch of changes) {
    if (ch.kind === 'modify' && !allowModify.has(ch.path)) {
      violations.push(`Unauthorized modify: ${ch.path}`);
    } else if (ch.kind === 'create' && !allowCreate.has(ch.path)) {
      violations.push(`Unauthorized create: ${ch.path}`);
    } else if (ch.kind === 'delete' && !allowDelete.has(ch.path)) {
      violations.push(`Unauthorized delete: ${ch.path}`);
    }
  }

  return {
    passed: violations.length === 0,
    worktree_head: worktreeHead,
    committed_in_worktree: worktreeHead !== order.base_commit,
    changes,
    violations,
  };
}

/**
 * Compute a deterministic structured-manifest SHA-256 over the audited change set.
 * Explicitly verifies deleted files do not exist and includes exact byte lengths + per-file SHA-256.
 */
export function computeAllowlistDigest(baseDir, changes) {
  const realBase = assertDirRealNoLinks(baseDir);
  const sorted = [...changes].sort((a, b) => a.path.localeCompare(b.path));
  const entries = [];

  for (const ch of sorted) {
    const { norm, resolved } = assertInsideRoot(realBase, ch.path);
    if (ch.kind === 'delete') {
      if (fs.existsSync(resolved)) {
        throw new Error(`Delete verification failed: file still exists at ${norm}`);
      }
      entries.push({ kind: 'delete', path: norm, size: 0, sha256: null });
    } else {
      const st = fs.lstatSync(resolved);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error(`Expected regular file at ${norm}`);
      }
      const bytes = fs.readFileSync(resolved);
      const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
      entries.push({ kind: ch.kind, path: norm, size: bytes.length, sha256 });
    }
  }

  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ version: 1, entries }))
    .digest('hex');
}

export function copyWorkspaceSnapshot(srcDir, dstDir, { skipDirs = [] } = {}) {
  const started = performance.now();
  const realSrc = assertDirRealNoLinks(srcDir);
  const skipSet = new Set(skipDirs.map((s) => (process.platform === 'win32' ? normalizeRelPath(s).toLowerCase() : normalizeRelPath(s))));
  fs.mkdirSync(dstDir, { recursive: true });
  let fileCount = 0;
  let dirCount = 0;
  let totalBytes = 0;
  const copyRec = (curSrc, curDst, relPrefix, isRoot) => {
    for (const ent of fs.readdirSync(curSrc, { withFileTypes: true })) {
      if (isRoot && ent.name === '.git') continue;
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      const key = process.platform === 'win32' ? rel.toLowerCase() : rel;
      if (skipSet.has(key)) continue;

      const srcPath = path.join(curSrc, ent.name);
      const dstPath = path.join(curDst, ent.name);
      const st = fs.lstatSync(srcPath);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing to snapshot symlink/junction: ${srcPath}`);
      }
      if (st.isDirectory()) {
        fs.mkdirSync(dstPath, { recursive: true });
        dirCount += 1;
        copyRec(srcPath, dstPath, rel, false);
      } else if (st.isFile()) {
        fs.copyFileSync(srcPath, dstPath);
        fileCount += 1;
        totalBytes += Number(st.size) || 0;
      }
    }
  };
  copyRec(realSrc, dstDir, '', true);
  return {
    file_count: fileCount,
    dir_count: dirCount,
    total_bytes: totalBytes,
    duration_ms: Math.max(0, Math.round(performance.now() - started)),
  };
}

/** Copy registered dependencies into the disposable verification snapshot. */
export function copySharedDirs({ projectRoot, snapDir, sharedDirs }) {
  const started = performance.now();
  const dirNames = [];
  let fileCount = 0;
  let dirCount = 0;
  let totalBytes = 0;
  for (const rel of sharedDirs) {
    const { norm, resolved: srcDir } = assertInsideRoot(projectRoot, rel);
    const { resolved: dstDir } = assertInsideRoot(snapDir, rel);
    if (!fs.existsSync(srcDir) || fs.existsSync(dstDir)) continue;
    const stats = copyWorkspaceSnapshot(srcDir, dstDir);
    dirNames.push(norm);
    fileCount += stats.file_count;
    dirCount += stats.dir_count + 1;
    totalBytes += stats.total_bytes;
  }
  return {
    dir_names: dirNames,
    file_count: fileCount,
    dir_count: dirCount,
    total_bytes: totalBytes,
    duration_ms: Math.max(0, Math.round(performance.now() - started)),
  };
}

export function buildSnapshotMetrics(wsStats, sharedStats = null) {
  const ws = wsStats || { file_count: 0, dir_count: 0, total_bytes: 0, duration_ms: 0 };
  const sh = sharedStats || { dir_names: [], file_count: 0, dir_count: 0, total_bytes: 0, duration_ms: 0 };
  return {
    workspace_files: ws.file_count,
    workspace_dirs: ws.dir_count,
    workspace_bytes: ws.total_bytes,
    workspace_duration_ms: ws.duration_ms,
    shared_dirs: sh.dir_names,
    shared_files: sh.file_count,
    shared_dirs_count: sh.dir_count,
    shared_bytes: sh.total_bytes,
    shared_duration_ms: sh.duration_ms,
    total_files: ws.file_count + sh.file_count,
    total_bytes: ws.total_bytes + sh.total_bytes,
    total_duration_ms: ws.duration_ms + sh.duration_ms,
  };
}

/**
 * Execute ONLY whitelisted command binaries from project.allowed_command_bins
 * inside a throwaway snapshot copy of workspaceDir so tests cannot mutate the audited candidate.
 */
export async function runVerifyCommands({
  workspaceDir,
  projectRoot = null,
  sharedReadonlyDirs = [],
  verifyCommands = [],
  allowedCommandBins = [],
  allowEmptyVerify = false,
  defaultTimeoutSec = 120,
  candidateChanges = null,
}) {
  if (!Array.isArray(verifyCommands) || verifyCommands.length === 0) {
    if (allowEmptyVerify) {
      const candidate_ref = candidateChanges && computeAllowlistDigest(workspaceDir, candidateChanges);
      return { passed: true, results: [], candidate_ref, snapshot_metrics: null };
    }
    throw new Error('verify_commands cannot be empty in implement mode unless allow_empty_verify is true');
  }

  for (let i = 0; i < verifyCommands.length; i++) {
    const spec = verifyCommands[i];
    if (!spec || !Array.isArray(spec.argv) || spec.argv.length === 0 || typeof spec.argv[0] !== 'string') {
      throw new Error(`Invalid verify_commands[${i}]: must provide non-empty argv string array`);
    }
    assertAllowedCommandBin(spec.argv[0], allowedCommandBins);
  }

  const snapDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-verify-snap-'));
  const results = [];
  let allPassed = true;
  let candidateRef = null;
  let candidateError = null;
  let snapshotMetrics = null;

  try {
    const wsStats = copyWorkspaceSnapshot(workspaceDir, snapDir, { skipDirs: sharedReadonlyDirs });
    let sharedStats = null;
    if (projectRoot && sharedReadonlyDirs.length > 0) {
      sharedStats = copySharedDirs({ projectRoot, snapDir, sharedDirs: sharedReadonlyDirs });
    }
    snapshotMetrics = buildSnapshotMetrics(wsStats, sharedStats);
    if (candidateChanges) candidateRef = computeAllowlistDigest(snapDir, candidateChanges);

    for (let i = 0; i < verifyCommands.length; i++) {
      const spec = verifyCommands[i];
      const [cmd, ...args] = spec.argv;
      const r = await runBoundedCommand({
        cmd,
        args,
        cwd: snapDir,
        timeoutSec: spec.timeout_sec || defaultTimeoutSec,
      });
      if (!r.passed) allPassed = false;
      results.push({
        name: spec.name || `verify_${i + 1}`,
        argv: spec.argv,
        ...r,
      });

      if (candidateChanges) {
        try {
          if (computeAllowlistDigest(snapDir, candidateChanges) !== candidateRef) {
            candidateError = 'A verification command changed the candidate in the snapshot';
          }
        } catch (err) {
          candidateError = `Cannot confirm the candidate in the snapshot: ${err.message}`;
        }
        if (candidateError) break;
      }
    }
  } finally {
    fs.rmSync(snapDir, { recursive: true, force: true });
  }

  return {
    passed: allPassed && !candidateError,
    results,
    candidate_ref: candidateRef,
    candidate_error: candidateError,
    snapshot_metrics: snapshotMetrics,
  };
}

export async function verifyWorkspaceCandidate({ gitExe, workspaceDir, order, project }) {
  const audit = auditWorkspace({ gitExe, workspaceDir, order });
  if (!audit.passed) return { audit, verify: { passed: false, results: [], snapshot_metrics: null } };

  const originalRef = computeAllowlistDigest(workspaceDir, audit.changes);
  const verify = await runVerifyCommands({
    workspaceDir,
    projectRoot: project.root_path,
    sharedReadonlyDirs: project.shared_readonly_dirs,
    verifyCommands: order.verify_commands,
    allowedCommandBins: project.allowed_command_bins,
    allowEmptyVerify: Boolean(order.allow_empty_verify),
    candidateChanges: audit.changes,
  });
  if (verify.passed) {
    const current = auditWorkspace({ gitExe, workspaceDir, order });
    if (!current.passed ||
        verify.candidate_ref !== originalRef ||
        computeAllowlistDigest(workspaceDir, current.changes) !== verify.candidate_ref) {
      verify.passed = false;
      verify.candidate_error = 'Workspace candidate changed during verification; run verify again';
    }
  }
  return { audit, verify };
}

/**
 * Transactionally apply verified allowlist changes to projectRoot with:
 * - baseline HEAD & per-file blob SHA-1 drift check,
 * - exclusive O_CREAT|O_EXCL ('wx') for `create` (cannot overwrite tracked OR gitignored files),
 * - automatic rollback if any mid-apply I/O or post-apply digest verification fails.
 */
export function applyVerifiedChanges({ gitExe, projectRoot, workspaceDir, order, record }) {
  const realRoot = assertDirRealNoLinks(projectRoot);
  const realWs = assertDirRealNoLinks(workspaceDir);

  if (!record || record.status !== 'verified_ready_to_apply') {
    throw new Error(`Cannot apply task '${order.task_id}': status is '${record?.status}' (must be 'verified_ready_to_apply')`);
  }
  if (!record.audit?.passed || !record.verify?.passed) {
    throw new Error(`Cannot apply task '${order.task_id}': audit or verify did not pass`);
  }

  if (!record.verify.candidate_ref || record.verify.candidate_ref !== record.candidate_ref) {
    throw new Error(`Cannot apply task '${order.task_id}': run verify again to bind the candidate to its verification result`);
  }
  const changes = record.audit.changes || [];
  const wsDigest = computeAllowlistDigest(realWs, changes);
  if (wsDigest !== record.candidate_ref) {
    throw new Error(`Workspace candidate digest drifted since verification: ${wsDigest} !== ${record.candidate_ref}`);
  }

  const targetHeadRes = runGit(gitExe, realRoot, ['rev-parse', 'HEAD']);
  if (targetHeadRes.status !== 0) {
    throw new Error(`Failed to resolve target HEAD: ${targetHeadRes.stderr}`);
  }
  const targetHead = targetHeadRes.stdout.trim();
  if (targetHead !== order.base_commit) {
    throw new Error(`Target repository HEAD drifted: expected ${order.base_commit}, found ${targetHead}`);
  }

  const baselineMap = getBaselineTreeMap(gitExe, realRoot, order.base_commit);

  // Preflight every operation & snapshot rollback backups
  const plan = [];
  for (const ch of changes) {
    const src = assertInsideRoot(realWs, ch.path);
    const dst = assertInsideRoot(realRoot, ch.path);

    if (ch.kind === 'create') {
      if (fs.existsSync(dst.resolved)) {
        throw new Error(`Refusing create: destination already exists (tracked or gitignored): ${ch.path}`);
      }
      const bytes = fs.readFileSync(src.resolved);
      plan.push({ kind: 'create', path: ch.path, dst: dst.resolved, bytes, backup: null });
    } else if (ch.kind === 'modify') {
      if (!fs.existsSync(dst.resolved)) {
        throw new Error(`Refusing modify: target file missing: ${ch.path}`);
      }
      const dstStat = fs.lstatSync(dst.resolved);
      if (dstStat.isSymbolicLink() || !dstStat.isFile()) {
        throw new Error(`Refusing modify: destination is not a regular file: ${ch.path}`);
      }
      const origBytes = fs.readFileSync(dst.resolved);
      const baseEntry = baselineMap.get(ch.path);
      if (
        !baseEntry ||
        (gitBlobSha1(origBytes) !== baseEntry.sha1 && getWorkingTreeBlobSha1(gitExe, realRoot, ch.path, origBytes) !== baseEntry.sha1)
      ) {
        throw new Error(`Target repository has local edits or drift on '${ch.path}'; refusing to overwrite`);
      }
      const bytes = fs.readFileSync(src.resolved);
      plan.push({ kind: 'modify', path: ch.path, dst: dst.resolved, bytes, backup: origBytes });
    } else if (ch.kind === 'delete') {
      let origBytes = null;
      if (fs.existsSync(dst.resolved)) {
        const dstStat = fs.lstatSync(dst.resolved);
        if (dstStat.isSymbolicLink() || !dstStat.isFile()) {
          throw new Error(`Refusing delete: destination is not a regular file: ${ch.path}`);
        }
        origBytes = fs.readFileSync(dst.resolved);
        const baseEntry = baselineMap.get(ch.path);
        if (
          !baseEntry ||
          (gitBlobSha1(origBytes) !== baseEntry.sha1 && getWorkingTreeBlobSha1(gitExe, realRoot, ch.path, origBytes) !== baseEntry.sha1)
        ) {
          throw new Error(`Target repository has local edits on '${ch.path}'; refusing delete`);
        }
      }
      plan.push({ kind: 'delete', path: ch.path, dst: dst.resolved, bytes: null, backup: origBytes });
    }
  }

  const appliedOps = [];
  const rollback = () => {
    for (let i = appliedOps.length - 1; i >= 0; i--) {
      const op = appliedOps[i];
      try {
        if (op.kind === 'create') {
          if (fs.existsSync(op.dst)) fs.unlinkSync(op.dst);
        } else if (op.kind === 'modify' || op.kind === 'delete') {
          if (op.backup !== null) {
            fs.mkdirSync(path.dirname(op.dst), { recursive: true });
            fs.writeFileSync(op.dst, op.backup);
          }
        }
      } catch {
        // Best-effort rollback per file
      }
    }
  };

  try {
    for (const op of plan) {
      if (op.kind === 'create') {
        fs.mkdirSync(path.dirname(op.dst), { recursive: true });
        fs.writeFileSync(op.dst, op.bytes, { flag: 'wx' });
        appliedOps.push(op);
      } else if (op.kind === 'modify') {
        const tmp = `${op.dst}.applytmp.${crypto.randomUUID()}`;
        fs.writeFileSync(tmp, op.bytes, { flag: 'wx' });
        try {
          fs.renameSync(tmp, op.dst);
        } catch (err) {
          if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
          throw err;
        }
        appliedOps.push(op);
      } else if (op.kind === 'delete') {
        if (fs.existsSync(op.dst)) {
          fs.unlinkSync(op.dst);
        }
        if (fs.existsSync(op.dst)) {
          throw new Error(`Delete failed: destination still exists at ${op.path}`);
        }
        appliedOps.push(op);
      }
    }

    const appliedDigest = computeAllowlistDigest(realRoot, changes);
    if (appliedDigest !== record.candidate_ref) {
      throw new Error(`Post-apply digest mismatch: ${appliedDigest} !== ${record.candidate_ref}`);
    }

    return {
      applied: true,
      applied_files: changes.map((c) => `${c.kind}:${c.path}`),
      candidate_ref: appliedDigest,
    };
  } catch (err) {
    rollback();
    throw err;
  }
}
