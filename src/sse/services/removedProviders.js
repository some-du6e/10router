// Providers that have been removed from the registry. Existing installs can
// still hold connections, combos or model aliases for them; with no registry
// entry a request would fall through to the default (OpenAI) executor, sending
// that row's key to the wrong upstream. Routing treats them as having no
// accounts instead. Plain OpenAI-compatible APIs can be re-added as a custom
// OpenAI-compatible endpoint.
export const REMOVED_PROVIDERS = new Set([
  // #208
  "gemini-cli",
  // #209
  "nanobanana", "api-airforce", "bazaarlink", "bluesminds", "llm7",
  // Plain OpenAI-compatible APIs
  "baidu", "blackbox", "cerebras", "chutes", "cohere", "featherless", "fireworks",
  "hyperbolic", "kilo-gateway", "morph", "nebius", "poolside", "sambanova",
  "siliconflow", "tencent", "together", "tokenrouter", "venice", "alims-intl", "mmf",
  "deepseek", "groq", "mistral", "openrouter", "perplexity", "perplexity-agent",
  "nvidia", "vercel-ai-gateway", "volcengine-ark", "byteplus",
  // Subscription plans and logins
  "codebuddy-cn", "codebuddy-intl", "alicode", "alicode-intl", "alitp-intl",
  "xiaomi-tokenplan", "xiaomi-mimo", "mimo-free", "iflow", "devin-cli",
]);

export function isRemovedProvider(providerId) {
  return REMOVED_PROVIDERS.has(providerId);
}
