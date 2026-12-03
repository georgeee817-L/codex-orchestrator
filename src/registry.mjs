import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { assertDirRealNoLinks, assertInsideRoot, isContained, normalizeRelPath } from './path-guard.mjs';

const VALID_MODES = new Set(['review', 'implement', 'integrate']);

function checkGitToplevel(gitExe, realRoot) {
  if (!gitExe) return;
  const res = spawnSync(gitExe, ['-c', 'core.quotepath=false', 'rev-parse', '--show-toplevel'], {
    cwd: realRoot,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });
  if (res.error || res.status !== 0) {
    throw new Error(`Project root is not a valid git repository: ${realRoot}`);
  }
  const canonical = (p) => (fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p));
  const top = canonical(res.stdout.trim());
  const canonRoot = canonical(realRoot);
  const eq = process.platform === 'win32'
    ? top.toLowerCase() === canonRoot.toLowerCase()
    : top === canonRoot;
  if (!eq) {
    throw new Error(`Project root must be git repository toplevel (${top}), not subdirectory (${canonRoot})`);
  }
}

/**
 * Look up project_id in the approved registry, enforce allowed modes, verify
 * root_path is a real directory with no ancestor links and matches git toplevel,
 * and validate allowlist paths and command/prompt policies.
 */
export function resolveProject(projectId, mode, projectsConfig, allowedChanges = null, runtime = null) {
  if (typeof projectId !== 'string' || !projectId.trim()) {
    throw new Error('project_id is required');
  }
  if (!VALID_MODES.has(mode)) {
    throw new Error(`Unsupported mode: ${mode}`);
  }
  const entry = (projectsConfig?.projects || []).find((p) => p.project_id === projectId);
  if (!entry) {
    throw new Error(`Unknown project_id (not in registry whitelist): ${projectId}`);
  }
  const allowedModes = Array.isArray(entry.allowed_modes) ? entry.allowed_modes : ['review'];
  if (!allowedModes.includes(mode)) {
    throw new Error(`Mode '${mode}' is not allowed for project '${projectId}'`);
  }
  if (typeof entry.root_path !== 'string' || !entry.root_path.trim()) {
    throw new Error(`Invalid root_path for project '${projectId}'`);
  }
  const realRoot = assertDirRealNoLinks(entry.root_path);
  checkGitToplevel(runtime?.git_exe, realRoot);

  const allowedCommandBins = (entry.allowed_command_bins || []).map((binPath) => {
    if (typeof binPath !== 'string' || !path.isAbsolute(binPath)) {
      throw new Error(`allowed_command_bins entry must be absolute: ${binPath}`);
    }
    const resolvedBin = fs.realpathSync(binPath);
    if (!fs.statSync(resolvedBin).isFile()) {
      throw new Error(`allowed_command_bins entry is not a file: ${binPath}`);
    }
    return resolvedBin;
  });

  const allowedPromptRoots = (entry.allowed_prompt_roots || []).map((r) => assertDirRealNoLinks(r));

  const sharedReadonlyDirs = (entry.shared_readonly_dirs || []).map((rel) => {
    const norm = normalizeRelPath(rel);
    return norm;
  });

  const normalizedChanges = { modify: [], create: [], delete: [] };
  if (allowedChanges) {
    for (const bucket of ['modify', 'create', 'delete']) {
      const list = allowedChanges[bucket] ?? [];
      if (!Array.isArray(list)) {
        throw new Error(`allowed_changes.${bucket} must be an array`);
      }
      normalizedChanges[bucket] = list.map((p) => {
        const { norm } = assertInsideRoot(realRoot, p);
        return normalizeRelPath(norm);
      });
    }
  }

  return {
    project_id: entry.project_id,
    root_path: realRoot,
    allowed_modes: allowedModes,
    sandbox_mode: mode === 'review' ? 'read-only' : (entry.sandbox_mode || 'workspace-write'),
    allowed_command_bins: allowedCommandBins,
    mcp_check_argv: entry.mcp_check_argv || [],
    allowed_prompt_roots: allowedPromptRoots,
    shared_readonly_dirs: sharedReadonlyDirs,
    normalized_changes: normalizedChanges,
  };
}

export function assertAllowedCommandBin(cmdPath, allowedBins) {
  if (typeof cmdPath !== 'string' || !path.isAbsolute(cmdPath)) {
    throw new Error(`Command executable must be an absolute path: ${cmdPath}`);
  }
  const realCmd = fs.realpathSync(cmdPath);
  const matched = allowedBins.some((allowed) =>
    process.platform === 'win32'
      ? allowed.toLowerCase() === realCmd.toLowerCase()
      : allowed === realCmd
  );
  if (!matched) {
    throw new Error(`Command executable not in project allowed_command_bins: ${cmdPath}`);
  }
  return realCmd;
}

export function assertAllowedPromptFile(promptFilePath, allowedPromptRoots) {
  if (!allowedPromptRoots || allowedPromptRoots.length === 0) {
    throw new Error('Project has no allowed_prompt_roots configured; prompt_file is disallowed');
  }
  const abs = path.resolve(promptFilePath);
  const st = fs.lstatSync(abs);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`prompt_file must be a regular non-symlink file: ${promptFilePath}`);
  }
  const realFile = fs.realpathSync(abs);
  const ok = allowedPromptRoots.some((root) => isContained(root, realFile));
  if (!ok) {
    throw new Error(`prompt_file escapes allowed_prompt_roots: ${promptFilePath}`);
  }
  return realFile;
}
