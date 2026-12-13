import { USAGE_SUPPORTED_PROVIDERS, USAGE_APIKEY_PROVIDERS } from "@/shared/constants/providers";

Object.defineProperty(document, "cookie", { value: "", writable: true });
// Give the sandbox its own ephemeral storage before any dashboard stores load.
for (const name of ["localStorage", "sessionStorage"]) {
  const data = new Map();
  Object.defineProperty(window, name, { value: {
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: key => data.delete(key),
    clear: () => data.clear(),
    key: index => [...data.keys()][index],
    get length() { return data.size; },
  } });
}
window.EventSource = class extends EventTarget { close() {} };

const iso = hours => new Date(Date.now() + hours * 3600000).toISOString();
const sample = [
  ["codex", "gpt-5.4"], ["claude", "claude-sonnet-4-6"], ["github", "gpt-4.1"],
  ["kiro", "claude-opus-4-6"], ["antigravity", "gemini-3-pro-preview"],
  ["grok-cli", "grok-4"], ["openai", "gpt-5-mini"], ["deepseek", "deepseek-chat"],
  ["gemini", "gemini-2.5-flash"], ["mistral", "mistral-large-latest"],
];
const connections = sample.map(([provider], index) => ({
  provider, id: "demo-" + index, isActive: true, testStatus: "active",
  authType: index < 6 ? "oauth" : "apikey", name: index % 2 ? "Personal" : "Work",
  email: index < 6 ? "alex+" + provider + "@example.com" : null,
  createdAt: iso(-720), priority: 1, lastUsedAt: iso(-index), lastTested: iso(-1),
}));
// Match /api/providers/client eligibility. Keep reset times fixed across refreshes.
function eligible(connection) {
  return USAGE_SUPPORTED_PROVIDERS.includes(connection.provider) &&
    (connection.authType === "oauth" || USAGE_APIKEY_PROVIDERS.includes(connection.provider));
}
const limit = (used, hours, total = 100) => ({
  used, total, resetAt: iso(hours), remainingPercentage: Math.round(100 * (total - used) / total),
});
const quotas = {
  codex: { plan: "plus", quotas: { session: limit(24, 2.5), weekly: limit(73, 96) } },
  claude: { plan: "max", quotas: { session: limit(42, 1.25), weekly: limit(61, 128) } },
  github: { quotas: { premium_interactions: limit(87, 432, 300) } },
  kiro: { quotas: { credits: limit(384, 312, 1000) } },
  antigravity: { quotas: {
    gemini_session: limit(16, 3.75), gemini_weekly: limit(37, 69),
    claude_gpt_session: limit(58, 2), claude_gpt_weekly: limit(79, 101),
  } },
  "grok-cli": { quotas: { "On-demand credits": limit(68, 4.25) } },
};
const settings = { requireLogin: false, comboStrategies: {}, providerStrategies: {} };
const customModels = [];
const lists = {
  providers: ["connections", "connection", connections],
  "provider-nodes": ["nodes", "node", []],
  combos: ["combos", "combo", [
    { id: "daily", name: "daily", models: ["cx/gpt-5.4", "cc/claude-sonnet-4-6"] },
    { id: "fast", name: "fast", models: ["gemini/gemini-2.5-flash", "openai/gpt-5-mini"] },
  ]],
  keys: ["keys", "key", [{ id: "local", name: "Local client", key: "sk-demo-only", isActive: true, createdAt: iso(-240) }]],
  "proxy-pools": ["pools", "pool", []],
};
function usage(period) {
  const days = parseInt(period) && period.endsWith("d") ? parseInt(period) : 1;
  const rows = sample.map(([provider, model], i) => {
    const requests = (123 - i * 13) * days;
    return { provider, model, rawModel: model, connectionId: "demo-" + i, requests,
      accountName: provider + " demo", promptTokens: requests * 2056, cachedTokens: requests * 830,
      completionTokens: requests * 419, totalTokens: requests * 2475, cost: requests * .007,
      lastUsed: iso(-i / 4), timestamp: iso(-i / 4) };
  });
  const totalRequests = rows.reduce((sum, row) => sum + row.requests, 0);
  return {
    totalRequests, totalPromptTokens: totalRequests * 2056, totalCompletionTokens: totalRequests * 419,
    totalCachedTokens: totalRequests * 830, totalCost: totalRequests * .007,
    byAccount: Object.fromEntries(rows.map(row => [row.connectionId, row])),
    byModel: Object.fromEntries(rows.map(row => [row.model, row])),
    byApiKey: {}, byEndpoint: {}, recentRequests: rows, activeRequests: [],
  };
}

