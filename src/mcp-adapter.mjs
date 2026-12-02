import { booleanFlag } from './policy.mjs';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  executeApplyTask,
  executeCancelTask,
  executeCleanup,
  executeDoctor,
  executeIntegrateProject,
  executeListModels,
  executeRunOrder,
  executeStatusTask,
  executeUsageEstimate,
} from './cli.mjs';
import { loadProjectsConfig, loadRuntimeConfig } from './config.mjs';
import { resolveProject } from './registry.mjs';
import { buildCompactResult } from './summary.mjs';
import {
  atomicWriteJson,
  runGit,
  validateTaskId,
} from './workspace-manager.mjs';

function parseCliOpts(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--config-dir' && argv[i + 1]) {
      opts.configDir = path.resolve(argv[++i]);
    } else if (argv[i] === '--state-dir' && argv[i + 1]) {
      opts.stateDir = path.resolve(argv[++i]);
    }
  }
  return opts;
}

const TOOLS = [
  {
    name: 'codex_list_projects',
    description: 'List registered projects in the Codex Orchestrator whitelist (ids, roots, allowed modes, sandbox modes).',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'codex_list_models',
    description: 'List available Codex CLI models (live account catalog with bundled fallback), allowed reasoning efforts (up to max; ultra disabled), configured profiles, and model aliases.',
    inputSchema: {
      type: 'object',
      properties: {
        include_hidden: { type: 'boolean' },
        bundled_only: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'codex_review',
    description: 'Run a read-only Codex (ChatGPT Plus) architectural or code review in an isolated worktree. Defaults to high reasoning.',
    inputSchema: {
      type: 'object',
      required: ['task_id', 'project_id', 'prompt'],
      properties: {
        task_id: { type: 'string', description: 'Unique task identifier (alphanumeric, -, _, internal .).' },
        project_id: { type: 'string', description: 'Registered project_id from codex_list_projects.' },
        prompt: { type: 'string', description: 'Review instructions passed to Codex via UTF-8 stdin.' },
        base_commit: { type: 'string', description: 'Optional commit SHA; defaults to current project HEAD.' },
        session_id: { type: 'string', description: 'Optional Codex thread_id to resume when rework=true.' },
        rework: { type: 'boolean', description: 'Set true to resume/rework an existing review task.' },
        adapter: { type: 'string', enum: ['codex-cli', 'claude-code', 'dsh-cli', 'deepseek-harness', 'openai-compat'], description: 'Optional worker adapter override (default comes from roles/profile or codex-cli).' },
        provider: { type: 'string', description: 'Optional provider name when adapter="openai-compat" (e.g. deepseek, qwen, glm, ollama).' },
        profile: { type: 'string', enum: ['light', 'standard', 'deep'], description: 'Review-layer routing profile (light/standard=gpt-6.2-astra/medium, deep=gpt-6.2-astra/high [high-stakes blind/red-team reviews; subject to 24h deep budget cap]). Explicit model/reasoning_effort/timeout_sec override profile defaults.' },
        model: { type: 'string', description: 'Optional Codex model slug (e.g. gpt-6.2-sol, gpt-6.2-astra, gpt-6.1-terra, gpt-6-luna, or any slug from codex_list_models) or alias (sol, astra, terra, luna). Overrides profile model.' },
        reasoning_effort: { type: 'string', enum: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'], description: 'Reasoning depth up to max (ultra is blocked by policy). Elevated levels (Astra + xhigh, or max on any model) require local CLI approval.' },
        timeout_sec: { type: 'number', description: 'Execution budget in seconds (default 300, max 3600).' },
        max_launches: { type: 'integer', minimum: 1, maximum: 20, description: 'Optional per-task Codex launch cap shared across initial run, rework, and API fallback (cannot exceed runtime quota.max_launches_per_task).' },
        auth_mode: { type: 'string', enum: ['auto', 'chatgpt', 'api_key'], description: 'Auth routing mode (default auto uses ChatGPT Plus; api_key requires explicit opt-in in runtime.json).' },
        ignore_cooldown: { type: 'boolean', description: 'Set true to bypass active ChatGPT rate-limit cooldown and probe early.' },
        compact: { type: 'boolean', description: 'Set true to return a deterministic bounded summary (with detail_ref for codex_status) instead of full logs.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'codex_implement',
    description: 'Run Codex in an isolated git worktree to implement a module strictly within allowed_changes, then run independent audit & verify_commands.',
    inputSchema: {
      type: 'object',
      required: ['task_id', 'project_id', 'prompt', 'allowed_changes', 'verify_commands'],
      properties: {
        task_id: { type: 'string' },
        project_id: { type: 'string' },
        prompt: { type: 'string' },
        base_commit: { type: 'string', description: 'Optional commit SHA; defaults to current project HEAD.' },
        allowed_changes: {
          type: 'object',
          required: ['modify', 'create', 'delete'],
          properties: {
            modify: { type: 'array', items: { type: 'string' } },
            create: { type: 'array', items: { type: 'string' } },
            delete: { type: 'array', items: { type: 'string' } },
          },
          additionalProperties: false,
        },
        verify_commands: {
          type: 'array',
          items: {
            type: 'object',
            required: ['argv'],
            properties: {
              name: { type: 'string' },
              argv: { type: 'array', items: { type: 'string' } },
              timeout_sec: { type: 'number' },
            },
            additionalProperties: false,
          },
        },
        allow_empty_verify: { type: 'boolean' },
        session_id: { type: 'string' },
        rework: { type: 'boolean' },
        max_code_retries: { type: 'integer' },
        adapter: { type: 'string', enum: ['codex-cli', 'claude-code', 'dsh-cli', 'deepseek-harness', 'openai-compat'], description: 'Optional worker adapter override (default comes from roles/profile or codex-cli).' },
        provider: { type: 'string', description: 'Optional provider name when adapter="openai-compat" (e.g. deepseek, qwen, glm, ollama).' },
        profile: { type: 'string', enum: ['light', 'standard', 'deep'], description: 'Execution-layer routing profile (light=gpt-6.2-sol/high, standard=gpt-6.2-sol/xhigh [default workhorse, 500k ctx], deep=gpt-6.2-astra/medium [strictly restricted to stubborn root-cause or kernel concurrency/rollback bugs; subject to 24h deep budget cap]). Explicit model/reasoning_effort/timeout_sec override profile defaults.' },
        model: { type: 'string', description: 'Optional Codex model slug (e.g. gpt-6.2-sol, gpt-6.2-astra, gpt-6.1-terra, gpt-6-luna, or any slug from codex_list_models) or alias (sol, astra, terra, luna). Overrides profile model.' },
        reasoning_effort: { type: 'string', enum: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'], description: 'Reasoning depth up to max (ultra is blocked by policy). Elevated levels (Astra + xhigh, or max on any model) require local CLI approval.' },
        timeout_sec: { type: 'number', description: 'Execution budget in seconds (default 900, max 3600).' },
        max_launches: { type: 'integer', minimum: 1, maximum: 20, description: 'Optional per-task Codex launch cap shared across initial run, rework, and API fallback (cannot exceed runtime quota.max_launches_per_task).' },
        auth_mode: { type: 'string', enum: ['auto', 'chatgpt', 'api_key'], description: 'Auth routing mode (default auto uses ChatGPT Plus; api_key requires explicit opt-in in runtime.json).' },
        ignore_cooldown: { type: 'boolean', description: 'Set true to bypass active ChatGPT rate-limit cooldown and probe early.' },
        compact: { type: 'boolean', description: 'Set true to return a deterministic bounded summary (with detail_ref for codex_status) instead of full logs.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'codex_apply',
    description: 'Apply verified allowlist changes from a verified_ready_to_apply implement task into the target project with drift check and rollback protection.',
    inputSchema: {
      type: 'object',
      required: ['task_id'],
      properties: {
        task_id: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'codex_integrate',
    description: 'Run cross-module integration cases against an isolated snapshot of the target project and verify candidate digest consistency.',
    inputSchema: {
      type: 'object',
      required: ['project_id', 'integration_cases'],
      properties: {
        project_id: { type: 'string' },
        integration_cases: {
          type: 'array',
          items: {
            type: 'object',
            required: ['argv'],
            properties: {
              name: { type: 'string' },
              argv: { type: 'array', items: { type: 'string' } },
              timeout_sec: { type: 'number' },
            },
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'codex_estimate_usage',
    description: 'Estimate single-order or multi-milestone project token range and (when calibrated with account window data) ChatGPT Plus window feasibility without invoking any model.',
    inputSchema: {
      type: 'object',
      required: ['project_id'],
      properties: {
        project_id: { type: 'string' },
        task_id: { type: 'string' },
        mode: { type: 'string', enum: ['review', 'implement'] },
        profile: { type: 'string', enum: ['light', 'standard', 'deep'] },
        model: { type: 'string' },
        reasoning_effort: { type: 'string', enum: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] },
        auth_mode: { type: 'string', enum: ['auto', 'chatgpt', 'api_key'] },
        sample_account: { type: 'boolean', description: 'Set true to probe live ChatGPT account rate-limit windows via codex app-server.' },
        account_window: { type: 'object', description: 'Optional pre-sampled account window snapshot for deterministic feasibility estimation.' },
        milestones: {
          type: 'array',
          description: 'Optional list of project milestones to aggregate (mutually exclusive with top-level mode).',
          items: {
            type: 'object',
            required: ['mode'],
            properties: {
              name: { type: 'string' },
              mode: { type: 'string', enum: ['review', 'implement'] },
              task_id: { type: 'string' },
              profile: { type: 'string', enum: ['light', 'standard', 'deep'] },
              model: { type: 'string' },
              reasoning_effort: { type: 'string', enum: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] },
              auth_mode: { type: 'string', enum: ['auto', 'chatgpt', 'api_key'] },
              count: { type: 'integer', minimum: 1, maximum: 100 },
            },
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'codex_status',
    description: 'Fetch the saved run_record.json (and live_progress if running), a compact summary, or a specific attempt detail JSON by attempt_id without invoking any model.',
    inputSchema: {
      type: 'object',
      required: ['task_id'],
      properties: {
        task_id: { type: 'string' },
        attempt_id: { type: 'string', description: 'Optional attempt ID (e.g. "1.1", "2.1", "v1") to retrieve that specific attempt detail JSON on demand.' },
        compact: { type: 'boolean', description: 'Set true to return a bounded compact summary when attempt_id is not specified.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'codex_cancel',
    description: 'Request cancellation from the current run owner. Poll codex_status for the terminal result.',
    inputSchema: {
      type: 'object',
      required: ['task_id'],
      properties: {
        task_id: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'codex_doctor',
    description: 'Run a non-destructive health check on toolchain, Codex login status, Antigravity plugin sync, stale locks, and registered projects.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'codex_cleanup',
    description: 'Safely clean up finished/applied (and optionally failed) isolated worktrees and run git worktree prune. Never touches running or unknown_needs_reconcile tasks.',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
        task_id: { type: 'string' },
        include_failed: { type: 'boolean' },
        dry_run: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },
];

const ALL_TOOLS = [
  ...TOOLS,
  ...TOOLS.map((t) => ({
    ...t,
    name: t.name.replace(/^codex_/, 'maca_'),
    description: `[MACA] ${t.description}`,
  })),
];

function canonicalToolName(rawName) {
  if (typeof rawName === 'string' && rawName.startsWith('maca_')) {
    return rawName.replace(/^maca_/, 'codex_');
  }
  return rawName;
}

function resolveHeadSha(runtime, projectRoot) {
  const res = runGit(runtime.git_exe, projectRoot, ['rev-parse', 'HEAD'], runtime.state_dir);
  if (res.status !== 0) {
    throw new Error(`Failed to resolve HEAD in ${projectRoot}: ${res.stderr}`);
  }
  return res.stdout.trim();
}

export function checkRegisteredCommands(commands, registered = []) {
  if (!Array.isArray(commands) || !commands.length) throw new Error('At least one registered check is required');
  for (const check of commands) {
    if (!Array.isArray(check?.argv) || !check.argv.length || !check.argv.every(arg => typeof arg === 'string') ||
        !registered.some(argv => JSON.stringify(argv) === JSON.stringify(check.argv))) {
      throw new Error('Check argv must exactly match an entry in project mcp_check_argv');
    }
  }
}

async function dispatchTool(rawName, args, configOpts, onProgress = null) {
  const name = canonicalToolName(rawName);
  const runtime = loadRuntimeConfig(configOpts);
  const projectsConfig = loadProjectsConfig(configOpts);

  if (name === 'codex_list_projects') {
    return {
      projects: (projectsConfig.projects || []).map((p) => ({
        project_id: p.project_id,
        root_path: p.root_path,
        allowed_modes: p.allowed_modes,
        sandbox_mode: p.sandbox_mode || 'workspace-write',
        allowed_command_bins: p.allowed_command_bins || [],
        mcp_check_argv: p.mcp_check_argv || [],
        shared_readonly_dirs: p.shared_readonly_dirs || [],
      })),
    };
  }

  if (name === 'codex_list_models') {
    return executeListModels(
      { includeHidden: booleanFlag(args.include_hidden, 'include_hidden'), bundledOnly: booleanFlag(args.bundled_only, 'bundled_only') },
      { runtime }
    );
  }

  if (name === 'codex_review' || name === 'codex_implement') {
    const mode = name === 'codex_review' ? 'review' : 'implement';
    validateTaskId(args.task_id);
    const project = resolveProject(args.project_id, mode, projectsConfig, args.allowed_changes || null, runtime);
    if (booleanFlag(args.approve_elevated, 'approve_elevated')) {
      throw new Error('Elevated approval requires a locally approved CLI order');
    }
    if (booleanFlag(args.allow_empty_verify, 'allow_empty_verify')) throw new Error('MCP requires verification');
    if (mode === 'implement') checkRegisteredCommands(args.verify_commands, project.mcp_check_argv);
    const baseCommit = args.base_commit || resolveHeadSha(runtime, project.root_path);
    const order = {
      task_id: args.task_id,
      order_version: 1,
      project_id: args.project_id,
      mode,
      base_commit: baseCommit,
      session_id: args.session_id || null,
      rework: booleanFlag(args.rework, 'rework'),
      prompt: args.prompt,
      adapter: args.adapter || null,
      provider: args.provider || null,
      profile: args.profile || null,
      model: args.model || null,
      reasoning_effort: args.reasoning_effort || null,
      reasoning_summary: args.reasoning_summary || null,
      timeout_sec: args.timeout_sec ?? null,
      max_launches: args.max_launches !== undefined ? args.max_launches : null,
      auth_mode: args.auth_mode || 'auto',
      ignore_cooldown: booleanFlag(args.ignore_cooldown, 'ignore_cooldown'),
      max_code_retries: Number.isInteger(args.max_code_retries) ? args.max_code_retries : 2,
      allowed_changes: args.allowed_changes || { modify: [], create: [], delete: [] },
      verify_commands: args.verify_commands || [],
    };
    const orderPath = path.join(runtime.state_dir, 'orders', `${args.task_id}.order.json`);
    atomicWriteJson(orderPath, order);
    return executeRunOrder(orderPath, { runtime, projectsConfig, onProgress });
  }

  if (name === 'codex_apply') {
    return executeApplyTask(args.task_id, { runtime, projectsConfig });
  }

  if (name === 'codex_integrate') {
    const project = resolveProject(args.project_id, 'integrate', projectsConfig, null, runtime);
    checkRegisteredCommands(args.integration_cases, project.mcp_check_argv);
    const specPath = path.join(runtime.state_dir, 'orders', `integrate-${Date.now()}.json`);
    atomicWriteJson(specPath, { integration_cases: args.integration_cases });
    return executeIntegrateProject(args.project_id, specPath, { runtime, projectsConfig });
  }

  if (name === 'codex_estimate_usage') {
    return executeUsageEstimate(args, {
      runtime,
      projectsConfig,
      sampleAccount: booleanFlag(args.sample_account, 'sample_account'),
    });
  }

  if (name === 'codex_status') {
    return executeStatusTask(args.task_id, {
      runtime,
      attemptId: args.attempt_id ?? null,
      compact: booleanFlag(args.compact, 'compact'),
    });
  }

  if (name === 'codex_cancel') {
    return executeCancelTask(args.task_id, { runtime });
  }

  if (name === 'codex_doctor') {
    return executeDoctor({ runtime, projectsConfig });
  }

  if (name === 'codex_cleanup') {
    return executeCleanup(
      {
        projectId: args.project_id || null,
        taskId: args.task_id || null,
        includeFailed: booleanFlag(args.include_failed, 'include_failed'),
        dryRun: booleanFlag(args.dry_run, 'dry_run'),
      },
      { runtime, projectsConfig }
    );
  }

  throw new Error(`Unknown tool: ${name}`);
}

function sendJson(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function startMcpServer(configOpts) {
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req;
    try {
      req = JSON.parse(trimmed);
    } catch (err) {
      sendJson({ jsonrpc: '2.0', id: null, error: { code: -32700, message: `Parse error: ${err.message}` } });
      return;
    }

    const id = req.id;
    const isNotification = id === undefined || id === null;

    if (req.method === 'notifications/initialized' || req.method === 'notifications/cancelled') {
      return;
    }

    if (req.method === 'initialize') {
      if (isNotification) return;
      return sendJson({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: req.params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'codex-orchestrator', version: '2.0.0' },
        },
      });
    }

    if (req.method === 'ping') {
      if (isNotification) return;
      return sendJson({ jsonrpc: '2.0', id, result: {} });
    }

    if (req.method === 'tools/list') {
      if (isNotification) return;
      return sendJson({ jsonrpc: '2.0', id, result: { tools: ALL_TOOLS } });
    }

    if (req.method === 'tools/call') {
      if (isNotification) return;
      const toolName = req.params?.name;
      const canonName = canonicalToolName(toolName);
      const toolArgs = req.params?.arguments || {};
      const progressToken = req.params?._meta?.progressToken;
      let progressSeq = 0;
      const onProgress = progressToken !== undefined && progressToken !== null
        ? (info) => {
            progressSeq += 1;
            const sec = (Number(info.elapsed_ms || 0) / 1000).toFixed(1);
            const msg = `[+${sec}s] ${info.phase} (cmds=${info.command_executions || 0})${info.preview ? `: ${info.preview}` : ''}`;
            sendJson({
              jsonrpc: '2.0',
              method: 'notifications/progress',
              params: {
                progressToken,
                progress: progressSeq,
                message: msg,
              },
            });
          }
        : null;
      try {
        const useCompact =
          (canonName === 'codex_review' || canonName === 'codex_implement') &&
          booleanFlag(toolArgs.compact, 'compact');
        const result = await dispatchTool(toolName, toolArgs, configOpts, onProgress);
        const isErr =
          Boolean(result?.busy) ||
          Boolean(result?.cooldown_blocked) ||
          Boolean(result?.elevated_approval_required) ||
          Boolean(result?.launch_budget_exceeded) ||
          Boolean(result?.profile_not_allowed) ||
          Boolean(result?.missing_detail) ||
          (result?.record && ['failed', 'timed_out', 'auth_required', 'rate_limited', 'model_unsupported', 'verify_failed', 'unknown_needs_reconcile'].includes(result.record.status)) ||
          (result?.confirm && !result.confirm.confirmed) ||
          result?.health === 'fail';
        const payload = useCompact ? buildCompactResult(result) : result;
        return sendJson({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
            isError: Boolean(isErr),
          },
        });
      } catch (err) {
        return sendJson({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify({ error: String(err?.message || err) }, null, 2) }],
            isError: true,
          },
        });
      }
    }

    if (!isNotification) {
      sendJson({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${req.method}` },
      });
    }
  });
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  const configOpts = parseCliOpts(process.argv.slice(2));
  startMcpServer(configOpts);
}
