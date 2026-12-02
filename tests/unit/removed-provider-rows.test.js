// Saved rows for a provider that has since been removed from the registry must
// be ignored, not routed: with no registry entry, getExecutor falls back to the
// default (OpenAI) executor, which would send that row's key to api.openai.com.
import { beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  updateProviderConnection: vi.fn(async () => {}),
  getSettings: vi.fn(async () => ({})),
  getProxyPools: vi.fn(async () => []),
  validateApiKey: vi.fn(),
}));

vi.mock("@/lib/localDb", () => dbMocks);
vi.mock("@/lib/network/connectionProxy", () => ({
  pickProxyPoolId: vi.fn(),
  resolveConnectionProxyConfig: vi.fn(async () => ({})),
}));
vi.mock("@/sse/utils/logger.js", () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }));

const { getProviderCredentials } = await import("../../src/sse/services/auth.js");
const { selectConnectionsNeedingRefresh } = await import("../../src/sse/services/backgroundTokenRefresh.js");
const { REMOVED_PROVIDERS } = await import("../../src/sse/services/removedProviders.js");
const { default: REGISTRY } = await import("../../open-sse/providers/registry/index.js");

const row = (provider) => ({ id: `${provider}-1`, provider, isActive: true, authType: "apikey", apiKey: "k" });

beforeEach(() => {
  vi.clearAllMocks();
  dbMocks.getProviderConnections.mockImplementation(async ({ provider }) => [row(provider)]);
});

describe("rows saved for a removed provider", () => {
  it("lists no provider that is still in the registry", () => {
    const live = new Set(REGISTRY.flatMap((r) => [r.id, r.alias, ...(r.aliases || [])]));
    expect([...REMOVED_PROVIDERS].filter((id) => live.has(id))).toEqual([]);
  });

  it.each(["openrouter", "deepseek", "groq", "volcengine-ark", "byteplus", "iflow", "codebuddy-cn", "xiaomi-tokenplan"])(
    "gives %s no credentials, without reading its rows",
    async (provider) => {
      await expect(getProviderCredentials(provider)).resolves.toBeNull();
      expect(dbMocks.getProviderConnections).not.toHaveBeenCalled();
    },
  );

  it("still picks a kept provider's row", async () => {
    await expect(getProviderCredentials("glm")).resolves.toMatchObject({ connectionId: "glm-1" });
  });

  it("leaves removed providers' OAuth rows out of background refresh", () => {
    const soon = new Date(Date.now() + 60_000).toISOString();
    const oauth = (provider) => ({ id: provider, provider, authType: "oauth", refreshToken: "r", expiresAt: soon });
    const due = selectConnectionsNeedingRefresh([oauth("iflow"), oauth("codebuddy-intl"), oauth("claude")]);
    expect(due.map((c) => c.provider)).toEqual(["claude"]);
  });
});