const json = value => Response.json(value);
const unavailable = () => Response.json({ error: "Unavailable in the offline demo" }, { status: 403 });

window.fetch = async (input, options = {}) => {
  const url = new URL(input.url || input, location.href);
  const [, root, resource, id, action] = url.pathname.split("/");
  if (root !== "api") return unavailable();
  const body = typeof options.body === "string" ? JSON.parse(options.body) : {};
  const method = options.method || "GET";
  if (resource === "settings" && !id) return json(Object.assign(settings, body));
  if (resource === "usage") {
    if (id === "stats") return json(usage(url.searchParams.get("period")));
    if (id === "chart") return json(Array.from({ length: 24 }, (_, i) => ({
      label: i + ":00", tokens: 10000 + i * 48973 % 120000, cost: (i * 13 % 27) / 50,
    })));
    if (id === "connection-detail") return json({
      connection: connections.find(c => c.id === action), tokenStatus: { hasAccessToken: true },
      usage: { requests7d: 750, daily: [], recent: [] }, value: { lifetimeCost: 63, lifetimePaid: 20, monthlyCost: 20, months: 1 },
    });
    const account = connections.find(c => c.id === id);
    if (account) return json(eligible(account) ? quotas[account.provider] ?? {} : {});
  }
  if (resource === "providers" && id === "client") {
    return json({ connections: connections.filter(eligible), pagination: { totalPages: 1 } });
  }
  if (resource === "provider-nodes" && id === "detect") {
    return json({ ok: true, protocol: "openai-chat", baseUrl: "https://example.com/v1",
      models: ["demo-chat", "demo-fast"], steps: [], checks: {} });
  }
  if (resource === "providers" && id === "test-batch") {
    return json({ summary: { total: connections.length, passed: connections.length, failed: 0 }, results: [] });
  }
  if (resource === "providers" && action === "test") return json({ success: true, valid: true });
  if (resource === "providers" && action === "models") {
    const model = sample.find(([provider]) => provider === connections.find(c => c.id === id)?.provider)?.[1];
    return json({ models: model ? [{ id: model, name: model }] : [] });
  }
  if (Object.hasOwn(lists, resource)) {
    const [plural, single, rows] = lists[resource];
    if (!id) {
      if (method === "GET") return json({ [plural]: rows });
      if (method === "POST") {
        const row = { ...body, id: (body.type || resource) + "-" + crypto.randomUUID(),
          isActive: true, createdAt: iso(0), testStatus: "active" };
        delete row.apiKey;
        if (resource === "providers") row.authType = "apikey";
        if (resource === "keys") row.key = "sk-demo-" + rows.length;
        rows.push(row);
        return json({ [single]: row });
      }
    }
    const index = rows.findIndex(row => row.id === id);
    if (index >= 0 && !action) {
      if (method === "DELETE") { rows.splice(index, 1); return json({ success: true }); }
      return json({ [single]: Object.assign(rows[index], body) });
    }
  }
  if (resource === "models" && id === "custom") {
    if (method === "POST") {
      for (const model of body.models || [body]) {
        const entry = typeof model === "string" ? { id: model, name: model } : model;
        customModels.push({ ...entry, providerAlias: body.providerAlias, type: body.type });
      }
    }
    if (method === "DELETE") {
      const index = customModels.findIndex(m => m.id === url.searchParams.get("id") &&
        m.providerAlias === url.searchParams.get("providerAlias"));
      if (index >= 0) customModels.splice(index, 1);
    }
    return json({ models: customModels, failed: [] });
  }
  if (resource === "models") return json({ models: [], aliases: {}, ids: [] });
  if (resource === "oauth") return unavailable();
  if (resource === "auth") return json({ requireLogin: false, authenticated: true });
  return method === "GET" ? json({}) : unavailable();
};
