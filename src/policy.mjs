export function booleanFlag(value, field) {
  if (value === undefined) return false;
  if (typeof value !== 'boolean') throw new Error(field + ' must be a boolean');
  return value;
}

import fs from 'node:fs';
import path from 'node:path';
import { CLAUDE_TIER_DEFAULTS } from './adapters/claude-code.mjs';
import { DEEPSEEK_TIER_DEFAULTS } from './adapters/deepseek-harness.mjs';
import { DSH_TIER_DEFAULTS } from './adapters/dsh-cli.mjs';
import { DEFAULT_ADAPTER_ID, normalizeAdapterId } from './adapters/index.mjs';
import { resolveOpenAiCompatConfig } from './adapters/openai-compat.mjs';
import {
  assertValidEffort,
  BLOCKED_EFFORTS,
  DEFAULT_MODEL_ALIASES,
  isAstraModel,
  isElevatedTier,
  normalizeModelAliases,
  resolveModelAlias,
  VALID_EFFORTS,
  validateModelSlug,
} from './models.mjs';
import { atomicWriteJson } from './workspace-manager.mjs';

export {
  assertValidEffort,
  BLOCKED_EFFORTS,
  DEFAULT_MODEL_ALIASES,
  isAstraModel,
  isElevatedTier,
  normalizeModelAliases,
  resolveModelAlias,
  VALID_EFFORTS,
  validateModelSlug,
};

export const VALID_AUTH_PRIMARIES = new Set(['chatgpt', 'api_key']);
export const VALID_AUTH_MODES = new Set(['auto', 'chatgpt', 'api_key']);

export const ROLE_PRESETS = Object.freeze({
  'gpt-lead-deepseek-exec': Object.freeze({
    controller: 'codex',
    reviewer: Object.freeze({ adapter: 'controller_self', provider: null, model: null }),
    executor: Object.freeze({ adapter: 'dsh-cli', provider: null, model: 'deepseek-reasoner' }),
  }),
  'gpt-lead-deepseek-api': Object.freeze({
    controller: 'codex',
    reviewer: Object.freeze({ adapter: 'controller_self', provider: null, model: null }),
    executor: Object.freeze({ adapter: 'openai-compat', provider: 'deepseek', model: 'deepseek-reasoner' }),
  }),
  'claude-lead-codex-exec': Object.freeze({
    controller: 'claude',
    reviewer: Object.freeze({ adapter: 'controller_self', provider: null, model: null }),
    executor: Object.freeze({ adapter: 'codex-cli', provider: null, model: 'gpt-6.2-sol', reasoning_effort: 'xhigh' }),
  }),
  'antigravity-lead-gpt-exec': Object.freeze({
    controller: 'antigravity',
    reviewer: Object.freeze({ adapter: 'codex-cli', provider: null, model: 'gpt-6.2-astra', reasoning_effort: 'medium' }),
    executor: Object.freeze({ adapter: 'codex-cli', provider: null, model: 'gpt-6.2-sol', reasoning_effort: 'xhigh' }),
  }),
  'antigravity-lead-deepseek-exec': Object.freeze({
    controller: 'antigravity',
    reviewer: Object.freeze({ adapter: 'codex-cli', provider: null, model: 'gpt-6.2-astra', reasoning_effort: 'medium' }),
    executor: Object.freeze({ adapter: 'dsh-cli', provider: null, model: 'deepseek-reasoner' }),
  }),
});

export function resolveRoleBinding(runtime = {}) {
  const raw = runtime?.roles;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  let base = {
    preset: null,
    controller: 'antigravity',
    reviewer: null,
    executor: null,
  };
  if (raw.preset !== undefined && raw.preset !== null && String(raw.preset).trim() !== '') {
    const presetName = String(raw.preset).trim();
    const presetObj = ROLE_PRESETS[presetName];
    if (!presetObj) {
      throw new Error(`Unknown roles.preset '${presetName}': expected one of ${Object.keys(ROLE_PRESETS).join(', ')}`);
    }
    base = {
      preset: presetName,
      controller: presetObj.controller,
      reviewer: { ...presetObj.reviewer },
      executor: { ...presetObj.executor },
    };
  }
  const mergeSlot = (slotRaw, fallback, allowVirtual) => {
    if (!slotRaw && !fallback) return null;
    const src = slotRaw || {};
    const adapter = src.adapter !== undefined && src.adapter !== null
      ? normalizeAdapterId(src.adapter, { allowVirtual })
      : (fallback?.adapter || DEFAULT_ADAPTER_ID);
    return {
      adapter,
      provider: src.provider !== undefined ? (src.provider ? String(src.provider).trim().toLowerCase() : null) : (fallback?.provider ?? null),
      model: src.model !== undefined ? (src.model ? String(src.model).trim() : null) : (fallback?.model ?? null),
      reasoning_effort: src.reasoning_effort !== undefined ? src.reasoning_effort : (fallback?.reasoning_effort ?? null),
    };
  };
  return {
    preset: base.preset,
    controller: typeof raw.controller === 'string' && raw.controller.trim() ? raw.controller.trim() : base.controller,
    reviewer: mergeSlot(raw.reviewer, base.reviewer, true),
    executor: mergeSlot(raw.executor, base.executor, false),
  };
}

