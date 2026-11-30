import { afterEach, describe, expect, it, vi } from "vitest";
import { completeAntigravitySetup } from "../../src/lib/oauth/antigravitySetup.js";

const config = {
  userInfoUrl: "https://accounts.example/userinfo",
  loadCodeAssistEndpoint: "https://code.example/v1internal:loadCodeAssist",
  onboardUserEndpoint: "https://code.example/v1internal:onboardUser",
  loadCodeAssistUserAgent: "test-client",
};
const metadata = { ideType: 9 };

function replies(...values) {
  const fetch = vi.fn();
  for (const value of values) fetch.mockResolvedValueOnce(value instanceof Response ? value : Response.json(value));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("Antigravity account setup", () => {
  it("binds the authorization code to the login's S256 PKCE verifier", async () => {
    const provider = (await import("../../src/lib/oauth/providers/antigravity.js")).default;
    const url = new URL(provider.buildAuthUrl(provider.config, "http://localhost/callback", "state", "challenge"));
    expect(provider.flowType).toBe("authorization_code_pkce");
    expect(url.searchParams.get("code_challenge")).toBe("challenge");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("state")).toBe("state");
    expect(url.searchParams.get("scope").split(" ")).toContain("https://www.googleapis.com/auth/aicode");
    const fetch = replies({ access_token: "token" });
    await provider.exchangeToken(provider.config, "code", "http://localhost/callback", "verifier");
    expect(fetch.mock.calls[0][1].body.get("code_verifier")).toBe("verifier");
    await expect(provider.exchangeToken(provider.config, "code", "http://localhost/callback", "")).rejects.toThrow(/verifier/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("returns an existing project without starting onboarding", async () => {
    const fetch = replies({ email: "a@example.com" }, { cloudaicompanionProject: { id: " project-a " } });
    expect(await completeAntigravitySetup(config, "token", metadata)).toMatchObject({ projectId: "project-a" });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls.every(([, options]) => options.signal instanceof AbortSignal)).toBe(true);
  });

  it("onboards when discovery has no project and saves the final operation project", async () => {
    const fetch = replies(
      { email: "a@example.com" },
      { allowedTiers: [{ id: " paid-tier ", isDefault: true }] },
      { done: true, response: { cloudaicompanionProject: { id: "new-project" } } },
    );
    expect(await completeAntigravitySetup(config, "token", metadata)).toMatchObject({ projectId: "new-project" });
    expect(JSON.parse(fetch.mock.calls[2][1].body)).toEqual({ tierId: "paid-tier", metadata });
  });

  it("starts onboarding once and polls the operation with GET", async () => {
    vi.useFakeTimers();
    const fetch = replies(
      { email: "a@example.com" }, {}, { name: "operations/op-1", done: false },
      { done: true, response: { projectId: "ready-project" } },
    );
    const setup = completeAntigravitySetup(config, "token", metadata);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await setup).toMatchObject({ projectId: "ready-project" });
    expect(fetch.mock.calls.map(([url, options]) => [url, options.method || "GET"])).toEqual([
      [config.userInfoUrl + "?alt=json", "GET"],
      [config.loadCodeAssistEndpoint, "POST"],
      [config.onboardUserEndpoint, "POST"],
      ["https://code.example/v1internal/operations/op-1", "GET"],
    ]);
  });

  it.each(["success", "refused", "pending"])("checks the tenth poll before timing out (%s)", async (outcome) => {
    vi.useFakeTimers();
    const pending = { name: "operations/op-1", done: false };
    const final = outcome === "success"
      ? { done: true, response: { projectId: "last-poll-project" } }
      : outcome === "refused" ? { error: { code: 7 } } : pending;
    const fetch = replies({ email: "a@example.com" }, {}, pending,
      ...Array.from({ length: 9 }, () => pending), final);
    const result = completeAntigravitySetup(config, "token", metadata)
      .then(value => ({ value }), error => ({ error }));
    await vi.advanceTimersByTimeAsync(50_000);
    const settled = await result;
    if (outcome === "success") expect(settled.value.projectId).toBe("last-poll-project");
    else expect(settled.error.message).toMatch(outcome === "refused" ? /refused/ : /timed out/);
    expect(fetch).toHaveBeenCalledTimes(13);
  });

  it.each([
    [{ done: true }, /without a project/],
    [{ done: true, error: { code: 7 } }, /refused/],
    [{ name: "https://other.example/operations/op-1" }, /valid operation name/],
    [{ name: "../operations/op-1" }, /valid operation name/],
  ])("rejects failed or invalid onboarding instead of saving a connection", async (operation, message) => {
    replies({ email: "a@example.com" }, {}, operation);
    await expect(completeAntigravitySetup(config, "token", metadata)).rejects.toThrow(message);
  });

  it("surfaces discovery failures before starting onboarding", async () => {
    const fetch = replies({ email: "a@example.com" }, new Response("denied", { status: 403 }));
    await expect(completeAntigravitySetup(config, "token", metadata)).rejects.toThrow(/discovery failed \(403\)/);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
