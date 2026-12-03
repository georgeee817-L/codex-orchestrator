import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TASK_ID_RE = /^[A-Za-z0-9](?:[A-Za-z0-9_-]|\.(?=[A-Za-z0-9_-])){0,79}$/;

export function validateTaskId(taskId) {
  if (typeof taskId !== 'string' || !TASK_ID_RE.test(taskId)) {
    throw new Error(`Invalid task_id '${taskId}': must match ${TASK_ID_RE}`);
  }
  return taskId;
}

export function isPidAlive(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function getEmptyHooksDir(stateDir) {
  const dir = stateDir
    ? path.join(stateDir, 'empty-hooks')
    : path.join(os.tmpdir(), 'codex-orchestrator-empty-hooks');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function runGit(gitExe, cwd, gitArgs, stateDir = null) {
  const emptyHooks = getEmptyHooksDir(stateDir);
  const res = spawnSync(
    gitExe,
    [
      '-c', 'core.quotepath=false',
      '-c', `core.hooksPath=${emptyHooks}`,
      '-c', 'protocol.file.allow=never',
      ...gitArgs,
    ],
    {
      cwd,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      maxBuffer: 32 * 1024 * 1024,
    }
  );
  if (res.error) throw res.error;
  return res;
}

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

export function atomicWriteJson(filePath, data) {
  ensureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

export function taskRecordPath(stateDir, taskId) {
  validateTaskId(taskId);
  return path.join(stateDir, 'tasks', `${taskId}.json`);
}

export function readTaskRecord(stateDir, taskId) {
  const p = taskRecordPath(stateDir, taskId);
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

export function writeTaskRecord(stateDir, record) {
  validateTaskId(record.task_id);
  atomicWriteJson(taskRecordPath(stateDir, record.task_id), record);
}

export function lockFilePath(stateDir, projectId) {
  const safeProj = validateTaskId(projectId);
  return path.join(stateDir, 'locks', `${safeProj}.lock.json`);
}

export function readLockHolder(stateDir, projectId) {
  const lp = lockFilePath(stateDir, projectId);
  if (!fs.existsSync(lp)) return null;
  try {
    return JSON.parse(fs.readFileSync(lp, 'utf8'));
  } catch {
    return { corrupt: true, lock_path: lp };
  }
}

/**
 * Acquire an exclusive workspace lock via exclusive file creation.
 * Treats incomplete lock records as busy and binds ownership to a unique run_token.
 */
export function acquireWorkspaceLock(stateDir, projectId, taskId, operation = 'run') {
  validateTaskId(projectId);
  validateTaskId(taskId);
  const lp = lockFilePath(stateDir, projectId);
  ensureDir(path.dirname(lp));

  const payload = {
    project_id: projectId,
    task_id: taskId,
    operation,
    run_token: crypto.randomUUID(),
    pid: process.pid,
    codex_pid: null,
    acquired_at: new Date().toISOString(),
  };

  // Exclusive create works without hard-link support. Partial records stay locked.
  let fd;
  try {
    fd = fs.openSync(lp, 'wx', 0o600);
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    const existing = readLockHolder(stateDir, projectId);
    const existingTask = existing?.task_id ? readTaskRecord(stateDir, existing.task_id) : null;
    return {
      acquired: false,
      busy: true,
      reconcile_required: Boolean(existing?.corrupt) || existingTask?.status === 'unknown_needs_reconcile',
      holder: existing,
      lock_path: lp,
    };
  }
  try {
    fs.writeFileSync(fd, JSON.stringify(payload, null, 2));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return { acquired: true, lock_path: lp, lock: payload, run_token: payload.run_token };
}

export function updateLockPid(stateDir, projectId, taskId, runToken, codexPid) {
  const lp = lockFilePath(stateDir, projectId);
  if (!fs.existsSync(lp)) return;
  const current = JSON.parse(fs.readFileSync(lp, 'utf8'));
  if (current.task_id !== taskId || current.run_token !== runToken) return;
  atomicWriteJson(lp, { ...current, codex_pid: codexPid, updated_at: new Date().toISOString() });
}

export function releaseWorkspaceLock(stateDir, projectId, taskId, runToken) {
  const lp = lockFilePath(stateDir, projectId);
  if (!fs.existsSync(lp)) return { released: false, reason: 'not_locked' };
  const current = JSON.parse(fs.readFileSync(lp, 'utf8'));
  if (current.task_id !== taskId || current.run_token !== runToken) {
    throw new Error(`Cannot release lock held by '${current.task_id}' (${current.run_token}) from '${taskId}' (${runToken})`);
  }
  const rec = readTaskRecord(stateDir, taskId);
  if (rec?.status === 'unknown_needs_reconcile') {
    return { released: false, reason: 'unknown_needs_reconcile' };
  }
  fs.unlinkSync(lp);
  return { released: true };
}

export function forceUnlockWorkspace(stateDir, projectId, { allowCorrupt = true } = {}) {
  const lp = lockFilePath(stateDir, projectId);
  if (!fs.existsSync(lp)) return { unlocked: false, reason: 'not_locked' };
  const holder = readLockHolder(stateDir, projectId);
  if (holder?.corrupt) {
    if (!allowCorrupt) {
      throw new Error(`Lock file is corrupt: ${lp}`);
    }
    fs.unlinkSync(lp);
    return { unlocked: true, recovered_corrupt_lock: true, previous_holder: holder };
  }
  if (isPidAlive(holder?.codex_pid) || (holder?.pid && holder.pid !== process.pid && isPidAlive(holder.pid))) {
    return {
      unlocked: false,
      reason: 'holder_process_still_alive',
      holder,
    };
  }
  if (holder?.task_id) {
    const rec = readTaskRecord(stateDir, holder.task_id);
    if (rec && (rec.status === 'unknown_needs_reconcile' || rec.status === 'running')) {
      rec.status = 'failed';
      rec.reconciled_at = new Date().toISOString();
      writeTaskRecord(stateDir, rec);
    }
  }
  fs.unlinkSync(lp);
  return { unlocked: true, previous_holder: holder };
}

export function getGitStatusEntries(gitExe, repoDir, stateDir = null) {
  const res = runGit(gitExe, repoDir, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], stateDir);
  if (res.status !== 0) {
    throw new Error(`git status failed in ${repoDir}: ${res.stderr}`);
  }
  const out = res.stdout || '';
  if (!out) return [];
  const tokens = out.split('\0');
  const entries = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok) continue;
    const xy = tok.slice(0, 2);
    const p1 = tok.slice(3);
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
      const origPath = tokens[++i];
      entries.push({ xy, path: p1, orig_path: origPath });
    } else {
      entries.push({ xy, path: p1, orig_path: null });
    }
  }
  return entries;
}

export function verifyBaseCommit(gitExe, projectRoot, baseCommit, stateDir = null) {
  if (typeof baseCommit !== 'string' || !/^[0-9a-fA-F]{7,40}$/.test(baseCommit)) {
    throw new Error(`Invalid base_commit SHA: ${baseCommit}`);
  }
  const res = runGit(gitExe, projectRoot, ['rev-parse', '--verify', `${baseCommit}^{commit}`], stateDir);
  if (res.status !== 0) {
    throw new Error(`base_commit not found in ${projectRoot}: ${baseCommit}`);
  }
  return res.stdout.trim();
}

export function workspaceDirPath(stateDir, taskId, attemptSuffix = '') {
  validateTaskId(taskId);
  return path.join(stateDir, 'workspaces', `${taskId}${attemptSuffix}`);
}

/**
 * Create or reuse an isolated detached git worktree for a task.
 * Disables repository hooks via core.hooksPath and verifies git common-dir on reuse.
 */
export function prepareWorkspace({
  gitExe,
  projectRoot,
  stateDir,
  taskId,
  mode,
  baseCommit,
  reuseExisting = false,
  existingWorkspaceDir = null,
  attemptSuffix = '',
  allowDirtyTarget = false,
}) {
  validateTaskId(taskId);
  const verifiedSha = verifyBaseCommit(gitExe, projectRoot, baseCommit, stateDir);
  const dirtyEntries = getGitStatusEntries(gitExe, projectRoot, stateDir);
  if (mode === 'implement' && dirtyEntries.length > 0 && !allowDirtyTarget) {
    throw new Error(
      `Target repository has ${dirtyEntries.length} uncommitted changes; commit/stash or isolate before implement`
    );
  }

  const wsDir = existingWorkspaceDir && reuseExisting
    ? path.resolve(existingWorkspaceDir)
    : workspaceDirPath(stateDir, taskId, attemptSuffix);

  if (reuseExisting) {
    if (!fs.existsSync(wsDir)) {
      throw new Error(`Cannot reuse missing workspace: ${wsDir}`);
    }
    const headRes = runGit(gitExe, wsDir, ['rev-parse', '--verify', 'HEAD^{commit}'], stateDir);
    if (headRes.status !== 0) {
      throw new Error(`Existing workspace is not a valid git worktree: ${wsDir}`);
    }
    const canonical = (p) => (fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p));
    const projCommonRaw = runGit(gitExe, projectRoot, ['rev-parse', '--git-common-dir'], stateDir).stdout.trim();
    const projCommon = canonical(path.resolve(projectRoot, projCommonRaw));
    const wsCommonRaw = runGit(gitExe, wsDir, ['rev-parse', '--git-common-dir'], stateDir).stdout.trim();
    const wsCommon = canonical(path.resolve(wsDir, wsCommonRaw));
    const sameRepo = process.platform === 'win32'
      ? projCommon.toLowerCase() === wsCommon.toLowerCase()
      : projCommon === wsCommon;
    if (!sameRepo) {
      throw new Error(`Existing workspace belongs to another git repository: ${wsCommon} !== ${projCommon}`);
    }
    return { workspace_dir: wsDir, base_commit: verifiedSha, reused: true };
  }

  if (fs.existsSync(wsDir)) {
    throw new Error(`Workspace already exists for task '${taskId}': ${wsDir}`);
  }
  ensureDir(path.dirname(wsDir));
  const addRes = runGit(gitExe, projectRoot, ['worktree', 'add', '--detach', wsDir, verifiedSha], stateDir);
  if (addRes.status !== 0) {
    throw new Error(`git worktree add failed: ${addRes.stderr || addRes.stdout}`);
  }
  return { workspace_dir: wsDir, base_commit: verifiedSha, reused: false };
}

