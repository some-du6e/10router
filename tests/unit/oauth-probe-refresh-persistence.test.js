import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { probeErrorMessage, testSingleConnection } from "../../src/app/api/providers/[id]/test/testUtils.js";
import { ANTIGRAVITY_CONFIG, getOAuthClientMetadata } from "../../src/lib/oauth/constants/oauth.js";

// `refresh` is the engine's refreshTokenByProvider (Codex, Grok CLI, xAI); the
// other providers refresh through the stubbed fetch.
const { get, update, refresh, merge, expired, lock, proxyConfig, proxyTest, viaProxy } = vi.hoisted(() => ({
  get: vi.fn(), update: vi.fn(), refresh: vi.fn(), merge: vi.fn(), expired: vi.fn(), lock: vi.fn(),
  proxyConfig: vi.fn(), proxyTest: vi.fn(), viaProxy: vi.fn((url, init) => globalThis.fetch(url, init)),
}));
vi.mock("@/lib/localDb", () => ({ getProviderConnectionById: get, updateProviderConnection: update }));
vi.mock("@/lib/network/connectionProxy", () => ({ resolveConnectionProxyConfig: proxyConfig }));
vi.mock("@/lib/network/proxyTest", () => ({ testProxyUrl: proxyTest }));
// Requests that carry an account route go to proxyAwareFetch; this records them
// and answers like the stubbed global fetch.
vi.mock("open-sse/utils/proxyFetch.js", async (orig) => ({ ...(await orig()), proxyAwareFetch: viaProxy }));
vi.mock("open-sse/services/tokenRefresh.js", () => ({ refreshTokenByProvider: refresh }));
vi.mock("open-sse/services/oauthCredentialManager.js", () => ({
  mergeRefreshedCredentials: merge, shouldRefreshCredentials: expired, withCredentialRefreshLock: lock,
}));

const connection = { id: "account-a", provider: "codex", authType: "oauth", accessToken: "old-access", refreshToken: "old-refresh" };
const rotated = { accessToken: "new-access", refreshToken: "new-refresh", expiresIn: 3600 };
// The token endpoint reply for providers refreshed inline (Google uses snake_case, Cline camelCase).
const tokenReply = () => Response.json({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 3600,
  accessToken: "new-access", refreshToken: "new-refresh" });

const tokenWrites = () => update.mock.calls.filter(([, data]) => "accessToken" in data);
const statusWrites = () => update.mock.calls.filter(([, data]) => "testStatus" in data);
// A token save goes through updateProviderCredentials: its metadata patch and
// lastRefreshAt options, plus the compare-and-set on the refresh token.
const tokenSaveOptions = (refreshTokenUsed) => ({ patchProviderSpecificData: true, stampLastRefreshAt: true, tokenRefresh: true, refreshTokenUsed });
const expectTokensSaved = () => {
  expect(tokenWrites()).toEqual([["account-a", expect.objectContaining({ accessToken: "new-access", refreshToken: "new-refresh" }),
    tokenSaveOptions(["old-refresh", "new-refresh"])]]);
};
const stubFetch = (...replies) => {
  const fetch = vi.fn();
  for (const reply of replies) {
    if (reply instanceof Error) fetch.mockRejectedValueOnce(reply);
    else fetch.mockImplementationOnce(async () => (typeof reply === "function" ? reply() : reply));
  }
  vi.stubGlobal("fetch", fetch);
  return fetch;
};
const status = (code, body = "probe failed") => () => new Response(body, { status: code });

beforeEach(() => {
  vi.resetAllMocks();
  get.mockResolvedValue({ ...connection });
  update.mockResolvedValue({});
  refresh.mockResolvedValue({ ...rotated });
  expired.mockReturnValue(false);
  lock.mockImplementation(async (_provider, _credentials, refreshFn) => refreshFn());
  merge.mockImplementation((_provider, _credentials, refreshed) => refreshed);
  proxyConfig.mockResolvedValue({});
  viaProxy.mockImplementation((url, init) => globalThis.fetch(url, init));
});
afterEach(() => vi.unstubAllGlobals());