export const DEFAULT_PROFILES = Object.freeze({
  light: Object.freeze({
    model: 'gpt-6.2-sol',
    reasoning_effort: 'high',
    reasoning_summary: 'concise',
    timeouts_sec: Object.freeze({ review: 240, implement: 420 }),
    review: Object.freeze({
      model: 'gpt-6.2-astra',
      reasoning_effort: 'medium',
      reasoning_summary: 'concise',
    }),
    implement: Object.freeze({
      model: 'gpt-6.2-sol',
      reasoning_effort: 'high',
      reasoning_summary: 'concise',
    }),
  }),
  standard: Object.freeze({
    model: 'gpt-6.2-sol',
    reasoning_effort: 'xhigh',
    reasoning_summary: 'detailed',
    timeouts_sec: Object.freeze({ review: 360, implement: 720 }),
    review: Object.freeze({
      model: 'gpt-6.2-astra',
      reasoning_effort: 'medium',
      reasoning_summary: 'detailed',
    }),
    implement: Object.freeze({
      model: 'gpt-6.2-sol',
      reasoning_effort: 'xhigh',
      reasoning_summary: 'detailed',
    }),
  }),
  deep: Object.freeze({
    model: 'gpt-6.2-astra',
    reasoning_effort: 'high',
    reasoning_summary: 'detailed',
    timeouts_sec: Object.freeze({ review: 480, implement: 900 }),
    review: Object.freeze({
      model: 'gpt-6.2-astra',
      reasoning_effort: 'high',
      reasoning_summary: 'detailed',
    }),
    implement: Object.freeze({
      model: 'gpt-6.2-astra',
      reasoning_effort: 'medium',
      reasoning_summary: 'detailed',
    }),
  }),
});

export const DEFAULT_AUTH = Object.freeze({
  primary: 'chatgpt',
  allow_api_key_fallback: false,
  api_key_env_var: 'OPENAI_API_KEY',
});

export const DEFAULT_QUOTA = Object.freeze({
  default_cooldown_sec: 900,
  require_elevated_approval: true,
  max_deep_runs_24h: 4,
  max_launches_per_task: null,
  allowed_profiles: null,
  sample_account_window: false,
});

const ENV_VAR_RE = /^[A-Z_][A-Z0-9_]*$/;
const MIN_COOLDOWN_SEC = 60;
const MAX_COOLDOWN_SEC = 21600;
const MAX_DEEP_RUNS_LIMIT = 100;
const MAX_LAUNCHES_LIMIT = 20;
const MAX_RECENT_RUNS = 200;
const DAY_MS = 24 * 60 * 60 * 1000;

function cloneDefaultProfiles() {
  const out = {};
  for (const [name, p] of Object.entries(DEFAULT_PROFILES)) {
    out[name] = {
      model: p.model,
      reasoning_effort: p.reasoning_effort,
      reasoning_summary: p.reasoning_summary,
      timeouts_sec: { ...p.timeouts_sec },
      review: { ...p.review },
      implement: { ...p.implement },
    };
  }
  return out;
}

function normalizeModeProfile(rawMode, fallback, modelAliases, label) {
  if (rawMode !== undefined && rawMode !== null && (typeof rawMode !== 'object' || Array.isArray(rawMode))) {
    throw new Error(`Invalid ${label}: must be an object`);
  }
  const src = rawMode || {};
  const adapter = src.adapter !== undefined && src.adapter !== null
    ? normalizeAdapterId(src.adapter, { allowVirtual: label.includes('review') })
    : (fallback.adapter ?? null);
  const provider = src.provider !== undefined && src.provider !== null && String(src.provider).trim() !== ''
    ? String(src.provider).trim().toLowerCase()
    : (fallback.provider ?? null);
  const effort = src.reasoning_effort !== undefined && src.reasoning_effort !== null
    ? assertValidEffort(src.reasoning_effort, label)
    : fallback.reasoning_effort;
  const model = src.model !== undefined
    ? resolveModelAlias(src.model, modelAliases)
    : fallback.model;
  const reasoningSummary = src.reasoning_summary !== undefined && src.reasoning_summary !== null
    ? String(src.reasoning_summary)
    : fallback.reasoning_summary;
  return { adapter, provider, model, reasoning_effort: effort, reasoning_summary: reasoningSummary };
}

/**
 * Normalize and validate runtime policy fields (profiles, auth, quota) with safe defaults.
 */
