// Loose model id matching (open-sse/providers/models/modelIdMatch.ts): "5-5"
// and "5.5" name the same version, dates and word hyphens never merge. The
// table is shared with the Go port (gateway/internal/claudeprep/modelid.go).
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { modelVersionKey, modelIdsMatch, modelIdListHas, findModelById } from "../../open-sse/providers/models/modelIdMatch.js";
import { isValidModel, getModelUpstreamId, findModelName } from "../../open-sse/config/providerModels.js";

const table = JSON.parse(readFileSync(new URL("../../gateway/internal/claudeprep/testdata/model_version_keys.json", import.meta.url), "utf8"));

describe("modelVersionKey", () => {
  it.each(table.keys)("%s → %s", (id, key) => {
    expect(modelVersionKey(id)).toBe(key);
  });

  it.each(table.same)("%s matches %s", (a, b) => {
    expect(modelIdsMatch(a, b)).toBe(true);
    expect(modelIdsMatch(b, a)).toBe(true);
  });

  it.each(table.differs)("%s does not match %s", (a, b) => {
    expect(modelIdsMatch(a, b)).toBe(false);
  });

  it("passes non-strings through", () => {
    expect(modelVersionKey(undefined)).toBeUndefined();
    expect(modelVersionKey(null)).toBeNull();
    expect(modelIdsMatch(null, "x")).toBe(false);
    expect(modelIdListHas(null, "x")).toBe(false);
  });

  it("handles long digit runs without quadratic backtracking", () => {
    const longDigits = "0".repeat(50_000);
    const start = process.cpuUsage();
    expect(modelVersionKey(longDigits)).toBe(longDigits);
    const usage = process.cpuUsage(start);
    expect((usage.user + usage.system) / 1000).toBeLessThan(200);
  });
});

describe("findModelById", () => {
  const list = [{ id: "claude-opus-5-5" }, { id: "gemini-3.8-flash" }, { id: "x-5.5" }, { id: "x-5-5" }];

  it("prefers the exact spelling, else the first loose match", () => {
    expect(findModelById(list, "x-5-5")).toBe(list[3]);
    expect(findModelById(list, "x-5.5")).toBe(list[2]);
    expect(findModelById(list, "claude-opus-5.5")).toBe(list[0]);
    expect(findModelById(list, "gemini-3-8-flash")).toBe(list[1]);
    expect(findModelById(list, "claude-opus-5")).toBeUndefined();
    expect(findModelById(null, "x")).toBeUndefined();
  });
});

describe("registry lookups take either spelling and send the provider's", () => {
  it("Antigravity lists both styles; each is found under the other spelling", () => {
    expect(isValidModel("ag", "claude-opus-5.5-high")).toBe(true);
    expect(getModelUpstreamId("ag", "claude-opus-5.5-high")).toBe("claude-opus-5-5-high");
    expect(isValidModel("ag", "gemini-3-5-flash-lite")).toBe(true);
    expect(getModelUpstreamId("ag", "gemini-3-5-flash-lite")).toBe("gemini-3.5-flash-lite");
    // upstreamModelId still wins over the listed id.
    expect(getModelUpstreamId("ag", "gemini-3-8-flash-high")).toBe("gemini-3.8-flash-tiered(high)");
  });

  it("Claude Code takes the dotted spelling and sends its dashed id", () => {
    expect(isValidModel("cc", "claude-opus-5.5")).toBe(true);
    expect(getModelUpstreamId("cc", "claude-opus-5.5")).toBe("claude-opus-5-5");
    expect(getModelUpstreamId("cc", "claude-opus-5.5(high)")).toBe("claude-opus-5-5(high)");
    // A date never becomes a version.
    expect(isValidModel("cc", "claude-haiku-4.5-20251001")).toBe(true);
    expect(isValidModel("cc", "claude-haiku-4-5.20251001")).toBe(false);
  });

  it("Codex takes the dashed spelling and sends its dotted id", () => {
    expect(isValidModel("cx", "gpt-5-5")).toBe(true);
    expect(getModelUpstreamId("cx", "gpt-5-5")).toBe("gpt-5.5");
    expect(findModelName("cx", "gpt-5-5")).toBe(findModelName("cx", "gpt-5.5"));
  });

  it("an unknown id is sent as the client spelled it", () => {
    expect(getModelUpstreamId("cc", "claude-new-9-9")).toBe("claude-new-9-9");
  });
});