describe("connection tests save a token refresh as soon as it succeeds", () => {
  it("probes Antigravity project access with the configured client metadata, without inference", async () => {
    get.mockResolvedValue({ ...connection, provider: "antigravity" });
    const fetch = stubFetch(status(200, "{}"));
    expect(await testSingleConnection("account-a")).toMatchObject({ valid: true });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, options] = fetch.mock.calls[0];
    expect(url).toBe(ANTIGRAVITY_CONFIG.loadCodeAssistEndpoint);
    expect(options.headers["User-Agent"]).toBe(ANTIGRAVITY_CONFIG.loadCodeAssistUserAgent);
    expect(JSON.parse(options.body)).toEqual({ metadata: getOAuthClientMetadata() });
    expect(options.body).not.toContain("contents");
  });

  it.each([[403, "Access denied"], [500, "API returned 500"]])(
    "saves rotated tokens when the retry after a 401 returns %s, and reports the retry's error", async (code, error) => {
      const fetch = stubFetch(status(401), status(code));
      expect(await testSingleConnection("account-a")).toMatchObject({ valid: false, refreshed: true, error });
      expectTokensSaved();
      expect(tokenWrites()[0][1]).toMatchObject({ expiresIn: 3600, expiresAt: expect.any(String) });
      expect(statusWrites()).toEqual([["account-a", expect.objectContaining({ testStatus: "error", lastError: error }),
        { refreshTokenUsed: "new-refresh" }]]);
      expect(fetch.mock.calls[1][1].headers.Authorization).toBe("Bearer new-access");
      expect(refresh).toHaveBeenCalledTimes(1);
    });

  it("reports a blocked proxy without refreshing or probing", async () => {
    const fetch = stubFetch(status(200, "ok"));
    proxyConfig.mockResolvedValue({ blockedReason: 'Proxy pool "Old office VPN" is turned off' });
    expect(await testSingleConnection("account-a")).toMatchObject({ valid: false, error: 'Proxy pool "Old office VPN" is turned off' });
    expect(fetch).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it("saves the tokens before the retry probe runs", async () => {
    let writesBeforeRetry = null;
    stubFetch(status(401), () => {
      writesBeforeRetry = tokenWrites().length;
      return new Response("ok", { status: 400 });
    });
    expect(await testSingleConnection("account-a")).toMatchObject({ valid: true, refreshed: true });
    expect(writesBeforeRetry).toBe(1);
    expect(statusWrites()[0][1]).toMatchObject({ testStatus: "active" });
  });

  it("saves rotated tokens when the retry throws", async () => {
    stubFetch(status(401), new Error("probe timeout"));
    expect(await testSingleConnection("account-a")).toMatchObject({ valid: false, refreshed: true, error: "probe timeout" });
    expectTokensSaved();
  });

  it("saves a proactive refresh even when the first probe fails", async () => {
    expired.mockReturnValue(true);
    stubFetch(status(403, "denied"));
    expect(await testSingleConnection("account-a")).toMatchObject({ valid: false, refreshed: true, error: "Access denied" });
    expectTokensSaved();
  });

  it.each(["antigravity", "cline"])("saves %s rotation when its probe throws", async (provider) => {
    get.mockResolvedValue({ ...connection, provider });
    expired.mockReturnValue(true);
    stubFetch(tokenReply, new Error("provider unreachable"));
    expect(await testSingleConnection("account-a")).toMatchObject({ valid: false, refreshed: true, error: "provider unreachable" });
    expectTokensSaved();
  });

  it.each(["antigravity"])("saves %s rotation when its probe returns 403", async (provider) => {
    get.mockResolvedValue({ ...connection, provider });
    expired.mockReturnValue(true);
    stubFetch(tokenReply, () => Response.json({ error: { message: "Project denied" } }, { status: 403 }));
    expect(await testSingleConnection("account-a")).toMatchObject({ valid: false, refreshed: true, error: "Project denied" });
    expectTokensSaved();
  });

  it.each([[status(403), "Access denied"], [status(500), "API returned 500"], [new Error("cline down"), "cline down"]])(
    "saves Cline rotation when the retry after a 401 fails (%#)", async (retry, error) => {
      get.mockResolvedValue({ ...connection, provider: "cline" });
      stubFetch(status(401), tokenReply, retry);
      expect(await testSingleConnection("account-a")).toMatchObject({ valid: false, refreshed: true, error });
      expectTokensSaved();
    });

  it("does not refresh Cline a second time with a refresh token it just used", async () => {
    get.mockResolvedValue({ ...connection, provider: "cline" });
    expired.mockReturnValue(true);
    const fetch = stubFetch(tokenReply, status(401));
    expect(await testSingleConnection("account-a")).toMatchObject({ valid: false, refreshed: true });
    expect(fetch).toHaveBeenCalledTimes(2);
    expectTokensSaved();
  });

  it("does not report or save a refresh without an access token", async () => {
    refresh.mockResolvedValue({ refreshToken: "incomplete" });
    stubFetch(status(401));
    expect(await testSingleConnection("account-a")).toMatchObject({ valid: false, refreshed: false, error: "Token invalid or revoked" });
    expect(tokenWrites()).toEqual([]);
    expect(statusWrites()).toEqual([["account-a", expect.objectContaining({ testStatus: "error" }), { refreshTokenUsed: "old-refresh" }]]);
  });

  it("keeps the refresh token when the provider doesn't rotate it", async () => {
    refresh.mockResolvedValue({ accessToken: "new-access", expiresIn: 3600 });
    stubFetch(status(401), status(400));
    expect(await testSingleConnection("account-a")).toMatchObject({ valid: true, refreshed: true });
    expect(tokenWrites()).toEqual([["account-a", expect.objectContaining({ accessToken: "new-access", refreshToken: "old-refresh" }),
      tokenSaveOptions(["old-refresh"])]]);
    expect(statusWrites()).toEqual([["account-a", expect.objectContaining({ testStatus: "active" }), { refreshTokenUsed: "old-refresh" }]]);
  });

  it("saves the rotated tokens when the provider's expires_in isn't a number", async () => {
    refresh.mockResolvedValue({ ...rotated, expiresIn: "soon" });
    stubFetch(status(401), status(400));
    expect(await testSingleConnection("account-a")).toMatchObject({ valid: true, refreshed: true });
    expectTokensSaved();
    expect(tokenWrites()[0][1]).not.toHaveProperty("expiresAt");
  });

  it("sends only the refresh's own metadata, for the repo to apply over the stored row", async () => {
    get.mockResolvedValue({ ...connection, providerSpecificData: { accountId: "snapshot-account" } });
    refresh.mockResolvedValue({ ...rotated, providerSpecificData: { session: "new-session" } });
    stubFetch(status(401), status(400));
    await testSingleConnection("account-a");
    expect(tokenWrites()[0][1].providerSpecificData).toEqual({ session: "new-session" });
    expect(tokenWrites()[0][2]).toMatchObject({ patchProviderSpecificData: true });
  });

  it("records a test without a refresh only while the row still holds the token it tested", async () => {
    stubFetch(status(403));
    expect(await testSingleConnection("account-a")).toMatchObject({ valid: false, refreshed: false });
    expect(update).toHaveBeenCalledTimes(1);
    expect(statusWrites()).toEqual([["account-a", expect.objectContaining({ testStatus: "error" }), { refreshTokenUsed: "old-refresh" }]]);
  });

  it("uses the stored tokens instead of refreshing when another login rotated them first", async () => {
    get.mockResolvedValueOnce({ ...connection })
      .mockResolvedValueOnce({ ...connection, accessToken: "request-access", refreshToken: "request-refresh" });
    const fetch = stubFetch(status(401), status(400));
    expect(await testSingleConnection("account-a")).toMatchObject({ valid: true, refreshed: false });
    expect(refresh).not.toHaveBeenCalled();
    expect(fetch.mock.calls[1][1].headers.Authorization).toBe("Bearer request-access");
    expect(tokenWrites()).toEqual([]);
    expect(statusWrites()).toEqual([["account-a", expect.objectContaining({ testStatus: "active" }), { refreshTokenUsed: "request-refresh" }]]);
  });

  it("refreshes adopted tokens once, with the stored refresh token, when they are refused", async () => {
    const stored = { ...connection, accessToken: "request-access", refreshToken: "request-refresh" };
    get.mockResolvedValueOnce({ ...connection }).mockResolvedValue(stored);
    const fetch = stubFetch(status(401), status(401), status(400));
    expect(await testSingleConnection("account-a")).toMatchObject({ valid: true, refreshed: true });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refresh.mock.calls[0][1]).toMatchObject({ refreshToken: "request-refresh" });
    expect(fetch.mock.calls.map(([, init]) => init.headers.Authorization))
      .toEqual(["Bearer old-access", "Bearer request-access", "Bearer new-access"]);
    expect(tokenWrites()).toEqual([["account-a", expect.objectContaining({ accessToken: "new-access", refreshToken: "new-refresh" }),
      tokenSaveOptions(["request-refresh", "new-refresh"])]]);
    expect(statusWrites()).toEqual([["account-a", expect.objectContaining({ testStatus: "active" }), { refreshTokenUsed: "new-refresh" }]]);
  });

  it("records nothing once another login left the row without an access token", async () => {
    get.mockResolvedValueOnce({ ...connection }).mockResolvedValue({ ...connection, accessToken: null, refreshToken: "request-refresh" });
    stubFetch(status(401));
    expect(await testSingleConnection("account-a")).toMatchObject({ valid: false, refreshed: false });
    expect(refresh).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it("records nothing once the row was deleted during the test", async () => {
    get.mockResolvedValueOnce({ ...connection }).mockResolvedValue(null);
    stubFetch(status(401));
    expect(await testSingleConnection("account-a")).toMatchObject({ valid: false, refreshed: false });
    expect(refresh).not.toHaveBeenCalled();
    expect(statusWrites()).toEqual([]);
  });

  it("does not report a refresh it couldn't save, nor record a status, once a newer login replaced the tokens", async () => {
    update.mockImplementation(async (_id, _data, opts) => (Array.isArray(opts?.refreshTokenUsed) ? null : {}));
    stubFetch(status(401), status(403));
    expect(await testSingleConnection("account-a")).toMatchObject({ valid: false, refreshed: false });
    expect(update).toHaveBeenCalledTimes(1);
    expect(statusWrites()).toEqual([]);
  });

  it("records a proxy failure on an OAuth row only while it holds the tokens the test read", async () => {
    proxyConfig.mockResolvedValue({ connectionProxyEnabled: true, connectionProxyUrl: "http://proxy.example.test:3128" });
    proxyTest.mockResolvedValue({ ok: false, error: "proxy down" });
    expect(await testSingleConnection("account-a")).toMatchObject({ valid: false, error: "proxy down" });
    expect(statusWrites()).toEqual([["account-a", expect.objectContaining({ testStatus: "error", lastError: "proxy down" }),
      { refreshTokenUsed: "old-refresh" }]]);
  });
});

describe("connection tests share the request path's refresh lock", () => {
  it.each(["claude", "antigravity", "kiro", "cline"])("refreshes %s inside withCredentialRefreshLock", async (provider) => {
    get.mockResolvedValue({ ...connection, provider });
    expired.mockReturnValue(true);
    stubFetch(tokenReply, status(200));
    await testSingleConnection("account-a");
    expect(lock).toHaveBeenCalledWith(provider, expect.objectContaining({ id: "account-a", refreshToken: "old-refresh" }), expect.any(Function));
    expectTokensSaved();
  });

  it("takes a refresh a request already started instead of spending the token again", async () => {
    get.mockResolvedValue({ ...connection, provider: "antigravity" });
    expired.mockReturnValue(true);
    lock.mockImplementation(async () => ({ accessToken: "new-access", refreshToken: "new-refresh", expiresIn: 3600 }));
    const fetch = stubFetch(status(200));
    expect(await testSingleConnection("account-a")).toMatchObject({ valid: true, refreshed: true });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).not.toContain("oauth2.googleapis.com");
    expectTokensSaved();
  });

  it("refreshes Codex inside the lock through the engine's unlocked refresh", async () => {
    expired.mockReturnValue(true);
    stubFetch(status(400));
    await testSingleConnection("account-a");
    expect(lock).toHaveBeenCalledWith("codex", expect.objectContaining({ id: "account-a" }), expect.any(Function));
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(merge).toHaveBeenCalledWith("codex", expect.objectContaining({ refreshToken: "old-refresh" }), expect.objectContaining(rotated));
    expectTokensSaved();
  });

  it("refreshes an expired Vercel Token Pass token and probes the team's credits with the new one", async () => {
    get.mockResolvedValue({ ...connection, provider: "vercel-token-pass", providerSpecificData: { teamId: "team_pass" } });
    expired.mockReturnValue(true);
    const fetch = stubFetch(status(200, "{}"));
    expect(await testSingleConnection("account-a")).toMatchObject({ valid: true });
    expect(refresh).toHaveBeenCalledWith("vercel-token-pass", expect.objectContaining({ refreshToken: "old-refresh" }), expect.anything(),
      expect.objectContaining({ connectionProxyUrl: "", blockedReason: "" }));
    expectTokensSaved();
    expect(fetch.mock.calls[0][0]).toBe("https://ai-gateway.vercel.sh/v1/credits?teamId=team_pass");
    expect(fetch.mock.calls[0][1].headers.Authorization).toBe("Bearer new-access");
  });

  it("refreshes through the account's proxy, the route its probe takes", async () => {
    const route = { connectionProxyEnabled: true, connectionProxyUrl: "http://proxy.test:8080", strictProxy: true };
    proxyConfig.mockResolvedValue(route);
    proxyTest.mockResolvedValue({ ok: true });
    expired.mockReturnValue(true);
    stubFetch(status(400));
    await testSingleConnection("account-a");
    expect(refresh).toHaveBeenCalledWith("codex", expect.objectContaining({ refreshToken: "old-refresh" }), expect.anything(),
      expect.objectContaining(route));
  });

  it.each(["claude", "cline"])("sends %s's inline refresh through the account's proxy", async (provider) => {
    get.mockResolvedValue({ ...connection, provider });
    const route = { connectionProxyEnabled: true, connectionProxyUrl: "http://proxy.test:8080", strictProxy: true };
    proxyConfig.mockResolvedValue(route);
    proxyTest.mockResolvedValue({ ok: true });
    expired.mockReturnValue(true);
    stubFetch(tokenReply, status(200, "{}"));
    await testSingleConnection("account-a");
    const tokenCall = viaProxy.mock.calls.find(([, init]) => init?.method === "POST");
    expect(tokenCall?.[2]).toMatchObject(route);
    expectTokensSaved();
  });

  it("re-reads the row inside the lock, so a rotation saved under it is adopted, not spent again", async () => {
    let readsInsideLock = 0;
    let handedToSharers;
    lock.mockImplementation(async (_provider, _credentials, refreshFn) => {
      const before = get.mock.calls.length;
      handedToSharers = await refreshFn();
      readsInsideLock = get.mock.calls.length - before;
      return handedToSharers;
    });
    get.mockResolvedValueOnce({ ...connection })
      .mockResolvedValue({ ...connection, accessToken: "request-access", refreshToken: "request-refresh", lastRefreshAt: "2026-01-01T00:00:00.000Z" });
    stubFetch(status(401), status(400));
    expect(await testSingleConnection("account-a")).toMatchObject({ valid: true, refreshed: false });
    expect(readsInsideLock).toBe(1);
    expect(refresh).not.toHaveBeenCalled();
    // A request that shares this lock gets the stored tokens rather than nothing.
    expect(handedToSharers).toMatchObject({ accessToken: "request-access", refreshToken: "request-refresh" });
  });

  it("stamps lastRefreshAt on its save, so the request path adopts the test's tokens", async () => {
    const before = Date.now();
    stubFetch(status(401), status(400));
    await testSingleConnection("account-a");
    const { lastRefreshAt } = tokenWrites()[0][1];
    expect(Date.parse(lastRefreshAt)).toBeGreaterThanOrEqual(before);
  });
});

describe("connection test errors never carry a credential", () => {
  const secret = "secret-token-value";

  it("turns Node's invalid-header error into a fixed message", () => {
    let err;
    try { new Headers({ Authorization: `Bearer ${secret}\nmore` }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(TypeError);
    expect(probeErrorMessage(err, [{ accessToken: secret }])).toBe("Malformed access token");
  });

  it("passes other TypeErrors through", () => {
    const err = new TypeError("Cannot read properties of undefined (reading 'headers')");
    expect(probeErrorMessage(err, [{ accessToken: secret }])).toBe("Cannot read properties of undefined (reading 'headers')");
  });

  it("never throws on a credential that can't be URL-encoded", () => {
    const loneSurrogate = "token-\uD800-value";
    expect(probeErrorMessage(new Error(`failed for ${loneSurrogate}`), [{ accessToken: loneSurrogate }])).toBe("failed for [redacted]");
  });

  it("stores the fixed message when a malformed token makes the probe throw", async () => {
    get.mockResolvedValue({ ...connection, accessToken: `${secret}\nmore` });
    stubFetch(new TypeError(`Headers.append: "Bearer ${secret}\nmore" is an invalid header value.`));
    expect(await testSingleConnection("account-a")).toMatchObject({ valid: false, error: "Malformed access token" });
    expect(statusWrites()[0][1].lastError).toBe("Malformed access token");
  });

  it("redacts a token that appears in any other probe error", async () => {
    get.mockResolvedValue({ ...connection, accessToken: secret });
    stubFetch(new Error(`connect failed for ${secret}`));
    const result = await testSingleConnection("account-a");
    expect(result.error).toBe("connect failed for [redacted]");
    expect(JSON.stringify(update.mock.calls)).not.toContain(secret);
  });

  it("redacts the refreshed access token from a retry that throws", async () => {
    const refreshedToken = "rotated-access-token-0123456789abcdef";
    refresh.mockResolvedValue({ ...rotated, accessToken: refreshedToken });
    stubFetch(status(401), new Error(`upstream rejected ${refreshedToken} during retry`));
    const result = await testSingleConnection("account-a");
    expect(result.error).toBe("upstream rejected [redacted] during retry");
    expect(JSON.stringify(statusWrites())).not.toContain(refreshedToken);
  });

  it("redacts adopted stored tokens from a probe that throws", async () => {
    const storedToken = "stored-access-token-0123456789abcdef";
    get.mockResolvedValueOnce({ ...connection })
      .mockResolvedValue({ ...connection, accessToken: storedToken, refreshToken: "request-refresh" });
    stubFetch(status(401), new Error(`upstream rejected ${storedToken} after re-read`));
    const result = await testSingleConnection("account-a");
    expect(result.error).toBe("upstream rejected [redacted] after re-read");
    expect(JSON.stringify(statusWrites())).not.toContain(storedToken);
  });
});
