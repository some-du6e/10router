import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  claude: vi.fn(), codex: vi.fn(), antigravity: vi.fn(), grokCli: vi.fn(), proxy: vi.fn(), connections: vi.fn(), settings: vi.fn(),
}));
vi.mock("open-sse/services/usage/claude.js", () => ({ getClaudeUsage: mocks.claude }));
vi.mock("open-sse/services/usage/codex.js", () => ({ getCodexUsage: mocks.codex }));
vi.mock("open-sse/services/usage/google.js", () => ({ getAntigravityUsage: mocks.antigravity }));
vi.mock("open-sse/services/usage/grok-cli.js", () => ({ getGrokCliUsage: mocks.grokCli }));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: mocks.proxy, pickProxyPoolId: vi.fn(),
}));
vi.mock("@/lib/localDb", () => ({
  getProviderConnections: mocks.connections, getSettings: mocks.settings,
  getProxyPools: vi.fn(), validateApiKey: vi.fn(), updateProviderConnection: vi.fn(),
}));
vi.mock("@/sse/utils/logger.js", () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }));

const NOW = Date.parse("2026-10-02T00:00:00Z");
const hours = (h) => new Date(NOW + h * 3_600_000).toISOString();
const quota = (h, used = 25) => ({ used, total: 100, remaining: 100 - used, resetAt: hours(h) });
let routing;

beforeEach(async () => {
  vi.resetModules();
  globalThis[Symbol.for("10router.routingQuotas")]?.clear();
  vi.resetAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  mocks.proxy.mockResolvedValue({ connectionProxyEnabled: true, connectionProxyUrl: "http://proxy:8080" });
  mocks.settings.mockResolvedValue({ fallbackStrategy: "soonest-reset" });
  routing = await import("@/sse/services/soonestReset.js");
});
afterEach(() => vi.useRealTimers());

