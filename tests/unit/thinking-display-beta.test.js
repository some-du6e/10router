// Claude Code sends thinking: { type: "adaptive", display: "updates" }, which
// Anthropic only accepts with the thinking-display-updates beta. The claude
// provider sends its own fixed beta list, so live requests 400ed with
// "thinking.adaptive.display: Input should be 'summarized', 'omitted'".
import { describe, it, expect } from "vitest";

const { gaThinkingDisplayWithoutBeta } = await import("../../open-sse/utils/anthropicBeta.js");
const { DefaultExecutor } = await import("../../open-sse/executors/default.js");

const UPDATES_BETA = "thinking-display-updates-2026-08-18";
const body = (display) => ({ model: "claude-opus-5-5", messages: [], thinking: { type: "adaptive", display } });

describe("gaThinkingDisplayWithoutBeta", () => {
  it("rewrites updates to summarized without its beta, and copies", () => {
    const b = body("updates");
    const out = gaThinkingDisplayWithoutBeta(b, { "Anthropic-Beta": "oauth-2025-04-20" });
    expect(out.thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(b.thinking.display).toBe("updates");
  });

  it("keeps updates when its beta is sent, in any header case", () => {
    const b = body("updates");
    expect(gaThinkingDisplayWithoutBeta(b, { "anthropic-beta": `x,${UPDATES_BETA}` })).toBe(b);
  });

  it("leaves GA displays and bodies without display alone", () => {
    for (const d of ["summarized", "omitted"]) {
      const b = body(d);
      expect(gaThinkingDisplayWithoutBeta(b, null)).toBe(b);
    }
    const noDisplay = { thinking: { type: "adaptive" } };
    expect(gaThinkingDisplayWithoutBeta(noDisplay, null)).toBe(noDisplay);
    expect(gaThinkingDisplayWithoutBeta(null, null)).toBe(null);
  });

  it("rewrites an unknown display", () => {
    expect(gaThinkingDisplayWithoutBeta(body("verbose"), null).thinking.display).toBe("summarized");
  });
});

describe("claude provider (Claude Code OAuth upstream)", () => {
  it("never sends display: updates, since its beta list lacks the flag", () => {
    const ex = new DefaultExecutor("claude");
    const credentials = { accessToken: "t", rawHeaders: { "anthropic-beta": UPDATES_BETA } };
    const headers = ex.buildHeaders(credentials, true, undefined, "claude-opus-5-5");
    const out = ex.finalizeBody(body("updates"), headers, credentials);
    expect(out.thinking.display).toBe("summarized");
  });
});
