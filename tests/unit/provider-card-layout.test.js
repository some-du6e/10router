import { describe, it, expect } from "vitest";
import { providerHref } from "@/shared/utils/endpointHref";
import { pillsThatFit } from "../../src/app/(dashboard)/dashboard/providers/pillFit.js";

describe("provider page addresses", () => {
  it("opens a custom endpoint at its prefix", () => {
    expect(providerHref("openai-compatible-chat-k3j2h", "llms")).toBe("/dashboard/providers/llms");
  });

  it("falls back to the id without a prefix", () => {
    expect(providerHref("openai-compatible-chat-k3j2h", "")).toBe("/dashboard/providers/openai-compatible-chat-k3j2h");
    expect(providerHref("claude")).toBe("/dashboard/providers/claude");
  });

  it("keeps the id when the prefix now names a built-in provider", () => {
    expect(providerHref("openai-compatible-chat-k3j2h", "openai")).toBe("/dashboard/providers/openai-compatible-chat-k3j2h");
  });
});

describe("endpoint pills on a card", () => {
  it("shows every pill when they all fit", () => {
    expect(pillsThatFit([80, 60, 60], 220)).toBe(3);
  });

  it("drops the pills that would be cut off, leaving room for +N", () => {
    // 80 + 6 + 60 = 146 fits with +N (146 + 6 + 40 = 192); a third pill wouldn't.
    expect(pillsThatFit([80, 60, 60], 200)).toBe(2);
  });

  it("always shows at least one pill", () => {
    expect(pillsThatFit([300, 60], 200)).toBe(1);
  });
});
