import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dashboardComponent, elements } from "../helpers/dashboardComponent.js";
import { getModelKind } from "@/shared/constants/models.js";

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
const { formatCatalogSourceLabel, formatRelativeAge, loadModelCaps, resetModelCapsCache } = await import("../../src/shared/hooks/useModelCaps.js");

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

  it.each([
    ["claude", "cc", { type: "model" }],
    ["vercel-token-pass", "vtp", { type: "language" }],
  ])("lists %s's discovered chat models on its provider page whatever the upstream calls their type", async (providerId, alias, upstreamFields) => {
    const conn = { id: `${providerId}-1`, provider: providerId, authType: "oauth", accessToken: "at", isActive: true };
    mockState.connectionById[conn.id] = conn;
    // The cache file as an earlier discovery wrote it: each model keeps the upstream's own fields.
    fs.writeFileSync(path.join(tempDir, "model-discovery-cache.json"), JSON.stringify({ v: 1, entries: {
      [cacheKeyFor(providerId, conn.id)]: {
        provider: providerId, connectionId: conn.id, source: "live", fetchedAt: Date.now(), lastError: null,
        models: [
          { id: "chat-a", name: "Chat A", ...upstreamFields },
          { id: "chat-b", name: "Chat B", ...upstreamFields },
          { id: "picture", name: "Picture", kind: "image" },
        ],
      },
    } }));
    const catalog = await getProviderModels(
      new Request(`http://localhost/api/providers/${conn.id}/models?cached=1`),
      { params: Promise.resolve({ id: conn.id }) },
    );
    expect(catalog.status).toBe(200);
    const catalogBody = await catalog.json();

    vi.stubGlobal("fetch", vi.fn(async (url) => {
      if (url === `/api/providers/${conn.id}/models?cached=1`) return Response.json(catalogBody);
      if (url === "/api/providers") return Response.json({ connections: [conn] });
      if (url === "/api/provider-nodes") return Response.json({ nodes: [] });
      if (String(url).startsWith("/api/proxy-pools")) return Response.json({ proxyPools: [] });
      return Response.json({});
    }));
    const page = dashboardComponent("src/app/(dashboard)/dashboard/providers/[id]/page.js", {
      "@/shared/components": Object.fromEntries(["Card", "Button", "Badge", "Input", "Modal", "CardSkeleton", "OAuthModal", "KiroOAuthWrapper",
        "CursorAuthModal", "IFlowCookieModal", "GitLabAuthModal", "Select", "EditConnectionModal", "NoAuthProxyCard", "ConfirmModal", "Toggle",
        "ModelSelectModal", "CapacityBadges"].map((name) => [name, name])),
      "next/navigation": { useParams: () => ({ id: providerId }), useRouter: () => ({ push: vi.fn() }) },
      "@/shared/constants/providers": {
        OAUTH_PROVIDERS: { [providerId]: { id: providerId, name: providerId, color: "#000000" } },
        APIKEY_PROVIDERS: {}, FREE_PROVIDERS: {}, FREE_TIER_PROVIDERS: {}, WEB_COOKIE_PROVIDERS: {}, AI_PROVIDERS: {},
        getProviderAlias: () => alias, isOpenAICompatibleProvider: () => false, isAnthropicCompatibleProvider: () => false,
      },
      "@/shared/constants/models": { getModelsByProviderId: () => [], getModelKind },
      "@/shared/constants/accountRouting": { providerRoutingOptions: () => [], SOONEST_RESET_HINT: "" },
      "@/shared/utils/providerIcon": { getProviderIconSrc: () => null, markProviderIconMissing: () => {} },
      "@/shared/utils/providerModelsFetcher": { fetchSuggestedModels: async () => [] },
      "@/shared/utils/providerCustomModels": { getProviderCustomModelRows: () => [] },
      "@/shared/hooks/useCopyToClipboard": { useCopyToClipboard: () => ({ copied: null, copy: () => {} }) },
      "@/shared/hooks/useModelCaps": { useModelCaps: () => ({ getCaps: () => ({}) }) },
      "@/i18n/runtime": { translate: (text) => text },
      "open-sse/providers/thinkingLevels.js": { getThinkingLevels: () => null },
      "../utils": { fetchKeyLifespans: async () => ({}), withLifespans: (list) => list, withToggledActive: (c) => c },
    });
    const modelRows = () => elements(page.render({}), (el) => el.type === "ModelRow").map((el) => el.props.model.id);
    await vi.waitFor(() => expect(modelRows()).toEqual(["chat-a", "chat-b"]));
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

  it("preserves custom capability overrides when discovery finds the same model", async () => {
    writeDiscoveryCache(cacheKeyFor("openai", "oa-custom-caps"), {
      provider: "openai",
      connectionId: "oa-custom-caps",
      models: [{ id: "gpt-6.5-custom", name: "GPT-6.5 Custom", contextLength: 262144, maxOutputTokens: 32768 }],
      source: "live",
      fetchedAt: Date.now() - 5_000,
      lastError: null,
    });
    mockState.customModels = [
      { providerAlias: "openai", id: "gpt-6.5-custom", name: "Custom Override", caps: { contextWindow: 8192 } },
    ];

    const res = await getApiModels();
    const { models } = await res.json();
    const matches = models.filter((m) => m.fullModel === "openai/gpt-6.5-custom");
    expect(matches).toHaveLength(1);
    expect(matches[0].discovered).toBe(true);
    expect(matches[0].caps.contextWindow).toBe(8192);
    expect(matches[0].caps.maxOutput).toBe(32768);
  });

  it("computes multi-connection cache staleness across all contributing entries", async () => {
    const now = Date.now();
    const expiredAt = now - 60 * 60_000;
    const freshAt = now - 10_000;

    writeDiscoveryCache(cacheKeyFor("openai", "oa-expired"), {
      provider: "openai",
      connectionId: "oa-expired",
      models: [{ id: "gpt-only-expired", name: "Expired Only" }],
      source: "live",
      fetchedAt: expiredAt,
      lastError: null,
    });
    writeDiscoveryCache(cacheKeyFor("openai", "oa-fresh"), {
      provider: "openai",
      connectionId: "oa-fresh",
      models: [{ id: "gpt-only-fresh", name: "Fresh Only" }],
      source: "live",
      fetchedAt: freshAt,
      lastError: null,
    });

    const mixedRes = await (await getApiModels()).json();
    expect(mixedRes.catalogMeta.openai.stale).toBe(true);
    expect(mixedRes.catalogMeta.openai.source).toBe("cache");
    expect(mixedRes.catalogMeta.openai.fetchedAt).toBe(expiredAt);
    expect(mixedRes.models.find((m) => m.model === "gpt-only-expired").fetchedAt).toBe(expiredAt);
    expect(mixedRes.models.find((m) => m.model === "gpt-only-fresh").fetchedAt).toBe(freshAt);

    // Two fresh catalogs stay fresh.
    fs.rmSync(path.join(tempDir, "model-discovery-cache.json"), { force: true });
    resetModelDiscoveryState();
    writeDiscoveryCache(cacheKeyFor("openai", "oa-f1"), {
      provider: "openai",
      connectionId: "oa-f1",
      models: [{ id: "gpt-f1", name: "F1" }],
      source: "live",
      fetchedAt: freshAt - 5_000,
      lastError: null,
    });
    writeDiscoveryCache(cacheKeyFor("openai", "oa-f2"), {
      provider: "openai",
      connectionId: "oa-f2",
      models: [{ id: "gpt-f2", name: "F2" }],
      source: "live",
      fetchedAt: freshAt,
      lastError: null,
    });
    const freshRes = await (await getApiModels()).json();
    expect(freshRes.catalogMeta.openai.stale).toBe(false);
    expect(freshRes.catalogMeta.openai.source).toBe("live");
  });

  it("drops stale in-flight /api/models responses when invalidated mid-flight", async () => {
    resetModelCapsCache();
    let resolveFirst;
    let markFirstStarted;
    const firstStarted = new Promise((r) => { markFirstStarted = r; });

    const fetchMock = vi.fn()
      .mockImplementationOnce(() => {
        markFirstStarted();
        return new Promise((r) => { resolveFirst = r; });
      })
      .mockResolvedValueOnce(jsonResponse({
        models: [{ provider: "openai", providerId: "openai", model: "gpt-fresh", name: "Fresh", fullModel: "openai/gpt-fresh", routedModel: "openai/gpt-fresh", discovered: true, source: "live", caps: { contextWindow: 128000 } }],
        catalogMeta: { openai: { source: "live", fetchedAt: Date.now() } },
      }));
    vi.stubGlobal("fetch", fetchMock);

    const p1 = loadModelCaps();
    await firstStarted;

    // Invalidation fires while p1 is still pending.
    resetModelCapsCache();
    const p2 = loadModelCaps();

    // Now finish p1 with stale data; neither p1 nor cache may retain stale data.
    resolveFirst(jsonResponse({
      models: [{ provider: "openai", providerId: "openai", model: "gpt-stale", name: "Stale", fullModel: "openai/gpt-stale", routedModel: "openai/gpt-stale", discovered: true, source: "cache", caps: { contextWindow: 64000 } }],
      catalogMeta: { openai: { source: "cache", fetchedAt: Date.now() - 999_999 } },
    }));

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(r2.discoveredByProvider.openai.map((m) => m.id)).toEqual(["gpt-fresh"]);
    expect(r1.discoveredByProvider.openai.map((m) => m.id)).toEqual(["gpt-fresh"]);
    const cachedAfter = await loadModelCaps();
    expect(cachedAfter.discoveredByProvider.openai.map((m) => m.id)).toEqual(["gpt-fresh"]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
