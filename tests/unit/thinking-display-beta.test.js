// Claude Code sends thinking: { type: "adaptive", display: "updates" }, which
// Anthropic only accepts with the thinking-display-updates beta. Without that
// flag in the outgoing header, requests 400 with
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
  const send = (credentials) => {
    const ex = new DefaultExecutor("claude");
    const headers = ex.buildHeaders(credentials, true, undefined, "claude-opus-5-5");
    return ex.finalizeBody(body("updates"), headers, credentials).thinking.display;
  };

  it("keeps display: updates when Claude Code sends its beta, which is forwarded", () => {
    expect(send({ accessToken: "t", rawHeaders: { "anthropic-beta": UPDATES_BETA } })).toBe("updates");
  });

  it("rewrites updates when the client sent no beta for it", () => {
    expect(send({ accessToken: "t", rawHeaders: {} })).toBe("summarized");
  });

  it("rewrites updates once Anthropic has refused its beta", () => {
    expect(send({
      accessToken: "t",
      rawHeaders: { "anthropic-beta": UPDATES_BETA },
      providerSpecificData: { droppedBetas: [UPDATES_BETA] },
    })).toBe("summarized");
  });
});
