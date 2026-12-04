import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveClaudeConfig } from './adapters/claude-code.mjs';
import { resolveDeepSeekConfig } from './adapters/deepseek-harness.mjs';
import { resolveDshConfig } from './adapters/dsh-cli.mjs';
import { listAdapters } from './adapters/index.mjs';
import { BUILTIN_OPENAI_COMPAT_PROVIDERS, resolveOpenAiCompatConfig } from './adapters/openai-compat.mjs';
import {
  loadProjectsConfig,
  loadRuntimeConfig,
  ORCH_ROOT,
  readSecretsEnvMap,
  resolveDefaultConfigDir,
  writeSecretsEnvMap,
} from './config.mjs';
import { getQuotaStatus, normalizeRuntimePolicy, resolveExecutionProfile, resolveRoleBinding, ROLE_PRESETS } from './policy.mjs';
import { buildCompactResult, readAttemptDetail } from './summary.mjs';
import { atomicWriteJson, validateTaskId } from './workspace-manager.mjs';

const UI_HTML_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'ui', 'index.html');
const MAX_BODY_BYTES = 64 * 1024;
const ALLOWED_SECRET_KEYS = new Set([
  'DEEPSEEK_API_KEY',
  'DASHSCOPE_API_KEY',
  'ZHIPU_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'OLLAMA_API_KEY',
]);

function isEnvConfigured(envVar) {
  if (!envVar || typeof envVar !== 'string') return false;
  const val = process.env[envVar];
  return typeof val === 'string' && val.trim().length > 0;
}