export function normalizeRuntimePolicy(cfg = {}) {
  const modelAliases = normalizeModelAliases(cfg?.model_aliases);
  const profiles = cloneDefaultProfiles();
  if (cfg?.profiles && typeof cfg.profiles === 'object' && !Array.isArray(cfg.profiles)) {
    for (const [name, raw] of Object.entries(cfg.profiles)) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error(`Invalid profile '${name}': must be an object`);
      }
      const base = profiles[name] || {
        model: null,
        reasoning_effort: 'high',
        reasoning_summary: 'detailed',
        timeouts_sec: { review: 300, implement: 600 },
        review: { model: null, reasoning_effort: 'high', reasoning_summary: 'detailed' },
        implement: { model: null, reasoning_effort: 'high', reasoning_summary: 'detailed' },
      };
      const adapter = raw.adapter !== undefined && raw.adapter !== null
        ? normalizeAdapterId(raw.adapter)
        : (base.adapter ?? null);
      const effort = raw.reasoning_effort !== undefined && raw.reasoning_effort !== null
        ? assertValidEffort(raw.reasoning_effort, `profile '${name}'`)
        : base.reasoning_effort;
      const model = raw.model !== undefined
        ? resolveModelAlias(raw.model, modelAliases)
        : base.model;
      const summary = raw.reasoning_summary !== undefined && raw.reasoning_summary !== null
        ? String(raw.reasoning_summary)
        : base.reasoning_summary;
      const hasFlatOverride = raw.adapter !== undefined || raw.model !== undefined || raw.reasoning_effort !== undefined || raw.reasoning_summary !== undefined;
      const reviewBase = hasFlatOverride && raw.review === undefined
        ? { adapter, model, reasoning_effort: effort, reasoning_summary: summary }
        : (base.review || { adapter, model, reasoning_effort: effort, reasoning_summary: summary });
      const implBase = hasFlatOverride && raw.implement === undefined
        ? { adapter, model, reasoning_effort: effort, reasoning_summary: summary }
        : (base.implement || { adapter, model, reasoning_effort: effort, reasoning_summary: summary });
      profiles[name] = {
        adapter,
        model,
        reasoning_effort: effort,
        reasoning_summary: summary,
        timeouts_sec: {
          review: Number(raw.timeouts_sec?.review ?? base.timeouts_sec.review),
          implement: Number(raw.timeouts_sec?.implement ?? base.timeouts_sec.implement),
        },
        review: normalizeModeProfile(raw.review, reviewBase, modelAliases, `profile '${name}'.review`),
        implement: normalizeModeProfile(raw.implement, implBase, modelAliases, `profile '${name}'.implement`),
      };
    }
  }

  const rawAuth = cfg?.auth || {};
  const primary = rawAuth.primary !== undefined && rawAuth.primary !== null
    ? String(rawAuth.primary)
    : DEFAULT_AUTH.primary;
  if (!VALID_AUTH_PRIMARIES.has(primary)) {
    throw new Error(`Invalid auth.primary '${primary}': expected 'chatgpt' or 'api_key'`);
  }
  const allowFallback = rawAuth.allow_api_key_fallback !== undefined
    ? booleanFlag(rawAuth.allow_api_key_fallback, 'allow_api_key_fallback')
    : DEFAULT_AUTH.allow_api_key_fallback;
  const envVar = rawAuth.api_key_env_var !== undefined && rawAuth.api_key_env_var !== null
    ? String(rawAuth.api_key_env_var).trim()
    : DEFAULT_AUTH.api_key_env_var;
  if (!ENV_VAR_RE.test(envVar)) {
    throw new Error(`Invalid auth.api_key_env_var '${envVar}': must match ${ENV_VAR_RE}`);
  }

  const rawQuota = cfg?.quota || {};
  const cooldownSec = rawQuota.default_cooldown_sec !== undefined && rawQuota.default_cooldown_sec !== null
    ? Number(rawQuota.default_cooldown_sec)
    : DEFAULT_QUOTA.default_cooldown_sec;
  if (!Number.isFinite(cooldownSec) || cooldownSec < MIN_COOLDOWN_SEC || cooldownSec > MAX_COOLDOWN_SEC) {
    throw new Error(
      `Invalid quota.default_cooldown_sec '${rawQuota.default_cooldown_sec}': must be between ${MIN_COOLDOWN_SEC} and ${MAX_COOLDOWN_SEC}`
    );
  }
  const requireElevatedApproval = rawQuota.require_elevated_approval !== undefined
    ? booleanFlag(rawQuota.require_elevated_approval, 'require_elevated_approval')
    : DEFAULT_QUOTA.require_elevated_approval;
  const maxDeepRuns24h = rawQuota.max_deep_runs_24h !== undefined && rawQuota.max_deep_runs_24h !== null
    ? Number(rawQuota.max_deep_runs_24h)
    : DEFAULT_QUOTA.max_deep_runs_24h;
  if (!Number.isInteger(maxDeepRuns24h) || maxDeepRuns24h < 0 || maxDeepRuns24h > MAX_DEEP_RUNS_LIMIT) {
    throw new Error(
      `Invalid quota.max_deep_runs_24h '${rawQuota.max_deep_runs_24h}': must be an integer between 0 and ${MAX_DEEP_RUNS_LIMIT}`
    );
  }

  let maxLaunchesPerTask = DEFAULT_QUOTA.max_launches_per_task;
  if (rawQuota.max_launches_per_task !== undefined && rawQuota.max_launches_per_task !== null) {
    if (typeof rawQuota.max_launches_per_task !== 'number' || !Number.isInteger(rawQuota.max_launches_per_task) ||
        rawQuota.max_launches_per_task < 1 || rawQuota.max_launches_per_task > MAX_LAUNCHES_LIMIT) {
      throw new Error(
        `Invalid quota.max_launches_per_task '${rawQuota.max_launches_per_task}': must be null or an integer between 1 and ${MAX_LAUNCHES_LIMIT}`
      );
    }
    maxLaunchesPerTask = rawQuota.max_launches_per_task;
  }

  let allowedProfiles = DEFAULT_QUOTA.allowed_profiles;
  if (rawQuota.allowed_profiles !== undefined && rawQuota.allowed_profiles !== null) {
    if (!Array.isArray(rawQuota.allowed_profiles) || rawQuota.allowed_profiles.length === 0) {
      throw new Error('Invalid quota.allowed_profiles: must be null or a non-empty array of profile names');
    }
    const dedup = [];
    const seen = new Set();
    for (const rawName of rawQuota.allowed_profiles) {
      if (typeof rawName !== 'string' || !rawName.trim()) {
        throw new Error(`Invalid quota.allowed_profiles entry '${rawName}': must be a non-empty string`);
      }
      const name = rawName.trim();
      if (!Object.prototype.hasOwnProperty.call(profiles, name)) {
        throw new Error(
          `Invalid quota.allowed_profiles entry '${name}': unknown profile (expected one of ${Object.keys(profiles).join(', ')})`
        );
      }
      if (!seen.has(name)) {
        seen.add(name);
        dedup.push(name);
      }
    }
    allowedProfiles = dedup;
  }

  const sampleAccountWindow = rawQuota.sample_account_window !== undefined
    ? booleanFlag(rawQuota.sample_account_window, 'sample_account_window')
    : DEFAULT_QUOTA.sample_account_window;

  return {
    profiles,
    model_aliases: modelAliases,
    auth: {
      primary,
      allow_api_key_fallback: allowFallback,
      api_key_env_var: envVar,
    },
    quota: {
      default_cooldown_sec: cooldownSec,
      require_elevated_approval: requireElevatedApproval,
      max_deep_runs_24h: maxDeepRuns24h,
      max_launches_per_task: maxLaunchesPerTask,
      allowed_profiles: allowedProfiles,
      sample_account_window: sampleAccountWindow,
    },
  };
}

