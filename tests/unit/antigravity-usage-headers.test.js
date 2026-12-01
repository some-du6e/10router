import { describe, it, expect, vi, beforeEach } from "vitest";

const proxyAwareFetch = vi.fn(async (url) => ({
  ok: true,
  status: 200,
  json: async () => url.includes(":loadCodeAssist")
    ? { cloudaicompanionProject: "project-1", currentTier: { name: "Pro" } }
    : url.includes(":retrieveUserQuotaSummary")
      ? { groups: [] }
      : { models: {} },
  text: async () => "{}",
}));

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch,
}));

const { _clearAntigravitySummaryCache } = await import("../../open-sse/services/usage/antigravityWeekly.js");

describe("Antigravity usage headers", () => {
  beforeEach(() => {
    proxyAwareFetch.mockClear();
    _clearAntigravitySummaryCache();
  });

  it("uses the official IDE user agent and omits router-only source headers", async () => {
    const { getAntigravityUsage } = await import("../../open-sse/services/usage/google.js");

    await getAntigravityUsage("access-token", {});

    expect(proxyAwareFetch).toHaveBeenCalledTimes(3);
    for (const [url, options] of proxyAwareFetch.mock.calls) {
      const expectedUa = String(url).includes(":retrieveUserQuotaSummary")
        ? "antigravity/hub/2.25.0 darwin/arm64"
        : "antigravity/ide/2.11.0 darwin/arm64";
      expect(options.headers["User-Agent"]).toBe(expectedUa);
      expect(options.headers).not.toHaveProperty("x-request-source");
      expect(options.headers).not.toHaveProperty("X-Client-Name");
      expect(options.headers).not.toHaveProperty("X-Client-Version");
    }
  });

  it("sends an object-shaped discovery project as a string", async () => {
    const { getAntigravityUsage } = await import("../../open-sse/services/usage/google.js");
    proxyAwareFetch.mockImplementationOnce(async () => ({
      ok: true, json: async () => ({ cloudaicompanionProject: { id: " project-2 " } }),
    }));
    await getAntigravityUsage("access-token", {});
    expect(JSON.parse(proxyAwareFetch.mock.calls[1][1].body)).toEqual({ project: "project-2" });
  });

  it("uses the saved project when subscription lookup fails", async () => {
    const { getAntigravityUsage } = await import("../../open-sse/services/usage/google.js");
    proxyAwareFetch.mockImplementationOnce(async () => ({ ok: false, status: 503 }));
    await getAntigravityUsage("access-token", { projectId: " saved-project " });
    expect(JSON.parse(proxyAwareFetch.mock.calls[1][1].body)).toEqual({ project: "saved-project" });
  });

  it("parses per-model quota from agy's models map", async () => {
    const { getAntigravityUsage } = await import("../../open-sse/services/usage/google.js");
    proxyAwareFetch.mockImplementation(async (url) => ({
      ok: true,
      json: async () => (String(url).includes(":loadCodeAssist") ? { cloudaicompanionProject: "project-1", currentTier: { name: "Pro" } } : {
        models: {
          "gemini-3.8-flash-high": {
            displayName: "Gemini 3.8 Flash (High)",
            quotaInfo: { remainingFraction: 0.25, resetTime: "2026-12-01T00:00:00Z" },
          },
          "hidden-model": { isInternal: true, quotaInfo: { remainingFraction: 1 } },
        },
      }),
    }));

    const usage = await getAntigravityUsage("access-token", { projectId: "project-3" });

    expect(usage.plan).toBe("Pro");
    expect(usage.quotas["gemini-3.8-flash-high"]).toMatchObject({
      used: 750,
      total: 1000,
      remainingPercentage: 25,
      displayName: "Gemini 3.8 Flash (High)",
    });
    expect(usage.quotas).not.toHaveProperty("hidden-model");
  });

  it("skips unusable quota fractions instead of emitting NaN rows", async () => {
    const { getAntigravityUsage } = await import("../../open-sse/services/usage/google.js");
    proxyAwareFetch.mockImplementation(async (url) => ({
      ok: true,
      status: 200,
      json: async () => url.includes(":loadCodeAssist")
        ? { cloudaicompanionProject: "project-1", currentTier: { name: "Pro" } }
        : {
            models: {
              "string-fraction": { quotaInfo: { remainingFraction: "0.4" } },
              "nan-fraction": { quotaInfo: { remainingFraction: "abc" } },
              "over-fraction": { quotaInfo: { remainingFraction: 2 } },
              "null-info": null,
              "null-fraction": { quotaInfo: { remainingFraction: null } },
              "empty-fraction": { quotaInfo: { remainingFraction: "" } },
              "zero-fraction": { quotaInfo: { remainingFraction: "0" } },
            },
          },
      text: async () => "{}",
    }));

    const result = await getAntigravityUsage("access-token", { projectId: "project-1" });

    expect(result.quotas["string-fraction"].remainingPercentage).toBe(40);
    expect(result.quotas["nan-fraction"]).toBeUndefined();
    expect(result.quotas["over-fraction"].remainingPercentage).toBe(100);
    expect(result.quotas["over-fraction"].used).toBe(0);
    expect(result.quotas["null-info"]).toBeUndefined();
    expect(result.quotas["null-fraction"]).toBeUndefined();
    expect(result.quotas["empty-fraction"]).toBeUndefined();
    expect(result.quotas["zero-fraction"].remainingPercentage).toBe(0);
    expect(result.quotas["zero-fraction"].used).toBe(1000);
  });

  it("keeps the legacy array-shaped quota response working", async () => {
    const { getAntigravityUsage } = await import("../../open-sse/services/usage/google.js");
    proxyAwareFetch.mockImplementation(async (url) => ({
      ok: true,
      json: async () => (String(url).includes(":loadCodeAssist") ? { cloudaicompanionProject: "project-1", currentTier: { name: "Pro" } } : {
        models: [{ modelId: "claude-sonnet-4-6", remainingFraction: 0.5 }],
      }),
    }));

    const usage = await getAntigravityUsage("access-token", { projectId: "project-3" });

    expect(usage.quotas["claude-sonnet-4-6"]).toMatchObject({ used: 500, remainingPercentage: 50 });
  });
});
