# MACA — Multi-Agent Cooperative Architects（多智能体协同架构与安全交付门禁 · v2.2）

[![CI](https://github.com/georgeee817-L/maca-orchestrator/actions/workflows/ci.yml/badge.svg)](https://github.com/georgeee817-L/maca-orchestrator/actions/workflows/ci.yml)

[English](README.md) | **简体中文**

一个零第三方依赖的 Node.js **多智能体协同编排器与工程交付门禁**，支持 **任意 MCP 主控端**（Codex / GPT、Claude Code、Cursor、Google Antigravity）安全调度 **任意审查与执行 AI**（`codex-cli`、`claude-code`、DeepSeek Harness `dsh-cli`、以及覆盖 DeepSeek / Qwen / GLM / Ollama 的 `openai-compat`）。

它不盲信模型的口头自述，也不授予无限制的磁盘写入权限；每一次委派都会依次经过隔离的 `git worktree`、独立的文件系统基线审计、受测快照验证、白名单事务性应用，以及真实的跨模块集成门禁。同时内置零依赖本地中英双语面板（`npm run ui`），提供三角色配方切换、只写不回显的本地 API Key 录入，以及**一键复制给 AI 自动完成 3 端接入配置**。

---

## 核心架构

```text
Antigravity（规划 / 验收 / 集成总控）
   │  通过 Skill + 轻量 stdio MCP（src/mcp-adapter.mjs，timeoutSeconds: 960）
   ▼
核心运行器与安全护栏（src/*.mjs）
   ├─ M1 注册表与路径防护      ：项目白名单、Git 顶层校验、NTFS 联接点与 ADS 防护
   ├─ M2 工作区管理器          ：原子 run_token 锁、禁用 Git Hook、独立 detached worktree
   ├─ M3 Codex 运行器          ：直接拉起二进制、UTF-8 stdin、`--ignore-user-config`、进程树终止
   ├─ M4 独立验收与事务应用    ：文件系统基线审计、受测快照绑定、独占创建与失败自动回滚
   └─ M5 跨模块集成门禁        ：全树内容摘要 + 真实跨模块冒烟/集成测试
```

### 为什么强制传入 `--ignore-user-config --ignore-rules`？
当本机同时安装了 Codex 桌面端时，默认启动会继承桌面端的 MCP 服务和记忆存储，绕过 CLI 沙箱。传入 `--ignore-user-config --ignore-rules -c windows.sandbox="elevated" -c forced_login_method="chatgpt"` 既能保留你的 ChatGPT Plus OAuth 登录态，又能让每次执行严格隔离。

---

## 环境要求

1. **操作系统**：**Windows**、**macOS** 或 **Linux**（通过 GitHub Actions 三平台持续验证）。
2. **Node.js** `>= 20`（已在 Node 20 / 22 / 26 验证；零第三方 npm 依赖）。
3. **Git**（Windows 下支持便携版 **MinGit** 或 **Git for Windows**；macOS / Linux 使用系统 `git`）。
4. **执行 / 审查后端（按需任选）**：OpenAI Codex CLI（`npm install -g @openai/codex` + `codex login`）、Claude Code（`claude`）、DeepSeek Harness（`dsh`），或任意 OpenAI 兼容 API（DeepSeek / Qwen / GLM / Ollama）。

---

## 快速开始（免克隆 `npm` / `npx`，或源码克隆）

### 方式 A：免克隆一键安装（`npm` / `npx`）

```bash
# 全局安装（或直接用 `npx maca-orchestrator <子命令>` 零安装运行）
npm install -g maca-orchestrator

# 零额度体验跨模块契约冲突拦截演示（无需先登录 Codex）
maca demo

# 1. 自动探测工具链、初始化 ~/.maca/config/*.json 与宿主 MCP 配置
maca setup
#    或为 Codex / Claude Code / Cursor 生成一键接入配置：
#    maca host codex|claude|cursor

# 2. 注册需要 MACA 协同管理的 Git 仓库
maca register my-app /path/to/my-app --modes review,implement,integrate --shared-dep node_modules

# 3. 检查环境健康度并启动本地双语状态面板
maca doctor
maca ui
```

> 通过 `npm`/`npx` 安装时，MACA 会自动将可写配置与任务状态存放在 `~/.maca/`（可通过环境变量 `MACA_HOME` 自定义），不污染包目录。

### 方式 B：源码克隆部署

```bash
git clone https://github.com/georgeee817-L/maca-orchestrator.git
cd maca-orchestrator

# 可选：全新克隆即可直接运行测试与零额度契约演示（无需先登录 Codex 或生成 config/runtime.json）
npm test
npm run demo:contract

# 1. 自动探测 node/git/codex，生成本地 config/*.json，并安装宿主插件
node scripts/setup.mjs
#    或为 Codex / Claude Code / Cursor 生成一键接入配置：
#    node scripts/setup.mjs host codex|claude|cursor

# 2. 注册需要 MACA 协同管理的 Git 仓库
#    （按需添加 `--shared-dep node_modules`，让独立验收快照安全复制本地依赖）
node scripts/setup.mjs register my-app /path/to/my-app --modes review,implement,integrate --shared-dep node_modules

# 3. 检查环境健康度并启动本地双语状态面板
node scripts/setup.mjs doctor
npm run ui
```

> **提示**：本机配置文件与运行数据（`config/runtime.json`、`config/projects.json`、`state/`、`scratch/`）均已加入 `.gitignore`，不会提交个人路径或任务日志。配置模板见 `config/runtime.example.json` 与 `config/projects.example.json`。

---

## 核心特性（v1.3）

- **评审层与执行层分流、严格 `deep` 准入与 L4 人工审批**：
  - **评审层（`codex_review`）**：`light` / `standard` 默认使用 `gpt-6.2-astra`（`medium`），`deep` 使用 `gpt-6.2-astra`（`high`）。日常 `astra/medium` 评审不消耗 24 小时重度 `deep` 额度。
  - **执行层（`codex_implement`）**：`light` 使用 `gpt-6.2-sol`（`high`），`standard` 使用 `gpt-6.2-sol`（`xhigh`），`deep` 使用 `gpt-6.2-astra`（`medium`）。
  - **跨项目 24h `deep` 原子限额与 L4 审批**：重度 `deep` 运行受 `quota.max_deep_runs_24h`（默认 24 小时 4 次，跨项目原子占槽）约束；`astra/xhigh`、任意模型 `max` 或超限 `deep` 必须经用户批准并通过本地 CLI `--approve-elevated` 执行；策略层硬禁用 `ultra`。
- **动态模型目录与额度熔断**：通过 `codex_list_models` / `node src/cli.mjs models` 动态读取当前账号可用模型与别名（`sol`、`astra`、`terra`、`luna`）；遇到 `429 / rate_limited` 自动触发冷却熔断（不消耗代码重试次数）；支持 `quota.max_launches_per_task`、`order.max_launches` 与 `quota.allowed_profiles` 硬边界控制。
- **账户窗口校准与多里程碑用量预估（`codex_estimate_usage`）**：通过 `codex app-server` 的 `account/rateLimits/read`（自动剥离账号标识）采样 5 小时 / 7 天窗口增量，排除跨重置、API 回退与并发重叠样本，支持单工单与多里程碑项目预估及时间顺序留出回测。
- **紧凑摘要返回与按次日志索引（`compact: true`）**：本地确定性生成紧凑摘要（实测平均减少约 75% UTF-8 传输字节），保留首条可操作错误、文件位置与 `detail_ref`，并对输出中的 `Bearer` / `sk-` 凭证统一脱敏；每次运行与独立验收均独立落盘于 `state/tasks/<task_id>.attempts/`，支持随时按 `attempt_id` 回查。
- **零额度契约冲突演示与工作流测量工具**：内置跨模块契约不匹配完整复现脚本（`npm run demo:contract`）、离线历史耗时与快照复制报告（`npm run report:metrics`），以及 AB/BA 双模型 vs 直接 Codex 对照实验与快照压测工具（`npm run compare:workflows`）。
- **多适配器角色绑定与 DeepSeek Harness 支持（`adapter: "codex-cli" | "dsh-cli" | "deepseek-harness"`）**：支持在 `config/runtime.json` 中把评审层与执行层绑定到不同模型/适配器（例如：`review` 用 `codex-cli` 的 `gpt-6.2-astra/medium`，`implement` 用 DeepSeek Harness）。同时提供 **`dsh-cli`**（直接以 `shell: false` 拉起 DeepSeek Harness 桌面版自带 `dsh` 无头 CLI，支持 `--permission-mode` 与 `--session-id` 续跑）与 **`deepseek-harness`**（内置零依赖 HTTP API Harness，`light`=`deepseek-chat`、`standard`/`deep`=`deepseek-reasoner`，带多轮 `reasoning_content` 内存保真、SSRF/重定向防护与请求前 token 预算预留）。
- **可选 API Key 回退（默认关闭）**：`auth.allow_api_key_fallback` 默认为 `false`，确保 ChatGPT Plus 用户不会产生意外 API 账单。

---

## 常用 CLI 命令

```bash
node src/cli.mjs run orders/my-task.order.json
node src/cli.mjs estimate orders/my-task.order.json [--live-account]
node src/cli.mjs verify <task_id>
node src/cli.mjs apply <task_id>
node src/cli.mjs integrate <project_id> orders/integration.json
node src/cli.mjs status <task_id> [--compact] [--attempt <id>]
node src/cli.mjs cancel <task_id>
node src/cli.mjs models
node src/cli.mjs quota [--live-account | --reset]
node src/cli.mjs doctor
node src/cli.mjs cleanup [--project <id>] [--include-failed] [--dry-run]

# 零依赖本地中英双语状态面板（三角色配方、一键复制 AI 自动配置、本地只写 API Key 录入）
npm run ui

# 为 Codex / Claude Code / Cursor / Antigravity 生成主控端 MCP 与规则配置
node scripts/setup.mjs host codex
node scripts/setup.mjs host claude
node scripts/setup.mjs host cursor
node scripts/setup.mjs host antigravity

# 零额度跨模块契约冲突演示、本地指标报告与 P3 对照实验/快照压测
npm run demo:contract
npm run report:metrics
npm run compare:workflows -- --plan --rounds 3
npm run compare:workflows -- --snapshot-bench --files 200 --shared-files 200
```

---

## 目录结构

- `src/` — 核心编排模块（`config.mjs`、`path-guard.mjs`、`registry.mjs`、`workspace-manager.mjs`、`codex-runner.mjs`、`verifier-applier.mjs`、`integration-gate.mjs`、`policy.mjs`、`models.mjs`、`account-quota.mjs`、`usage-estimate.mjs`、`summary.mjs`、`cli.mjs`、`mcp-adapter.mjs`）
- `plugin/` — 可移植 Antigravity 插件源码（`plugin.json`、`mcp_config.template.json`、`skills/codex-orchestrator/SKILL.md`）
- `scripts/` — 自动安装脚本（`setup.mjs`）、离线指标报告（`benchmark-report.mjs`）与对照实验工具（`compare-workflows.mjs`）
- `examples/` — 跨模块契约冲突演示（`contract-mismatch-demo/`）与对照实验说明（`workflow-comparison/`）
- `tests/` — 自动化单元、集成与安全边界测试套件（46 项，`npm test`）

## 开源协议

[MIT](LICENSE)