/**
 * Resolve effective per-task Codex launch cap and requested order cap.
 * Policy cap is a hard ceiling that orders cannot exceed.
 */
export function resolveTaskLaunchLimit({ policy, order = {}, existing = null }) {
  let requestedCap = null;
  if (order.max_launches !== undefined && order.max_launches !== null) {
    if (typeof order.max_launches !== 'number' || !Number.isInteger(order.max_launches) ||
        order.max_launches < 1 || order.max_launches > MAX_LAUNCHES_LIMIT) {
      throw new Error(
        `Invalid order.max_launches '${order.max_launches}': must be null or an integer between 1 and ${MAX_LAUNCHES_LIMIT}`
      );
    }
    requestedCap = order.max_launches;
  } else if (Number.isInteger(existing?.requested_max_launches) && existing.requested_max_launches >= 1) {
    requestedCap = existing.requested_max_launches;
  } else if (Number.isInteger(existing?.max_launches) && existing.max_launches >= 1) {
    requestedCap = existing.max_launches;
  }

  const policyCap = Number.isInteger(policy?.quota?.max_launches_per_task)
    ? policy.quota.max_launches_per_task
    : null;
  let effectiveLimit = null;
  if (policyCap !== null && requestedCap !== null) {
    effectiveLimit = Math.min(policyCap, requestedCap);
  } else if (policyCap !== null) {
    effectiveLimit = policyCap;
  } else if (requestedCap !== null) {
    effectiveLimit = requestedCap;
  }

  return {
    limit: effectiveLimit,
    requested_limit: requestedCap,
    policy_limit: policyCap,
  };
}

const EFFORT_RANK = Object.freeze({
  minimal: 0,
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
  max: 5,
});

/**
 * Return true when a run consumes the 24h heavy deep/Astra budget
 * (profile='deep', or Astra-class model at reasoning_effort >= 'high').
 * Routine Astra medium/low reviews do not burn the heavy deep budget.
 */
export function isDeepQuotaRun({ profile, model, reasoningEffort }) {
  if (profile === 'deep') return true;
  if (!isAstraModel(model)) return false;
  const rank = EFFORT_RANK[String(reasoningEffort || '').trim()] ?? -1;
  return rank >= EFFORT_RANK.high;
}

/**
 * Enforce quota.allowed_profiles hard boundary against both profile name and mode-specific model/effort overrides.
 */
export function checkAllowedProfile({ policy, resolvedProfile, mode = 'review' }) {
  const allowed = policy?.quota?.allowed_profiles;
  if (!Array.isArray(allowed)) {
    return { allowed: true, reason: null, allowed_profiles: null };
  }
  const profileName = resolvedProfile?.profile || null;
  if (!profileName || !allowed.includes(profileName)) {
    return {
      allowed: false,
      reason: profileName
        ? `Profile '${profileName}' is not permitted by quota.allowed_profiles (${allowed.join(', ')})`
        : `An explicit profile in quota.allowed_profiles (${allowed.join(', ')}) is required`,
      allowed_profiles: allowed,
    };
  }
  const activeMode = mode === 'implement' ? 'implement' : 'review';
  const allowedModels = new Set();
  let maxAllowedEffortRank = -1;
  for (const name of allowed) {
    const p = policy.profiles?.[name];
    if (!p) continue;
    const mp = p[activeMode] || p;
    if (mp.model) allowedModels.add(mp.model);
    const rank = EFFORT_RANK[mp.reasoning_effort] ?? -1;
    if (rank > maxAllowedEffortRank) maxAllowedEffortRank = rank;
  }
  if (allowedModels.size > 0 && resolvedProfile?.model && !allowedModels.has(resolvedProfile.model)) {
    return {
      allowed: false,
      reason: `Model '${resolvedProfile.model}' is not permitted for ${activeMode} by quota.allowed_profiles (${allowed.join(', ')})`,
      allowed_profiles: allowed,
    };
  }
  const effRank = EFFORT_RANK[resolvedProfile?.reasoning_effort] ?? -1;
  if (maxAllowedEffortRank >= 0 && effRank > maxAllowedEffortRank) {
    return {
      allowed: false,
      reason: `Reasoning effort '${resolvedProfile.reasoning_effort}' exceeds ${activeMode} limit of quota.allowed_profiles (${allowed.join(', ')})`,
      allowed_profiles: allowed,
    };
  }
  return { allowed: true, reason: null, allowed_profiles: allowed };
}

