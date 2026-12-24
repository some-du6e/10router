import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import PropTypes from "prop-types";
import { dashboardComponent, elements, textContent } from "../helpers/dashboardComponent.js";

const mocks = vi.hoisted(() => ({
  proxyAwareFetch: vi.fn(),
  getProviderConnectionById: vi.fn(),
  updateProviderConnection: vi.fn(),
  refreshAndUpdateCredentials: vi.fn(),
}));
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: mocks.proxyAwareFetch }));
vi.mock("open-sse/index.js", () => ({}));
vi.mock("@/lib/localDb", () => ({ getProviderConnectionById: mocks.getProviderConnectionById }));
vi.mock("@/lib/db/index.js", () => ({ updateProviderConnection: mocks.updateProviderConnection }));
vi.mock("@/lib/network/connectionProxy", () => ({ resolveConnectionProxyConfig: async () => ({}) }));
vi.mock("@/app/api/usage/[connectionId]/route.js", () => ({
  refreshAndUpdateCredentials: mocks.refreshAndUpdateCredentials,
}));

const { getClaudeUsage } = await import("../../open-sse/services/usage/claude.js");
const { parseClaudeResetCredits } = await import("../../open-sse/services/usage/claudeLimitReset.ts");
const { POST } = await import("../../src/app/api/usage/[connectionId]/claude-limit-reset/route.ts");

const ORG = "11111111-1111-4111-8111-111111111111";
const NOW = Date.parse("2026-12-24T21:00:00Z");
const grant = (over = {}) => ({
  id: "full-reset-2612", label: "One full limit reset (December 2026)", resets_total: 1, resets_left: 1,
  starts_at: "2026-12-21T19:00:00+00:00", ends_at: "2026-12-25T07:59:00+00:00", clears: ["five_hour", "seven_day"],
  paused: false, usable_now: true, use_requires_limit: false, ...over,
});
const block = (over = {}) => ({
  eligible: true, at_limit: false, grants: [grant()], next_grant_id: "full-reset-2612", ...over,
});

describe("reading banked Claude resets", () => {
  it("asks for the resets and returns them with the quotas", async () => {
    vi.useFakeTimers({ now: NOW });
    mocks.proxyAwareFetch.mockReset().mockResolvedValue(Response.json({
      seven_day: { utilization: 96 }, cedar_ember: block(),
    }));
    const usage = await getClaudeUsage("limit-reset-read", null, { force: true });
    vi.useRealTimers();
    expect(new URL(mocks.proxyAwareFetch.mock.calls[0][0]).searchParams.get("cedar_ember")).toBe("1");
    expect(usage.quotas["weekly (7d)"].used).toBe(96);
    expect(usage.resetCredits).toEqual({
      availableCount: 1,
      nextExpiresAt: "2026-12-25T07:59:00.000Z",
      nextGrant: { id: "full-reset-2612", label: "One full limit reset (December 2026)", expiresAt: "2026-12-25T07:59:00.000Z" },
    });
  });

  it.each([
    ["no block", null],
    ["an ineligible account", block({ eligible: false })],
    ["a spent grant", block({ grants: [grant({ resets_left: 0 })] })],
    ["an expired grant", block({ grants: [grant({ ends_at: "2026-12-24T20:59:00Z" })] })],
    ["a grant that hasn't started", block({ grants: [grant({ starts_at: "2026-12-26T00:00:00Z" })] })],
    ["a paused grant", block({ grants: [grant({ paused: true })] })],
  ])("counts nothing for %s", (_name, value) => {
    expect(parseClaudeResetCredits(value, NOW)).toEqual({ availableCount: 0, nextExpiresAt: null, nextGrant: null });
  });

  it("holds back a reset that needs a limit until the account is at one", () => {
    const grants = [grant({ use_requires_limit: true })];
    expect(parseClaudeResetCredits(block({ grants }), NOW)).toMatchObject({ availableCount: 1, nextGrant: null });
    expect(parseClaudeResetCredits(block({ grants, at_limit: true }), NOW).nextGrant.id).toBe("full-reset-2612");
  });

  it("offers the grant Anthropic names as next and shows the soonest expiry", () => {
    const grants = [grant({ id: "a", ends_at: "2026-12-30T00:00:00Z" }), grant({ id: "b", ends_at: "2027-01-05T00:00:00Z" })];
    expect(parseClaudeResetCredits(block({ grants, next_grant_id: "b" }), NOW)).toMatchObject({
      availableCount: 2, nextExpiresAt: "2026-12-30T00:00:00.000Z", nextGrant: { id: "b" },
    });
  });
});

