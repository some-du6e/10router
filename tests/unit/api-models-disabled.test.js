import { describe, it, expect, vi, beforeEach } from "vitest";

const state = vi.hoisted(() => ({
  aliases: {},
  customModels: [],
  disabled: {},
}));

vi.mock("next/server", () => ({
  NextResponse: {
    json: (body, init = {}) => ({
      status: init.status ?? 200,
      json: async () => body,
    }),
  },
}));

vi.mock("@/models", () => ({
  getModelAliases: vi.fn(async () => state.aliases),
  setModelAlias: vi.fn(async () => {}),
  getCustomModels: vi.fn(async () => state.customModels),
}));

vi.mock("@/lib/disabledModelsDb", () => ({
  getDisabledModels: vi.fn(async () => state.disabled),
}));

import { GET } from "../../src/app/api/models/route.js";

describe("GET /api/models disabled model filtering", () => {
  beforeEach(() => {
    state.aliases = {};
    state.customModels = [];
    state.disabled = {};
  });

  it("excludes custom models matching a disabled static model across version separators", async () => {
    state.disabled = { cx: ["gpt-5-5"] };
    state.customModels = [
      { providerAlias: "codex", id: "gpt-5.5", name: "GPT 5.5 custom" },
      { providerAlias: "cx", id: "gpt-5.5", name: "GPT 5.5 alias custom" },
      { providerAlias: "codex", id: "gpt-5-5", name: "GPT 5-5 dashed custom" },
      { providerAlias: "codex", id: "gpt-custom-1", name: "Kept custom" },
    ];

    const res = await GET();
    expect(res.status).toBe(200);
    const { models } = await res.json();

    const codexIds = models
      .filter((m) => m.provider === "codex" || m.provider === "cx")
      .map((m) => m.model);

    expect(codexIds).not.toContain("gpt-5.5");
    expect(codexIds).not.toContain("gpt-5-5");
    expect(codexIds).toContain("gpt-custom-1");
  });
});
