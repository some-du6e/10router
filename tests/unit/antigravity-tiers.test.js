import { describe, it, expect, vi, beforeEach } from "vitest";

import { completeAntigravitySetup } from "../../src/lib/oauth/antigravitySetup.ts";

const CONFIG = {
  userInfoUrl: "https://www.googleapis.com/oauth2/v1/userinfo",
  loadCodeAssistEndpoint: "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist",
  onboardUserEndpoint: "https://cloudcode-pa.googleapis.com/v1internal:onboardUser",
  loadCodeAssistUserAgent: "antigravity/cli/1.5.20 darwin/arm64",
};

const METADATA = { ideType: 9, platform: 2, pluginType: 2 };

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function stubFetch(handlers) {
  const calls = [];
  const fetchMock = vi.fn(async (url, options = {}) => {
    calls.push({ url: String(url), options });
    const handler = handlers.find(entry => entry.match(String(url)));
    if (!handler) throw new Error(`unexpected fetch ${url}`);
    return typeof handler.response === "function" ? handler.response() : handler.response;
  });
  vi.stubGlobal("fetch", fetchMock);
  return calls;
}

describe("antigravity onboarding tiers", () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });

  it("onboards with the account's current tier when no default tier is allowed", async () => {
    const calls = stubFetch([
      { match: u => u.includes("userinfo"), response: json({ email: "a@b.c" }) },
      {
        match: u => u.includes(":loadCodeAssist"),
        response: json({ currentTier: { id: "free-tier", name: "Free" }, allowedTiers: [] }),
      },
      { match: u => u.includes(":onboardUser"), response: json({ done: true, response: { cloudaicompanionProject: "projects/9/locations/global" } }) },
    ]);

    const result = await completeAntigravitySetup(CONFIG, "token", METADATA);

    expect(result.projectId).toBe("projects/9/locations/global");
    const onboard = calls.find(call => call.url.includes(":onboardUser"));
    expect(JSON.parse(onboard.options.body)).toEqual({ tierId: "free-tier", metadata: METADATA });
  });

  it("prefers the default allowed tier over the current tier", async () => {
    const calls = stubFetch([
      { match: u => u.includes("userinfo"), response: json({ email: "a@b.c" }) },
      {
        match: u => u.includes(":loadCodeAssist"),
        response: json({
          currentTier: { id: "free-tier" },
          allowedTiers: [{ id: "standard-tier", isDefault: true }, { id: "free-tier" }],
        }),
      },
      { match: u => u.includes(":onboardUser"), response: json({ done: true, response: { cloudaicompanionProject: "projects/9/locations/global" } }) },
    ]);

    await completeAntigravitySetup(CONFIG, "token", METADATA);

    const onboard = calls.find(call => call.url.includes(":onboardUser"));
    expect(JSON.parse(onboard.options.body).tierId).toBe("standard-tier");
  });

  it("checks the polled operation before spending another five-second poll", async () => {
    let polls = 0;
    const calls = stubFetch([
      { match: u => u.includes("userinfo"), response: json({ email: "a@b.c" }) },
      { match: u => u.includes(":loadCodeAssist"), response: json({ allowedTiers: [{ id: "free-tier", isDefault: true }] }) },
      { match: u => u.includes(":onboardUser"), response: json({ name: "operations/abc" }) },
      {
        match: u => u.includes("operations/abc"),
        response: () => {
          polls += 1;
          return polls === 1
            ? json({ name: "operations/abc" })
            : json({ done: true, response: { cloudaicompanionProject: { id: "project-42" } } });
        },
      },
    ]);

    const started = Date.now();
    const result = await completeAntigravitySetup(CONFIG, "token", METADATA);

    expect(result.projectId).toBe("project-42");
    expect(polls).toBe(2);
    // Two five-second waits at most, and no third poll; a third wait would push past 15s.
    expect(Date.now() - started).toBeLessThan(12000);
    expect(calls.filter(call => call.url.includes("operations/abc")).every(call => call.options.method !== "POST")).toBe(true);
  }, 15000);

  it("reports a refused onboarding as an eligibility problem", async () => {
    stubFetch([
      { match: u => u.includes("userinfo"), response: json({ email: "a@b.c" }) },
      { match: u => u.includes(":loadCodeAssist"), response: json({ allowedTiers: [{ id: "free-tier", isDefault: true }] }) },
      { match: u => u.includes(":onboardUser"), response: json({ error: { code: 7, message: "PERMISSION_DENIED" } }) },
    ]);

    await expect(completeAntigravitySetup(CONFIG, "token", METADATA)).rejects.toThrow(/eligibility/);
  });
});