describe("soonest reset ranking", () => {
  const pick = (quotas, provider = "codex", model = "gpt-6") => {
    const connections = quotas.map((_, i) => ({ id: String(i) }));
    const states = new Map(connections.map((c, i) => [c.id, routing.getResetState(provider, quotas[i], model)]));
    return routing.pickSoonestReset(connections, states).id;
  };

  it("spends the earliest weekly allowance before accounts with earlier session resets", () => {
    expect(pick([
      { weekly: quota(72), session: quota(1) },
      { weekly: quota(24), session: quota(4) },
    ])).toBe("1");
  });

  it("uses session resets to break ties and supports session-only accounts", () => {
    expect(pick([{ weekly: quota(24), session: quota(4) }, { weekly: quota(24), session: quota(1) }])).toBe("1");
    expect(pick([{ session: quota(4) }, { session: quota(1) }])).toBe("1");
    expect(pick([{}, {}])).toBe("0");
    expect(pick([{ weekly: quota(24) }, { weekly: quota(24) }])).toBe("0");
  });

  it("ignores missing, invalid, past, and unlimited reset data", () => {
    expect(pick([{}, { weekly: { resetAt: "bad" } }, { weekly: quota(-1) }, { weekly: { ...quota(1), unlimited: true } }, { weekly: quota(24) }])).toBe("4");
  });

  it("uses only the requested model's Claude weekly bucket", () => {
    const quotas = { "weekly (7d)": quota(72), "weekly opus (7d)": quota(1, 100), "weekly sonnet (7d)": quota(24) };
    expect(routing.getResetState("claude", quotas, "claude-sonnet-4-6")).toMatchObject({ blockedUntil: 0, weeklyReset: Date.parse(hours(24)) });
    expect(routing.getResetState("claude", quotas, "claude-opus-4-6").blockedUntil).toBe(Date.parse(hours(1)));
  });

  it("isolates Spark and ignores Codex code-review quotas", () => {
    const quotas = { weekly: quota(72), spark_weekly: quota(24, 100), review_weekly: quota(1, 100) };
    expect(routing.getResetState("codex", quotas, "gpt-6")).toMatchObject({ blockedUntil: 0, weeklyReset: Date.parse(hours(72)) });
    expect(routing.getResetState("codex", quotas, "gpt-5.3-codex-spark").blockedUntil).toBe(Date.parse(hours(24)));
  });

  it("reads the Antigravity group that serves the requested model", () => {
    const quotas = {
      gemini_weekly: quota(72), gemini_session: quota(2, 100),
      claude_gpt_weekly: quota(24), claude_gpt_session: quota(1),
    };
    expect(routing.getResetState("antigravity", quotas, "gemini-3.8-flash-high")).toMatchObject({
      blockedUntil: Date.parse(hours(2)), weeklyReset: Date.parse(hours(72)), sessionReset: Date.parse(hours(2)),
    });
    expect(routing.getResetState("antigravity", quotas, "claude-opus-5-5-high")).toMatchObject({
      blockedUntil: 0, weeklyReset: Date.parse(hours(24)), sessionReset: Date.parse(hours(1)),
    });
    expect(routing.getResetState("antigravity", quotas, "gpt-oss-120b").weeklyReset).toBe(Date.parse(hours(24)));
    expect(routing.getResetState("antigravity", quotas, null)).toMatchObject({ blockedUntil: 0, weeklyReset: Infinity });
  });

  it("reads Grok CLI weekly or billing-period quotas", () => {
    expect(routing.getResetState("grok-cli", { "Weekly SuperGrok": quota(24) })).toMatchObject({
      blockedUntil: 0, weeklyReset: Date.parse(hours(24)), sessionReset: Infinity,
    });
    expect(routing.getResetState("grok-cli", { "Weekly SuperGrok": quota(12, 100) })).toMatchObject({
      blockedUntil: Date.parse(hours(12)), weeklyReset: Date.parse(hours(12)),
    });
    expect(routing.getResetState("grok-cli", { "Monthly included": quota(48) }).weeklyReset).toBe(Date.parse(hours(48)));
    expect(routing.getResetState("grok-cli", { "Monthly included": quota(48, 100), "On-demand": quota(48, 10) }).blockedUntil).toBe(0);
    expect(routing.getResetState("grok-cli", { "Weekly SuperGrok": quota(12, 100), Prepaid: { used: 0, total: 50, remainingPercentage: 100, resetAt: null } }).blockedUntil).toBe(0);
  });

  it("waits until all exhausted windows reset, then stops blocking on past snapshots", () => {
    const quotas = { weekly: quota(24, 100), session: quota(2, 100) };
    expect(routing.getResetState("codex", quotas).blockedUntil).toBe(Date.parse(hours(24)));
    expect(routing.getResetState("codex", quotas, null, Date.parse(hours(25))).blockedUntil).toBe(0);
  });
});

