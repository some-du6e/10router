// Copy-paste setup for someone holding a 10router client key, shown on /key.
// Follows the CLI Tools cards: ClaudeToolCard.js (ANTHROPIC_BASE_URL +
// ANTHROPIC_AUTH_TOKEN) and CodexToolCard.js's non-native provider config.

export type Os = "unix" | "windows";

/**
 * Point Claude Code's opus, sonnet and haiku slots at models this key may use,
 * so its background (haiku) calls aren't refused by the key's allowlist. Each
 * slot takes its own family, else the next one down, else whatever is allowed.
 * A key without an allowlist sets none.
 */
export function claudeModelEnv(allowedModels: string[] | null | undefined, models: string[]): Record<string, string> {
  if (!allowedModels?.length || !models.length) return {};
  const pick = (...families: string[]) => families.map((f) => models.find((m) => m.includes(f))).find(Boolean) || models[0];
  return {
    ANTHROPIC_DEFAULT_OPUS_MODEL: pick("opus", "sonnet", "haiku"),
    ANTHROPIC_DEFAULT_SONNET_MODEL: pick("sonnet", "opus", "haiku"),
    ANTHROPIC_DEFAULT_HAIKU_MODEL: pick("haiku", "sonnet", "opus"),
  };
}

export function claudeSettings(baseUrl: string, key: string, modelEnv: Record<string, string>): string {
  return JSON.stringify({ env: { ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_AUTH_TOKEN: key, ...modelEnv } }, null, 2);
}

export function claudeShell(baseUrl: string, key: string, modelEnv: Record<string, string>, os: Os): string {
  const env: Record<string, string> = { ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_AUTH_TOKEN: key, ...modelEnv };
  const lines = Object.entries(env).map(([k, v]) => (os === "windows" ? `$env:${k} = "${v}"` : `export ${k}="${v}"`));
  return [...lines, "claude"].join("\n");
}

export function codexConfig(baseUrl: string, key: string, model: string): string {
  return `# 10router Configuration for Codex CLI
model = "${model}"
model_provider = "10router"

[model_providers.10router]
name = "10router"
base_url = "${baseUrl}"
wire_api = "responses"

[model_providers.10router.http_headers]
Authorization = "Bearer ${key}"
`;
}

export function openaiEnv(baseUrl: string, key: string, os: Os): string {
  return os === "windows"
    ? `$env:OPENAI_BASE_URL = "${baseUrl}"\n$env:OPENAI_API_KEY = "${key}"`
    : `export OPENAI_BASE_URL="${baseUrl}"\nexport OPENAI_API_KEY="${key}"`;
}

export function openaiCurl(baseUrl: string, model: string): string {
  return `curl ${baseUrl}/chat/completions \\
  -H "Authorization: Bearer $OPENAI_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"model": "${model}", "messages": [{"role": "user", "content": "Hello"}]}'`;
}

export function balanceCurl(baseUrl: string): string {
  return `curl ${baseUrl}/key \\\n  -H "Authorization: Bearer $OPENAI_API_KEY"`;
}

/** The key with most of it hidden, for what's on screen; copies use the full key. */
export function maskForDisplay(key: string): string {
  return `${key.slice(0, 8)}${"•".repeat(12)}`;
}

/** The default model for Codex and other apps: a GPT model when the key may use one. */
export function defaultModel(models: string[]): string {
  return models.find((m) => m.startsWith("gpt")) || models[0] || "";
}

/**
 * Read a key from a link's fragment (`/key#key=sk-…`). The fragment never
 * reaches the server; the caller wipes it from the address bar after reading.
 */
export function keyFromHash(hash: string): string | null {
  const v = new URLSearchParams(hash.replace(/^#/, "")).get("key");
  return v && v.trim() ? v.trim() : null;
}
