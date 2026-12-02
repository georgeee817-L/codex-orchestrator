import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  computeWindowDelta,
  detectOverlappingChatgptAttempt,
  normalizeAccountWindow,
  readAccountRateLimits,
} from './account-quota.mjs';
import { resolveClaudeConfig } from './adapters/claude-code.mjs';
import { resolveDeepSeekConfig } from './adapters/deepseek-harness.mjs';
import { resolveDshConfig } from './adapters/dsh-cli.mjs';
import { getAdapter } from './adapters/index.mjs';
import { resolveOpenAiCompatConfig } from './adapters/openai-compat.mjs';
import { loadProjectsConfig, loadRuntimeConfig, ORCH_ROOT } from './config.mjs';
import { runDoctor } from './doctor.mjs';
import { computeCandidateIdentity, confirmDelivery, runIntegrationGate } from './integration-gate.mjs';
import {
  BLOCKED_EFFORTS,
  discoverCodexModels,
  VALID_EFFORTS,
} from './models.mjs';
import {
  booleanFlag,
  checkAllowedProfile,
  clearQuotaCooldown,
  getQuotaStatus,
  isDeepQuotaRun,
  normalizeRuntimePolicy,
  recordRunOutcome,
  releaseDeepRunSlot,
  reserveDeepRunSlot,
  resolveAuthStrategy,
  resolveExecutionProfile,
  resolveTaskLaunchLimit,
} from './policy.mjs';
import { assertAllowedPromptFile, resolveProject } from './registry.mjs';
import {
  buildCompactResult,
  readAttemptDetail,
  redactText,
  sanitizeValue,
  writeAttemptDetail,
} from './summary.mjs';
import { estimateOrderUsage, estimateProjectMilestones } from './usage-estimate.mjs';
import {
  applyVerifiedChanges,
  verifyWorkspaceCandidate,
} from './verifier-applier.mjs';
import {
  acquireWorkspaceLock,
  atomicWriteJson,
  cleanupWorkspaces,
  forceUnlockWorkspace,
  getGitStatusEntries,
  isPidAlive,
  prepareWorkspace,
  readLockHolder,
  readTaskRecord,
  releaseWorkspaceLock,
  updateLockPid,
  validateTaskId,
  writeTaskRecord,
} from './workspace-manager.mjs';

const RETRY_EXEMPT = new Set(['auth_required', 'rate_limited', 'model_unsupported']);

function resolvePromptText(order, orderFilePath, allowedPromptRoots) {
  if (order.prompt_file) {
    const abs = path.isAbsolute(order.prompt_file)
      ? order.prompt_file
      : path.resolve(path.dirname(orderFilePath), order.prompt_file);
    const verifiedPath = assertAllowedPromptFile(abs, allowedPromptRoots);
    return fs.readFileSync(verifiedPath, 'utf8');
  }
  if (typeof order.prompt === 'string' && order.prompt.length > 0) {
    return order.prompt;
  }
  throw new Error('Work order must provide prompt_file or prompt');
}

function assertExistingTaskCompatible(existing, order, project) {
  if (existing.project_id !== project.project_id) {
    throw new Error(
      `Task '${order.task_id}' belongs to project '${existing.project_id}', cannot use in '${project.project_id}'`
    );
  }
  if (existing.mode !== order.mode) {
    throw new Error(`Task '${order.task_id}' mode mismatch: '${existing.mode}' !== '${order.mode}'`);
  }
  if (existing.base_commit !== order.base_commit) {
    throw new Error(`Task '${order.task_id}' base_commit mismatch: '${existing.base_commit}' !== '${order.base_commit}'`);
  }
}

export function progressFilePath(stateDir, taskId) {
  validateTaskId(taskId);
  return path.join(stateDir, 'tasks', `${taskId}.progress.json`);
}