describe("background quota reads", () => {
  const connections = [{ id: "a", accessToken: "token", providerSpecificData: {} }];

  it("returns immediately, deduplicates fetches, and respects the connection proxy", async () => {
    mocks.codex.mockResolvedValue({ quotas: { weekly: quota(24) } });
    expect(routing.getRoutingQuotas("codex", connections).size).toBe(0);
    routing.getRoutingQuotas("codex", connections);
    await vi.advanceTimersByTimeAsync(0);
    expect(routing.getRoutingQuotas("codex", connections).get("a")).toEqual({ weekly: quota(24) });
    expect(mocks.codex).toHaveBeenCalledTimes(1);
    expect(mocks.codex).toHaveBeenCalledWith("token", expect.objectContaining({ connectionProxyUrl: "http://proxy:8080" }));
  });

  it("expires stale data after failed refreshes and retries a hung fetch", async () => {
    mocks.codex.mockResolvedValueOnce({ quotas: { weekly: quota(24, 100) } }).mockImplementation(() => new Promise(() => {}));
    routing.getRoutingQuotas("codex", connections);
    await vi.advanceTimersByTimeAsync(60_000);
    routing.getRoutingQuotas("codex", connections);
    await vi.advanceTimersByTimeAsync(60_000);
    routing.getRoutingQuotas("codex", connections);
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.codex).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(180_001);
    expect(routing.getRoutingQuotas("codex", connections).size).toBe(0);
  });

  it.each(["claude", "codex"])("preserves strict proxy policy for %s quota requests", async (provider) => {
    const proxy = { connectionProxyEnabled: true, connectionProxyUrl: "http://proxy:8080", strictProxy: true };
    mocks.proxy.mockResolvedValue(proxy);
    mocks[provider].mockRejectedValue(new Error("Required proxy failed"));
    routing.getRoutingQuotas(provider, connections);
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks[provider]).toHaveBeenCalledExactlyOnceWith("token", proxy);
    expect(routing.getRoutingQuotas(provider, connections).size).toBe(0);
  });

  it("passes Antigravity its project data along with the proxy", async () => {
    const agy = [{ id: "a", accessToken: "token", providerSpecificData: { projectId: "p1" } }];
    mocks.antigravity.mockResolvedValue({ quotas: { gemini_weekly: quota(24) } });
    routing.getRoutingQuotas("antigravity", agy);
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.antigravity).toHaveBeenCalledExactlyOnceWith("token", { projectId: "p1" }, expect.objectContaining({ connectionProxyUrl: "http://proxy:8080" }));
    expect(routing.getRoutingQuotas("antigravity", agy).get("a")).toEqual({ gemini_weekly: quota(24) });
  });

  it("passes Grok CLI its provider data along with the proxy", async () => {
    const grok = [{ id: "a", accessToken: "token", providerSpecificData: { teamId: "t1" } }];
    mocks.grokCli.mockResolvedValue({ quotas: { "Weekly SuperGrok": quota(24) } });
    routing.getRoutingQuotas("grok-cli", grok);
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.grokCli).toHaveBeenCalledExactlyOnceWith("token", { teamId: "t1" }, expect.objectContaining({ connectionProxyUrl: "http://proxy:8080" }));
    expect(routing.getRoutingQuotas("grok-cli", grok).get("a")).toEqual({ "Weekly SuperGrok": quota(24) });
  });

  it("offers soonest reset exactly for the providers it can read quotas for", async () => {
    const { SOONEST_RESET_PROVIDER_IDS, providerRoutingOptions } = await import("@/shared/constants/accountRouting.js");
    expect([...SOONEST_RESET_PROVIDER_IDS].sort()).toEqual([...routing.SOONEST_RESET_PROVIDERS].sort());
    for (const provider of [...SOONEST_RESET_PROVIDER_IDS, "openai", "kiro"]) {
      expect(providerRoutingOptions(provider).some(o => o.value === "soonest-reset")).toBe(SOONEST_RESET_PROVIDER_IDS.includes(provider));
    }
  });

  it("does not fetch for unsupported providers or missing tokens", () => {
    routing.getRoutingQuotas("openai", connections);
    routing.getRoutingQuotas("claude", [{ id: "a" }]);
    expect(mocks.codex).not.toHaveBeenCalled();
    expect(mocks.claude).not.toHaveBeenCalled();
  });
});

describe("Antigravity credential selection", () => {
  it("prefers the account whose quota for the model's group resets first", async () => {
    const { getProviderCredentials } = await import("@/sse/services/auth.js");
    mocks.connections.mockResolvedValue([
      { id: "a", provider: "antigravity", accessToken: "a", priority: 1 },
      { id: "b", provider: "antigravity", accessToken: "b", priority: 2 },
    ]);
    mocks.antigravity.mockImplementation(async (token) => ({ quotas: {
      gemini_weekly: quota(token === "a" ? 24 : 72), claude_gpt_weekly: quota(token === "a" ? 72 : 24),
    } }));
    await getProviderCredentials("antigravity", null, "claude-sonnet-5-5");
    await vi.advanceTimersByTimeAsync(0);
    expect((await getProviderCredentials("antigravity", null, "claude-sonnet-5-5")).connectionId).toBe("b");
    expect((await getProviderCredentials("antigravity", null, "gemini-3.8-flash-high")).connectionId).toBe("a");
  });
});

