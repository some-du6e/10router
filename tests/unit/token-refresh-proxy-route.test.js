// Every token refresh leaves the way the account's requests do: through its
// proxy or relay, Direct when chosen, and not at all when its pool is blocked.
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { refreshTokenByProvider, refreshVertexToken } from "../../open-sse/services/tokenRefresh.js";
import { refreshRoute } from "../../open-sse/services/oauthCredentialManager.js";

const { viaProxy } = vi.hoisted(() => ({ viaProxy: vi.fn() }));
vi.mock("../../open-sse/utils/proxyFetch.js", async (orig) => ({ ...(await orig()), proxyAwareFetch: viaProxy }));

const route = { connectionProxyEnabled: true, connectionProxyUrl: "http://proxy.test:8080", strictProxy: true };
const tokens = () => Response.json({ access_token: "at-new", refresh_token: "rt-new", expires_in: 3600, accessToken: "at-new", refreshToken: "rt-new" });

afterEach(() => {
  vi.unstubAllGlobals();
  viaProxy.mockReset();
});

describe("token refresh routing", () => {
  it.each(["claude", "codex", "github", "kimi", "cline", "antigravity", "vercel-token-pass"])(
    "%s sends its token request through the account's proxy", async (provider) => {
      const direct = vi.fn(tokens);
      vi.stubGlobal("fetch", direct);
      viaProxy.mockImplementation(async () => tokens());
      const out = await refreshTokenByProvider(provider, { refreshToken: `rt-${provider}`, providerSpecificData: {} }, null, route);
      expect(out?.accessToken).toBe("at-new");
      expect(viaProxy).toHaveBeenCalledTimes(1);
      expect(viaProxy.mock.calls[0][2]).toBe(route);
      expect(direct).not.toHaveBeenCalled();
    });

  it("mints a Vertex service-account token through the account's proxy", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const sa = {
      type: "service_account", project_id: "p", client_email: "minter@p.iam.gserviceaccount.com",
      private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
    };
    const direct = vi.fn(tokens);
    vi.stubGlobal("fetch", direct);
    viaProxy.mockImplementation(async () => tokens());
    const out = await refreshVertexToken(sa, null, route);
    expect(out?.accessToken).toBe("at-new");
    expect(viaProxy).toHaveBeenCalledTimes(1);
    expect(viaProxy.mock.calls[0][2]).toBe(route);
    expect(direct).not.toHaveBeenCalled();
  });

  it("keeps global fetch, and so the system proxy, for an account with no route of its own", async () => {
    const direct = vi.fn(tokens);
    vi.stubGlobal("fetch", direct);
    await refreshTokenByProvider("claude", { refreshToken: "rt-plain" }, null, refreshRoute({ providerSpecificData: {} }));
    expect(direct).toHaveBeenCalledTimes(1);
    expect(viaProxy).not.toHaveBeenCalled();
  });

  it("hands a blocked route to proxyAwareFetch, which refuses to send it", async () => {
    vi.stubGlobal("fetch", vi.fn(tokens));
    viaProxy.mockRejectedValue(new Error("[ProxyFetch] Request blocked: Proxy pool p1 is turned off"));
    const out = await refreshTokenByProvider("claude", { refreshToken: "rt-blocked" }, null, { blockedReason: "Proxy pool p1 is turned off" });
    expect(out).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reads a request's route from the credentials auth.js resolved", () => {
    expect(refreshRoute({ providerSpecificData: { ...route, vercelRelayUrl: "", teamId: "t" } })).toEqual({
      ...route, connectionNoProxy: "", vercelRelayUrl: "", direct: false, blockedReason: "",
    });
  });
});
