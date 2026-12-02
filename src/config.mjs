import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeRuntimePolicy } from './policy.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const ORCH_ROOT = path.resolve(__dirname, '..');

function resolveConfigDir(opts) {
  if (opts?.configDir) return path.resolve(opts.configDir);
  return path.join(ORCH_ROOT, 'config');
}

function assertRegularFile(filePath, label) {
  let st;
  try {
    st = fs.statSync(filePath);
  } catch (err) {
    throw new Error(`Invalid runtime config ${label} (${filePath}): ${err.message}`);
  }
  if (!st.isFile()) {
    throw new Error(`Invalid runtime config ${label}: must be a regular file (${filePath})`);
  }
}

const SECRET_KEY_RE = /^[A-Z_][A-Z0-9_]*$/;

export function secretsEnvPath(configDir = path.join(ORCH_ROOT, 'config')) {
  return path.join(path.resolve(configDir), 'secrets.env');
}

export function readSecretsEnvMap(configDir = path.join(ORCH_ROOT, 'config')) {
  const filePath = secretsEnvPath(configDir);
  const map = new Map();
  if (!fs.existsSync(filePath)) return map;
  const raw = fs.readFileSync(filePath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (SECRET_KEY_RE.test(key) && val.length > 0) {
      map.set(key, val);
    }
  }
  return map;
}

export function writeSecretsEnvMap(map, configDir = path.join(ORCH_ROOT, 'config')) {
  const dir = path.resolve(configDir);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = secretsEnvPath(dir);
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  const lines = [
    '# Local MACA API keys (gitignored, never commit)',
    ...[...map.entries()]
      .filter(([k, v]) => SECRET_KEY_RE.test(k) && typeof v === 'string' && v.trim().length > 0)
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([k, v]) => `${k}=${v.trim().replace(/[\r\n]/g, '')}`),
    '',
  ];
  fs.writeFileSync(tmpPath, lines.join('\n'), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
  return filePath;
}

/**
 * Populate process.env from local config/secrets.env for keys not already set in the environment.
 */
export function loadLocalSecretsEnv(configDir = path.join(ORCH_ROOT, 'config')) {
  const map = readSecretsEnvMap(configDir);
  for (const [k, v] of map.entries()) {
    if (typeof process.env[k] !== 'string' || !process.env[k].trim()) {
      process.env[k] = v;
    }
  }
  return map;
}

export function loadRuntimeConfig(opts = {}) {
  const configPath = typeof opts === 'string'
    ? path.resolve(opts)
    : (opts?.configPath ? path.resolve(opts.configPath) : path.join(resolveConfigDir(opts), 'runtime.json'));
  loadLocalSecretsEnv(path.dirname(configPath));
  const raw = fs.readFileSync(configPath, 'utf8');
  const cfg = JSON.parse(raw);
  for (const key of ['node_exe', 'git_exe', 'codex_exe']) {
    if (typeof cfg[key] !== 'string' || !cfg[key].trim() || !path.isAbsolute(cfg[key])) {
      throw new Error(`Invalid runtime config: ${key} must be an absolute path`);
    }
    assertRegularFile(cfg[key], key);
  }
  const stateDir = typeof opts === 'object' && opts?.stateDir
    ? path.resolve(opts.stateDir)
    : path.resolve(cfg.state_dir || path.join(ORCH_ROOT, 'state'));
  const policy = normalizeRuntimePolicy(cfg);
  return {
    ...cfg,
    state_dir: stateDir,
    default_timeouts_sec: {
      review: Number(cfg.default_timeouts_sec?.review || 300),
      implement: Number(cfg.default_timeouts_sec?.implement || 900),
    },
    ...policy,
  };
}

export function loadProjectsConfig(opts = {}) {
  const filePath = typeof opts === 'string'
    ? path.resolve(opts)
    : (opts?.projectsPath ? path.resolve(opts.projectsPath) : path.join(resolveConfigDir(opts), 'projects.json'));
  const raw = fs.readFileSync(filePath, 'utf8');
  const cfg = JSON.parse(raw);
  if (!Array.isArray(cfg.projects)) {
    throw new Error('Invalid projects config: projects must be an array');
  }
  return cfg;
}