/**
 * Resolve execution capability profile and explicit order overrides (mode-aware for review vs implement).
 */
export function resolveExecutionProfile({ runtime = {}, order = {} }) {
  const policy = normalizeRuntimePolicy(runtime);
  const mode = order.mode === 'implement' ? 'implement' : 'review';
  const profileName = order.profile ? String(order.profile) : null;
  let selectedProfile = null;
  if (profileName) {
    selectedProfile = policy.profiles[profileName];
    if (!selectedProfile) {
      throw new Error(
        `Unknown profile '${profileName}': expected one of ${Object.keys(policy.profiles).join(', ')}`
      );
    }
  }
  const modeProfile = selectedProfile ? (selectedProfile[mode] || selectedProfile) : null;
  const roleBinding = resolveRoleBinding(runtime);
  const roleSlot = roleBinding ? (mode === 'review' ? roleBinding.reviewer : roleBinding.executor) : null;
  const hasExplicitProfileAdapter = Boolean(modeProfile?.adapter || selectedProfile?.adapter);

  // Resolve adapter FIRST: order > explicit profile adapter > role preset/slot > default codex-cli
  const rawAdapter =
    order.adapter !== undefined && order.adapter !== null && String(order.adapter).trim() !== ''
      ? order.adapter
      : (modeProfile?.adapter ?? selectedProfile?.adapter ?? roleSlot?.adapter ?? DEFAULT_ADAPTER_ID);

  const adapter = normalizeAdapterId(rawAdapter, { allowVirtual: mode === 'review' });
  const provider =
    order.provider !== undefined && order.provider !== null && String(order.provider).trim() !== ''
      ? String(order.provider).trim().toLowerCase()
      : (modeProfile?.provider ?? roleSlot?.provider ?? (adapter === 'openai-compat' ? (runtime?.adapters?.openai_compat?.default_provider || 'deepseek') : null));

  let model;
  if (order.model !== undefined && order.model !== null && String(order.model).trim() !== '') {
    model = resolveModelAlias(order.model, policy.model_aliases);
  } else if (adapter === 'controller_self') {
    model = null;
  } else if (adapter === 'openai-compat') {
    const compatCfg = resolveOpenAiCompatConfig(runtime, provider, profileName);
    model = (!hasExplicitProfileAdapter && roleSlot?.model && !profileName) ? roleSlot.model : (compatCfg.default_tier_model || roleSlot?.model);
  } else if (adapter === 'deepseek-harness' && (modeProfile?.adapter || selectedProfile?.adapter) !== 'deepseek-harness') {
    model = DEEPSEEK_TIER_DEFAULTS[profileName]?.model || roleSlot?.model || 'deepseek-reasoner';
  } else if (adapter === 'dsh-cli' && (modeProfile?.adapter || selectedProfile?.adapter) !== 'dsh-cli') {
    model = DSH_TIER_DEFAULTS[profileName]?.model || roleSlot?.model || 'deepseek-reasoner';
  } else if (adapter === 'claude-code' && (modeProfile?.adapter || selectedProfile?.adapter) !== 'claude-code') {
    model = CLAUDE_TIER_DEFAULTS[profileName]?.model || roleSlot?.model || 'claude-sonnet-4-6';
  } else if (!hasExplicitProfileAdapter && roleSlot?.model) {
    model = resolveModelAlias(roleSlot.model, policy.model_aliases);
  } else {
    model =
      modeProfile?.model ??
      selectedProfile?.model ??
      (adapter === 'deepseek-harness' || adapter === 'dsh-cli' ? 'deepseek-reasoner' : null);
  }

  const rawEffort = order.reasoning_effort !== undefined && order.reasoning_effort !== null
    ? order.reasoning_effort
    : ((!hasExplicitProfileAdapter && roleSlot?.reasoning_effort) || modeProfile?.reasoning_effort || selectedProfile?.reasoning_effort || runtime.default_reasoning_effort || 'high');
  const reasoningEffort = assertValidEffort(rawEffort);

  const reasoningSummary = order.reasoning_summary !== undefined && order.reasoning_summary !== null
    ? String(order.reasoning_summary)
    : (modeProfile?.reasoning_summary || selectedProfile?.reasoning_summary || runtime.default_reasoning_summary || 'detailed');

  const fallbackTimeout = mode === 'implement' ? 900 : 300;
  const timeoutSec = order.timeout_sec !== undefined && order.timeout_sec !== null
    ? Number(order.timeout_sec)
    : Number(selectedProfile?.timeouts_sec?.[mode] ?? runtime.default_timeouts_sec?.[mode] ?? fallbackTimeout);

  const elev = adapter === 'codex-cli' ? isElevatedTier({ model, reasoningEffort }) : { elevated: false, reason: null };

  return {
    adapter,
    provider,
    profile: profileName,
    model,
    reasoning_effort: reasoningEffort,
    reasoning_summary: reasoningSummary,
    timeout_sec: timeoutSec,
    elevated: elev.elevated,
    elevated_reason: elev.reason,
  };
}

