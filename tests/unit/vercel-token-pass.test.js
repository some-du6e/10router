import { afterEach, expect, it, vi } from "vitest";
import { GET, POST } from "../../src/app/api/oauth/[provider]/[action]/route.js";
import { getExecutor } from "../../open-sse/executors/index.js";
import { getVercelTokenPassUsage } from "../../open-sse/services/usage/vercel-token-pass.js";
import { refreshTokenByProvider } from "../../open-sse/services/tokenRefresh.js";
import { pickTokenPassTeam } from "../../src/lib/oauth/providers/vercel-token-pass.js";

const { createConnection, proxyFetch } = vi.hoisted(() => ({ createConnection: vi.fn(), proxyFetch: vi.fn() }));
vi.mock("@/models", () => ({ createProviderConnection: createConnection }));
vi.mock("../../open-sse/utils/proxyFetch.js", async (orig) => ({ ...(await orig()), proxyAwareFetch: proxyFetch }));
vi.mock("next/server", () => ({ NextResponse: { json: (body, init) => Response.json(body, init) } }));

const PROVIDER = "vercel-token-pass";
const context = (action) => ({ params: Promise.resolve({ provider: PROVIDER, action }) });
const poll = () => POST(
  new Request(`http://localhost/api/oauth/${PROVIDER}/poll`, {
    method: "POST",
    body: JSON.stringify({ deviceCode: "dev-code" }),
  }),
  context("poll"),
);

afterEach(() => {
  vi.unstubAllGlobals();
  createConnection.mockReset();
  proxyFetch.mockReset();
});

const pass = { balance: "0", token_pass: { remaining: "120.5", resets_at: "2026-12-15T23:52:00.000Z" }, total_used: "29.5" };

it("signs in with the device flow and saves the team that holds the Token Pass", async () => {
  const fetch = vi.fn(async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith("/device-authorization")) {
      return Response.json({
        device_code: "dev-code", user_code: "ABCD-EFGH", verification_uri: "https://vercel.com/device",
        verification_uri_complete: "https://vercel.com/oauth/device?user_code=ABCD-EFGH", expires_in: 600, interval: 5,
      });
    }
    if (u.endsWith("/login/oauth/token")) {
      const body = new URLSearchParams(init.body);
      if (fetch.pending-- > 0) return Response.json({ error: "authorization_pending" }, { status: 400 });
      expect(body.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:device_code");
      return Response.json({ access_token: "at-1", refresh_token: "rt-1", id_token: "id", expires_in: 28800, token_type: "Bearer" });
    }
    if (u.startsWith("https://api.vercel.com/v2/teams")) {
      return Response.json({ teams: [{ id: "team_nopass", slug: "other", name: "Other" }, { id: "team_pass", slug: "mine", name: "My team" }] });
    }
    if (u.startsWith("https://ai-gateway.vercel.sh/v1/credits")) {
      return u.includes("team_pass") ? Response.json(pass) : Response.json({ balance: "0", total_used: "0" });
    }
    if (u.endsWith("/userinfo")) return Response.json({ sub: "user-sub" });
    throw new Error(`unexpected fetch ${u}`);
  });
  fetch.pending = 1;
  vi.stubGlobal("fetch", fetch);
  createConnection.mockImplementation(async (data) => ({ id: "conn-1", ...data }));

  const start = await (await GET(new Request(`http://localhost/api/oauth/${PROVIDER}/device-code`), context("device-code"))).json();
  expect(start).toMatchObject({ device_code: "dev-code", user_code: "ABCD-EFGH" });
  const startBody = new URLSearchParams(fetch.mock.calls[0][1].body);
  expect(startBody.get("scope")).toBe("openid offline_access");
  expect(startBody.get("client_id")).toMatch(/^cl_/);

  expect(await (await poll()).json()).toMatchObject({ success: false, pending: true });
  expect(createConnection).not.toHaveBeenCalled();

  expect(await (await poll()).json()).toMatchObject({ success: true, connection: { id: "conn-1" } });
  const saved = createConnection.mock.calls[0][0];
  expect(saved).toMatchObject({
    provider: PROVIDER,
    authType: "oauth",
    accessToken: "at-1",
    refreshToken: "rt-1",
    email: "mine",
    displayName: "My team",
    providerSpecificData: { teamId: "team_pass", teamSlug: "mine", hasTokenPass: true, userId: "user-sub" },
  });
  expect(saved.expiresAt).toEqual(expect.any(String));
});