describe("redeeming a banked Claude reset", () => {
  let connection;
  let claims;
  let answer;
  const redeem = (id, body = { grantId: "full-reset-2612" }) => POST(
    new Request("http://localhost/reset", { method: "POST", body: JSON.stringify(body) }),
    { params: Promise.resolve({ connectionId: id }) },
  );

  beforeEach(() => {
    connection = {
      id: "conn", provider: "claude", authType: "oauth", accessToken: "token", refreshToken: "refresh",
      modelLock___all: "2099-01-01T00:00:00Z", providerSpecificData: { organizationUuid: ORG },
    };
    claims = [];
    answer = async () => Response.json({ result: "reset", resets_left: 0 });
    mocks.getProviderConnectionById.mockReset().mockImplementation(async () => connection);
    mocks.updateProviderConnection.mockReset().mockResolvedValue({});
    mocks.refreshAndUpdateCredentials.mockReset().mockImplementation(async (current, force) => ({
      connection: force ? { ...current, accessToken: "forced" } : current,
    }));
    mocks.proxyAwareFetch.mockReset().mockImplementation(async (url, init) => {
      if (url.endsWith("/api/oauth/profile")) return Response.json({ organization: { uuid: ORG } });
      claims.push({ url, auth: init.headers.Authorization, body: JSON.parse(init.body) });
      return answer(claims.length);
    });
  });

  it("claims the grant for the account's organization and puts the account back in rotation", async () => {
    const response = await redeem("ok");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ code: "reset", reset: true, resetsLeft: 0 });
    expect(claims).toEqual([{
      url: `https://api.anthropic.com/api/organizations/${ORG}/reset_rate_limits`,
      auth: "Bearer token",
      body: { program: "cedar_ember", grant_id: "full-reset-2612", request_id: expect.stringMatching(/^[0-9a-f-]{36}$/) },
    }]);
    expect(mocks.updateProviderConnection).toHaveBeenCalledWith("ok", expect.objectContaining({
      modelLock___all: null, testStatus: "active", rateLimitedUntil: null,
    }));
  });

  it("looks the organization up when the account has none saved", async () => {
    connection.providerSpecificData = {};
    expect((await redeem("no-org")).status).toBe(200);
    expect(claims[0].url).toContain(ORG);
  });

  it("repeats the same claim after an unknown outcome, and starts a new one after a settled answer", async () => {
    answer = async (n) => {
      if (n === 1) throw new Error("socket closed");
      if (n === 2) return new Response("oops", { status: 502 });
      return Response.json({ result: "unavailable" });
    };
    const first = await redeem("retry");
    expect(first.status).toBe(502);
    expect(await first.json()).toMatchObject({ reset: false, code: "unconfirmed" });
    await redeem("retry");
    await redeem("retry");
    await redeem("retry");
    const ids = claims.map((claim) => claim.body.request_id);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).toBe(ids[0]);
    expect(ids[3]).not.toBe(ids[0]);
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("refreshes a refused token once and repeats the same claim", async () => {
    answer = async (n) => n === 1 ? new Response(null, { status: 401 }) : Response.json({ result: "reset" });
    expect((await redeem("expired")).status).toBe(200);
    expect(claims.map((claim) => claim.auth)).toEqual(["Bearer token", "Bearer forced"]);
    expect(claims[1].body.request_id).toBe(claims[0].body.request_id);
  });

  it("reports a refusal without touching the account", async () => {
    answer = async () => Response.json({ result: "already_used" });
    const response = await redeem("used");
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ reset: false, message: "This reset was already used." });
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("still reports the reset as used when the local cleanup fails", async () => {
    mocks.updateProviderConnection.mockRejectedValue(new Error("DB unavailable"));
    const response = await redeem("cleanup");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ reset: true, warning: expect.stringContaining("do not use another") });
  });

  it("sends nothing for another provider or a missing grant", async () => {
    expect((await redeem("no-grant", {})).status).toBe(400);
    connection.provider = "codex";
    expect((await redeem("codex")).status).toBe(400);
    expect(claims).toEqual([]);
  });
});

describe("account page reset control", () => {
  afterEach(() => vi.unstubAllGlobals());
  const component = (resetCredits, fetch = vi.fn(async () => Response.json({ reset: true }))) => {
    vi.stubGlobal("fetch", fetch);
    const onChanged = vi.fn();
    const { render } = dashboardComponent("src/app/(dashboard)/dashboard/accounts/[id]/AccountActions.js", {
      "next/navigation": { useRouter: () => ({ push: vi.fn() }) },
      "@/shared/components": {
        Button: "Button", Toggle: "Toggle", Tooltip: "Tooltip",
        ConfirmModal: "ConfirmModal", EditConnectionModal: "EditConnectionModal",
      },
      "prop-types": { __esModule: true, default: PropTypes },
    });
    const props = { connection: { id: "conn", provider: "claude", authType: "oauth" }, resetCredits, onChanged };
    return { fetch, onChanged, draw: () => render(props) };
  };
  const useButton = (tree) => elements(tree, (el) => el.type === "Button" && /Use one|Using/.test(textContent(el)))[0];
  const resetModal = (tree) => elements(tree, (el) => el.type === "ConfirmModal" && /reset/.test(el.props.title))[0];

  it("redeems the grant it showed and re-reads the quota", async () => {
    const page = component({
      available: 1, nextExpiresAt: "2026-12-25T07:59:00.000Z", nextGrant: { id: "full-reset-2612", label: "One full limit reset" },
    });
    const tree = page.draw();
    expect(textContent(tree)).toContain("1 available · next expires");
    expect(useButton(tree).props.disabled).toBe(false);
    expect(resetModal(tree).props.message).toContain("One full limit reset");
    await resetModal(tree).props.onConfirm();
    const [url, init] = page.fetch.mock.calls.find(([, options]) => options?.method === "POST");
    expect(url).toBe("/api/usage/conn/claude-limit-reset");
    expect(JSON.parse(init.body)).toEqual({ grantId: "full-reset-2612" });
    expect(page.onChanged).toHaveBeenCalledWith({ forceQuota: true });
  });

  it("shows why a reset failed", async () => {
    const page = component(
      { available: 1, nextGrant: { id: "g", label: "Reset" } },
      vi.fn(async (_url, options) => options?.method === "POST"
        ? Response.json({ reset: false, message: "This reset was already used." }, { status: 409 })
        : Response.json({})),
    );
    await resetModal(page.draw()).props.onConfirm();
    expect(textContent(page.draw())).toContain("This reset was already used.");
  });

  it("doesn't offer a reset that can't be used yet", () => {
    const tree = component({ available: 1, nextGrant: null }).draw();
    expect(textContent(tree)).toContain("can't be used right now");
    expect(useButton(tree).props.disabled).toBe(true);
  });
});