/**
 * Determine authentication strategy without exposing or logging API key secrets.
 */
export function resolveAuthStrategy({ runtime = {}, order = {}, quotaStatus = null, env = process.env }) {
  const policy = normalizeRuntimePolicy(runtime);
  const auth = policy.auth;
  const authMode = order.auth_mode !== undefined && order.auth_mode !== null
    ? String(order.auth_mode)
    : 'auto';

  if (!VALID_AUTH_MODES.has(authMode)) {
    throw new Error(`Invalid auth_mode '${authMode}': expected 'auto', 'chatgpt', or 'api_key'`);
  }

  const rawKey = env?.[auth.api_key_env_var];
  const apiKeyPresent = typeof rawKey === 'string' && rawKey.trim().length > 0;

  if (authMode === 'api_key') {
    if (auth.primary !== 'api_key' && auth.allow_api_key_fallback !== true) {
      throw new Error(
        'API key auth is disabled in runtime.json (set auth.allow_api_key_fallback=true or auth.primary="api_key" to enable)'
      );
    }
    if (!apiKeyPresent) {
      throw new Error(`API key env var '${auth.api_key_env_var}' is not set`);
    }
    return {
      method: 'api_key',
      forced_login_method: 'api',
      api_key_env_var: auth.api_key_env_var,
      fallback_used: auth.primary !== 'api_key',
      reason: 'explicit_api_key',
    };
  }

  if (authMode === 'chatgpt') {
    return {
      method: 'chatgpt',
      forced_login_method: 'chatgpt',
      api_key_env_var: null,
      fallback_used: false,
      reason: 'explicit_chatgpt',
    };
  }

  // auto mode
  if (auth.primary === 'api_key') {
    if (!apiKeyPresent) {
      throw new Error(`API key env var '${auth.api_key_env_var}' is not set`);
    }
    return {
      method: 'api_key',
      forced_login_method: 'api',
      api_key_env_var: auth.api_key_env_var,
      fallback_used: false,
      reason: 'primary_api_key',
    };
  }

  if (quotaStatus?.in_cooldown && auth.allow_api_key_fallback && apiKeyPresent) {
    return {
      method: 'api_key',
      forced_login_method: 'api',
      api_key_env_var: auth.api_key_env_var,
      fallback_used: true,
      reason: 'chatgpt_cooldown_fallback',
    };
  }

  return {
    method: 'chatgpt',
    forced_login_method: 'chatgpt',
    api_key_env_var: null,
    fallback_used: false,
    reason: 'primary_chatgpt',
  };
}

export function quotaStatePath(stateDir) {
  return path.join(stateDir, 'quota_state.json');
}

function clampCooldownSec(sec, defaultSec) {
  if (!Number.isFinite(sec) || sec <= 0) return defaultSec;
  return Math.max(MIN_COOLDOWN_SEC, Math.min(MAX_COOLDOWN_SEC, Math.round(sec)));
}

/**
 * Parse retry/reset duration hints (e.g. "1h 30m", "15 minutes", "90 seconds") from rate-limit text.
 */
export function parseRetryAfterSec(errorText, defaultSec = DEFAULT_QUOTA.default_cooldown_sec) {
  const safeDefault = clampCooldownSec(Number(defaultSec), DEFAULT_QUOTA.default_cooldown_sec);
  if (typeof errorText !== 'string' || !errorText.trim()) return safeDefault;

  let totalSec = 0;
  let matched = false;

  const hMatch = errorText.match(/(\d+)\s*(?:hours?|hrs?|h)\b/i);
  if (hMatch) {
    totalSec += Number(hMatch[1]) * 3600;
    matched = true;
  }
  const mMatch = errorText.match(/(\d+)\s*(?:minutes?|mins?|m)\b/i);
  if (mMatch) {
    totalSec += Number(mMatch[1]) * 60;
    matched = true;
  }
  const sMatch = errorText.match(/(\d+)\s*(?:seconds?|secs?|s)\b/i);
  if (sMatch) {
    totalSec += Number(sMatch[1]);
    matched = true;
  }

  if (!matched || totalSec <= 0) return safeDefault;
  return clampCooldownSec(totalSec, safeDefault);
}

function quotaLockPath(stateDir) {
  return path.join(stateDir, 'quota_state.lock');
}

function withQuotaLock(stateDir, fn) {
  fs.mkdirSync(stateDir, { recursive: true });
  const lp = quotaLockPath(stateDir);
  let fd = null;
  const maxAttempts = 40;
  for (let i = 0; i < maxAttempts; i++) {
    try {
      fd = fs.openSync(lp, 'wx');
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const st = fs.statSync(lp);
        if (Date.now() - st.mtimeMs > 30_000) {
          fs.unlinkSync(lp);
          continue;
        }
      } catch {
        continue;
      }
      const until = Date.now() + 10;
      while (Date.now() < until) { /* brief spin */ }
    }
  }
  try {
    return fn();
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
      try { fs.unlinkSync(lp); } catch { /* ignore */ }
    }
  }
}