export function removeWorkspace({ gitExe, projectRoot, workspaceDir, stateDir = null }) {
  if (!fs.existsSync(workspaceDir)) return { removed: false };
  const res = runGit(gitExe, projectRoot, ['worktree', 'remove', '--force', workspaceDir], stateDir);
  if (res.status !== 0) {
    fs.rmSync(workspaceDir, { recursive: true, force: true });
    runGit(gitExe, projectRoot, ['worktree', 'prune'], stateDir);
  }
  return { removed: true };
}

function isCleanupEligible(rec, { includeFailed = false, targetTaskId = null }) {
  if (!rec || !rec.task_id || !rec.workspace_dir) return false;
  if (rec.status === 'running' || rec.status === 'unknown_needs_reconcile') return false;
  if (!fs.existsSync(rec.workspace_dir)) return false;

  if (targetTaskId) {
    return rec.task_id === targetTaskId;
  }
  if (rec.status === 'applied') return true;
  if (rec.mode === 'review' && ['verified_ready_to_apply', 'failed', 'timed_out', 'cancelled'].includes(rec.status)) {
    return true;
  }
  if (includeFailed && rec.mode === 'implement' && ['verify_failed', 'failed', 'timed_out', 'cancelled'].includes(rec.status)) {
    return true;
  }
  return false;
}

