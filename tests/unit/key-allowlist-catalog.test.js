// The key models field's catalog: bare ids only (a bare id allows the model
// from every provider and keeps its auto combo whole), grouped by family,
// combos first; and the key holder page's setup snippets.
import { describe, it, expect } from "vitest";
import { addModel, buildModelCatalog, catalogMatches, modelFamily } from "@/app/(dashboard)/dashboard/endpoint/components/allowlistCatalog.js";
import { claudeModelEnv, codexConfig, defaultModel, keyFromHash, maskForDisplay } from "@/app/key/setupSnippets.js";

const MODELS = {
  claude: [{ id: "claude-opus-5-5" }, { id: "claude-sonnet-5-5" }, { id: "old-hidden", hidden: true }, { id: "voice-1", kind: "tts" }],
  kiro: [{ id: "claude-opus-5.5" }, { id: "claude-haiku-4-5" }],
  openrouter: [{ id: "openai/gpt-5.5" }],
  off: [{ id: "should-not-show" }],
};

describe("buildModelCatalog", () => {
  const catalog = buildModelCatalog({
    connections: [{ provider: "claude" }, { provider: "kiro" }, { provider: "openrouter" }, { provider: "off", isActive: false }],
    combos: [{ name: "fast" }, { name: "" }],
    customModels: [{ id: "my-model", providerAlias: "or" }, { id: "elsewhere", providerAlias: "nobody" }],
    providerModels: (p) => MODELS[p] || [],
    aliasOf: (p) => ({ openrouter: "or" })[p] || p,
  });

  it("lists bare ids once, whatever provider or spelling serves them", () => {
    const all = catalog.groups.flatMap((g) => g.models);
    expect(all).toEqual(expect.arrayContaining(["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-4-5", "gpt-5.5", "my-model"]));
    expect(all.filter((m) => m.toLowerCase().replace(/\./g, "-") === "claude-opus-5-5")).toHaveLength(1);
    expect(all.some((m) => m.includes("/"))).toBe(false);
    expect(all).not.toContain("old-hidden");
    expect(all).not.toContain("voice-1");
    expect(all).not.toContain("should-not-show");
    expect(all).not.toContain("elsewhere");
  });

  it("groups by family and lists combos", () => {
    expect(catalog.combos).toEqual(["fast"]);
    expect(catalog.groups.map((g) => g.name)).toEqual(["Claude", "GPT", "My"]);
    expect(modelFamily("gemini-3.1-pro")).toBe("Gemini");
    expect(modelFamily("o3")).toBe("Other");
  });

  it("searches across combos and models", () => {
    expect(catalogMatches(catalog, "opus")).toEqual(["claude-opus-5-5"]);
    expect(catalogMatches(catalog, "FA")).toEqual(["fast"]);
  });

  it("adds an id once, give or take case", () => {
    expect(addModel(["Claude-Opus-5-5"], " claude-opus-5-5 ")).toEqual(["Claude-Opus-5-5"]);
    expect(addModel([], " x ")).toEqual(["x"]);
  });
});

describe("key holder setup snippets", () => {
  it("pins Claude Code's slots only for a key with an allowlist", () => {
    expect(claudeModelEnv(null, ["claude-opus-5-5"])).toEqual({});
    expect(claudeModelEnv(["claude-opus-5-5", "claude-sonnet-5-5"], ["claude-opus-5-5", "claude-sonnet-5-5"])).toEqual({
      ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-5-5",
      ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-5-5",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "claude-sonnet-5-5",
    });
  });

  it("writes the Codex provider config with the key as a bearer header", () => {
    const toml = codexConfig("https://your-10router.example/v1", "sk-x", "gpt-5.5");
    expect(toml).toContain('base_url = "https://your-10router.example/v1"');
    expect(toml).toContain('Authorization = "Bearer sk-x"');
    expect(toml).toContain('model = "gpt-5.5"');
  });

  it("masks for display, picks a default model and reads a link's fragment", () => {
    expect(maskForDisplay("sk-12345678abcdef")).toBe(`sk-12345${"•".repeat(12)}`);
    expect(defaultModel(["claude-opus-5-5", "gpt-5.5"])).toBe("gpt-5.5");
    expect(defaultModel([])).toBe("");
    expect(keyFromHash("#key=sk-abc%2Bdef")).toBe("sk-abc+def");
    expect(keyFromHash("#other=1")).toBeNull();
  });
});
