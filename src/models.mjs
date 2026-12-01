import { spawnSync } from 'node:child_process';

export const VALID_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
export const BLOCKED_EFFORTS = new Set(['ultra']);
export const MODEL_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:@/-]{0,127}$/;
const ALIAS_KEY_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ASTRA_MODEL_RE = /(?:^|-)astra(?:$|-)/i;

/**
 * Return true when a model slug belongs to the high-quota Astra tier (e.g. gpt-6.2-astra).
 */
export function isAstraModel(model) {
  return typeof model === 'string' && ASTRA_MODEL_RE.test(model.trim());
}

/**
 * Determine whether a resolved (model, reasoningEffort) pair exceeds the autonomous
 * ceiling (implement standard=sol/xhigh, deep=astra/medium, review deep=astra/high)
 * and requires local CLI user approval.
 */
export function isElevatedTier({ model, reasoningEffort }) {
  const effort = String(reasoningEffort || '').trim();
  if (effort === 'max') {
    return {
      elevated: true,
      reason: `${model || 'default-model'} with reasoning_effort='max'`,
    };
  }
  if (isAstraModel(model) && effort === 'xhigh') {
    return {
      elevated: true,
      reason: `${model} with reasoning_effort='xhigh'`,
    };
  }
  return { elevated: false, reason: null };
}

export const DEFAULT_MODEL_ALIASES = Object.freeze({
  sol: 'gpt-6.2-sol',
  astra: 'gpt-6.2-astra',
  terra: 'gpt-6.1-terra',
  luna: 'gpt-6-luna',
  'sol-6.2': 'gpt-6.2-sol',
  'astra-6.2': 'gpt-6.2-astra',
});

/**
 * Validate reasoning effort against allowed bounds and block `ultra` by policy.
 */
export function assertValidEffort(rawEffort, context = '') {
  const effort = String(rawEffort ?? '').trim();
  if (BLOCKED_EFFORTS.has(effort)) {
    throw new Error(
      `Reasoning effort '${effort}' is disabled by orchestrator policy to prevent automatic subagent delegation and unexpected quota burn; max allowed is 'max'${context ? ` (${context})` : ''}`
    );
  }
  if (!VALID_EFFORTS.has(effort)) {
    throw new Error(`Invalid reasoning_effort '${effort}'${context ? ` in ${context}` : ''}`);
  }
  return effort;
}

/**
 * Validate a Codex model slug and block flag-like or multiline injections.
 */
export function validateModelSlug(rawModel) {
  if (typeof rawModel !== 'string') {
    throw new Error('Invalid model: must be a non-empty string');
  }
  const trimmed = rawModel.trim();
  if (!trimmed || !MODEL_SLUG_RE.test(trimmed)) {
    throw new Error(
      `Invalid model slug '${rawModel}': must match ${MODEL_SLUG_RE} and cannot start with '-' or contain whitespace`
    );
  }
  return trimmed;
}

/**
 * Merge and validate model aliases on top of DEFAULT_MODEL_ALIASES.
 */
export function normalizeModelAliases(rawAliases) {
  const out = { ...DEFAULT_MODEL_ALIASES };
  if (rawAliases === undefined || rawAliases === null) {
    return out;
  }
  if (typeof rawAliases !== 'object' || Array.isArray(rawAliases)) {
    throw new Error('Invalid model_aliases: must be a plain object');
  }
  for (const [rawKey, rawTarget] of Object.entries(rawAliases)) {
    const key = String(rawKey).trim().toLowerCase();
    if (!key || !ALIAS_KEY_RE.test(key)) {
      throw new Error(`Invalid model alias '${rawKey}': must match ${ALIAS_KEY_RE}`);
    }
    out[key] = validateModelSlug(String(rawTarget ?? ''));
  }
  return out;
}

/**
 * Resolve an optional model alias or slug, returning null when unset.
 */
export function resolveModelAlias(rawModel, aliases = DEFAULT_MODEL_ALIASES) {
  if (rawModel === undefined || rawModel === null) return null;
  const trimmed = String(rawModel).trim();
  if (!trimmed) return null;
  const mapped = aliases?.[trimmed.toLowerCase()];
  return validateModelSlug(mapped || trimmed);
}

/**
 * Parse raw `codex debug models` stdout into compact, sorted model descriptors.
 */