function pruneActiveReservations(list, nowMs = Date.now()) {
  if (!Array.isArray(list)) return [];
  const cutoff = nowMs - 30 * 60 * 1000;
  return list.filter((r) => {
    const t = Date.parse(r?.at);
    return r && typeof r.id === 'string' && Number.isFinite(t) && t >= cutoff;
  });
}

function emptyQuotaState() {
  return {
    version: 1,
    chatgpt_cooldown_until: null,
    last_rate_limit_at: null,
    last_rate_limit_task_id: null,
    last_rate_limit_reason: null,
    consecutive_rate_limits: 0,
    active_deep_reservations: [],
    recent_runs: [],
  };
}

export function readQuotaState(stateDir) {
  const p = quotaStatePath(stateDir);
  if (!fs.existsSync(p)) return emptyQuotaState();
  try {
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return emptyQuotaState();
    return {
      version: 1,
      chatgpt_cooldown_until: typeof parsed.chatgpt_cooldown_until === 'string' ? parsed.chatgpt_cooldown_until : null,
      last_rate_limit_at: typeof parsed.last_rate_limit_at === 'string' ? parsed.last_rate_limit_at : null,
      last_rate_limit_task_id: typeof parsed.last_rate_limit_task_id === 'string' ? parsed.last_rate_limit_task_id : null,
      last_rate_limit_reason: typeof parsed.last_rate_limit_reason === 'string' ? parsed.last_rate_limit_reason : null,
      consecutive_rate_limits: Number.isFinite(Number(parsed.consecutive_rate_limits))
        ? Number(parsed.consecutive_rate_limits)
        : 0,
      active_deep_reservations: pruneActiveReservations(parsed.active_deep_reservations),
      recent_runs: Array.isArray(parsed.recent_runs) ? parsed.recent_runs.slice(-MAX_RECENT_RUNS) : [],
    };
  } catch {
    return emptyQuotaState();
  }
}

function computeQuotaStatusFromState(state, nowMs = Date.now()) {
  let cooldownUntilMs = null;
  if (state.chatgpt_cooldown_until) {
    const parsed = Date.parse(state.chatgpt_cooldown_until);
    if (Number.isFinite(parsed)) cooldownUntilMs = parsed;
  }
  const inCooldown = Boolean(cooldownUntilMs !== null && cooldownUntilMs > nowMs);
  const remainingSec = inCooldown ? Math.ceil((cooldownUntilMs - nowMs) / 1000) : 0;

  const cutoffMs = nowMs - DAY_MS;
  const totals24h = {
    runs: 0,
    deep_runs: 0,
    elevated_runs: 0,
    rate_limited_runs: 0,
    by_profile: { light: 0, standard: 0, deep: 0, other: 0 },
    input_tokens: 0,
    cached_input_tokens: 0,
    output_tokens: 0,
    usage_missing_runs: 0,
    cached_input_tokens_missing_runs: 0,
  };

  let comparableInputTokens = 0;
  let comparableCachedTokens = 0;
  for (const r of state.recent_runs || []) {
    const t = Date.parse(r?.at);
    if (!Number.isFinite(t) || t < cutoffMs) continue;
    totals24h.runs += 1;
    const profKey = r.profile === 'light' || r.profile === 'standard' || r.profile === 'deep' ? r.profile : 'other';
    totals24h.by_profile[profKey] += 1;
    const isNonExecutingErr = r.status === 'auth_required' || r.status === 'model_unsupported';
    if (!isNonExecutingErr && isDeepQuotaRun({ profile: r.profile, model: r.model, reasoningEffort: r.reasoning_effort })) {
      totals24h.deep_runs += 1;
    }
    if (!isNonExecutingErr && isElevatedTier({ model: r.model, reasoningEffort: r.reasoning_effort }).elevated) {
      totals24h.elevated_runs += 1;
    }
    if (r.status === 'rate_limited') totals24h.rate_limited_runs += 1;
    const u = r.usage;
    if (!u || typeof u !== 'object') {
      totals24h.usage_missing_runs += 1;
      continue;
    }
    totals24h.input_tokens += Number(u.input_tokens || 0);
    totals24h.cached_input_tokens += Number(u.cached_input_tokens || 0);
    totals24h.output_tokens += Number(u.output_tokens || 0);
    if (u.cached_input_tokens == null) totals24h.cached_input_tokens_missing_runs += 1;
    if (Number.isSafeInteger(u.input_tokens) && u.input_tokens > 0 &&
        Number.isSafeInteger(u.cached_input_tokens) && u.cached_input_tokens >= 0 &&
        u.cached_input_tokens <= u.input_tokens) {
      comparableInputTokens += u.input_tokens;
      comparableCachedTokens += u.cached_input_tokens;
    }
  }

  const activeReservations = pruneActiveReservations(state.active_deep_reservations, nowMs);
  totals24h.deep_runs += activeReservations.length;

  return {
    cache_stats_24h: {
      comparable_input_tokens: comparableInputTokens,
      cached_share: comparableInputTokens ? comparableCachedTokens / comparableInputTokens : null,
      known_input_coverage: totals24h.input_tokens ? comparableInputTokens / totals24h.input_tokens : null,
    },
    in_cooldown: inCooldown,
    cooldown_remaining_sec: remainingSec,
    chatgpt_cooldown_until: inCooldown ? state.chatgpt_cooldown_until : null,
    last_rate_limit_at: state.last_rate_limit_at,
    last_rate_limit_task_id: state.last_rate_limit_task_id,
    last_rate_limit_reason: state.last_rate_limit_reason,
    consecutive_rate_limits: state.consecutive_rate_limits,
    totals_24h: totals24h,
  };
}

