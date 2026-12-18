import { describe, it, expect, vi, beforeEach } from "vitest";
import { parseQuotaData } from "@/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils.js";
import { getModelsByProviderId } from "@/shared/constants/models.js";
import { getModelUpstreamId } from "../../open-sse/config/providerModels.js";
import { applyThinking } from "../../open-sse/translator/concerns/thinkingUnified.js";
import antigravityRegistry from "../../open-sse/providers/registry/antigravity.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { getPricingForModel } from "../../open-sse/providers/pricing.js";

const proxyAwareFetch = vi.fn();

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch,
}));

const {
  parseAntigravityQuotaSummary,
  _clearAntigravitySummaryCache,
} = await import("../../open-sse/services/usage/antigravityWeekly.js");
const { getAntigravityUsage } = await import("../../open-sse/services/usage/google.js");
const { getResetState } = await import("../../src/sse/services/soonestReset.js");

describe("Antigravity quota summary and dashboard grouping", () => {
  beforeEach(() => {
    proxyAwareFetch.mockReset();
    _clearAntigravitySummaryCache();
  });

  it("parses 5h and weekly buckets from retrieveUserQuotaSummary", () => {
    const parsed = parseAntigravityQuotaSummary({
      groups: [
        {
          displayName: "Gemini Models",
          buckets: [
            {
              bucketId: "gemini-weekly",
              displayName: "Weekly Limit Remaining",
              window: "weekly",
              resetTime: "2026-12-08T04:49:18Z",
              remainingFraction: 0.75,
            },
            {
              bucketId: "gemini-5h",
              displayName: "Five Hour Limit Remaining",
              window: "5h",
              resetTime: "2026-12-01T09:49:18Z",
              remainingFraction: 0.5,
            },
          ],
        },
        {
          displayName: "Claude and GPT models",
          buckets: [
            {
              bucketId: "3p-weekly",
              displayName: "Weekly Limit Remaining",
              window: "weekly",
              resetTime: "2026-12-08T02:35:54Z",
              remainingFraction: 0.93393224,
            },
            {
              bucketId: "3p-5h",
              displayName: "Five Hour Limit Remaining",
              window: "5h",
              resetTime: "2026-12-01T07:35:54Z",
              remainingFraction: 0.86786443,
            },
          ],
        },
      ],
    });

    expect(parsed.gemini_session).toMatchObject({
      displayName: "Gemini (5h)",
      remainingPercentage: 50,
      used: 500,
      total: 1000,
    });
    expect(parsed.gemini_weekly).toMatchObject({
      displayName: "Gemini (Weekly)",
      remainingPercentage: 75,
      used: 250,
      total: 1000,
    });
    expect(parsed.claude_gpt_session).toMatchObject({
      displayName: "Claude & GPT (5h)",
      used: 132,
      total: 1000,
    });
    expect(parsed.claude_gpt_weekly).toMatchObject({
      displayName: "Claude & GPT (Weekly)",
      used: 66,
      total: 1000,
    });
  });

  it("preserves disabled 5h buckets at 0% and skips disabled weekly buckets", () => {
    const parsed = parseAntigravityQuotaSummary({
      groups: [
        {
          displayName: "Claude and GPT models",
          buckets: [
            { bucketId: "3p-5h", window: "5h", disabled: true, remainingFraction: 1 },
            { bucketId: "3p-weekly", window: "weekly", disabled: true, remainingFraction: 0 },
          ],
        },
      ],
    });

    expect(parsed.claude_gpt_session).toMatchObject({
      remainingPercentage: 0,
      used: 1000,
      total: 1000,
    });
    expect(parsed.claude_gpt_weekly).toBeUndefined();
  });

  it("reads both answers Google alternates between at the weekly cap as the same quotas", () => {
    // Captured from one account on consecutive polls, seconds apart.
    const capped = parseAntigravityQuotaSummary({
      groups: [{
        displayName: "Gemini Models",
        buckets: [
          { bucketId: "gemini-weekly", window: "weekly", resetTime: "2026-12-21T01:33:04Z", remainingFraction: 0 },
          { bucketId: "gemini-5h", window: "5h", resetTime: "2026-12-18T23:58:22Z", disabled: true, remainingFraction: 0.9695946 },
        ],
      }],
    });
    const enabled = parseAntigravityQuotaSummary({
      groups: [{
        displayName: "Gemini Models",
        buckets: [
          { bucketId: "gemini-weekly", window: "weekly", resetTime: "2026-12-21T01:33:04Z", remainingFraction: 0.0016598 },
          { bucketId: "gemini-5h", window: "5h", resetTime: "2026-12-18T23:58:22Z", remainingFraction: 0.97117233 },
        ],
      }],
    });

    expect(capped.gemini_session.remainingPercentage).toBeCloseTo(96.96, 1);
    expect(enabled.gemini_session.remainingPercentage).toBeCloseTo(97.12, 1);
    expect(capped.gemini_weekly).toMatchObject({ remainingPercentage: 0, used: 1000 });
    expect(enabled.gemini_weekly).toMatchObject({ remainingPercentage: 0, used: 1000 });
    // Routing blocks the account on both answers, until the weekly reset.
    const now = Date.parse("2026-12-18T19:38:00Z");
    expect(getResetState("antigravity", capped, "gemini-3-flash", now).blockedUntil).toBe(Date.parse("2026-12-21T01:33:04Z"));
    expect(getResetState("antigravity", enabled, "gemini-3-flash", now).blockedUntil).toBe(Date.parse("2026-12-21T01:33:04Z"));
  });

  it("keeps a disabled 5h bucket at 0% when no weekly bucket carries the cap", () => {
    const parsed = parseAntigravityQuotaSummary({
      groups: [{
        displayName: "Gemini Models",
        buckets: [
          { bucketId: "gemini-5h", window: "5h", disabled: true, remainingFraction: 0.97 },
        ],
      }],
    });
    expect(parsed.gemini_session.remainingPercentage).toBe(0);
  });

  it("keeps a disabled 5h row when it carries no fraction", () => {
    const parsed = parseAntigravityQuotaSummary({
      groups: [{
        displayName: "Gemini Models",
        buckets: [
          { bucketId: "gemini-weekly", window: "weekly", remainingFraction: 0 },
          { bucketId: "gemini-5h", window: "5h", disabled: true },
        ],
      }],
    });
    expect(parsed.gemini_session.remainingPercentage).toBe(0);
    expect(parsed.gemini_weekly.remainingPercentage).toBe(0);
  });

  it("drops tab_* autocomplete rows and merges summary quotas in getAntigravityUsage", async () => {
    proxyAwareFetch.mockImplementation(async (url) => {
      if (String(url).includes(":loadCodeAssist")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            cloudaicompanionProject: "aicode-consumers",
            currentTier: { name: "Antigravity" },
          }),
        };
      }
      if (String(url).includes(":retrieveUserQuotaSummary")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            groups: [
              {
                displayName: "Claude and GPT models",
                buckets: [
                  {
                    bucketId: "3p-weekly",
                    window: "weekly",
                    resetTime: "2026-12-08T02:35:54Z",
                    remainingFraction: 0.93,
                  },
                  {
                    bucketId: "3p-5h",
                    window: "5h",
                    resetTime: "2026-12-01T07:35:54Z",
                    remainingFraction: 0.87,
                  },
                ],
              },
            ],
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          models: {
            "gemini-3-flash": {
              displayName: "Gemini 3 Flash",
              quotaInfo: { remainingFraction: 0.84, resetTime: "2026-12-01T09:05:05Z" },
            },
            "gemini-2.5-flash": {
              displayName: "Gemini 3.5 Flash Lite",
              quotaInfo: { remainingFraction: 0.84, resetTime: "2026-12-01T09:05:05Z" },
            },
            "gemini-3.5-flash-lite": {
              displayName: "Gemini 3.5 Flash Lite",
              quotaInfo: { remainingFraction: 0.84, resetTime: "2026-12-01T09:05:05Z" },
            },
            "gemini-3.1-flash-image": {
              displayName: "Gemini 3.1 Flash Image",
              quotaInfo: { remainingFraction: 0.84, resetTime: "2026-12-01T09:05:05Z" },
            },
            "claude-opus-5-5-high": {
              displayName: "Claude Opus 5.5 (High)",
              quotaInfo: { remainingFraction: 1, resetTime: "2026-12-01T09:35:33Z" },
            },
            "claude-sonnet-5-5-low": {
              displayName: "Claude Sonnet 5.5 (Low)",
              quotaInfo: { remainingFraction: 1, resetTime: "2026-12-01T09:35:33Z" },
            },
            tab_flash_lite_preview: {
              quotaInfo: { remainingFraction: 1 },
            },
            tab_jump_flash_lite_preview: {
              quotaInfo: { remainingFraction: 1 },
            },
          },
        }),
      };
    });

    const usage = await getAntigravityUsage("token-1", {});
    expect(usage.quotas).not.toHaveProperty("tab_flash_lite_preview");
    expect(usage.quotas).not.toHaveProperty("tab_jump_flash_lite_preview");
    expect(usage.quotas.claude_gpt_session.remainingPercentage).toBeCloseTo(87, 5);
    expect(usage.quotas.claude_gpt_weekly.remainingPercentage).toBeCloseTo(93, 5);

    const rows = parseQuotaData("antigravity", usage);
    expect(rows.map((r) => ({ key: r.modelKey, name: r.name }))).toEqual([
      { key: "gemini", name: "Gemini (5h)" },
      { key: "claude_gpt_session", name: "Claude & GPT (5h)" },
      { key: "claude_gpt_weekly", name: "Claude & GPT (Weekly)" },
    ]);
  });

  it("keeps standalone image quota row when its bucket differs from Gemini 5h", () => {
    const rows = parseQuotaData("antigravity", {
      quotas: {
        "gemini-3-flash": {
          displayName: "Gemini 3 Flash",
          used: 160,
          total: 1000,
          remainingPercentage: 84,
          resetAt: "2026-12-01T09:05:05.000Z",
        },
        "gemini-3.1-flash-image": {
          displayName: "Gemini 3.1 Flash Image",
          used: 500,
          total: 1000,
          remainingPercentage: 50,
          resetAt: "2026-12-01T12:00:00.000Z",
        },
      },
    });

    expect(rows.map((r) => r.modelKey)).toEqual(["gemini", "gemini-3.1-flash-image"]);
  });

  it("exposes current Antigravity catalog models with capabilities and pricing", () => {
    const ids = antigravityRegistry.models.map((m) => m.id);
    expect(ids).toContain("gemini-4-neon-xhigh");
    expect(ids).toContain("gemini-4-neon-high");
    expect(ids).toContain("gemini-4-neon-medium");
    expect(ids).toContain("gemini-4-neon-low");
    expect(ids).toContain("gemini-4-neon");
    expect(ids).toContain("gemini-4-carbon-high");
    expect(ids).toContain("gemini-4-carbon");
    expect(ids).toContain("gemini-4-hydrogen-xhigh");
    expect(ids).toContain("gemini-4-hydrogen-high");
    expect(ids).toContain("gemini-4-hydrogen");
    expect(ids).toContain("claude-opus-5-5-high");
    expect(ids).toContain("claude-opus-5-5-medium");
    expect(ids).toContain("claude-opus-5-5-low");
    expect(ids).toContain("claude-opus-5-5");
    expect(ids).toContain("claude-sonnet-5-5-high");
    expect(ids).toContain("claude-sonnet-5-5-medium");
    expect(ids).toContain("claude-sonnet-5-5-low");
    expect(ids).toContain("claude-sonnet-5-5");
    expect(ids).toContain("gemini-4-hydrogen-sonar");
    expect(ids).toContain("gemini-3.5-flash-lite");
    expect(ids).toContain("gemini-3.1-flash-lite");
    expect(ids).not.toContain("claude-opus-4-6-thinking");
    expect(ids).not.toContain("claude-sonnet-4-6");

    expect(getModelUpstreamId("ag", "gemini-4-neon")).toBe("gemini-4-neon-high");
    expect(getModelUpstreamId("ag", "gemini-4-carbon")).toBe("gemini-4-carbon-high");
    expect(getModelUpstreamId("ag", "gemini-4-hydrogen")).toBe("gemini-4-hydrogen-high");
    expect(getModelUpstreamId("ag", "claude-opus-5-5")).toBe("claude-opus-5-5-high");
    expect(getModelUpstreamId("ag", "claude-sonnet-5-5")).toBe("claude-sonnet-5-5-high");

    const g4Body = { request: { generationConfig: {} } };
    applyThinking("antigravity", "gemini-4-neon-low", g4Body, "antigravity", { mode: "none" });
    expect(g4Body.request.generationConfig.thinkingConfig).toEqual({
      thinkingLevel: "low",
      includeThoughts: true,
    });

    const visibleIds = getModelsByProviderId("antigravity").map((m) => m.id);
    expect(visibleIds).toContain("claude-opus-5-5-high");
    expect(visibleIds).toContain("gemini-3.8-flash-high");
    expect(visibleIds).not.toContain("gemini-3.7-flash-high");
    expect(visibleIds).not.toContain("gemini-3.6-flash-high");

    expect(getCapabilitiesForModel("antigravity", "claude-opus-5-5-high")).toMatchObject({
      reasoning: true,
      contextWindow: 1000000,
      maxOutput: 128000,
    });
    expect(getCapabilitiesForModel("antigravity", "gemini-4-hydrogen-sonar")).toMatchObject({
      reasoning: true,
      thinkingFormat: "gemini-level",
      contextWindow: 1048576,
    });
    expect(getPricingForModel("antigravity", "claude-opus-5-5-high")).toMatchObject({
      input: 4,
      output: 20,
    });
    expect(getPricingForModel("antigravity", "claude-sonnet-5-5-high")).toMatchObject({
      input: 2,
      output: 10,
    });
  });

  it("does not poison cached quota summary when reconciling exhausted per-model quotas", async () => {
    let modelFraction = 0;
    proxyAwareFetch.mockImplementation(async (url) => {
      if (String(url).includes(":loadCodeAssist")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            cloudaicompanionProject: "proj-1",
            currentTier: { name: "Antigravity" },
          }),
        };
      }
      if (String(url).includes(":retrieveUserQuotaSummary")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            groups: [
              {
                displayName: "Gemini Models",
                buckets: [
                  {
                    bucketId: "gemini-5h",
                    window: "5h",
                    resetTime: "2026-12-01T09:00:00Z",
                    remainingFraction: 0.75,
                  },
                ],
              },
            ],
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          models: {
            "gemini-3-flash": {
              displayName: "Gemini 3 Flash",
              quotaInfo: { remainingFraction: modelFraction, resetTime: "2026-12-01T09:00:00Z" },
            },
          },
        }),
      };
    });

    // First poll: all Gemini models exhausted -> reconciled to 0%
    const first = await getAntigravityUsage("token-cache-test", {});
    expect(first.quotas.gemini_session.remainingPercentage).toBe(0);

    // Second poll within cache TTL: models recovered -> cached summary must still hold 75%
    modelFraction = 0.75;
    const second = await getAntigravityUsage("token-cache-test", {});
    expect(second.quotas.gemini_session.remainingPercentage).toBeCloseTo(75, 5);
  });

  it("does not collapse rows whose resetAt is null", () => {
    const rows = parseQuotaData("antigravity", {
      quotas: {
        "gemini-3-flash": {
          displayName: "Gemini 3 Flash",
          used: 1000,
          total: 1000,
          remainingPercentage: 0,
          resetAt: null,
        },
        gemini_weekly: {
          displayName: "Gemini (Weekly)",
          used: 500,
          total: 1000,
          remainingPercentage: 50,
          resetAt: null,
        },
        "gemini-3.1-flash-image": {
          displayName: "Gemini 3.1 Flash Image",
          used: 1000,
          total: 1000,
          remainingPercentage: 0,
          resetAt: null,
        },
      },
    });

    expect(rows.map((r) => r.modelKey)).toEqual(["gemini", "gemini_weekly", "gemini-3.1-flash-image"]);
  });
});