export function parseCodexModelsJson(rawText, { includeHidden = false } = {}) {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    return { ok: false, error: 'empty_output' };
  }
  const idx = rawText.indexOf('{');
  if (idx < 0) {
    return { ok: false, error: 'no_json_object' };
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText.slice(idx));
  } catch (err) {
    return { ok: false, error: `invalid_json: ${err.message}` };
  }
  if (!Array.isArray(parsed?.models)) {
    return { ok: false, error: 'missing_models_array' };
  }

  const allMapped = [];
  for (const m of parsed.models) {
    if (!m || typeof m.slug !== 'string' || !m.slug.trim()) continue;
    const levels = Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels : [];
    const efforts = levels.map((r) => (typeof r === 'string' ? r : r?.effort)).filter(Boolean);
    allMapped.push({
      slug: m.slug.trim(),
      display_name: m.display_name || m.slug.trim(),
      description: m.description || '',
      visibility: m.visibility || 'list',
      priority: Number.isFinite(Number(m.priority)) ? Number(m.priority) : 999,
      supported_in_api: Boolean(m.supported_in_api),
      context_window: Number.isFinite(Number(m.context_window)) ? Number(m.context_window) : null,
      default_reasoning_level: m.default_reasoning_level || null,
      supported_reasoning_levels: efforts.filter((e) => VALID_EFFORTS.has(e)),
      blocked_reasoning_levels: efforts.filter((e) => BLOCKED_EFFORTS.has(e)),
    });
  }

  allMapped.sort((a, b) => (a.priority - b.priority) || a.slug.localeCompare(b.slug));
  const hiddenCount = allMapped.filter((m) => m.visibility !== 'list').length;
  const models = includeHidden ? allMapped : allMapped.filter((m) => m.visibility === 'list');

  return {
    ok: true,
    total_count: allMapped.length,
    hidden_count: hiddenCount,
    models,
  };
}

function summarizeRunError(res) {
  if (res.error) return String(res.error.message || res.error).slice(0, 200);
  const combined = `${res.stderr || ''}\n${res.stdout || ''}`.trim();
  if (!combined) return `exit_code_${res.status ?? -1}`;
  return combined.slice(0, 200);
}

/**
 * Query live Codex CLI model catalog with automatic fallback to `--bundled`.
 */
export function discoverCodexModels({
  runtime,
  includeHidden = false,
  bundledOnly = false,
  timeoutMs = 10000,
}) {
  const blockedEfforts = Array.from(BLOCKED_EFFORTS);
  if (!runtime?.codex_exe) {
    return {
      ok: false,
      source: 'unavailable',
      total_count: 0,
      hidden_count: 0,
      models: [],
      blocked_efforts: blockedEfforts,
      live_error: null,
      error: 'missing_codex_exe',
    };
  }

  const runQuery = (extraArgs) =>
    spawnSync(
      runtime.codex_exe,
      [...(runtime.codex_prefix_args || []), 'debug', 'models', ...extraArgs],
      {
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: timeoutMs,
      }
    );

  let liveError = null;
  if (!bundledOnly) {
    const liveRes = runQuery([]);
    if (!liveRes.error && liveRes.status === 0) {
      const parsedLive = parseCodexModelsJson(liveRes.stdout, { includeHidden });
      if (parsedLive.ok) {
        return {
          ok: true,
          source: 'live',
          ...parsedLive,
          blocked_efforts: blockedEfforts,
          live_error: null,
        };
      }
      liveError = parsedLive.error;
    } else {
      liveError = summarizeRunError(liveRes);
    }
  }

  const bundledRes = runQuery(['--bundled']);
  if (!bundledRes.error && bundledRes.status === 0) {
    const parsedBundled = parseCodexModelsJson(bundledRes.stdout, { includeHidden });
    if (parsedBundled.ok) {
      return {
        ok: true,
        source: bundledOnly ? 'bundled' : 'bundled_fallback',
        ...parsedBundled,
        blocked_efforts: blockedEfforts,
        live_error: liveError,
      };
    }
    return {
      ok: false,
      source: 'unavailable',
      total_count: 0,
      hidden_count: 0,
      models: [],
      blocked_efforts: blockedEfforts,
      live_error: liveError,
      error: parsedBundled.error,
    };
  }

  return {
    ok: false,
    source: 'unavailable',
    total_count: 0,
    hidden_count: 0,
    models: [],
    blocked_efforts: blockedEfforts,
    live_error: liveError,
    error: summarizeRunError(bundledRes),
  };
}