export function getQuotaStatus(stateDir, nowMs = Date.now()) {
  const state = readQuotaState(stateDir);
  return computeQuotaStatusFromState(state, nowMs);
}

/**
 * Atomically check and reserve a 24h deep-run slot across all projects.
 */
export function reserveDeepRunSlot(
  stateDir,
  { maxDeepRuns24h = 0, approveElevated = false, reservationId, taskId = null, profile = null, model = null, reasoningEffort = null },
  nowMs = Date.now()
) {
  return withQuotaLock(stateDir, () => {
    const state = readQuotaState(stateDir);
    state.active_deep_reservations = pruneActiveReservations(state.active_deep_reservations, nowMs);
    const status = computeQuotaStatusFromState(state, nowMs);
    if (maxDeepRuns24h > 0 && !approveElevated && status.totals_24h.deep_runs >= maxDeepRuns24h) {
      return { allowed: false, quota: status };
    }
    state.active_deep_reservations.push({
      id: reservationId,
      task_id: taskId,
      at: new Date(nowMs).toISOString(),
      profile,
      model,
      reasoning_effort: reasoningEffort,
    });
    atomicWriteJson(quotaStatePath(stateDir), state);
    return { allowed: true, quota: computeQuotaStatusFromState(state, nowMs) };
  });
}

export function releaseDeepRunSlot(stateDir, reservationId, nowMs = Date.now()) {
  if (!reservationId) return;
  withQuotaLock(stateDir, () => {
    const state = readQuotaState(stateDir);
    const before = state.active_deep_reservations.length;
    state.active_deep_reservations = pruneActiveReservations(state.active_deep_reservations, nowMs).filter(
      (r) => r.id !== reservationId
    );
    if (state.active_deep_reservations.length !== before) {
      atomicWriteJson(quotaStatePath(stateDir), state);
    }
  });
}

/**
 * Record task execution outcome and update ChatGPT cooldown circuit breaker state.
 */
export function recordRunOutcome(stateDir, entry, runtime = null, nowMs = Date.now()) {
  return withQuotaLock(stateDir, () => {
    const state = readQuotaState(stateDir);
    const policy = normalizeRuntimePolicy(runtime || {});
    const atIso = new Date(nowMs).toISOString();

    state.active_deep_reservations = pruneActiveReservations(state.active_deep_reservations, nowMs).filter(
      (r) => !entry.reservation_id || r.id !== entry.reservation_id
    );

    state.recent_runs.push({
      task_id: entry.task_id || null,
      adapter: entry.adapter || DEFAULT_ADAPTER_ID,
      at: atIso,
      mode: entry.mode || null,
      profile: entry.profile || null,
      model: entry.model || null,
      reasoning_effort: entry.reasoning_effort || null,
      auth_method: entry.auth_method || 'chatgpt',
      status: entry.status || 'unknown',
      duration_ms: Number.isFinite(Number(entry.duration_ms)) ? Number(entry.duration_ms) : null,
      usage: entry.usage || null,
    });
    if (state.recent_runs.length > MAX_RECENT_RUNS) {
      state.recent_runs = state.recent_runs.slice(-MAX_RECENT_RUNS);
    }

    if ((entry.adapter || DEFAULT_ADAPTER_ID) === 'codex-cli' && entry.auth_method === 'chatgpt') {
      if (entry.status === 'rate_limited') {
        const cooldownSec = parseRetryAfterSec(
          entry.error_summary || '',
          policy.quota.default_cooldown_sec
        );
        state.consecutive_rate_limits = Number(state.consecutive_rate_limits || 0) + 1;
        state.last_rate_limit_at = atIso;
        state.last_rate_limit_task_id = entry.task_id || null;
        state.last_rate_limit_reason = String(entry.error_summary || 'rate_limited').slice(0, 300);
        state.chatgpt_cooldown_until = new Date(nowMs + cooldownSec * 1000).toISOString();
      } else if (entry.status === 'succeeded_pending_verify' || entry.status === 'verified_ready_to_apply') {
        state.chatgpt_cooldown_until = null;
        state.consecutive_rate_limits = 0;
      }
    }

    atomicWriteJson(quotaStatePath(stateDir), state);
    return computeQuotaStatusFromState(state, nowMs);
  });
}

export function clearQuotaCooldown(stateDir, nowMs = Date.now()) {
  return withQuotaLock(stateDir, () => {
    const state = readQuotaState(stateDir);
    state.chatgpt_cooldown_until = null;
    state.consecutive_rate_limits = 0;
    atomicWriteJson(quotaStatePath(stateDir), state);
    return computeQuotaStatusFromState(state, nowMs);
  });
}