function isAllowedHostHeader(hostHeader) {
  if (!hostHeader || typeof hostHeader !== 'string') return false;
  const normalized = hostHeader.trim().toLowerCase();
  return /^127\.0\.0\.1(?::\d+)?$/.test(normalized) || /^localhost(?::\d+)?$/.test(normalized);
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks, total).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${err.message}`));
      }
    });
    req.on('error', reject);
  });
}

function buildOverviewPayload({ runtime, projectsConfig, resolvedRuntimePath = null }) {
  const policy = normalizeRuntimePolicy(runtime);
  const roles = resolveRoleBinding(runtime) || {
    preset: null,
    controller: 'antigravity',
    reviewer: { adapter: 'codex-cli', provider: null, model: policy.profiles.standard?.review?.model || 'gpt-6.2-astra' },
    executor: { adapter: 'codex-cli', provider: null, model: policy.profiles.standard?.implement?.model || 'gpt-6.2-sol' },
  };
  const quota = getQuotaStatus(runtime.state_dir);

  const dshCfg = resolveDshConfig(runtime);
  const claudeCfg = resolveClaudeConfig(runtime);
  const dsCfg = resolveDeepSeekConfig(runtime);

  const providerNames = new Set([
    ...Object.keys(BUILTIN_OPENAI_COMPAT_PROVIDERS),
    ...Object.keys(runtime?.adapters?.openai_compat?.providers || {}),
  ]);
  const compatProviders = [...providerNames].map((name) => {
    const c = resolveOpenAiCompatConfig(runtime, name);
    return {
      provider: name,
      enabled: c.enabled,
      base_url: c.base_url,
      api_key_env_var: c.api_key_env_var,
      api_key_configured: isEnvConfigured(c.api_key_env_var),
      allowed_models: c.allowed_models,
    };
  });

  const activeAdapterRoles = new Map();
  const addRoleTag = (adapterId, roleLabel) => {
    if (!adapterId || adapterId === 'controller_self') return;
    if (!activeAdapterRoles.has(adapterId)) activeAdapterRoles.set(adapterId, []);
    activeAdapterRoles.get(adapterId).push(roleLabel);
  };
  addRoleTag(roles.reviewer?.adapter || 'codex-cli', 'Reviewer');
  addRoleTag(roles.executor?.adapter || 'codex-cli', 'Executor');

  const resolveTier = (mode, tierName) => {
    try {
      const r = resolveExecutionProfile({ runtime, order: { mode, profile: tierName } });
      return {
        adapter: r.adapter,
        provider: r.provider || null,
        model: r.model || null,
        reasoning_effort: r.adapter === 'codex-cli' ? r.reasoning_effort : null,
        timeout_sec: r.timeout_sec,
      };
    } catch {
      return null;
    }
  };
  const roleTiers = {
    review: {
      light: resolveTier('review', 'light'),
      standard: resolveTier('review', 'standard'),
      deep: resolveTier('review', 'deep'),
    },
    implement: {
      light: resolveTier('implement', 'light'),
      standard: resolveTier('implement', 'standard'),
      deep: resolveTier('implement', 'deep'),
    },
  };

  const adapters = listAdapters().map((a) => {
    const activeRoles = activeAdapterRoles.get(a.id) || [];
    const baseMeta = { ...a, active: activeRoles.length > 0, active_roles: activeRoles };
    if (a.id === 'codex-cli') {
      return {
        ...baseMeta,
        configured: Boolean(runtime.codex_exe && fs.existsSync(runtime.codex_exe)),
        auth_summary: policy.auth.primary === 'chatgpt' ? 'ChatGPT Plus OAuth' : `API (${policy.auth.api_key_env_var})`,
        api_key_env_var: policy.auth.api_key_env_var,
        api_key_configured: isEnvConfigured(policy.auth.api_key_env_var),
      };
    }
    if (a.id === 'dsh-cli') {
      return {
        ...baseMeta,
        configured: Boolean(dshCfg.dsh_exe && fs.existsSync(dshCfg.dsh_exe)),
        auth_summary: `ENV ${dshCfg.api_key_env_var}`,
        api_key_env_var: dshCfg.api_key_env_var,
        api_key_configured: isEnvConfigured(dshCfg.api_key_env_var),
      };
    }
    if (a.id === 'claude-code') {
      return {
        ...baseMeta,
        configured: Boolean(claudeCfg.claude_exe && fs.existsSync(claudeCfg.claude_exe)),
        auth_summary: `Claude CLI / ${claudeCfg.api_key_env_var}`,
        api_key_env_var: claudeCfg.api_key_env_var,
        api_key_configured: isEnvConfigured(claudeCfg.api_key_env_var),
      };
    }
    if (a.id === 'deepseek-harness') {
      return {
        ...baseMeta,
        configured: dsCfg.enabled && isEnvConfigured(dsCfg.api_key_env_var),
        enabled: dsCfg.enabled,
        auth_summary: `ENV ${dsCfg.api_key_env_var}`,
        api_key_env_var: dsCfg.api_key_env_var,
        api_key_configured: isEnvConfigured(dsCfg.api_key_env_var),
      };
    }
    return {
      ...baseMeta,
      configured: compatProviders.some((p) => p.enabled && p.api_key_configured),
      auth_summary: `${compatProviders.filter((p) => p.enabled).length} enabled provider(s)`,
    };
  });

  const projects = (projectsConfig?.projects || []).map((p) => ({
    project_id: p.project_id,
    root_path: p.root_path,
    allowed_modes: p.allowed_modes || [],
    sandbox_mode: p.sandbox_mode || 'workspace-write',
    shared_readonly_dirs: p.shared_readonly_dirs || [],
  }));

  const secretsMap = readSecretsEnvMap(path.dirname(resolvedRuntimePath || path.join(ORCH_ROOT, 'config', 'runtime.json')));
  const secretStatuses = [...ALLOWED_SECRET_KEYS].map((k) => {
    const inFile = secretsMap.has(k);
    const inEnv = isEnvConfigured(k);
    return {
      key: k,
      configured: inFile || inEnv,
      source: inFile ? 'secrets.env' : inEnv ? 'process_env' : 'missing',
    };
  });

  return {
    brand: 'MACA — Multi-Agent Cooperative Architects',
    roles,
    role_tiers: roleTiers,
    presets: ROLE_PRESETS,
    adapters,
    openai_compat_providers: compatProviders,
    secrets_status: secretStatuses,
    quota,
    projects,
  };
}

function listRecentTasks(stateDir, limit = 30) {
  const tasksDir = path.join(stateDir, 'tasks');
  if (!fs.existsSync(tasksDir)) return [];
  const items = [];
  for (const ent of fs.readdirSync(tasksDir, { withFileTypes: true })) {
    if (!ent.isFile() || !ent.name.endsWith('.json') || ent.name.endsWith('.progress.json')) continue;
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(tasksDir, ent.name), 'utf8'));
      if (!rec || !rec.task_id) continue;
      const compact = buildCompactResult({ record: rec });
      const attemptIds = [
        ...(Array.isArray(rec.run_attempts) ? rec.run_attempts.map((a) => a.detail_ref || a.id).filter(Boolean) : []),
        ...(Array.isArray(rec.verify_runs) ? rec.verify_runs.map((v) => v.detail_ref || v.id).filter(Boolean) : []),
      ];
      items.push({
        task_id: rec.task_id,
        project_id: rec.project_id,
        mode: rec.mode,
        adapter: rec.adapter || 'codex-cli',
        provider: rec.provider || null,
        profile: rec.profile || null,
        model: rec.model || null,
        status: rec.status,
        started_at: rec.started_at || null,
        finished_at: rec.finished_at || null,
        duration_ms: rec.duration_ms ?? null,
        usage: rec.usage || null,
        attempt_ids: attemptIds,
        compact,
      });
    } catch {
      // Skip malformed task file
    }
  }
  items.sort((a, b) => (Date.parse(b.started_at || '') || 0) - (Date.parse(a.started_at || '') || 0));
  return items.slice(0, Math.max(1, Math.min(100, Number(limit) || 30)));
}

function buildHostSnippet(host, repoRoot, nodeExe, roles = null) {
  const target = String(host || '').trim().toLowerCase();
  const adapterPath = path.join(repoRoot, 'src', 'mcp-adapter.mjs');
  const escapedNode = nodeExe.replace(/\\/g, '\\\\');
  const escapedAdapter = adapterPath.replace(/\\/g, '\\\\');
  const revAdapter = roles?.reviewer?.adapter || 'codex-cli';
  const execAdapter = roles?.executor?.adapter || 'codex-cli';
  const presetName = roles?.preset || 'custom';

  const makeAutoSetupPrompts = ({ hostLabelZh, hostLabelEn, mountStepZh, mountStepEn, restartZh, restartEn }) => {
    const autoZh = [
      `请你帮我自动完成 MACA（Multi-Agent Cooperative Architects）在「${hostLabelZh}」上的全部接入配置，并逐步验证每一步结果（不要在日志中打印任何 API Key 明文）：`,
      ``,
      `【环境与路径】`,
      `- MACA 仓库目录：${repoRoot}`,
      `- Node 可执行文件：${nodeExe}`,
      `- MCP 服务入口：${adapterPath}`,
      `- 当前角色配方：${presetName}（Reviewer=${revAdapter}，Executor=${execAdapter}）`,
      `- 目标业务项目：<PROJECT_ID>（路径：<REPO_PATH>）`,
      ``,
      `【请严格按顺序依次自动执行（以下 3 步已由本指令完整覆盖）】`,
      `1. 审查与执行端就绪（Reviewer & Executor）：`,
      `   - 若使用 codex-cli，执行 codex login status 确认登录状态；`,
      `   - 若使用 dsh-cli / openai-compat / deepseek-harness，仅检查对应环境变量（如 DEEPSEEK_API_KEY）是否已存在，若缺失请提醒我设置；不要打印密钥值。`,
      `2. 编排器与目标项目注册（MACA）：`,
      `   - 在 ${repoRoot} 运行：`,
      `     "${nodeExe}" scripts/setup.mjs register <PROJECT_ID> "<REPO_PATH>" --modes review,implement,integrate --bin "${nodeExe}"`,
      `   - 检查 ${path.join(repoRoot, 'config', 'projects.json')} 中 <PROJECT_ID> 的 mcp_check_argv，帮我把该项目常用的测试命令登记进去。`,
      `   - 运行 "${nodeExe}" scripts/setup.mjs doctor，确认返回 health: "ok"。`,
      `3. 主控端挂载 MCP（Controller）：${mountStepZh}`,
      `4. 完成后向我汇报：已修改的文件列表、doctor 检查结果，以及提醒我「${restartZh}」后调用 maca_doctor 与 maca_list_projects 掌握双端状态并完成最终验证。`,
    ].join('\n');

    const autoEn = [
      `Please automatically set up MACA (Multi-Agent Cooperative Architects) on "${hostLabelEn}" and verify each step (never print or log any plaintext API keys):`,
      ``,
      `[Environment & Paths]`,
      `- MACA Repo: ${repoRoot}`,
      `- Node Executable: ${nodeExe}`,
      `- MCP Server Entry: ${adapterPath}`,
      `- Active Role Preset: ${presetName} (Reviewer=${revAdapter}, Executor=${execAdapter})`,
      `- Target Project: <PROJECT_ID> (Path: <REPO_PATH>)`,
      ``,
      `[Execute All 3 Steps in Order — Fully Covered by This Prompt]`,
      `1. Reviewer & Executor Auth Check:`,
      `   - If using codex-cli, run codex login status to verify login;`,
      `   - If using dsh-cli / openai-compat / deepseek-harness, check only whether the required env var (e.g. DEEPSEEK_API_KEY) is set; remind me if missing without printing its value.`,
      `2. MACA Project Registration:`,
      `   - In ${repoRoot}, run:`,
      `     "${nodeExe}" scripts/setup.mjs register <PROJECT_ID> "<REPO_PATH>" --modes review,implement,integrate --bin "${nodeExe}"`,
      `   - Inspect ${path.join(repoRoot, 'config', 'projects.json')} and add the project's approved test commands to mcp_check_argv.`,
      `   - Run "${nodeExe}" scripts/setup.mjs doctor and confirm health is "ok".`,
      `3. Controller Host MCP Mount: ${mountStepEn}`,
      `4. Report the modified files, doctor status, and remind me to "${restartEn}" and call maca_doctor + maca_list_projects to confirm full visibility of both Reviewer and Executor.`,
    ].join('\n');

    const dailyZh = [
      `请作为 MACA 主控，通过 maca MCP 服务协同完成项目 <PROJECT_ID> 的本次任务：<在这里写你的需求>`,
      ``,
      `要求严格按 5 阶段交付门禁执行：`,
      `1. 先调用 maca_list_projects 确认 <PROJECT_ID> 配置与白名单命令。`,
      `2. 如有架构或边界风险，先调用 maca_review（compact: true）做只读审查（若返回 controller_self_review 则由你直接完成只读审查）。`,
      `3. 将改动拆分为 1–4 个文件的模块工单，调用 maca_implement（compact: true）在隔离 worktree 中实现并跑通 M4 快照验收。`,
      `4. 仅在 status === "verified_ready_to_apply" 时调用 maca_apply 合入主仓。`,
      `5. 全部模块合入后调用 maca_integrate 运行跨模块集成门禁，确认 candidate_digest 通过后汇报结果，并调用 maca_cleanup 清理工作树。`,
    ].join('\n');

    const dailyEn = [
      `Act as the MACA controller using the maca MCP server to deliver this task for project <PROJECT_ID>: <DESCRIBE YOUR TASK HERE>`,
      ``,
      `Follow the 5-stage delivery gate strictly:`,
      `1. Call maca_list_projects to confirm <PROJECT_ID> settings and approved check commands.`,
      `2. For design/contract risk, call maca_review (compact: true) — if controller_self_review is returned, perform the read-only review directly.`,
      `3. Dispatch scoped 1–4 file work orders via maca_implement (compact: true) in isolated worktrees with M4 snapshot verification.`,
      `4. Call maca_apply only when status === "verified_ready_to_apply".`,
      `5. Run maca_integrate across combined modules, verify confirmed candidate_digest, report results, and run maca_cleanup.`,
    ].join('\n');

    return { auto_setup_prompt_zh: autoZh, auto_setup_prompt_en: autoEn, daily_prompt_zh: dailyZh, daily_prompt_en: dailyEn };
  };

  const sharedSide2Zh = [
    '在「角色配方」页选定三方角色组合（如 gpt-lead-deepseek-exec / antigravity-lead-gpt-exec）并点击保存。',
    '按所选审查/执行适配器完成鉴权：codex-cli 运行 codex login；dsh-cli / openai-compat 在系统或启动终端设置 DEEPSEEK_API_KEY（或对应 Provider 的 API Key）；如用 openai-compat 需在 config/runtime.json 将对应 provider 的 enabled 设为 true。',
    '如需使用桌面端 DeepSeek Harness，在 config/runtime.json 的 adapters.dsh_cli.dsh_exe 填入 dsh.cmd 绝对路径。',
  ];
  const sharedSide2En = [
    'In the Roles & Presets tab, select your 3-role preset (e.g. gpt-lead-deepseek-exec or antigravity-lead-gpt-exec) and save.',
    'Authenticate the chosen reviewer/executor adapters: run codex login for codex-cli; set DEEPSEEK_API_KEY (or provider key) in your environment for dsh-cli / openai-compat; set enabled: true for openai-compat providers in config/runtime.json.',
    'If using DeepSeek Harness Desktop, set adapters.dsh_cli.dsh_exe to your dsh.cmd absolute path in config/runtime.json.',
  ];
  const sharedSide3Zh = [
    '注册目标 Git 仓库：node scripts/setup.mjs register <project_id> <repo_path> --modes review,implement,integrate --bin <node_exe_path>',
    '打开 config/projects.json，在对应项目的 mcp_check_argv 中登记允许通过 MCP 运行的测试命令数组（例如 [["node", "tests/unit.test.mjs"]]）。',
    '运行 node scripts/setup.mjs doctor，确认工具链、项目与权限状态全部为 ok。',
  ];
  const sharedSide3En = [
    'Register your Git repo: node scripts/setup.mjs register <project_id> <repo_path> --modes review,implement,integrate --bin <node_exe_path>',
    'Open config/projects.json and add approved test command vectors to mcp_check_argv for that project.',
    'Run node scripts/setup.mjs doctor and confirm overall health is ok.',
  ];
  const dailyUsageZh = [
    '日常派单：直接打开主控端对话，告诉它使用 maca MCP 完成需求（主控会自动执行 maca_list_projects → 审查 → 派单实现 maca_implement → 验收合入 maca_apply → 集成门禁 maca_integrate）。',
    '随时切换模型组合：在本面板「角色配方」页点击切换预设并保存，下一张工单立即生效，无需重装 MCP。',
    '新增项目仓库：只需对新仓库执行一次 setup.mjs register 并配置 mcp_check_argv。',
    '查看证据与清理：在「任务与验收」页按 attempt_id 查看脱敏详情；定期在主控调用 maca_cleanup（或运行 node src/cli.mjs cleanup）清理已完成的工作树。',
  ];
  const dailyUsageEn = [
    'Daily tasks: Open your controller host and ask it to deliver a feature via the maca MCP server (maca_list_projects → review → maca_implement → maca_apply → maca_integrate).',
    'Switch model pairings anytime: Pick another preset in Roles & Presets and save — takes effect on the very next work order without reinstalling MCP.',
    'Add another repo: Just run setup.mjs register once for the new repo and register its mcp_check_argv.',
    'Inspect & prune: Inspect per-attempt evidence under Tasks & Evidence, and periodically run maca_cleanup (or node src/cli.mjs cleanup) to prune finished worktrees.',
  ];

  if (target === 'codex') {
    const side1Zh = [
      '运行 node scripts/setup.mjs host codex，自动生成 codex-mcp.toml 与 AGENTS.md。',
      '将下方 [mcp_servers.maca] 配置粘贴进 ~/.codex/config.toml，并将生成的 AGENTS.md 放入目标项目根目录。',
      '完全重启 Codex CLI / Codex App，确保新挂载的 maca MCP 服务加载生效。',
    ];
    const side1En = [
      'Run node scripts/setup.mjs host codex to generate codex-mcp.toml and AGENTS.md.',
      'Paste the [mcp_servers.maca] block below into ~/.codex/config.toml and place AGENTS.md in your project root.',
      'Restart Codex CLI / Codex App so the maca MCP server is loaded.',
    ];
    return {
      host: 'codex',
      title: 'Codex CLI / App (GPT 主控)',
      title_zh: 'Codex CLI / App (GPT 主控)',
      title_en: 'Codex CLI / App (GPT Controller)',
      file_hint: '~/.codex/config.toml & AGENTS.md',
      command_hint: 'node scripts/setup.mjs host codex',
      steps: side1Zh,
      steps_zh: side1Zh,
      steps_en: side1En,
      ...makeAutoSetupPrompts({
        hostLabelZh: 'Codex CLI / App (GPT 主控)',
        hostLabelEn: 'Codex CLI / App (GPT Controller)',
        mountStepZh: `运行 "${nodeExe}" "${path.join(repoRoot, 'scripts', 'setup.mjs')}" host codex 生成 codex-mcp.toml 与 AGENTS.md，将 [mcp_servers.maca] 合并写入 ~/.codex/config.toml（不要覆盖我原有配置），并将 AGENTS.md 复制到 <REPO_PATH>。`,
        mountStepEn: `Run "${nodeExe}" "${path.join(repoRoot, 'scripts', 'setup.mjs')}" host codex, merge [mcp_servers.maca] into ~/.codex/config.toml without removing existing settings, and copy AGENTS.md into <REPO_PATH>.`,
        restartZh: '重启 Codex 会话',
        restartEn: 'restart Codex',
      }),
      first_time: {
        controller_zh: side1Zh,
        controller_en: side1En,
        workers_zh: sharedSide2Zh,
        workers_en: sharedSide2En,
        orchestrator_zh: sharedSide3Zh,
        orchestrator_en: sharedSide3En,
      },
      daily_usage_zh: dailyUsageZh,
      daily_usage_en: dailyUsageEn,
      snippet: `[mcp_servers.maca]\ncommand = "${escapedNode}"\nargs = ["${escapedAdapter}"]\nstartup_timeout_sec = 30\ntool_timeout_sec = 960\n`,
    };
  }
  if (target === 'claude') {
    const side1Zh = [
      '在目标项目根目录运行 node scripts/setup.mjs host claude --out <repo_path>，生成 .mcp.json 与 CLAUDE.md。',
      '也可手动将下方 JSON 写入项目根目录的 .mcp.json。',
      '重新打开 Claude Code，在提示时批准启用 maca MCP 服务。',
    ];
    const side1En = [
      'Run node scripts/setup.mjs host claude --out <repo_path> to generate .mcp.json and CLAUDE.md.',
      'Or paste the JSON snippet below into .mcp.json in your project root.',
      'Reopen Claude Code and approve the maca MCP server when prompted.',
    ];
    return {
      host: 'claude',
      title: 'Claude Code (Claude 主控)',
      title_zh: 'Claude Code (Claude 主控)',
      title_en: 'Claude Code (Claude Controller)',
      file_hint: '.mcp.json & CLAUDE.md',
      command_hint: 'node scripts/setup.mjs host claude',
      steps: side1Zh,
      steps_zh: side1Zh,
      steps_en: side1En,
      ...makeAutoSetupPrompts({
        hostLabelZh: 'Claude Code (Claude 主控)',
        hostLabelEn: 'Claude Code (Claude Controller)',
        mountStepZh: `运行 "${nodeExe}" "${path.join(repoRoot, 'scripts', 'setup.mjs')}" host claude --out "<REPO_PATH>" 生成 .mcp.json 与 CLAUDE.md（如文件已存在请安全合并 maca 条目）。`,
        mountStepEn: `Run "${nodeExe}" "${path.join(repoRoot, 'scripts', 'setup.mjs')}" host claude --out "<REPO_PATH>" to generate/merge .mcp.json and CLAUDE.md.`,
        restartZh: '重新打开 Claude Code 并批准 maca MCP',
        restartEn: 'reopen Claude Code and approve maca MCP',
      }),
      first_time: {
        controller_zh: side1Zh,
        controller_en: side1En,
        workers_zh: sharedSide2Zh,
        workers_en: sharedSide2En,
        orchestrator_zh: sharedSide3Zh,
        orchestrator_en: sharedSide3En,
      },
      daily_usage_zh: dailyUsageZh,
      daily_usage_en: dailyUsageEn,
      snippet: JSON.stringify({ mcpServers: { maca: { command: nodeExe, args: [adapterPath] } } }, null, 2),
    };
  }
  if (target === 'cursor') {
    const side1Zh = [
      '运行 node scripts/setup.mjs host cursor --out <repo_path>，生成 .cursor/mcp.json 与 .cursor/rules/maca.mdc。',
      '打开 Cursor Settings → MCP，点击刷新并确认 maca 状态为已连接（绿灯）。',
      '在 Cursor Agent 对话中即可直接调用 maca_* 工具。',
    ];
    const side1En = [
      'Run node scripts/setup.mjs host cursor --out <repo_path> to generate .cursor/mcp.json and .cursor/rules/maca.mdc.',
      'Open Cursor Settings → MCP, refresh, and confirm maca shows connected.',
      'Use maca_* tools directly in Cursor Agent chat.',
    ];
    return {
      host: 'cursor',
      title: 'Cursor (IDE 主控)',
      title_zh: 'Cursor (IDE 主控)',
      title_en: 'Cursor (IDE Controller)',
      file_hint: '.cursor/mcp.json & .cursor/rules/maca.mdc',
      command_hint: 'node scripts/setup.mjs host cursor',
      steps: side1Zh,
      steps_zh: side1Zh,
      steps_en: side1En,
      ...makeAutoSetupPrompts({
        hostLabelZh: 'Cursor (IDE 主控)',
        hostLabelEn: 'Cursor (IDE Controller)',
        mountStepZh: `运行 "${nodeExe}" "${path.join(repoRoot, 'scripts', 'setup.mjs')}" host cursor --out "<REPO_PATH>" 生成/合并 .cursor/mcp.json 与 .cursor/rules/maca.mdc。`,
        mountStepEn: `Run "${nodeExe}" "${path.join(repoRoot, 'scripts', 'setup.mjs')}" host cursor --out "<REPO_PATH>" to generate/merge .cursor/mcp.json and .cursor/rules/maca.mdc.`,
        restartZh: '在 Cursor Settings → MCP 中刷新启用 maca',
        restartEn: 'refresh and enable maca in Cursor Settings → MCP',
      }),
      first_time: {
        controller_zh: side1Zh,
        controller_en: side1En,
        workers_zh: sharedSide2Zh,
        workers_en: sharedSide2En,
        orchestrator_zh: sharedSide3Zh,
        orchestrator_en: sharedSide3En,
      },
      daily_usage_zh: dailyUsageZh,
      daily_usage_en: dailyUsageEn,
      snippet: JSON.stringify({ mcpServers: { maca: { command: nodeExe, args: [adapterPath] } } }, null, 2),
    };
  }
  if (target === 'antigravity') {
    const side1Zh = [
      '运行 node scripts/setup.mjs（或 node scripts/setup.mjs host antigravity），自动安装插件至 ~/.gemini/config/plugins/codex-orchestrator/。',
      '在 Antigravity 打开 Plugins 列表，确认 Codex Orchestrator 插件处于启用状态。',
      '新开一个对话窗口（使最新 MCP 工具列表生效），输入 /codex-orchestrator 即可调用。',
    ];
    const side1En = [
      'Run node scripts/setup.mjs (or host antigravity) to install the plugin into ~/.gemini/config/plugins/codex-orchestrator/.',
      'Ensure Codex Orchestrator is enabled under Antigravity Plugins.',
      'Start a fresh conversation to load the latest MCP tool schema and invoke /codex-orchestrator.',
    ];
    return {
      host: 'antigravity',
      title: 'Google Antigravity (Gemini 主控)',
      title_zh: 'Google Antigravity (Gemini 主控)',
      title_en: 'Google Antigravity (Gemini Controller)',
      file_hint: '~/.gemini/config/plugins/codex-orchestrator/mcp_config.json',
      command_hint: 'node scripts/setup.mjs host antigravity',
      steps: side1Zh,
      steps_zh: side1Zh,
      steps_en: side1En,
      ...makeAutoSetupPrompts({
        hostLabelZh: 'Google Antigravity (Gemini 主控)',
        hostLabelEn: 'Google Antigravity (Gemini Controller)',
        mountStepZh: `在 ${repoRoot} 运行 "${nodeExe}" scripts/setup.mjs 自动渲染并安装 Antigravity 插件与最新 SKILL.md。`,
        mountStepEn: `In ${repoRoot}, run "${nodeExe}" scripts/setup.mjs to render and install the Antigravity plugin and latest SKILL.md.`,
        restartZh: '在 Antigravity 新开对话并确认插件已开启',
        restartEn: 'open a new Antigravity conversation with the plugin enabled',
      }),
      first_time: {
        controller_zh: side1Zh,
        controller_en: side1En,
        workers_zh: sharedSide2Zh,
        workers_en: sharedSide2En,
        orchestrator_zh: sharedSide3Zh,
        orchestrator_en: sharedSide3En,
      },
      daily_usage_zh: dailyUsageZh,
      daily_usage_en: dailyUsageEn,
      snippet: JSON.stringify({ mcpServers: { 'codex-orchestrator': { command: nodeExe, args: [adapterPath], timeoutSeconds: 960 } } }, null, 2),
    };
  }
  throw new Error(`Unsupported host '${host}'`);
}

