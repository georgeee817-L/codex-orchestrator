import { readAccountRateLimits } from '../account-quota.mjs';
import { runCodex } from '../codex-runner.mjs';
import { discoverCodexModels } from '../models.mjs';

export const codexCliAdapter = Object.freeze({
  id: 'codex-cli',
  capabilities: Object.freeze({
    supports_resume: true,
    supports_native_sandbox: true,
    supports_reasoning_effort: true,
    supports_account_window: true,
    uses_child_pid: true,
  }),

  listModels({ runtime }) {
    return discoverCodexModels(runtime);
  },

  async probeQuota({ runtime, apiKeyEnvVar }) {
    return readAccountRateLimits({ runtime, apiKeyEnvVar });
  },

  async run({
    runtime,
    order,
    sandboxMode,
    workspaceDir,
    promptText,
    prevRecord,
    auth,
    signal,
    onPid,
    onProgress,
  }) {
    const res = await runCodex({
      runtime,
      order,
      sandboxMode,
      workspaceDir,
      promptText,
      prevRecord,
      auth,
      signal,
      onPid,
      onProgress,
    });
    return {
      ...res,
      adapter: 'codex-cli',
      usage_source: res.usage ? 'codex_exec_json' : null,
      tool_calls: res.mcp_tool_calls ?? 0,
    };
  },
});
