import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "api-models-discovery-"));
const originalDataDir = process.env.DATA_DIR;
process.env.DATA_DIR = tempDir;

const mockState = vi.hoisted(() => ({
  aliases: {},
  customModels: [],
  disabled: {},
  connectionById: {},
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
  getModelAliases: vi.fn(async () => mockState.aliases),
  setModelAlias: vi.fn(async () => {}),
  getCustomModels: vi.fn(async () => mockState.customModels),
  getProviderConnectionById: vi.fn(async (id) => mockState.connectionById[id] || null),
  getProviderNodeById: vi.fn(async () => null),
}));

vi.mock("@/lib/disabledModelsDb", () => ({
  getDisabledModels: vi.fn(async () => mockState.disabled),
}));

const { GET: getApiModels } = await import("../../src/app/api/models/route.js");
const { GET: getProviderModels } = await import("../../src/app/api/providers/[id]/models/route.js");
const { writeDiscoveryCache, cacheKeyFor } = await import("../../src/lib/modelDiscovery/cache.js");
const { resetModelDiscoveryState } = await import("../../src/lib/modelDiscovery/service.js");
const { formatCatalogSourceLabel, formatRelativeAge } = await import("../../src/shared/hooks/useModelCaps.js");

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("dashboard discovered catalog integration", () => {
  beforeEach(() => {
    mockState.aliases = {};
    mockState.customModels = [];
    mockState.disabled = {};
    mockState.connectionById = {};
    resetModelDiscoveryState();
    for (const file of ["model-discovery-cache.json", "model-catalog-raw.json", "model-catalog-endpoints.json"]) {
      fs.rmSync(path.join(tempDir, file), { force: true });
    }
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  afterAll(() => {
    if (originalDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = originalDataDir;
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("merges cached live models and models.dev catalogs into GET /api/models with token limits and catalogMeta", async () => {
    const now = Date.now();
    writeDiscoveryCache(cacheKeyFor("openai", "oa-1"), {
      provider: "openai",
      connectionId: "oa-1",
      models: [
        { id: "gpt-6.5-sol", name: "GPT-6.5 Sol", contextLength: 262144, maxOutputTokens: 32768 },
        { id: "gpt-5.5-disabled", name: "GPT-5.5 Disabled" },
      ],
      source: "live",
      fetchedAt: now - 30_000,
      lastError: null,
    });

    fs.writeFileSync(
      path.join(tempDir, "model-catalog-raw.json"),
      JSON.stringify({
        zai: {
          "glm-6.2-flash": { c: 65536, o: 8192 },
        },
      }),
    );

    mockState.disabled = { openai: ["gpt-5-5-disabled"] };

    const res = await getApiModels();
    expect(res.status).toBe(200);
    const { models, catalogMeta } = await res.json();

    const liveOpenAi = models.find((m) => m.fullModel === "openai/gpt-6.5-sol");
    expect(liveOpenAi).toBeDefined();
    expect(liveOpenAi.discovered).toBe(true);
    expect(liveOpenAi.source).toBe("live");
    expect(liveOpenAi.caps.contextWindow).toBe(262144);
    expect(liveOpenAi.caps.maxOutput).toBe(32768);

    // Loose separator disabled check applies to discovered models too.
    expect(models.find((m) => m.model === "gpt-5.5-disabled")).toBeUndefined();

    // models.dev provider entry surfaces with discovered limits.
    const glmModel = models.find((m) => m.fullModel === "glm/glm-6.2-flash");
    expect(glmModel).toBeDefined();
    expect(glmModel.discovered).toBe(true);
    expect(glmModel.source).toBe("models-dev");
    expect(glmModel.caps.contextWindow).toBe(65536);
    expect(glmModel.caps.maxOutput).toBe(8192);

    expect(catalogMeta.openai.source).toBe("live");
    expect(catalogMeta.openai.stale).toBe(false);
    expect(catalogMeta.glm.source).toBe("models-dev");
    expect(catalogMeta.glm.fetchedAt).toBeTypeOf("number");
    expect(catalogMeta["opencode-go"].source).toBe("static");
  });

  it("supports ?cached=1 on GET /api/providers/[id]/models while default forces a live refresh", async () => {
    const conn = { id: "oa-route", provider: "openai", authType: "apikey", apiKey: "sk-test" };
    mockState.connectionById["oa-route"] = conn;

    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ data: [{ id: "gpt-6.5-first" }] }))
      .mockResolvedValueOnce(jsonResponse({ data: [{ id: "gpt-6.6-forced" }] }));
    vi.stubGlobal("fetch", fetchMock);

    // First ?cached=1 on cold cache fetches live once and populates cache.
    const coldRes = await getProviderModels(
      new Request("http://localhost/api/providers/oa-route/models?cached=1"),
      { params: Promise.resolve({ id: "oa-route" }) },
    );
    expect(coldRes.status).toBe(200);
    const coldBody = await coldRes.json();
    expect(coldBody.source).toBe("live");
    expect(coldBody.models.map((m) => m.id)).toEqual(["gpt-6.5-first"]);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Second ?cached=1 hits fresh cache with zero network calls.
    const cachedRes = await getProviderModels(
      new Request("http://localhost/api/providers/oa-route/models?cached=1"),
      { params: Promise.resolve({ id: "oa-route" }) },
    );
    expect(cachedRes.status).toBe(200);
    const cachedBody = await cachedRes.json();
    expect(cachedBody.source).toBe("cache");
    expect(cachedBody.models.map((m) => m.id)).toEqual(["gpt-6.5-first"]);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Default (no ?cached=1) forces a live refresh.
    const forcedRes = await getProviderModels(
      new Request("http://localhost/api/providers/oa-route/models"),
      { params: Promise.resolve({ id: "oa-route" }) },
    );
    expect(forcedRes.status).toBe(200);
    const forcedBody = await forcedRes.json();
    expect(forcedBody.source).toBe("live");
    expect(forcedBody.models.map((m) => m.id)).toEqual(["gpt-6.6-forced"]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("formats catalog source labels and relative freshness ages cleanly", () => {
    const now = 1_800_000_000_000;
    expect(formatRelativeAge(now - 20_000, now)).toBe("just now");
    expect(formatRelativeAge(now - 5 * 60_000, now)).toBe("5m ago");
    expect(formatRelativeAge(now - 3 * 3600_000, now)).toBe("3h ago");
    expect(formatRelativeAge(now - 2 * 86400_000, now)).toBe("2d ago");
    expect(formatCatalogSourceLabel({ source: "live", fetchedAt: now - 120_000 }, now)).toBe("Live · 2m ago");
    expect(formatCatalogSourceLabel({ source: "models-dev", fetchedAt: now - 7200_000 }, now)).toBe("models.dev · 2h ago");
    expect(formatCatalogSourceLabel({ source: "static", fetchedAt: null }, now)).toBe("Static");
  });
});
