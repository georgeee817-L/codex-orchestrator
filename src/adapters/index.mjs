import { claudeCodeAdapter } from './claude-code.mjs';
import { codexCliAdapter } from './codex-cli.mjs';
import { deepseekHarnessAdapter } from './deepseek-harness.mjs';
import { dshCliAdapter } from './dsh-cli.mjs';
import { openaiCompatAdapter } from './openai-compat.mjs';

export const DEFAULT_ADAPTER_ID = 'codex-cli';
export const VIRTUAL_ADAPTERS = new Set(['controller_self']);

const REGISTRY = new Map([
  [codexCliAdapter.id, codexCliAdapter],
  [claudeCodeAdapter.id, claudeCodeAdapter],
  [dshCliAdapter.id, dshCliAdapter],
  [deepseekHarnessAdapter.id, deepseekHarnessAdapter],
  [openaiCompatAdapter.id, openaiCompatAdapter],
]);

export function normalizeAdapterId(raw, { allowVirtual = false } = {}) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return DEFAULT_ADAPTER_ID;
  }
  const id = String(raw).trim().toLowerCase();
  if (allowVirtual && VIRTUAL_ADAPTERS.has(id)) {
    return id;
  }
  if (!REGISTRY.has(id)) {
    throw new Error(`Unknown adapter '${raw}': expected one of ${[...REGISTRY.keys()].join(', ')}`);
  }
  return id;
}

export function getAdapter(rawId) {
  const id = normalizeAdapterId(rawId);
  return REGISTRY.get(id);
}

export function listAdapters() {
  return [...REGISTRY.values()].map((a) => ({
    id: a.id,
    capabilities: { ...a.capabilities },
  }));
}