export function readLiveProgress(stateDir, taskId) {
  const p = progressFilePath(stateDir, taskId);
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

function summarizeCompletedWork(record) {
  if (!record) return null;
  const attempts = Array.isArray(record.run_attempts) ? record.run_attempts : [];
  const last = attempts.length ? attempts[attempts.length - 1] : null;
  return {
    status: record.status || null,
    attempt_count: Number(record.attempt_count || 0),
    launch_count: Math.max(
      Number.isInteger(record.launch_count) && record.launch_count >= 0 ? record.launch_count : 0,
      attempts.length
    ),
    run_attempts_count: attempts.length,
    last_attempt: last
      ? {
          id: last.id || null,
          reason: last.reason || null,
          status: last.status || null,
          profile: last.profile || null,
          model: last.model || null,
          auth_method: last.auth_method || null,
          finished_at: last.finished_at || null,
        }
      : null,
    candidate_ref: record.candidate_ref || null,
    workspace_dir: record.workspace_dir || null,
    audit_passed: record.audit ? Boolean(record.audit.passed) : null,
    verify_passed: record.verify ? Boolean(record.verify.passed) : null,
  };
}

function launchBudgetNextAction(taskId, launchLimit) {
  if (launchLimit.policy_limit !== null && launchLimit.limit >= launchLimit.policy_limit) {
    return `Inspect completed work via 'status ${taskId}', start a new task_id, or raise quota.max_launches_per_task in config/runtime.json.`;
  }
  return `Inspect completed work via 'status ${taskId}', start a new task_id, or pass a higher max_launches on rework.`;
}

function collectSecretValues(policy, runtime = null, provider = null) {
  const out = [];
  const addEnv = (envName) => {
    if (!envName) return;
    const raw = process.env[envName];
    if (typeof raw === 'string' && raw.trim().length >= 6 && !out.includes(raw.trim())) {
      out.push(raw.trim());
    }
  };
  addEnv(policy?.auth?.api_key_env_var || 'OPENAI_API_KEY');
  if (runtime) {
    addEnv(resolveDeepSeekConfig(runtime).api_key_env_var);
    addEnv(resolveDshConfig(runtime).api_key_env_var);
    addEnv(resolveClaudeConfig(runtime).api_key_env_var);
    if (provider) {
      try {
        addEnv(resolveOpenAiCompatConfig(runtime, provider).api_key_env_var);
      } catch {
        // Ignore unknown provider here
      }
    }
  }
  return out;
}

function buildStatelessReworkPrompt(basePrompt, { gitExe, workspaceDir, existing, secrets = [] }) {
  const sections = [basePrompt];
  if (existing) {
    const compact = buildCompactResult({ record: existing });
    const summaryObj = {
      previous_status: existing.status,
      first_error: compact?.first_error || redactText(existing.error_summary || '', secrets) || null,
      failed_command: compact?.failed_command || null,
      audit_violations: existing.audit?.violations || [],
    };
    sections.push(`\n\n[Previous Attempt Summary]\n${JSON.stringify(summaryObj, null, 2)}`);
  }
  const diffRes = runGit(gitExe, workspaceDir, ['diff', '--stat']);
  if (diffRes.status === 0 && diffRes.stdout.trim()) {
    sections.push(`\n\n[Current Workspace Diff Summary]\n${diffRes.stdout.trim().slice(0, 4000)}`);
  }
  return sections.join('');
}

function cancelPath(stateDir, token) {
  validateTaskId(token);
  return path.join(stateDir, 'locks', token + '.cancel');
}

export async function executeRunOrder(orderFilePath, { runtime, projectsConfig, onProgress = null, approveElevated = false }) {
  const absOrder = path.resolve(orderFilePath);
  const order = JSON.parse(fs.readFileSync(absOrder, 'utf8'));
  for (const field of ['approve_elevated', 'rework', 'ignore_cooldown', 'allow_empty_verify', 'allow_dirty_target']) {
    booleanFlag(order[field], field);
  }
  if (approveElevated === true) order.approve_elevated = true;
  validateTaskId(order.task_id);

  const project = resolveProject(order.project_id, order.mode, projectsConfig, order.allowed_changes, runtime);
  const stateDir = runtime.state_dir;

  const lockRes = acquireWorkspaceLock(stateDir, project.project_id, order.task_id, 'run');
  if (!lockRes.acquired) {
    return {
      idempotent: false,
      busy: true,
      reconcile_required: lockRes.reconcile_required,
      holder: lockRes.holder,
    };
  }

  const runToken = lockRes.run_token;
  const requestFile = cancelPath(stateDir, runToken);
  const controller = new AbortController();
  const poll = setInterval(() => {
    if (fs.existsSync(requestFile)) controller.abort();
  }, 150);
  poll.unref();
  let statusToSet = 'running';
  let workspaceDir = null;
  let retryCount = 0;
  let baseRecord = null;
  let activeDeepReservationId = null;

  try {
    const existing = readTaskRecord(stateDir, order.task_id);
    if (existing) {
      assertExistingTaskCompatible(existing, order, project);
      if (!order.rework) {
        return { idempotent: true, busy: false, record: existing };
      }
      if (existing.status === 'applied') {
        throw new Error(`Task '${order.task_id}' is already applied and cannot be reworked`);
      }
      if (existing.status === 'unknown_needs_reconcile') {
        throw new Error(`Task '${order.task_id}' is in unknown_needs_reconcile; run unlock --force-reconciled first`);
      }
    }

    const maxCodeRetries = existing?.max_code_retries ?? (Number.isInteger(order.max_code_retries) ? order.max_code_retries : 2);
    retryCount = existing ? Number(existing.retry_count || 0) : 0;
    const willConsumeRetry = Boolean(existing && order.rework && !RETRY_EXEMPT.has(existing.status));
    if (willConsumeRetry && retryCount >= maxCodeRetries) {
      throw new Error(`Task '${order.task_id}' exhausted max_code_retries (${maxCodeRetries})`);
    }

    const policy = normalizeRuntimePolicy(runtime);
    const resolvedProfile = resolveExecutionProfile({ runtime, order });
    const profileCheck = checkAllowedProfile({ policy, resolvedProfile, mode: order.mode });
    if (!profileCheck.allowed) {
      statusToSet = 'profile_not_allowed';
      return {
        idempotent: false,
        busy: false,
        profile_not_allowed: true,
        stop_reason: profileCheck.reason,
        allowed_profiles: profileCheck.allowed_profiles,
        requested: {
          profile: resolvedProfile.profile,
          model: resolvedProfile.model,
          reasoning_effort: resolvedProfile.reasoning_effort,
        },
        next_action: `Select one of the allowed profiles (${profileCheck.allowed_profiles.join(', ')}) or update quota.allowed_profiles in config/runtime.json.`,
      };
    }

    const launchLimit = resolveTaskLaunchLimit({ policy, order, existing });
    const storedLaunchCount = Number.isInteger(existing?.launch_count) && existing.launch_count >= 0 ? existing.launch_count : 0;
    const usedLaunches = Math.max(
      storedLaunchCount,
      Array.isArray(existing?.run_attempts) ? existing.run_attempts.length : 0
    );
    if (launchLimit.limit !== null && usedLaunches >= launchLimit.limit) {
      statusToSet = 'launch_budget_exceeded';
      return {
        idempotent: false,
        busy: false,
        launch_budget_exceeded: true,
        stop_reason: `Task '${order.task_id}' reached launch limit (${usedLaunches}/${launchLimit.limit})`,
        launch_budget: {
          used: usedLaunches,
          limit: launchLimit.limit,
          remaining: 0,
        },
        completed_work: summarizeCompletedWork(existing),
        next_action: launchBudgetNextAction(order.task_id, launchLimit),
        record: existing || null,
      };
    }

    if (policy.quota.require_elevated_approval && resolvedProfile.elevated && !order.approve_elevated) {
      statusToSet = 'elevated_approval_required';
      return {
        idempotent: false,
        busy: false,
        elevated_approval_required: true,
        requested: {
          profile: resolvedProfile.profile,
          model: resolvedProfile.model,
          reasoning_effort: resolvedProfile.reasoning_effort,
          reason: resolvedProfile.elevated_reason,
        },
        approval_hint:
          `Elevated tier (${resolvedProfile.elevated_reason}) exceeds the autonomous ceiling (deep = gpt-6.2-astra/high). ` +
          'Submit an escalation request to the user first (stating target model/effort, concrete technical reason, and ChatGPT Plus quota impact), ' +
          'then re-dispatch with approve_elevated=true once approved — or run within profile="deep" (gpt-6.2-astra/high).',
      };
    }

    if (resolvedProfile.adapter === 'controller_self') {
      return {
        idempotent: false,
        busy: false,
        controller_self_review: true,
        role: 'reviewer',
        adapter: 'controller_self',
        message:
          'Active role policy assigns reviewer to controller_self. Perform the read-only review directly in the controller host without spawning a worker, or pass an explicit adapter override.',
      };
    }

    const adapter = getAdapter(resolvedProfile.adapter);
    const quotaStatus = getQuotaStatus(stateDir);
    const isDeepOrHeavyAstra =
      adapter.id === 'codex-cli' &&
      isDeepQuotaRun({
        profile: resolvedProfile.profile,
        model: resolvedProfile.model,
        reasoningEffort: resolvedProfile.reasoning_effort,
      });
    if (policy.quota.max_deep_runs_24h > 0 && isDeepOrHeavyAstra) {
      const resId = `${order.task_id}-${runToken}-init`;
      const reserved = reserveDeepRunSlot(stateDir, {
        maxDeepRuns24h: policy.quota.max_deep_runs_24h,
        approveElevated: Boolean(order.approve_elevated),
        reservationId: resId,
        taskId: order.task_id,
        profile: resolvedProfile.profile,
        model: resolvedProfile.model,
        reasoningEffort: resolvedProfile.reasoning_effort,
      });
      if (!reserved.allowed) {
        statusToSet = 'elevated_approval_required';
        return {
          idempotent: false,
          busy: false,
          elevated_approval_required: true,
          deep_budget_exceeded: true,
          quota: reserved.quota,
          requested: {
            profile: resolvedProfile.profile,
            model: resolvedProfile.model,
            reasoning_effort: resolvedProfile.reasoning_effort,
            reason: `24h autonomous deep/Astra budget reached (${reserved.quota.totals_24h.deep_runs}/${policy.quota.max_deep_runs_24h})`,
          },
          approval_hint:
            `24h autonomous deep/Astra quota budget reached (${reserved.quota.totals_24h.deep_runs}/${policy.quota.max_deep_runs_24h}). ` +
            'Downgrade to profile="standard" or profile="light", ' +
            'OR ask the user for explicit approval and re-dispatch with approve_elevated=true.',
        };
      }
      activeDeepReservationId = resId;
    }

    let auth =
      adapter.id === 'codex-cli'
        ? resolveAuthStrategy({ runtime, order, quotaStatus })
        : {
            method: 'api_key',
            fallback_used: false,
            env_var:
              adapter.id === 'dsh-cli'
                ? resolveDshConfig(runtime).api_key_env_var
                : adapter.id === 'claude-code'
                  ? resolveClaudeConfig(runtime).api_key_env_var
                  : adapter.id === 'openai-compat'
                    ? resolveOpenAiCompatConfig(runtime, resolvedProfile.provider, resolvedProfile.profile).api_key_env_var
                    : resolveDeepSeekConfig(runtime, resolvedProfile.profile).api_key_env_var,
          };

    if (adapter.id === 'codex-cli' && auth.method === 'chatgpt' && quotaStatus.in_cooldown && !order.ignore_cooldown) {
      statusToSet = 'rate_limited';
      return {
        idempotent: false,
        busy: false,
        cooldown_blocked: true,
        quota: quotaStatus,
        fallback_hint: 'ChatGPT quota is in cooldown. Switch to Antigravity Degraded Local Mode (Tier 2), wait for cooldown_remaining_sec, pass ignore_cooldown=true to probe early, or enable auth.allow_api_key_fallback in runtime.json.',
      };
    }

    const promptText = resolvePromptText(order, absOrder, project.allowed_prompt_roots);
    const reuseExisting = Boolean(existing && order.rework && (order.mode === 'implement' || Boolean(order.session_id)));
    const attemptNum = existing ? Number(existing.attempt_count || 1) + 1 : 1;
    const attemptSuffix = order.mode === 'review' && attemptNum > 1 ? `-r${attemptNum}` : '';

    const ws = prepareWorkspace({
      gitExe: runtime.git_exe,
      projectRoot: project.root_path,
      stateDir,
      taskId: order.task_id,
      mode: order.mode,
      baseCommit: order.base_commit,
      reuseExisting,
      existingWorkspaceDir: existing?.workspace_dir,
      attemptSuffix,
      allowDirtyTarget: order.mode === 'review' || Boolean(order.allow_dirty_target),
    });
    workspaceDir = ws.workspace_dir;

    if (willConsumeRetry) {
      retryCount += 1;
    }

    baseRecord = {
      task_id: order.task_id,
      order_version: order.order_version || 1,
      project_id: project.project_id,
      mode: order.mode,
      base_commit: ws.base_commit,
      workspace_dir: workspaceDir,
      adapter: adapter.id,
      provider: resolvedProfile.provider || null,
      codex_cli_version: adapter.id === 'codex-cli' ? (runtime.codex_cli_version || null) : null,
      profile: resolvedProfile.profile,
      model: resolvedProfile.model,
      reasoning_effort: resolvedProfile.reasoning_effort,
      elevated: resolvedProfile.elevated,
      auth_method: auth.method,
      auth_fallback_used: auth.fallback_used,
      status: 'running',
      retry_count: retryCount,
      max_code_retries: maxCodeRetries,
      attempt_count: attemptNum,
      launch_count: usedLaunches,
      max_launches: launchLimit.limit,
      requested_max_launches: launchLimit.requested_limit,
      run_attempts: existing?.run_attempts ?? [],
      verify_runs: Array.isArray(existing?.verify_runs) ? [...existing.verify_runs] : [],
      session_id: adapter.capabilities.supports_resume ? (order.session_id || existing?.session_id || null) : null,
      candidate_ref: null,
      audit: null,
      verify: null,
      started_at: new Date().toISOString(),
    };
    writeTaskRecord(stateDir, baseRecord);

    let lastDiskWrite = 0;
    const progressPath = progressFilePath(stateDir, order.task_id);
    const handleProgress = (info) => {
      const now = Date.now();
      if (now - lastDiskWrite >= 1500) {
        lastDiskWrite = now;
        try {
          atomicWriteJson(progressPath, { ...info, updated_at: new Date().toISOString() });
        } catch {
          // Non-fatal progress persistence error
        }
      }
      if (onProgress) {
        try {
          onProgress(info);
        } catch {
          // Non-fatal caller progress hook
        }
      }
    };

    const effectiveOrder = {
      ...order,
      base_commit: ws.base_commit,
      allowed_changes: project.normalized_changes,
      profile: resolvedProfile.profile,
      model: resolvedProfile.model,
      reasoning_effort: resolvedProfile.reasoning_effort,
      reasoning_summary: resolvedProfile.reasoning_summary,
      timeout_sec: resolvedProfile.timeout_sec,
    };

    let updatedQuota = quotaStatus;
    const runAttempt = async (reason, attemptOrder, prevRecord) => {
      if (!Number.isFinite(resolvedProfile.timeout_sec) || resolvedProfile.timeout_sec <= 0 || resolvedProfile.timeout_sec > 3600) {
        throw new Error(`Invalid timeout_sec '${resolvedProfile.timeout_sec}': must be between 1 and 3600`);
      }
      if (launchLimit.limit !== null && baseRecord.launch_count >= launchLimit.limit) {
        throw new Error(`Task '${order.task_id}' exhausted launch limit (${baseRecord.launch_count}/${launchLimit.limit})`);
      }
      const attempt = {
        id: `${attemptNum}.${reason === 'api_fallback' ? 2 : 1}`,
        reason,
        adapter: adapter.id,
        provider: resolvedProfile.provider || null,
        profile: resolvedProfile.profile,
        model: resolvedProfile.model,
        reasoning_effort: resolvedProfile.reasoning_effort,
        auth_method: auth.method,
        timeout_sec: resolvedProfile.timeout_sec,
        prompt_bytes: Buffer.byteLength(promptText, 'utf8'),
        status: 'starting',
        started_at: new Date().toISOString(),
        usage: null,
        usage_source: null,
      };
      baseRecord.launch_count += 1;
      baseRecord.run_attempts.push(attempt);
      writeTaskRecord(stateDir, baseRecord);
      const isMockBinary = Array.isArray(runtime.codex_prefix_args) && runtime.codex_prefix_args.length > 0;
      const shouldSampleWindow = Boolean(
        adapter.capabilities.supports_account_window &&
          policy.quota.sample_account_window &&
          auth.method === 'chatgpt' &&
          !isMockBinary
      );
      const beforeAccountSnap = shouldSampleWindow
        ? await readAccountRateLimits({ runtime, apiKeyEnvVar: policy.auth.api_key_env_var })
        : null;
      const shouldCheckReviewZeroMutation = Boolean(
        order.mode === 'review' && !adapter.capabilities.supports_native_sandbox
      );
      const beforeReviewIdentity = shouldCheckReviewZeroMutation
        ? computeCandidateIdentity({ gitExe: runtime.git_exe, projectRoot: workspaceDir })
        : null;
      const secretsForRun = collectSecretValues(policy, runtime, resolvedProfile.provider);
      const effectivePrompt =
        !adapter.capabilities.supports_resume && reason === 'rework'
          ? buildStatelessReworkPrompt(promptText, {
              gitExe: runtime.git_exe,
              workspaceDir,
              existing: prevRecord,
              secrets: secretsForRun,
            })
          : promptText;
      let result;
      try {
        result = await adapter.run({
          runtime,
          order: attemptOrder,
          sandboxMode: project.sandbox_mode,
          workspaceDir,
          cwd: workspaceDir,
          promptText: effectivePrompt,
          prompt: effectivePrompt,
          mode: order.mode,
          profile: resolvedProfile.profile,
          provider: resolvedProfile.provider,
          model: resolvedProfile.model,
          allowedChanges: project.normalized_changes,
          secretValues: secretsForRun,
          timeoutSec: resolvedProfile.timeout_sec,
          prevRecord: adapter.capabilities.supports_resume ? prevRecord : null,
          auth,
          signal: controller.signal,
          onPid: (pid) => {
            updateLockPid(stateDir, project.project_id, order.task_id, runToken, pid);
            attempt.status = 'running';
            writeTaskRecord(stateDir, baseRecord);
          },
          onProgress: handleProgress,
        });
      } catch (err) {
        attempt.status = 'failed';
        attempt.finished_at = new Date().toISOString();
        throw err;
      }
      if (shouldCheckReviewZeroMutation && beforeReviewIdentity) {
        const afterReviewIdentity = computeCandidateIdentity({ gitExe: runtime.git_exe, projectRoot: workspaceDir });
        if (afterReviewIdentity.candidate_digest !== beforeReviewIdentity.candidate_digest) {
          result = {
            ...result,
            status: 'failed',
            final_text: '',
            error_summary: 'review_workspace_mutated: read-only review adapter modified files in the workspace',
          };
        }
      }
      statusToSet = result.status;
      Object.assign(attempt, {
        status: result.status,
        started_at: result.started_at,
        finished_at: result.finished_at,
        duration_ms: result.duration_ms,
        output_bytes: Buffer.byteLength(result.final_text || '', 'utf8'),
        usage: result.usage,
        usage_source: result.usage_source ?? (result.usage ? 'codex_exec_json' : null),
        session_id: result.session_id,
      });
      if (shouldSampleWindow && beforeAccountSnap?.ok) {
        const afterAccountSnap = await readAccountRateLimits({ runtime, apiKeyEnvVar: policy.auth.api_key_env_var });
        if (afterAccountSnap?.ok) {
          const concurrentDetected = detectOverlappingChatgptAttempt(stateDir, {
            currentTaskId: order.task_id,
            currentAttemptId: attempt.id,
            intervalStartIso: beforeAccountSnap.sampled_at,
            intervalEndIso: afterAccountSnap.sampled_at,
          });
          attempt.account_window_delta = computeWindowDelta(beforeAccountSnap, afterAccountSnap, {
            authMethod: auth.method,
            concurrentDetected,
          });
        }
      }
      const latest = readTaskRecord(stateDir, order.task_id);
      if (latest?.status === 'cancelled' || latest?.status === 'unknown_needs_reconcile') {
        statusToSet = latest.status;
      }
      if (statusToSet === 'cancelled' || statusToSet === 'unknown_needs_reconcile') {
        baseRecord.status = statusToSet;
        baseRecord.error_summary = result.error_summary;
      }
      const secrets = collectSecretValues(policy, runtime);
      try {
        writeAttemptDetail(
          stateDir,
          order.task_id,
          attempt.id,
          {
            attempt: { ...attempt },
            final_text: result.final_text || '',
            error_summary: result.error_summary || '',
            exit_code: result.exit_code ?? null,
            mcp_tool_calls: result.mcp_tool_calls ?? 0,
            command_executions: result.command_executions ?? 0,
            audit: null,
            verify: null,
            candidate_ref: null,
            final_status: statusToSet,
          },
          secrets
        );
        attempt.detail_ref = attempt.id;
      } catch {
        // Non-fatal detail persistence failure; leave detail_ref unset
      }
      writeTaskRecord(stateDir, baseRecord);
      if (statusToSet !== 'unknown_needs_reconcile') {
        updateLockPid(stateDir, project.project_id, order.task_id, runToken, null);
      }
      const consumedResId = activeDeepReservationId;
      activeDeepReservationId = null;
      updatedQuota = recordRunOutcome(stateDir, {
        ...attempt,
        reservation_id: consumedResId,
        task_id: order.task_id,
        mode: order.mode,
        error_summary: redactText(result.error_summary || '', secrets),
      }, runtime);
      return result;
    };

    let runRes = await runAttempt(order.rework ? 'rework' : 'initial', effectiveOrder, existing);
    if (baseRecord.status === 'cancelled' || baseRecord.status === 'unknown_needs_reconcile') {
      return { busy: false, idempotent: false, record: baseRecord };
    }

    const apiKeyEnvVar = policy.auth.api_key_env_var;
    const apiKeyPresent = typeof process.env[apiKeyEnvVar] === 'string' && process.env[apiKeyEnvVar].trim().length > 0;
    let fallbackBlockedByLaunchBudget = false;

    if (
      adapter.id === 'codex-cli' &&
      auth.method === 'chatgpt' &&
      runRes.status === 'rate_limited' &&
      order.auth_mode !== 'chatgpt' &&
      policy.auth.allow_api_key_fallback === true &&
      apiKeyPresent
    ) {
      if (launchLimit.limit !== null && baseRecord.launch_count >= launchLimit.limit) {
        fallbackBlockedByLaunchBudget = true;
      } else {
        const workspaceCleanForFallback = order.mode === 'review' || getGitStatusEntries(runtime.git_exe, workspaceDir, stateDir).length === 0;
        if (workspaceCleanForFallback) {
          let fallbackDeepAllowed = true;
          if (policy.quota.max_deep_runs_24h > 0 && isDeepOrHeavyAstra) {
            const fbResId = `${order.task_id}-${runToken}-fallback`;
            const fbReserved = reserveDeepRunSlot(stateDir, {
              maxDeepRuns24h: policy.quota.max_deep_runs_24h,
              approveElevated: Boolean(order.approve_elevated),
              reservationId: fbResId,
              taskId: order.task_id,
              profile: resolvedProfile.profile,
              model: resolvedProfile.model,
              reasoningEffort: resolvedProfile.reasoning_effort,
            });
            fallbackDeepAllowed = fbReserved.allowed;
            if (fbReserved.allowed) activeDeepReservationId = fbResId;
          }
          if (fallbackDeepAllowed) {
            const fallbackAuth = resolveAuthStrategy({
              runtime,
              order: { ...order, auth_mode: 'api_key' },
              quotaStatus: updatedQuota,
            });
            auth = fallbackAuth;
            baseRecord = {
              ...baseRecord,
              auth_method: fallbackAuth.method,
              auth_fallback_used: true,
              session_id: null,
            };
            writeTaskRecord(stateDir, baseRecord);

            runRes = await runAttempt('api_fallback', { ...effectiveOrder, session_id: null }, null);
            if (baseRecord.status === 'cancelled' || baseRecord.status === 'unknown_needs_reconcile') {
              return { busy: false, idempotent: false, record: baseRecord };
            }
          }
        }
      }
    }

    statusToSet = runRes.status;
    let audit = null;
    let verify = null;
    let candidateRef = null;
    let verificationDurationMs = null;

    if (runRes.status === 'succeeded_pending_verify') {
      if (order.mode === 'review') {
        statusToSet = 'verified_ready_to_apply';
      } else {
        const verificationStartedAt = Date.now();
        ({ audit, verify } = await verifyWorkspaceCandidate({
          gitExe: runtime.git_exe,
          workspaceDir,
          order: effectiveOrder,
          project,
        }));
        verificationDurationMs = Date.now() - verificationStartedAt;
        candidateRef = verify.passed ? verify.candidate_ref : null;
        statusToSet = verify.passed ? 'verified_ready_to_apply' : 'verify_failed';
      }
    }

    const secrets = collectSecretValues(policy);
    const sanitizedAudit = audit ? sanitizeValue(audit, secrets) : null;
    const sanitizedVerify = verify ? sanitizeValue(verify, secrets) : null;
    const finalRecord = {
      ...baseRecord,
      profile: resolvedProfile.profile,
      model: resolvedProfile.model,
      reasoning_effort: resolvedProfile.reasoning_effort,
      elevated: resolvedProfile.elevated,
      auth_method: auth.method,
      auth_fallback_used: auth.fallback_used,
      status: statusToSet,
      session_id: runRes.session_id || baseRecord.session_id,
      exit_code: runRes.exit_code,
      duration_ms: runRes.duration_ms,
      verification_duration_ms: verificationDurationMs,
      finished_at: runRes.finished_at,
      usage: runRes.usage,
      mcp_tool_calls: runRes.mcp_tool_calls,
      command_executions: runRes.command_executions,
      error_summary: redactText(runRes.error_summary || '', secrets),
      final_text: redactText(runRes.final_text || '', secrets),
      candidate_ref: candidateRef,
      audit: sanitizedAudit,
      verify: sanitizedVerify,
      order_snapshot: {
        base_commit: ws.base_commit,
        allowed_changes: project.normalized_changes,
        verify_commands: order.verify_commands || [],
        allow_empty_verify: Boolean(order.allow_empty_verify),
      },
    };
    const lastAttempt = finalRecord.run_attempts?.[finalRecord.run_attempts.length - 1] || null;
    if (lastAttempt?.id) {
      lastAttempt.verification_duration_ms = verificationDurationMs;
      lastAttempt.snapshot_metrics = sanitizedVerify?.snapshot_metrics || null;
      try {
        writeAttemptDetail(
          stateDir,
          order.task_id,
          lastAttempt.id,
          {
            attempt: { ...lastAttempt },
            final_text: finalRecord.final_text || '',
            error_summary: finalRecord.error_summary || '',
            exit_code: finalRecord.exit_code ?? null,
            mcp_tool_calls: finalRecord.mcp_tool_calls ?? 0,
            command_executions: finalRecord.command_executions ?? 0,
            audit: sanitizedAudit,
            verify: sanitizedVerify,
            candidate_ref: candidateRef,
            final_status: statusToSet,
          },
          secrets
        );
        lastAttempt.detail_ref = lastAttempt.id;
      } catch {
        // Non-fatal detail persistence failure
      }
    }
    writeTaskRecord(stateDir, finalRecord);
    if (fallbackBlockedByLaunchBudget) {
      return {
        idempotent: false,
        busy: false,
        launch_budget_exceeded: true,
        stop_reason: `Task '${order.task_id}' hit rate_limited and cannot launch api_fallback because launch limit (${baseRecord.launch_count}/${launchLimit.limit}) was reached`,
        launch_budget: {
          used: baseRecord.launch_count,
          limit: launchLimit.limit,
          remaining: 0,
        },
        completed_work: summarizeCompletedWork(finalRecord),
        next_action: launchBudgetNextAction(order.task_id, launchLimit),
        record: finalRecord,
      };
    }
    return { idempotent: false, busy: false, record: finalRecord };
  } catch (err) {
    if (baseRecord && statusToSet !== 'unknown_needs_reconcile') {
      const failedRec = {
        ...baseRecord,
        status: 'failed',
        error_summary: String(err?.message || err),
        finished_at: new Date().toISOString(),
      };
      writeTaskRecord(stateDir, failedRec);
    }
    throw err;
  } finally {
    try {
      if (typeof activeDeepReservationId === 'string' && activeDeepReservationId) {
        releaseDeepRunSlot(stateDir, activeDeepReservationId);
      }
      clearInterval(poll);
      fs.rmSync(requestFile, { force: true });
      const pf = progressFilePath(stateDir, order.task_id);
      if (fs.existsSync(pf)) fs.unlinkSync(pf);
    } catch {
      // Ignore cleanup error
    }
    if (statusToSet !== 'unknown_needs_reconcile') {
      releaseWorkspaceLock(stateDir, project.project_id, order.task_id, runToken);
    }
  }
}

export async function executeVerifyTask(taskId, { runtime, projectsConfig }) {
  validateTaskId(taskId);
  const stateDir = runtime.state_dir;
  const pre = readTaskRecord(stateDir, taskId);
  if (!pre) throw new Error(`Task not found: ${taskId}`);
  const project = resolveProject(pre.project_id, 'implement', projectsConfig, null, runtime);

  const lockRes = acquireWorkspaceLock(stateDir, project.project_id, taskId, 'verify');
  if (!lockRes.acquired) {
    return { busy: true, reconcile_required: lockRes.reconcile_required, holder: lockRes.holder };
  }
  try {
    const rec = readTaskRecord(stateDir, taskId);
    if (!rec || rec.mode !== 'implement') {
      throw new Error(`Only 'implement' tasks can be verified (got mode='${rec?.mode}')`);
    }
    if (rec.status === 'applied' || rec.status === 'unknown_needs_reconcile') {
      throw new Error(`Cannot verify task in status '${rec.status}'`);
    }
    const order = {
      task_id: rec.task_id,
      base_commit: rec.base_commit,
      allowed_changes: rec.order_snapshot.allowed_changes,
      verify_commands: rec.order_snapshot.verify_commands,
      allow_empty_verify: rec.order_snapshot.allow_empty_verify,
    };
    const verificationStartedAt = Date.now();
    const { audit, verify } = await verifyWorkspaceCandidate({
      gitExe: runtime.git_exe,
      workspaceDir: rec.workspace_dir,
      order,
      project,
    });
    const policy = normalizeRuntimePolicy(runtime);
    const secrets = collectSecretValues(policy);
    rec.audit = sanitizeValue(audit, secrets);
    rec.verify = sanitizeValue(verify, secrets);
    rec.verification_duration_ms = Date.now() - verificationStartedAt;
    if (audit.passed && verify.passed) {
      rec.candidate_ref = verify.candidate_ref;
      rec.status = 'verified_ready_to_apply';
    } else {
      rec.candidate_ref = null;
      rec.status = 'verify_failed';
    }
    rec.verify_runs = Array.isArray(rec.verify_runs) ? rec.verify_runs : [];
    const vId = `v${rec.verify_runs.length + 1}`;
    let detailRef = null;
    try {
      writeAttemptDetail(
        stateDir,
        taskId,
        vId,
        {
          kind: 'verify_only',
          audit: rec.audit,
          verify: rec.verify,
          candidate_ref: rec.candidate_ref,
          final_status: rec.status,
          verification_duration_ms: rec.verification_duration_ms,
        },
        secrets
      );
      detailRef = vId;
    } catch {
      // Non-fatal detail persistence failure
    }
    rec.verify_runs.push({
      id: vId,
      detail_ref: detailRef,
      status: rec.status,
      candidate_ref: rec.candidate_ref,
      verification_duration_ms: rec.verification_duration_ms,
      snapshot_metrics: rec.verify?.snapshot_metrics || null,
      finished_at: new Date().toISOString(),
    });
    writeTaskRecord(stateDir, rec);
    return { busy: false, record: rec };
  } finally {
    releaseWorkspaceLock(stateDir, project.project_id, taskId, lockRes.run_token);
  }
}

export function executeApplyTask(taskId, { runtime, projectsConfig }) {
  validateTaskId(taskId);
  const stateDir = runtime.state_dir;
  const pre = readTaskRecord(stateDir, taskId);
  if (!pre) throw new Error(`Task not found: ${taskId}`);
  const project = resolveProject(pre.project_id, 'implement', projectsConfig, null, runtime);

  const lockRes = acquireWorkspaceLock(stateDir, project.project_id, taskId, 'apply');
  if (!lockRes.acquired) {
    return { busy: true, reconcile_required: lockRes.reconcile_required, holder: lockRes.holder };
  }
  try {
    const rec = readTaskRecord(stateDir, taskId);
    if (!rec || rec.mode !== 'implement') {
      throw new Error(`Only 'implement' tasks can be applied (got mode='${rec?.mode}')`);
    }
    const applied = applyVerifiedChanges({
      gitExe: runtime.git_exe,
      projectRoot: project.root_path,
      workspaceDir: rec.workspace_dir,
      order: { task_id: rec.task_id, base_commit: rec.base_commit },
      record: rec,
    });
    rec.status = 'applied';
    rec.applied_at = new Date().toISOString();
    rec.applied_result = applied;
    writeTaskRecord(stateDir, rec);
    return { busy: false, applied, record: rec };
  } finally {
    releaseWorkspaceLock(stateDir, project.project_id, taskId, lockRes.run_token);
  }
}

export async function executeIntegrateProject(projectId, specPath, { runtime, projectsConfig }) {
  const project = resolveProject(projectId, 'integrate', projectsConfig, null, runtime);
  const stateDir = runtime.state_dir;
  const lockTaskId = `integrate-${Date.now()}`;
  const lockRes = acquireWorkspaceLock(stateDir, project.project_id, lockTaskId, 'integrate');
  if (!lockRes.acquired) {
    return { busy: true, reconcile_required: lockRes.reconcile_required, holder: lockRes.holder };
  }
  try {
    const spec = JSON.parse(fs.readFileSync(path.resolve(specPath), 'utf8'));
    const report = await runIntegrationGate({
      gitExe: runtime.git_exe,
      projectRoot: project.root_path,
      integrationCases: spec.integration_cases,
      allowedCommandBins: project.allowed_command_bins,
      sharedReadonlyDirs: project.shared_readonly_dirs,
    });
    const confirm = confirmDelivery({
      gitExe: runtime.git_exe,
      projectRoot: project.root_path,
      integrationReport: report,
      skipDirs: project.shared_readonly_dirs,
    });
    const outPath = path.join(stateDir, 'integrations', `${project.project_id}-${Date.now()}.json`);
    atomicWriteJson(outPath, { project_id: project.project_id, report, confirm });
    return { busy: false, report, confirm, saved_to: outPath };
  } finally {
    releaseWorkspaceLock(stateDir, project.project_id, lockTaskId, lockRes.run_token);
  }
}

export function executeCancelTask(taskId, { runtime }) {
  validateTaskId(taskId);
  const stateDir = runtime.state_dir;
  const rec = readTaskRecord(stateDir, taskId);
  if (!rec) throw new Error(`Task not found: ${taskId}`);
  if (rec.status === 'unknown_needs_reconcile') {
    throw new Error(`Task '${taskId}' is in unknown_needs_reconcile; inspect site and run unlock --force-reconciled`);
  }

  const holder = readLockHolder(stateDir, rec.project_id);
  if (!holder) {
    return { cancelled: false, reason: 'not_locked', record: rec };
  }
  if (holder.corrupt) {
    throw new Error(`Project '${rec.project_id}' lock file is corrupt; inspect and run unlock --force-reconciled`);
  }
  if (holder.task_id !== rec.task_id) {
    throw new Error(`Project '${rec.project_id}' lock is held by '${holder.task_id}', not '${rec.task_id}'`);
  }

  const isChildPidAdapter = getAdapter(rec.adapter || 'codex-cli').capabilities.uses_child_pid;
  if (holder.operation !== 'run' || rec.status !== 'running' || !isPidAlive(holder.pid) || (isChildPidAdapter && !holder.codex_pid)) {
    return { cancelled: false, reason: 'no_active_worker', record: rec };
  }
  const file = cancelPath(stateDir, holder.run_token);
  try {
    fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }
  const current = readLockHolder(stateDir, rec.project_id);
  if (current?.run_token !== holder.run_token || (isChildPidAdapter && !current.codex_pid)) {
    fs.rmSync(file, { force: true });
    return { cancelled: false, reason: 'worker_finished', record: readTaskRecord(stateDir, taskId) };
  }
  return { cancelled: false, cancel_requested: true, record: rec };
}

export function executeStatusTask(taskId, { runtime, attemptId = null, compact = false }) {
  validateTaskId(taskId);
  if (attemptId !== undefined && attemptId !== null && String(attemptId).trim() !== '') {
    return readAttemptDetail(runtime.state_dir, taskId, String(attemptId).trim());
  }
  const rec = readTaskRecord(runtime.state_dir, taskId);
  if (!rec) throw new Error(`Task not found: ${taskId}`);
  const liveProgress = readLiveProgress(runtime.state_dir, taskId);
  const full = liveProgress ? { record: rec, live_progress: liveProgress } : { record: rec };
  return compact ? buildCompactResult(full) : full;
}

export async function executeUsageEstimate(order, { runtime, projectsConfig, sampleAccount = false }) {
  const hasMode = order.mode !== undefined && order.mode !== null;
  const hasMilestones = order.milestones !== undefined && order.milestones !== null;
  if (hasMode && hasMilestones) {
    throw new Error('Provide either mode (single-order estimate) or milestones (multi-milestone estimate), not both');
  }
  if (!hasMode && !hasMilestones) {
    throw new Error('Usage estimate requires mode (review|implement) or milestones array');
  }

  const policy = normalizeRuntimePolicy(runtime);
  const quotaStatus = getQuotaStatus(runtime.state_dir);
  let accountWindow = null;
  if (order.account_window) {
    accountWindow = normalizeAccountWindow(order.account_window);
  } else if (sampleAccount === true) {
    accountWindow = await readAccountRateLimits({ runtime, apiKeyEnvVar: policy.auth.api_key_env_var });
  }

  if (hasMilestones) {
    const firstMode = order.milestones.find((m) => m && (m.mode === 'review' || m.mode === 'implement'))?.mode || 'implement';
    const project = resolveProject(order.project_id, firstMode, projectsConfig, null, runtime);
    return estimateProjectMilestones({
      stateDir: runtime.state_dir,
      projectId: project.project_id,
      milestones: order.milestones,
      accountWindow,
      resolveMilestoneSpec: (m) => {
        resolveProject(order.project_id, m.mode, projectsConfig, null, runtime);
        const prof = resolveExecutionProfile({ runtime, order: m });
        const auth = resolveAuthStrategy({ runtime, order: m, quotaStatus });
        return {
          profile: prof.profile,
          model: prof.model,
          reasoningEffort: prof.reasoning_effort,
          authMethod: auth.method,
        };
      },
    });
  }

  if (order.mode !== 'review' && order.mode !== 'implement') {
    throw new Error('Usage estimate mode must be review or implement');
  }
  const project = resolveProject(order.project_id, order.mode, projectsConfig, null, runtime);
  const profile = resolveExecutionProfile({ runtime, order });
  const auth = resolveAuthStrategy({ runtime, order, quotaStatus });
  return estimateOrderUsage({
    stateDir: runtime.state_dir,
    projectId: project.project_id,
    taskId: order.task_id,
    mode: order.mode,
    profile: profile.profile,
    model: profile.model,
    reasoningEffort: profile.reasoning_effort,
    authMethod: auth.method,
    accountWindow,
  });
}

export function executeCleanup(opts = {}, { runtime, projectsConfig }) {
  return cleanupWorkspaces({
    gitExe: runtime.git_exe,
    stateDir: runtime.state_dir,
    projectsConfig,
    projectId: opts.projectId || null,
    taskId: opts.taskId || null,
    includeFailed: Boolean(opts.includeFailed),
    dryRun: Boolean(opts.dryRun),
  });
}

export function executeDoctor({ runtime, projectsConfig, repoRoot = ORCH_ROOT, pluginBaseDir = null }) {
  return runDoctor({ runtime, projectsConfig, repoRoot, pluginBaseDir });
}

export function executeListModels({ includeHidden = false, bundledOnly = false } = {}, { runtime }) {
  const policy = normalizeRuntimePolicy(runtime);
  const catalog = discoverCodexModels({ runtime, includeHidden, bundledOnly });
  return {
    ...catalog,
    profiles: policy.profiles,
    model_aliases: policy.model_aliases,
    allowed_reasoning_efforts: Array.from(VALID_EFFORTS),
    blocked_reasoning_efforts: Array.from(BLOCKED_EFFORTS),
    require_elevated_approval: policy.quota.require_elevated_approval,
    max_deep_runs_24h: policy.quota.max_deep_runs_24h,
    max_launches_per_task: policy.quota.max_launches_per_task,
    allowed_profiles: policy.quota.allowed_profiles,
    elevated_tiers: [
      "Astra models (e.g. gpt-6.2-astra) with reasoning_effort='xhigh'",
      "reasoning_effort='max' (any model)",
    ],
  };
}

export async function executeQuotaStatus({ reset = false, liveAccount = false } = {}, { runtime }) {
  const policy = normalizeRuntimePolicy(runtime);
  const quota = reset ? clearQuotaCooldown(runtime.state_dir) : getQuotaStatus(runtime.state_dir);
  const rawKey = process.env[policy.auth.api_key_env_var];
  const apiKeyPresent = typeof rawKey === 'string' && rawKey.trim().length > 0;
  const accountWindow = liveAccount
    ? await readAccountRateLimits({ runtime, apiKeyEnvVar: policy.auth.api_key_env_var })
    : null;
  return {
    quota,
    ...(accountWindow ? { account_window: accountWindow } : {}),
    limits: {
      max_deep_runs_24h: policy.quota.max_deep_runs_24h,
      require_elevated_approval: policy.quota.require_elevated_approval,
      max_launches_per_task: policy.quota.max_launches_per_task,
      allowed_profiles: policy.quota.allowed_profiles,
      sample_account_window: policy.quota.sample_account_window,
    },
    auth: {
      primary: policy.auth.primary,
      allow_api_key_fallback: policy.auth.allow_api_key_fallback,
      api_key_env_var: policy.auth.api_key_env_var,
      api_key_env_present: apiKeyPresent,
    },
  };
}

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const runtime = loadRuntimeConfig();
  const projectsConfig = loadProjectsConfig();
  const stateDir = runtime.state_dir;

  const print = (obj, exitCode = 0) => {
    process.stdout.write(`${JSON.stringify(obj, null, 2)}\n`);
    process.exitCode = exitCode;
  };

  try {
    if (cmd === 'run' && argv[1]) {
      const res = await executeRunOrder(argv[1], {
        runtime,
        projectsConfig,
        approveElevated: argv.includes('--approve-elevated'),
      });
      const ok =
        !res.busy &&
        !res.cooldown_blocked &&
        !res.elevated_approval_required &&
        !res.launch_budget_exceeded &&
        !res.profile_not_allowed &&
        ['verified_ready_to_apply', 'applied'].includes(res.record?.status);
      const output = argv.includes('--compact') ? buildCompactResult(res) : res;
      return print(output, ok ? 0 : 1);
    }

    if (cmd === 'estimate' && argv[1]) {
      const order = JSON.parse(fs.readFileSync(path.resolve(argv[1]), 'utf8'));
      const res = await executeUsageEstimate(order, {
        runtime,
        projectsConfig,
        sampleAccount: argv.includes('--live-account'),
      });
      return print(res, 0);
    }

    if (cmd === 'verify' && argv[1]) {
      const res = await executeVerifyTask(argv[1], { runtime, projectsConfig });
      const ok = !res.busy && res.record?.status === 'verified_ready_to_apply';
      return print(res, ok ? 0 : 1);
    }

    if (cmd === 'apply' && argv[1]) {
      const res = executeApplyTask(argv[1], { runtime, projectsConfig });
      return print(res, res.busy ? 1 : 0);
    }

    if (cmd === 'integrate' && argv[1] && argv[2]) {
      const res = await executeIntegrateProject(argv[1], argv[2], { runtime, projectsConfig });
      return print(res, !res.busy && res.confirm?.confirmed ? 0 : 1);
    }

    if (cmd === 'status' && argv[1]) {
      let attemptId = null;
      for (let i = 2; i < argv.length; i++) {
        if (argv[i] === '--attempt' && argv[i + 1]) attemptId = argv[++i];
      }
      const res = executeStatusTask(argv[1], {
        runtime,
        attemptId,
        compact: argv.includes('--compact'),
      });
      return print(res, res?.missing_detail ? 1 : 0);
    }

    if (cmd === 'cancel' && argv[1]) {
      const res = executeCancelTask(argv[1], { runtime });
      return print(res, (res.cancelled || res.cancel_requested) ? 0 : 1);
    }

    if (cmd === 'unlock' && argv[1] && argv.includes('--force-reconciled')) {
      const res = forceUnlockWorkspace(stateDir, argv[1]);
      return print(res, res.unlocked ? 0 : 1);
    }

    if (cmd === 'cleanup') {
      const opts = {
        includeFailed: argv.includes('--include-failed'),
        dryRun: argv.includes('--dry-run'),
      };
      for (let i = 1; i < argv.length; i++) {
        if (argv[i] === '--project' && argv[i + 1]) opts.projectId = argv[++i];
        else if (argv[i] === '--task' && argv[i + 1]) opts.taskId = argv[++i];
      }
      return print(executeCleanup(opts, { runtime, projectsConfig }), 0);
    }

    if (cmd === 'doctor') {
      const res = executeDoctor({ runtime, projectsConfig });
      return print(res, res.health === 'fail' ? 1 : 0);
    }

    if (cmd === 'quota') {
      const res = await executeQuotaStatus(
        { reset: argv.includes('--reset'), liveAccount: argv.includes('--live-account') },
        { runtime }
      );
      return print(res, 0);
    }

    if (cmd === 'models') {
      const res = executeListModels(
        { includeHidden: argv.includes('--all'), bundledOnly: argv.includes('--bundled') },
        { runtime }
      );
      return print(res, 0);
    }

    if (cmd === 'ui') {
      const { startUiServer } = await import('./ui-server.mjs');
      let port = 4790;
      for (let i = 1; i < argv.length; i++) {
        if (argv[i] === '--port' && argv[i + 1]) port = Number(argv[++i]);
      }
      const srv = await startUiServer({ port, runtime, projectsConfig });
      process.stdout.write(`MACA local dashboard running at ${srv.url} (loopback only; press Ctrl+C to stop)\n`);
      return;
    }

    return print({ error: 'Usage: cli.mjs <run|estimate|verify|apply|integrate|status|cancel|unlock|cleanup|doctor|quota|models|ui> ...' }, 1);
  } catch (err) {
    return print({ error: String(err?.message || err) }, 1);
  }
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  main();
}