/**
 * Safely clean up finished/applied (and optionally failed) isolated worktrees,
 * acquiring per-project exclusive locks and running `git worktree prune`.
 * NEVER touches `running` or `unknown_needs_reconcile` tasks.
 */
export function cleanupWorkspaces({
  gitExe,
  stateDir,
  projectsConfig,
  projectId = null,
  taskId = null,
  includeFailed = false,
  dryRun = false,
}) {
  if (taskId) validateTaskId(taskId);
  if (projectId) validateTaskId(projectId);

  const tasksDir = path.join(stateDir, 'tasks');
  const candidates = [];
  if (fs.existsSync(tasksDir)) {
    for (const fname of fs.readdirSync(tasksDir)) {
      if (!fname.endsWith('.json') || fname.endsWith('.progress.json')) continue;
      let rec;
      try {
        rec = JSON.parse(fs.readFileSync(path.join(tasksDir, fname), 'utf8'));
      } catch {
        continue;
      }
      if (projectId && rec.project_id !== projectId) continue;
      if (isCleanupEligible(rec, { includeFailed, targetTaskId: taskId })) {
        candidates.push(rec);
      }
    }
  }

  // Also detect orphaned workspace directories that have no matching task record
  const wsRoot = path.join(stateDir, 'workspaces');
  const orphanDirs = [];
  if (!taskId && !projectId && fs.existsSync(wsRoot)) {
    for (const ent of fs.readdirSync(wsRoot, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const abs = path.join(wsRoot, ent.name);
      const baseTaskId = ent.name.replace(/-r\d+$/, '');
      if (!readTaskRecord(stateDir, baseTaskId)) {
        orphanDirs.push({ name: ent.name, workspace_dir: abs });
      }
    }
  }

  if (dryRun) {
    return {
      dry_run: true,
      candidates: candidates.map((c) => ({
        task_id: c.task_id,
        project_id: c.project_id,
        mode: c.mode,
        status: c.status,
        workspace_dir: c.workspace_dir,
      })),
      orphans: orphanDirs,
    };
  }

  const projectMap = new Map((projectsConfig?.projects || []).map((p) => [p.project_id, p.root_path]));
  const byProject = new Map();
  for (const rec of candidates) {
    const list = byProject.get(rec.project_id) || [];
    list.push(rec);
    byProject.set(rec.project_id, list);
  }

  const cleaned = [];
  const skippedBusy = [];

  for (const [projId, recs] of byProject.entries()) {
    const lockTask = `cleanup-${Date.now()}`;
    const lockRes = acquireWorkspaceLock(stateDir, projId, lockTask, 'cleanup');
    if (!lockRes.acquired) {
      for (const r of recs) {
        skippedBusy.push({ task_id: r.task_id, project_id: projId, reason: 'project_locked', holder: lockRes.holder });
      }
      continue;
    }
    const projectRoot = projectMap.get(projId);
    try {
      for (const cand of recs) {
        const rec = readTaskRecord(stateDir, cand.task_id);
        if (!rec || !isCleanupEligible(rec, { includeFailed, targetTaskId: taskId })) continue;
        if (projectRoot && fs.existsSync(projectRoot)) {
          removeWorkspace({ gitExe, projectRoot, workspaceDir: rec.workspace_dir, stateDir });
        } else if (fs.existsSync(rec.workspace_dir)) {
          fs.rmSync(rec.workspace_dir, { recursive: true, force: true });
        }
        rec.workspace_cleaned_at = new Date().toISOString();
        writeTaskRecord(stateDir, rec);
        cleaned.push({ task_id: rec.task_id, project_id: projId, workspace_dir: rec.workspace_dir });
      }
      if (projectRoot && fs.existsSync(projectRoot)) {
        runGit(gitExe, projectRoot, ['worktree', 'prune'], stateDir);
      }
    } finally {
      releaseWorkspaceLock(stateDir, projId, lockTask, lockRes.run_token);
    }
  }

  const cleanedOrphans = [];
  for (const orph of orphanDirs) {
    fs.rmSync(orph.workspace_dir, { recursive: true, force: true });
    cleanedOrphans.push(orph);
  }

  return {
    dry_run: false,
    cleaned,
    cleaned_orphans: cleanedOrphans,
    skipped_busy: skippedBusy,
  };
}