it.each([
  ["the team list fails", (u) => u.startsWith("https://api.vercel.com/v2/teams") ? new Response("down", { status: 503 }) : null, /teams \(HTTP 503\)/],
  ["a team's credits lookup fails", (u) => u.includes("team_pass") ? new Response("down", { status: 503 }) : null, /credits for team mine \(HTTP 503\)/],
])("fails the sign-in instead of saving a guessed team when %s", async (_case, broken, message) => {
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    const u = String(url);
    const reply = broken(u);
    if (reply) return reply;
    if (u.endsWith("/login/oauth/token")) return Response.json({ access_token: "at-1", refresh_token: "rt-1", expires_in: 28800 });
    if (u.startsWith("https://api.vercel.com/v2/teams")) {
      return Response.json({ teams: [{ id: "team_nopass", slug: "other" }, { id: "team_pass", slug: "mine" }] });
    }
    if (u.startsWith("https://ai-gateway.vercel.sh/v1/credits")) return Response.json({ balance: "0", total_used: "0" });
    if (u.endsWith("/userinfo")) return Response.json({ sub: "user-sub" });
    throw new Error(`unexpected fetch ${u}`);
  }));
  const res = await poll();
  expect(res.status).toBe(500);
  expect((await res.json()).error).toMatch(message);
  expect(createConnection).not.toHaveBeenCalled();
});

it("finds the Token Pass team on a later page of teams", async () => {
  const fetch = vi.fn(async (url) => {
    const u = new URL(String(url));
    if (u.pathname === "/v2/teams") {
      return u.searchParams.get("until") === "1700"
        ? Response.json({ teams: [{ id: "team_pass", slug: "mine" }], pagination: { next: null } })
        : Response.json({ teams: [{ id: "team_nopass", slug: "other" }], pagination: { next: 1700 } });
    }
    if (u.pathname === "/v1/credits") return Response.json(u.searchParams.get("teamId") === "team_pass" ? pass : { balance: "0" });
    throw new Error(`unexpected fetch ${u}`);
  });
  vi.stubGlobal("fetch", fetch);
  expect(await pickTokenPassTeam("at-1")).toMatchObject({ team: { id: "team_pass" }, hasTokenPass: true });
});

it("sends the refresh through the account's proxy route when the caller has one", async () => {
  const route = { connectionProxyEnabled: true, connectionProxyUrl: "http://proxy.test:8080", strictProxy: true };
  proxyFetch.mockImplementation(async () => Response.json({ access_token: "at-new", refresh_token: "rt-new", expires_in: 28800 }));
  const out = await refreshTokenByProvider(PROVIDER, { refreshToken: "rt-proxied" }, undefined, route);
  expect(proxyFetch).toHaveBeenCalledWith("https://api.vercel.com/login/oauth/token", expect.objectContaining({ method: "POST" }), route);
  expect(out).toMatchObject({ accessToken: "at-new", refreshToken: "rt-new" });
});

it("names the saved team on every gateway request", () => {
  const executor = getExecutor(PROVIDER);
  const headers = executor.buildHeaders({ accessToken: "at-1", providerSpecificData: { teamId: "team_pass" } }, true);
  expect(headers.Authorization).toBe("Bearer at-1");
  expect(headers["x-vercel-ai-gateway-team"]).toBe("team_pass");
  expect(executor.buildUrl("zai/glm-5.3", true)).toBe("https://ai-gateway.vercel.sh/v1/chat/completions");
});

it("refreshes with the rotating refresh token", async () => {
  const fetch = vi.fn(async (_url, init) => {
    const body = new URLSearchParams(init.body);
    expect(body.get("grant_type")).toBe("refresh_token");
    expect(body.get("refresh_token")).toBe("rt-old");
    expect(body.get("client_id")).toMatch(/^cl_/);
    return Response.json({ access_token: "at-new", refresh_token: "rt-new", expires_in: 28800 });
  });
  vi.stubGlobal("fetch", fetch);
  const out = await refreshTokenByProvider(PROVIDER, { refreshToken: "rt-old" });
  expect(fetch.mock.calls[0][0]).toBe("https://api.vercel.com/login/oauth/token");
  expect(out).toMatchObject({ accessToken: "at-new", refreshToken: "rt-new", expiresIn: 28800 });
});

it("reports the pass's remaining dollars as a quota", async () => {
  const fetch = proxyFetch.mockImplementation(async () => Response.json(pass));
  const usage = await getVercelTokenPassUsage("at-1", { teamId: "team_pass" });
  expect(String(fetch.mock.calls[0][0])).toBe("https://ai-gateway.vercel.sh/v1/credits?teamId=team_pass");
  expect(usage.plan).toBe("Vercel Token Pass");
  expect(usage.limitReached).toBe(false);
  expect(usage.quotas["Token Pass ($)"]).toMatchObject({
    used: 29.5, total: 150, remainingPercentage: 80.33, resetAt: "2026-12-15T23:52:00.000Z",
  });
});

it("says so when the team has no Token Pass", async () => {
  proxyFetch.mockImplementation(async () => Response.json({ balance: "0", total_used: "0" }));
  const usage = await getVercelTokenPassUsage("at-1", { teamId: "team_x" });
  expect(usage.plan).toBe("No Token Pass");
  expect(usage.quotas).toEqual({});
});
