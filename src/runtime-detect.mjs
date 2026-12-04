import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadRuntimeConfig, resolveDefaultConfigDir } from './config.mjs';
import { normalizeRuntimePolicy } from './policy.mjs';

function firstExistingFile(candidates) {
  for (const raw of candidates) {
    if (!raw || typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    try {
      const st = fs.statSync(trimmed);
      if (st.isFile()) return fs.realpathSync(trimmed);
    } catch {
      // ignore missing/unreadable candidate
    }
  }
  return null;
}

function locateOnPath(binaryName) {
  const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
  const res = spawnSync(cmd, [binaryName], {
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 5000,
  });
  if (res.error || res.status !== 0) return null;
  const lines = String(res.stdout || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return firstExistingFile(lines);
}

function detectGitExe() {
  const fromPath = locateOnPath('git');
  if (fromPath) return fromPath;
  const fallbacks =
    process.platform === 'win32'
      ? [
          'C:\\Program Files\\Git\\cmd\\git.exe',
          'C:\\Program Files\\Git\\mingw64\\bin\\git.exe',
          'C:\\Program Files (x86)\\Git\\cmd\\git.exe',
        ]
      : ['/usr/bin/git', '/usr/local/bin/git', '/opt/homebrew/bin/git'];
  return firstExistingFile(fallbacks);
}

let cachedRuntime = null;

/**
 * Load runtime configuration for automated tests and zero-config demos.
 *
 * - Uses local `config/runtime.json` when present (unless `MACA_TEST_SYNTHETIC_RUNTIME=1`).
 * - Falls back to a self-detected synthetic runtime on fresh clones, npx installs,
 *   and CI runners where `config/runtime.json` and Codex CLI are not installed.
 */
export function loadTestRuntime() {
  if (cachedRuntime) return cachedRuntime;

  const forceSynthetic = process.env.MACA_TEST_SYNTHETIC_RUNTIME === '1';
  const runtimePath = path.join(resolveDefaultConfigDir(), 'runtime.json');

  if (!forceSynthetic && fs.existsSync(runtimePath)) {
    const rt = loadRuntimeConfig();
    const hasRealCodex = Boolean(
      rt.codex_exe &&
        path.resolve(rt.codex_exe) !== path.resolve(rt.node_exe) &&
        fs.existsSync(rt.codex_exe)
    );
    cachedRuntime = { ...rt, has_real_codex: hasRealCodex };
    return cachedRuntime;
  }

  const nodeExe = fs.realpathSync(process.execPath);
  const gitExe = detectGitExe();
  if (!gitExe) {
    throw new Error('loadTestRuntime: unable to locate git executable on PATH or standard locations');
  }

  const detectedCodex = forceSynthetic ? null : locateOnPath('codex');
  const hasRealCodex = Boolean(detectedCodex);
  const codexExe = detectedCodex || nodeExe;

  const policy = normalizeRuntimePolicy({});
  cachedRuntime = {
    node_exe: nodeExe,
    git_exe: gitExe,
    codex_exe: codexExe,
    codex_cli_version: hasRealCodex ? 'detected' : '0.0.0-synthetic',
    has_real_codex: hasRealCodex,
    state_dir: path.join(os.tmpdir(), 'maca-test-state'),
    default_timeouts_sec: {
      review: 300,
      implement: 900,
    },
    ...policy,
  };
  return cachedRuntime;
}
