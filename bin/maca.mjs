#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const pkgRoot = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(pkgRoot, 'package.json'), 'utf8'));

function printHelp() {
  console.log(`MACA — Multi-Agent Cooperative Architects (${pkg.name} v${pkg.version})

Usage:
  maca <command> [options]

Setup & Host Integration:
  maca setup [--reset-profiles]       Auto-detect toolchain, init config, install Antigravity plugin
  maca register <id> <path> [opts]    Register a Git repository in the MACA whitelist
  maca host <host> [--out <dir>]      Generate MCP config for antigravity | codex | claude | cursor
  maca doctor                         Run non-destructive environment & health check

Runtime & Interfaces:
  maca ui [--port 4790]               Start the zero-dependency local bilingual dashboard
  maca mcp [--config-dir <dir>]       Start the stdio MCP server (used by MCP hosts)
  maca demo                           Run the zero-quota contract-mismatch verification demo

Work Orders & Operations:
  maca run <order.json>               Execute a review or implement work order
  maca verify <task_id>               Re-verify an isolated worktree candidate
  maca apply <task_id>                Transactionally apply verified allowlist changes
  maca integrate <project> <spec>     Run cross-module integration gate on an isolated snapshot
  maca status <task_id> [--compact]   Inspect task record or specific attempt detail
  maca cancel <task_id>               Terminate an active worker process tree cleanly
  maca models                         List available Codex models and routing profiles
  maca quota [--reset]                Inspect or reset 24h quota & cooldown state
  maca estimate <spec.json>           Estimate token/window usage for an order or milestone plan
  maca cleanup [--dry-run]            Prune finished worktrees safely
  maca unlock <project_id>            Release a reconciled workspace lock

Environment:
  MACA_HOME=<dir>                     Override writable config/state home (default: ~/.maca for npm/npx, repo root for git checkouts)

Options:
  -v, --version                       Print version
  -h, --help                          Show this help message`);
}

function forward(scriptRelPath, args) {
  const scriptPath = path.join(pkgRoot, scriptRelPath);
  const res = spawnSync(process.execPath, [scriptPath, ...args], {
    stdio: 'inherit',
    shell: false,
    windowsHide: false,
  });
  if (res.error) {
    console.error(res.error.message || res.error);
    process.exit(1);
  }
  process.exit(typeof res.status === 'number' ? res.status : 1);
}

const argv = process.argv.slice(2);
const cmd = argv[0];

if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
  printHelp();
  process.exit(0);
}

if (cmd === '-v' || cmd === '--version' || cmd === 'version') {
  console.log(`${pkg.name} v${pkg.version}`);
  process.exit(0);
}

if (cmd === 'setup') {
  forward(path.join('scripts', 'setup.mjs'), argv.slice(1));
} else if (cmd === 'register' || cmd === 'host') {
  forward(path.join('scripts', 'setup.mjs'), argv);
} else if (cmd === 'mcp') {
  forward(path.join('src', 'mcp-adapter.mjs'), argv.slice(1));
} else if (cmd === 'demo') {
  forward(path.join('examples', 'contract-mismatch-demo', 'run-demo.mjs'), argv.slice(1));
} else {
  forward(path.join('src', 'cli.mjs'), argv);
}
