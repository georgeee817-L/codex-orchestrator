import { codexCliAdapter } from './codex-cli.mjs';
import { deepseekHarnessAdapter } from './deepseek-harness.mjs';
import { dshCliAdapter } from './dsh-cli.mjs';

export const DEFAULT_ADAPTER_ID = 'codex-cli';

const REGISTRY = new Map([
  [codexCliAdapter.id, codexCliAdapter],
  [dshCliAdapter.id, dshCliAdapter],
  [deepseekHarnessAdapter.id, deepseekHarnessAdapter],
]);

export function normalizeAdapterId(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return DEFAULT_ADAPTER_ID;
  }
  const id = String(raw).trim().toLowerCase();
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
