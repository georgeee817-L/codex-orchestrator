import {
  DEFAULT_DEEPSEEK_ADAPTER_CONFIG,
  DEEPSEEK_TIER_DEFAULTS,
  deepseekHarnessAdapter,
  resolveDeepSeekConfig,
  validateEndpointUrl,
} from './deepseek-harness.mjs';

export const BUILTIN_OPENAI_COMPAT_PROVIDERS = Object.freeze({
  deepseek: Object.freeze({
    base_url: 'https://api.deepseek.com',
    api_key_env_var: 'DEEPSEEK_API_KEY',
    allow_private_endpoint: false,
    allowed_models: Object.freeze(['deepseek-chat', 'deepseek-reasoner']),
    tiers: DEEPSEEK_TIER_DEFAULTS,
  }),
  qwen: Object.freeze({
    base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    api_key_env_var: 'DASHSCOPE_API_KEY',
    allow_private_endpoint: false,
    allowed_models: Object.freeze(['qwen-plus', 'qwen-max', 'qwen3-coder-plus']),
    tiers: Object.freeze({
      light: Object.freeze({ model: 'qwen-plus', max_turns: 15, max_completion_tokens_per_turn: 4096 }),
      standard: Object.freeze({ model: 'qwen3-coder-plus', max_turns: 25, max_completion_tokens_per_turn: 8192 }),
      deep: Object.freeze({ model: 'qwen-max', max_turns: 35, max_completion_tokens_per_turn: 8192 }),
    }),
  }),
  glm: Object.freeze({
    base_url: 'https://open.bigmodel.cn/api/paas/v4',
    api_key_env_var: 'ZHIPU_API_KEY',
    allow_private_endpoint: false,
    allowed_models: Object.freeze(['glm-4.5-air', 'glm-4.5', 'glm-4.6']),
    tiers: Object.freeze({
      light: Object.freeze({ model: 'glm-4.5-air', max_turns: 15, max_completion_tokens_per_turn: 4096 }),
      standard: Object.freeze({ model: 'glm-4.5', max_turns: 25, max_completion_tokens_per_turn: 8192 }),
      deep: Object.freeze({ model: 'glm-4.6', max_turns: 35, max_completion_tokens_per_turn: 8192 }),
    }),
  }),
  ollama: Object.freeze({
    base_url: 'http://127.0.0.1:11434/v1',
    api_key_env_var: 'OLLAMA_API_KEY',
    allow_private_endpoint: true,
    allowed_models: Object.freeze(['qwen2.5-coder:32b', 'deepseek-r1:32b']),
    tiers: Object.freeze({
      light: Object.freeze({ model: 'qwen2.5-coder:32b', max_turns: 15, max_completion_tokens_per_turn: 4096 }),
      standard: Object.freeze({ model: 'deepseek-r1:32b', max_turns: 25, max_completion_tokens_per_turn: 8192 }),
      deep: Object.freeze({ model: 'deepseek-r1:32b', max_turns: 35, max_completion_tokens_per_turn: 8192 }),
    }),
  }),
});

export function resolveOpenAiCompatConfig(runtime = {}, providerName = 'deepseek', profileName = null) {
  const provider = String(providerName || runtime?.adapters?.openai_compat?.default_provider || 'deepseek').trim().toLowerCase();
  const builtin = BUILTIN_OPENAI_COMPAT_PROVIDERS[provider] || null;
  const rawProviders = runtime?.adapters?.openai_compat?.providers || {};
  const rawProviderCfg = rawProviders[provider] || (provider === 'deepseek' ? runtime?.adapters?.deepseek_harness : null) || {};

  if (!builtin && (!rawProviders || !Object.prototype.hasOwnProperty.call(rawProviders, provider))) {
    throw new Error(
      `Unknown openai-compat provider '${provider}': configure it under adapters.openai_compat.providers.${provider} or use one of ${Object.keys(BUILTIN_OPENAI_COMPAT_PROVIDERS).join(', ')}`
    );
  }

  const tierMap = rawProviderCfg.tiers || builtin?.tiers || DEEPSEEK_TIER_DEFAULTS;
  const tier = profileName && tierMap[profileName] ? tierMap[profileName] : null;
  const mergedRaw = {
    ...DEFAULT_DEEPSEEK_ADAPTER_CONFIG,
    ...(builtin || {}),
    ...rawProviderCfg,
    max_turns: rawProviderCfg.max_turns ?? tier?.max_turns ?? DEFAULT_DEEPSEEK_ADAPTER_CONFIG.max_turns,
    max_completion_tokens_per_turn:
      rawProviderCfg.max_completion_tokens_per_turn ??
      tier?.max_completion_tokens_per_turn ??
      DEFAULT_DEEPSEEK_ADAPTER_CONFIG.max_completion_tokens_per_turn,
  };

  return {
    provider,
    default_tier_model: tier?.model || (mergedRaw.allowed_models?.[0] ?? null),
    ...resolveDeepSeekConfig({ adapters: { deepseek_harness: mergedRaw } }, profileName),
  };
}

export const openaiCompatAdapter = Object.freeze({
  id: 'openai-compat',
  capabilities: Object.freeze({
    supports_resume: false,
    supports_native_sandbox: false,
    supports_reasoning_effort: false,
    supports_account_window: false,
    uses_child_pid: false,
  }),

  listModels({ runtime, provider = null }) {
    const cfg = resolveOpenAiCompatConfig(runtime, provider);
    return {
      ok: true,
      source: 'adapter_config',
      adapter: 'openai-compat',
      provider: cfg.provider,
      models: cfg.allowed_models.map((slug) => ({
        slug,
        visibility: 'list',
        supported_reasoning_levels: [],
      })),
    };
  },

  async probeQuota() {
    return null;
  },

  async run(opts) {
    const provider = opts.provider || opts.order?.provider || opts.runtime?.adapters?.openai_compat?.default_provider || 'deepseek';
    const cfg = resolveOpenAiCompatConfig(opts.runtime, provider, opts.profile);
    const synthRuntime = {
      ...(opts.runtime || {}),
      adapters: {
        ...(opts.runtime?.adapters || {}),
        deepseek_harness: cfg,
      },
    };
    const res = await deepseekHarnessAdapter.run({
      ...opts,
      runtime: synthRuntime,
      model: opts.model || cfg.default_tier_model,
    });
    return {
      ...res,
      adapter: 'openai-compat',
      provider: cfg.provider,
      usage_source: res.usage ? `openai_compat_${cfg.provider}_json` : 'none',
    };
  },
});

export { validateEndpointUrl };