/**
 * Start the zero-dependency loopback-only MACA status & config dashboard server.
 */
export async function startUiServer({
  port = 4790,
  runtimePath = null,
  projectsPath = null,
  runtime = null,
  projectsConfig = null,
  repoRoot = ORCH_ROOT,
} = {}) {
  const token = crypto.randomBytes(32).toString('hex');
  const defaultCfgDir = repoRoot !== ORCH_ROOT ? path.join(repoRoot, 'config') : resolveDefaultConfigDir();
  const resolvedRuntimePath = runtimePath || path.join(defaultCfgDir, 'runtime.json');
  const resolvedProjectsPath = projectsPath || path.join(defaultCfgDir, 'projects.json');

  const getLiveConfig = () => {
    const rt = runtime || loadRuntimeConfig({ runtimePath: resolvedRuntimePath });
    const pj = projectsConfig || loadProjectsConfig({ projectsPath: resolvedProjectsPath });
    return { rt, pj };
  };

  const server = http.createServer(async (req, res) => {
    if (!isAllowedHostHeader(req.headers.host)) {
      return sendJson(res, 403, { error: 'Forbidden Host header (loopback only)' });
    }
    const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = urlObj.pathname;

    try {
      if (req.method === 'GET' && pathname === '/') {
        const html = fs.readFileSync(UI_HTML_PATH, 'utf8').replace('__MACA_SESSION_TOKEN__', token);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(html);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/overview') {
        const { rt, pj } = getLiveConfig();
        return sendJson(res, 200, buildOverviewPayload({ runtime: rt, projectsConfig: pj, resolvedRuntimePath }));
      }

      if (req.method === 'GET' && pathname === '/api/tasks') {
        const { rt } = getLiveConfig();
        const limit = Number(urlObj.searchParams.get('limit') || 30);
        return sendJson(res, 200, { tasks: listRecentTasks(rt.state_dir, limit) });
      }

      const attemptMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/attempts\/([^/]+)$/);
      if (req.method === 'GET' && attemptMatch) {
        const { rt } = getLiveConfig();
        const taskId = decodeURIComponent(attemptMatch[1]);
        const attemptId = decodeURIComponent(attemptMatch[2]);
        validateTaskId(taskId);
        const detail = readAttemptDetail(rt.state_dir, taskId, attemptId);
        return sendJson(res, detail.ok ? 200 : 404, detail);
      }

      const hostMatch = pathname.match(/^\/api\/hosts\/([^/]+)$/);
      if (req.method === 'GET' && hostMatch) {
        const { rt } = getLiveConfig();
        const roles = resolveRoleBinding(rt);
        const snippet = buildHostSnippet(decodeURIComponent(hostMatch[1]), repoRoot, rt.node_exe || process.execPath, roles);
        return sendJson(res, 200, snippet);
      }

      if (req.method === 'POST' && pathname === '/api/roles') {
        const supplied = req.headers['x-maca-token'];
        if (typeof supplied !== 'string' || supplied !== token) {
          return sendJson(res, 403, { error: 'Invalid or missing X-MACA-Token' });
        }
        const body = await readJsonBody(req);
        const nextRoles = body?.roles;
        if (!nextRoles || typeof nextRoles !== 'object' || Array.isArray(nextRoles)) {
          return sendJson(res, 400, { error: 'Request body must include a roles object' });
        }
        const validated = resolveRoleBinding({ roles: nextRoles });
        let diskRuntime = {};
        if (fs.existsSync(resolvedRuntimePath)) {
          diskRuntime = JSON.parse(fs.readFileSync(resolvedRuntimePath, 'utf8'));
        }
        const updated = { ...diskRuntime, roles: nextRoles };
        atomicWriteJson(resolvedRuntimePath, updated);
        if (runtime) runtime.roles = nextRoles;
        return sendJson(res, 200, { ok: true, roles: validated });
      }

      if (req.method === 'POST' && pathname === '/api/secrets') {
        const supplied = req.headers['x-maca-token'];
        if (typeof supplied !== 'string' || supplied !== token) {
          return sendJson(res, 403, { error: 'Invalid or missing X-MACA-Token' });
        }
        const body = await readJsonBody(req);
        const key = typeof body?.key === 'string' ? body.key.trim() : '';
        if (!ALLOWED_SECRET_KEYS.has(key)) {
          return sendJson(res, 400, {
            error: `Unsupported secret key '${key}': expected one of ${[...ALLOWED_SECRET_KEYS].join(', ')}`,
          });
        }
        const action = body?.action === 'delete' ? 'delete' : 'set';
        const configDir = path.dirname(resolvedRuntimePath);
        const map = readSecretsEnvMap(configDir);
        if (action === 'delete') {
          map.delete(key);
          writeSecretsEnvMap(map, configDir);
          delete process.env[key];
          return sendJson(res, 200, { ok: true, key, configured: false, source: 'missing' });
        }
        const value = typeof body?.value === 'string' ? body.value.trim() : '';
        if (value.length < 6 || /[\r\n]/.test(value)) {
          return sendJson(res, 400, { error: 'API key must be a single-line string of at least 6 characters' });
        }
        map.set(key, value);
        writeSecretsEnvMap(map, configDir);
        process.env[key] = value;
        return sendJson(res, 200, { ok: true, key, configured: true, source: 'secrets.env' });
      }

      return sendJson(res, 404, { error: `Not found: ${pathname}` });
    } catch (err) {
      return sendJson(res, 400, { error: String(err?.message || err) });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;

  return {
    server,
    port: actualPort,
    url: `http://127.0.0.1:${actualPort}`,
    token,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