describe("credential selection", () => {
  let getProviderCredentials;
  beforeEach(async () => {
    ({ getProviderCredentials } = await import("@/sse/services/auth.js"));
    mocks.connections.mockResolvedValue([
      { id: "a", accessToken: "a", priority: 1 },
      { id: "b", accessToken: "b", priority: 2 },
    ]);
    mocks.codex.mockImplementation(async (token) => ({ quotas: { weekly: quota(token === "a" ? 72 : 24) } }));
  });
  const warm = async () => {
    await getProviderCredentials("codex", null, "gpt-6");
    await vi.advanceTimersByTimeAsync(0);
  };

  it("falls back to priority while cold, then chooses the earliest reset", async () => {
    expect((await getProviderCredentials("codex", null, "gpt-6")).connectionId).toBe("a");
    await vi.advanceTimersByTimeAsync(0);
    expect((await getProviderCredentials("codex", null, "gpt-6")).connectionId).toBe("b");
  });

  it("preserves affinity and exclusions", async () => {
    await warm();
    expect((await getProviderCredentials("codex", null, "gpt-6", { preferredConnectionId: "a" })).connectionId).toBe("a");
    expect((await getProviderCredentials("codex", new Set(["b"]), "gpt-6")).connectionId).toBe("a");
  });

  it("skips an exhausted pinned account and reports the earliest usable reset when all are exhausted", async () => {
    mocks.codex.mockImplementation(async (token) => ({ quotas: { weekly: quota(token === "a" ? 72 : 24, token === "b" ? 100 : 25) } }));
    await warm();
    expect((await getProviderCredentials("codex", null, "gpt-6", { preferredConnectionId: "b" })).connectionId).toBe("a");
    mocks.codex.mockImplementation(async (token) => ({ quotas: { weekly: quota(token === "a" ? 72 : 24, 100) } }));
    await vi.advanceTimersByTimeAsync(60_000);
    await warm();
    expect(await getProviderCredentials("codex", null, "gpt-6")).toMatchObject({
      allRateLimited: true, allLimitsExhausted: true,
      retryAfter: hours(24), providerResetAtMs: Date.parse(hours(24)),
    });
  });

  it("respects provider overrides and does not fetch for fill-first", async () => {
    mocks.settings.mockResolvedValue({ fallbackStrategy: "soonest-reset", providerStrategies: { codex: { fallbackStrategy: "fill-first" } } });
    await warm();
    expect((await getProviderCredentials("codex")).connectionId).toBe("a");
    expect(mocks.codex).not.toHaveBeenCalled();
  });

  it("skips model-locked and incompatible accounts even when they reset first", async () => {
    await warm();
    mocks.connections.mockResolvedValue([
      { id: "a", accessToken: "a" },
      { id: "b", accessToken: "b", "modelLock_gpt-6": hours(1) },
    ]);
    expect((await getProviderCredentials("codex", null, "gpt-6")).connectionId).toBe("a");
    mocks.connections.mockResolvedValue([
      { id: "a", accessToken: "a" },
      { id: "b", accessToken: "b", plan: "free" },
    ]);
    expect((await getProviderCredentials("codex", null, "gpt-6")).connectionId).toBe("a");
  });

  it("does not advertise a retry before an account's quota and cooldown both clear", async () => {
    mocks.codex.mockResolvedValue({ quotas: { weekly: quota(24, 100) } });
    mocks.connections.mockResolvedValue([{ id: "a", accessToken: "a", "modelLock_gpt-6": hours(1) }]);
    await warm();
    expect(await getProviderCredentials("codex", null, "gpt-6")).toMatchObject({
      retryAfter: hours(24), allLimitsExhausted: false,
    });
  });
});
