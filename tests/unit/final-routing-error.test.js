import { afterEach, describe, expect, it, vi } from "vitest";
import { finalizeRoutingError } from "../../src/sse/services/finalRoutingError.js";

const exhausted = { clientTool: "codex", routingFailures: [{ limited: true }] };

describe("final Codex limit errors", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("answers as ChatGPT does for a spent account, with upstream retry metadata", async () => {
    const response = finalizeRoutingError(new Response("quota exhausted", {
      status: 429, headers: { "retry-after": "30", "content-length": "15", "access-control-allow-origin": "*" },
    }), exhausted);
    expect(response.status).toBe(429);
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect(response.headers.get("x-10router-upstream-status")).toBe("429");
    expect(response.headers.get("x-10router-retry-after")).toBe("30");
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(response.headers.has("retry-after")).toBe(false);
    expect(response.headers.has("content-length")).toBe(false);
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    // No reset is known, so none is claimed.
    expect(response.headers.has("x-codex-primary-reset-at")).toBe(false);
    expect(await response.json()).toEqual({ error: { type: "usage_limit_reached", message: "All your accounts have hit their limits." } });
  });

  it("names the reset of the account that ran out, for Codex's resume time", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-19T06:00:00.000Z") });
    const resetAtMs = Date.now() + 3 * 3600000 + 500;
    const response = finalizeRoutingError(new Response("limits", { status: 429 }), {
      clientTool: "codex", routingFailures: [{ limited: true, resetAtMs }],
    });
    const resetsAt = Math.ceil(resetAtMs / 1000);
    // Codex reads these (codex-rs rate_limits.rs) as the window that ran out.
    expect(response.headers.get("x-codex-primary-used-percent")).toBe("100");
    expect(response.headers.get("x-codex-primary-reset-at")).toBe(String(resetsAt));
    const { error } = await response.json();
    expect(error.type).toBe("usage_limit_reached");
    expect(error.resets_at).toBe(resetsAt);
    expect(error.resets_in_seconds).toBe(3 * 3600 + 1);
    expect(error.message).toBe("All your accounts have hit their limits. Next account resets in 3 hours 1 minute.");
  });

  it.each([null, "claude", "github-copilot"])("leaves %s clients untouched", (clientTool) => {
    const response = new Response("limited", { status: 429 });
    expect(finalizeRoutingError(response, { ...exhausted, clientTool })).toBe(response);
    expect(response.bodyUsed).toBe(false);
  });

  it.each([408, 409, 429, 500, 503])("preserves unconfirmed or mixed %i failures", (status) => {
    for (const routingFailures of [[], [{ limited: false }], [{ limited: false }, { limited: true }]]) {
      const response = new Response("retry me", { status, headers: { "retry-after": "30" } });
      expect(finalizeRoutingError(response, { clientTool: "codex", routingFailures })).toBe(response);
      expect(response.bodyUsed).toBe(false);
    }
  });

  it("keeps successful streams unchanged", () => {
    const response = new Response("partial stream");
    expect(finalizeRoutingError(response, exhausted)).toBe(response);
    expect(response.bodyUsed).toBe(false);
  });

  it("uses the earliest known reset across fallback models", async () => {
    const response = finalizeRoutingError(new Response("limits", { status: 429 }), {
      clientTool: "codex", routingFailures: [
        { limited: true, resetAtMs: Date.now() + 3 * 3600000 },
        { limited: true, resetAtMs: Date.now() + 2 * 3600000 },
      ],
    });
    expect((await response.json()).error.message).toBe("All your accounts have hit their limits. Next account resets in 2 hours.");
  });
});
