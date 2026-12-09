import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from "vitest";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "model-discovery-"));
const originalDataDir = process.env.DATA_DIR;
process.env.DATA_DIR = tempDir;

const {
  parseOpenAIStyleModels,
  parseOllamaModels,
  parseGeminiModels,
  parseAntigravityModels,
  parseCodexModels,
  applyModelFilter,
} = await import("@/lib/modelDiscovery/parsers.js");
const { getDiscoveryCacheFile } = await import("@/lib/modelDiscovery/cache.js");
const {
  CODEX_CLIENT_VERSION,
  discoverProviderModels,
  getDiscoveryStatus,
  resetModelDiscoveryState,
} = await import("@/lib/modelDiscovery/service.js");

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function clearTempDir() {
  for (const name of fs.readdirSync(tempDir)) {
    fs.rmSync(path.join(tempDir, name), { recursive: true, force: true });
  }
}

beforeEach(() => {
  clearTempDir();
  resetModelDiscoveryState();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

afterAll(() => {
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("model discovery parsers and filters", () => {
  it("filters non-chat OpenAI models out of live /models payloads", () => {
    const raw = {
      data: [
        { id: "gpt-6.5-sol" },
        { id: "gpt-5.5" },
        { id: "o4-mini" },
        { id: "text-embedding-3-large" },
        { id: "whisper-1" },
        { id: "tts-1-hd" },
        { id: "dall-e-3" },
        { id: "gpt-image-1" },
        { id: "gpt-4o-realtime-preview" },
        { id: "omni-moderation-latest" },
        { id: "babbage-002" },
        { id: "sora-2" },
      ],
    };
    const filtered = applyModelFilter(parseOpenAIStyleModels(raw), "openai-chat");
    expect(filtered.map((m) => m.id)).toEqual(["gpt-6.5-sol", "gpt-5.5", "o4-mini"]);
  });

  it("drops upstream type labels that aren't model kinds, so chat models aren't hidden as non-LLM", () => {
    const parsed = parseOpenAIStyleModels({
      data: [
        { id: "claude-opus-5-5", type: "model", display_name: "Claude Opus 5.5" },
        { id: "gpt-6", type: "language" },
        { id: "flux-2", type: "image" },
      ],
    });
    expect(parsed.map((m) => [m.id, m.type])).toEqual([
      ["claude-opus-5-5", undefined],
      ["gpt-6", undefined],
      ["flux-2", "image"],
    ]);
  });

  it("drops a foreign type label from a discovery cache written before the parser did", async () => {
    fs.writeFileSync(getDiscoveryCacheFile(), JSON.stringify({
      v: 1,
      entries: {
        "claude:conn-1": {
          provider: "claude",
          connectionId: "conn-1",
          source: "live",
          fetchedAt: Date.now(),
          models: [{ id: "claude-opus-5-5", name: "Claude Opus 5.5", type: "model" }],
        },
      },
    }));
    resetModelDiscoveryState();
    const { readDiscoveryCache } = await import("@/lib/modelDiscovery/cache.js");
    expect(readDiscoveryCache("claude:conn-1").models[0].type).toBeUndefined();
  });

  it("parses Gemini /v1beta/models, strips models/ prefix, and filters non-chat entries", () => {
    const raw = {
      models: [
        { name: "models/gemini-3.9-pro", displayName: "Gemini 3.9 Pro", supportedGenerationMethods: ["generateContent"], inputTokenLimit: 1048576, outputTokenLimit: 65536 },
        { name: "models/gemini-embedding-001", supportedGenerationMethods: ["embedContent"] },
        { name: "models/imagen-4", supportedGenerationMethods: ["generateContent"] },
        { name: "models/gemini-3.1-flash-tts-preview", supportedGenerationMethods: ["generateContent"] },
      ],
    };
    const filtered = applyModelFilter(parseGeminiModels(raw), "gemini-chat");
    expect(filtered).toEqual([
      { id: "gemini-3.9-pro", name: "Gemini 3.9 Pro", contextLength: 1048576, maxOutputTokens: 65536 },
    ]);
  });

  it("parses Ollama /api/tags payloads", () => {
    const raw = {
      models: [
        { name: "qwen3:32b", model: "qwen3:32b" },
        { name: "deepseek-r1:70b", model: "deepseek-r1:70b" },
      ],
    };
    expect(parseOllamaModels(raw).map((m) => m.id)).toEqual(["qwen3:32b", "deepseek-r1:70b"]);
  });

  it("filters internal/disabled/tab_* entries and prefers canonical Antigravity ids", () => {
    const raw = {
      models: {
        "tab_autocomplete": { displayName: "Tab" },
        "internal-1": { displayName: "Internal", isInternal: true },
        "disabled-1": { displayName: "Disabled", disabled: true },
        "gemini-2.5-flash": { displayName: "Gemini Flash" },
        "gemini-3.5-flash-lite": { displayName: "Gemini Flash" },
        "gemini-4-hydrogen-tiered-high": { displayName: "Gemini 4 Hydrogen (High)" },
        "gemini-4-hydrogen-high": { displayName: "Gemini 4 Hydrogen (High)" },
        "claude-opus-6-high": { displayName: "Claude Opus 6 (High)" },
      },
    };
    expect(parseAntigravityModels(raw).map((m) => m.id)).toEqual([
      "gemini-3.5-flash-lite",
      "gemini-4-hydrogen-high",
      "claude-opus-6-high",
    ]);
  });

  it("appends -review variants when parsing Codex live models", () => {
    const raw = { models: [{ slug: "gpt-5.7", display_name: "GPT-5.7" }] };
    expect(parseCodexModels(raw).map((m) => ({ id: m.id, quotaFamily: m.quotaFamily, upstreamModelId: m.upstreamModelId }))).toEqual([
      { id: "gpt-5.7", quotaFamily: undefined, upstreamModelId: undefined },
      { id: "gpt-5.7-review", quotaFamily: "review", upstreamModelId: "gpt-5.7" },
    ]);
  });
});

describe("unified discovery service caching, fallbacks, and auth", () => {
  it("fetches live OpenAI models, writes disk cache, and serves fresh cache without network", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({
      data: [{ id: "gpt-6.5-sol" }, { id: "text-embedding-3-large" }],
    }));
    vi.stubGlobal("fetch", fetchMock);

    const conn = { id: "oa-1", provider: "openai", apiKey: "sk-live" };
    const first = await discoverProviderModels("openai", conn);
    expect(first.source).toBe("live");
    expect(first.models.map((m) => m.id)).toEqual(["gpt-6.5-sol"]);
    expect(first.fetchedAt).toBeTypeOf("number");
    expect(fs.existsSync(getDiscoveryCacheFile())).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Clear in-memory mirror to prove persistence across restarts.
    resetModelDiscoveryState();
    const second = await discoverProviderModels("openai", conn);
    expect(second.source).toBe("cache");
    expect(second.models.map((m) => m.id)).toEqual(["gpt-6.5-sol"]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("deduplicates concurrent cold-cache fetches for the same connection", async () => {
    let resolveFetch;
    let markStarted;
    const started = new Promise((r) => { markStarted = r; });
    const fetchMock = vi.fn(() => {
      markStarted();
      return new Promise((r) => { resolveFetch = r; });
    });
    vi.stubGlobal("fetch", fetchMock);

    const conn = { id: "oa-dedupe", provider: "openai", apiKey: "sk-live" };
    const p1 = discoverProviderModels("openai", conn);
    const p2 = discoverProviderModels("openai", conn);
    const p3 = discoverProviderModels("openai", conn);

    await started;
    resolveFetch(jsonResponse({ data: [{ id: "gpt-6.5-sol" }] }));
    const results = await Promise.all([p1, p2, p3]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    for (const r of results) {
      expect(r.models.map((m) => m.id)).toEqual(["gpt-6.5-sol"]);
    }
  });

  it("serves stale cache immediately while refreshing in background, and never blanks on error", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ data: [{ id: "gpt-6.5-sol" }] }))
      .mockResolvedValueOnce(jsonResponse({ error: "upstream 503" }, 503))
      .mockResolvedValueOnce(jsonResponse({ data: [{ id: "gpt-6.6-sol" }] }));
    vi.stubGlobal("fetch", fetchMock);

    const conn = { id: "oa-swr", provider: "openai", apiKey: "sk-live" };
    const initial = await discoverProviderModels("openai", conn);
    expect(initial.models.map((m) => m.id)).toEqual(["gpt-6.5-sol"]);

    // Force stale check via ttlMs: 0 — upstream returns 503, cache must keep last good list + record lastError.
    const staleWhileError = await discoverProviderModels("openai", conn, { ttlMs: 0 });
    expect(staleWhileError.source).toBe("cache");
    expect(staleWhileError.stale).toBe(true);
    expect(staleWhileError.models.map((m) => m.id)).toEqual(["gpt-6.5-sol"]);
    await new Promise((r) => setTimeout(r, 20));

    const status = getDiscoveryStatus();
    expect(status.cache["openai:oa-swr"].models.map((m) => m.id)).toEqual(["gpt-6.5-sol"]);
    expect(status.cache["openai:oa-swr"].lastError).toContain("503");

    // Next stale check succeeds and updates the cache.
    await discoverProviderModels("openai", conn, { ttlMs: 0 });
    await new Promise((r) => setTimeout(r, 20));
    const refreshed = await discoverProviderModels("openai", conn);
    expect(refreshed.models.map((m) => m.id)).toEqual(["gpt-6.6-sol"]);
  });

  it("uses OAuth Bearer + anthropic-beta for claude OAuth and x-api-key for anthropic API key", async () => {
    const seen = [];
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
      seen.push(init.headers);
      return jsonResponse({ data: [{ id: "claude-opus-6-0" }] });
    }));

    const oauthRes = await discoverProviderModels("claude", {
      id: "cc-1",
      provider: "claude",
      authType: "oauth",
      accessToken: "sk-ant-oat01-token",
    });
    expect(oauthRes.source).toBe("live");
    expect(oauthRes.models.map((m) => m.id)).toEqual(["claude-opus-6-0"]);
    expect(seen[0].Authorization).toBe("Bearer sk-ant-oat01-token");
    expect(seen[0]["anthropic-beta"]).toBe("oauth-2025-04-20");
    expect(seen[0]["x-api-key"]).toBeUndefined();

    const apiKeyRes = await discoverProviderModels("anthropic", {
      id: "ant-1",
      provider: "anthropic",
      authType: "apikey",
      apiKey: "sk-ant-api03-key",
    });
    expect(apiKeyRes.source).toBe("live");
    expect(seen[1]["x-api-key"]).toBe("sk-ant-api03-key");
    expect(seen[1].Authorization).toBeUndefined();
  });

  it("discovers new models from synced models.dev catalog for models-dev providers and cold-cache fallbacks", async () => {
    fs.writeFileSync(
      path.join(tempDir, "model-catalog-raw.json"),
      JSON.stringify({
        zai: {
          "glm-5.3-flash": { c: 128000, o: 16384 },
          "glm-6.0": { c: 256000, o: 32768 },
          "glm-embedding-1": { c: 8192 },
        },
        openai: {
          "gpt-6.9-sol": { c: 400000, o: 128000 },
        },
      }),
    );

    const glm = await discoverProviderModels("glm", { id: "glm-1", provider: "glm", apiKey: "k" });
    expect(glm.source).toBe("models-dev");
    const glmIds = glm.models.map((m) => m.id);
    expect(glmIds).toContain("glm-6.0");
    expect(glmIds).not.toContain("glm-embedding-1");

    // Cold-cache live failure on OpenAI falls back to models.dev before static.
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ error: "down" }, 503)));
    const oaFallback = await discoverProviderModels("openai", { id: "oa-down", provider: "openai", apiKey: "k" });
    expect(oaFallback.source).toBe("models-dev");
    expect(oaFallback.models.map((m) => m.id)).toContain("gpt-6.9-sol");
  });

  it("returns static models for explicitly static providers without touching the network", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const res = await discoverProviderModels("opencode-go", { id: "ocg-1", provider: "opencode-go", apiKey: "k" });
    expect(res.source).toBe("static");
    expect(res.models.length).toBeGreaterThan(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("surfaces live OpenAI LLM models in /v1/models while keeping static media models intact", async () => {
    const { createProviderConnection, deleteProviderConnection } = await import("../../src/lib/db/index.js");
    const { buildModelsList } = await import("../../src/app/api/v1/models/route.js");

    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({
      data: [{ id: "gpt-6.5-sol" }, { id: "dall-e-3" }],
    })));

    const created = await createProviderConnection({
      provider: "openai",
      authType: "apikey",
      apiKey: "sk-live-v1-test",
      name: "Live OpenAI",
      isActive: true,
    });

    try {
      const llmModels = await buildModelsList(["llm"]);
      const llmIds = llmModels.map((m) => m.id);
      expect(llmIds).toContain("openai/gpt-6.5-sol");
      expect(llmIds).not.toContain("openai/dall-e-3");

      const imageModels = await buildModelsList(["image"]);
      const imageIds = imageModels.map((m) => m.id);
      expect(imageIds.some((id) => id.startsWith("openai/"))).toBe(true);
    } finally {
      await deleteProviderConnection(created.id);
    }
  });

  it("filters disabled/internal entries in Antigravity array responses and retains configured tier aliases", async () => {
    expect(
      parseAntigravityModels({
        models: [
          { id: "disabled-1", disabled: true },
          { id: "internal-1", isInternal: true },
          { id: "tab_hidden" },
          { id: "gemini-4.5-pro", displayName: "Gemini 4.5 Pro" },
        ],
      }).map((m) => m.id),
    ).toEqual(["gemini-4.5-pro"]);

    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({
      models: {
        "gemini-3.8-flash-tiered": { displayName: "Gemini 3.8 Flash" },
        "gemini-3.8-flash-tiered(high)": { displayName: "Gemini 3.8 Flash" },
        "gemini-4.5-pro": { displayName: "Gemini 4.5 Pro" },
      },
    })));

    const res = await discoverProviderModels("antigravity", {
      id: "ag-1",
      provider: "antigravity",
      authType: "oauth",
      accessToken: "ag-token",
    });
    const ids = res.models.map((m) => m.id);
    expect(res.source).toBe("live");
    expect(ids).toContain("gemini-3.8-flash-high");
    expect(ids).toContain("gemini-3.8-flash-medium");
    expect(ids).toContain("gemini-3.8-flash-low");
    expect(ids).toContain("gemini-3.8-flash");
    expect(ids).toContain("gemini-4.5-pro");
    expect(ids).not.toContain("gemini-3.8-flash-tiered");
    expect(ids).not.toContain("gemini-3.8-flash-tiered(high)");
  });

  it("keeps full Kilo Code catalog (paid + small-context free) instead of openrouter-free subset", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({
      data: [
        { id: "anthropic/claude-opus-4", pricing: { prompt: "0.000015" }, context_length: 200000 },
        { id: "small/free-model:free", pricing: { prompt: "0" }, context_length: 32000 },
      ],
    })));

    const res = await discoverProviderModels("kilocode", { id: "kc-1", provider: "kilocode", accessToken: "t" });
    expect(res.source).toBe("live");
    expect(res.models.map((m) => m.id)).toEqual(["anthropic/claude-opus-4", "small/free-model:free"]);
  });

  it("lists only the models a Vercel Token Pass covers, read with the account's team", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({
      data: [
        { id: "zai/glm-5.3", name: "GLM 5.3", type: "language", token_pass: true },
        { id: "zai/glm-5.3-flashx", name: "GLM 5.3 FlashX", type: "language" },
        { id: "openai/gpt-6", name: "GPT-6", type: "language" },
        { id: "some/embedding", type: "embedding", token_pass: true },
      ],
    }));
    vi.stubGlobal("fetch", fetchMock);

    const res = await discoverProviderModels("vercel-token-pass", {
      id: "vtp-1",
      provider: "vercel-token-pass",
      authType: "oauth",
      accessToken: "at",
      providerSpecificData: { teamId: "team_1" },
    });
    expect(res.source).toBe("live");
    expect(res.models.map((m) => m.id)).toEqual(["zai/glm-5.3"]);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe("https://ai-gateway.vercel.sh/coding-agent/v1/models?teamId=team_1");
    expect(init.headers.Authorization).toBe("Bearer at");
    expect(init.headers["x-vercel-ai-gateway-team"]).toBe("team_1");
  });

  it("preserves HTTP error status for Codex cold-cache 403 while serving cache with warning when warm", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ error: "forbidden" }, 403)));
    const cold = await discoverProviderModels("codex", {
      id: "cx-cold",
      provider: "codex",
      authType: "oauth",
      accessToken: "expired",
    });
    expect(cold.source).toBe("static");
    expect(cold.status).toBe(403);
    expect(cold.error).toContain("403");

    // Warm cache first, then fail with 403 -> must preserve cached models + warning.
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(jsonResponse({ models: [{ slug: "gpt-6-codex" }] }))
      .mockResolvedValueOnce(jsonResponse({ error: "forbidden" }, 403)));
    const warmConn = { id: "cx-warm", provider: "codex", authType: "oauth", accessToken: "ok" };
    const first = await discoverProviderModels("codex", warmConn);
    expect(first.source).toBe("live");
    const second = await discoverProviderModels("codex", warmConn, { forceRefresh: true });
    expect(second.source).toBe("cache");
    expect(second.stale).toBe(true);
    expect(second.warning).toContain("403");
    expect(second.models.map((m) => m.id)).toContain("gpt-6-codex");
  });

  it("paginates Gemini /v1beta/models via nextPageToken and refuses partial catalogs on later-page errors", async () => {
    const urls = [];
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      urls.push(String(url));
      if (!String(url).includes("pageToken=")) {
        return jsonResponse({
          models: [{ name: "models/gemini-3-flash", supportedGenerationMethods: ["generateContent"] }],
          nextPageToken: "page-2",
        });
      }
      return jsonResponse({
        models: [{ name: "models/gemini-4-pro", supportedGenerationMethods: ["generateContent"] }],
      });
    }));

    const conn = { id: "gem-page", provider: "gemini", apiKey: "gk" };
    const res = await discoverProviderModels("gemini", conn);
    expect(res.source).toBe("live");
    expect(res.models.map((m) => m.id)).toEqual(["gemini-3-flash", "gemini-4-pro"]);
    expect(urls.some((u) => u.includes("pageToken=page-2"))).toBe(true);

    // If page 2 fails on a refresh, keep the last good 2-page catalog rather than publishing page 1 alone.
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      if (!String(url).includes("pageToken=")) {
        return jsonResponse({
          models: [{ name: "models/gemini-only-page-1", supportedGenerationMethods: ["generateContent"] }],
          nextPageToken: "page-2",
        });
      }
      return jsonResponse({ error: "boom" }, 503);
    }));
    const failedRefresh = await discoverProviderModels("gemini", conn, { forceRefresh: true });
    expect(failedRefresh.source).toBe("cache");
    expect(failedRefresh.models.map((m) => m.id)).toEqual(["gemini-3-flash", "gemini-4-pro"]);
  });

  it("prevents an older background refresh from overwriting a newer forced refresh", async () => {
    let resolveBg;
    let markBgStarted;
    const bgStarted = new Promise((r) => { markBgStarted = r; });

    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ data: [{ id: "gpt-initial" }] }))
      .mockImplementationOnce(() => {
        markBgStarted();
        return new Promise((r) => { resolveBg = r; });
      })
      .mockResolvedValueOnce(jsonResponse({ data: [{ id: "gpt-newer-forced" }] }));
    vi.stubGlobal("fetch", fetchMock);

    const conn = { id: "oa-race", provider: "openai", apiKey: "sk-race" };
    await discoverProviderModels("openai", conn);

    // Trigger stale-while-revalidate background refresh (generation 2).
    const stale = await discoverProviderModels("openai", conn, { ttlMs: 0 });
    expect(stale.stale).toBe(true);
    await bgStarted;

    // Start and complete a forced refresh (generation 3) while bg (generation 2) is still in flight.
    const forced = await discoverProviderModels("openai", conn, { forceRefresh: true });
    expect(forced.models.map((m) => m.id)).toEqual(["gpt-newer-forced"]);

    // Now finish the older background refresh — cache must keep gpt-newer-forced.
    resolveBg(jsonResponse({ data: [{ id: "gpt-older-bg" }] }));
    await new Promise((r) => setTimeout(r, 20));

    const after = await discoverProviderModels("openai", conn);
    expect(after.models.map((m) => m.id)).toEqual(["gpt-newer-forced"]);
  });

  it("skips malformed disk cache entries while keeping valid siblings intact", async () => {
    fs.writeFileSync(
      getDiscoveryCacheFile(),
      JSON.stringify({
        v: 1,
        entries: {
          "openai:bad-null": {
            provider: "openai",
            connectionId: "bad-null",
            models: [null],
            source: "live",
            fetchedAt: Date.now(),
          },
          "openai:bad-empty": {
            provider: "openai",
            connectionId: "bad-empty",
            source: "live",
            fetchedAt: Date.now(),
          },
          "openai:good": {
            provider: "openai",
            connectionId: "good",
            models: [{ id: "gpt-6-good", name: "GPT-6 Good" }],
            source: "live",
            fetchedAt: Date.now(),
          },
        },
      }),
    );

    const status = getDiscoveryStatus();
    expect(Object.keys(status.cache)).toEqual(["openai:good"]);
    expect(status.cache["openai:good"].models[0].id).toBe("gpt-6-good");
  });

  it("propagates discovered token limits into /v1/models and reports models.dev freshness in /api/models/discovery", async () => {
    const { createProviderConnection, deleteProviderConnection } = await import("../../src/lib/db/index.js");
    const { buildModelsList } = await import("../../src/app/api/v1/models/route.js");
    const { GET: getDiscoveryRoute } = await import("../../src/app/api/models/discovery/route.ts");

    const beforeRes = await (await getDiscoveryRoute()).json();
    expect(beforeRes.modelsDev).toEqual({ available: false, fetchedAt: null });

    fs.writeFileSync(
      path.join(tempDir, "model-catalog-raw.json"),
      JSON.stringify({
        zai: {
          "glm-6.0-compact": { c: 32768, o: 4096 },
        },
      }),
    );

    const afterRes = await (await getDiscoveryRoute()).json();
    expect(afterRes.modelsDev.available).toBe(true);
    expect(afterRes.modelsDev.fetchedAt).toBeTypeOf("number");

    const created = await createProviderConnection({
      provider: "glm",
      authType: "apikey",
      apiKey: "glm-test-key",
      name: "GLM Limits Test",
      isActive: true,
    });
    try {
      const listed = await buildModelsList(["llm"]);
      const entry = listed.find((m) => m.id === "glm/glm-6.0-compact");
      expect(entry).toBeDefined();
      expect(entry.context_length).toBe(32768);
      expect(entry.max_completion_tokens).toBe(4096);
    } finally {
      await deleteProviderConnection(created.id);
    }
  });

  it("treats Gemini pagination loops and page-limit overflows as errors without replacing the cached catalog", async () => {
    const conn = { id: "gem-guard", provider: "gemini", apiKey: "gk" };
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({
      models: [{ name: "models/gemini-good", supportedGenerationMethods: ["generateContent"] }],
    })));
    const initial = await discoverProviderModels("gemini", conn);
    expect(initial.models.map((m) => m.id)).toEqual(["gemini-good"]);

    // Repeated nextPageToken loop must fail instead of caching a partial list.
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({
      models: [{ name: "models/gemini-partial-loop", supportedGenerationMethods: ["generateContent"] }],
      nextPageToken: "stuck-token",
    })));
    const loopRes = await discoverProviderModels("gemini", conn, { forceRefresh: true });
    expect(loopRes.source).toBe("cache");
    expect(loopRes.error).toContain("repeated page token");
    expect(loopRes.models.map((m) => m.id)).toEqual(["gemini-good"]);

    // Exceeding the page limit while nextPageToken still remains must fail too.
    let n = 0;
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({
      models: [{ name: `models/gemini-page-${++n}`, supportedGenerationMethods: ["generateContent"] }],
      nextPageToken: `tok-${n}`,
    })));
    const capRes = await discoverProviderModels("gemini", conn, { forceRefresh: true });
    expect(capRes.source).toBe("cache");
    expect(capRes.error).toContain("exceeded");
    expect(capRes.models.map((m) => m.id)).toEqual(["gemini-good"]);
  });

  it("does not let an older failed or thrown forced refresh clobber a newer successful catalog", async () => {
    const conn = { id: "oa-force-race", provider: "openai", apiKey: "sk-race" };
    let resolveFail;
    let rejectThrow;
    let markFailStarted;
    let markThrowStarted;
    const failStarted = new Promise((r) => { markFailStarted = r; });
    const throwStarted = new Promise((r) => { markThrowStarted = r; });

    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(jsonResponse({ data: [{ id: "gpt-v1" }] }))
      .mockImplementationOnce(() => {
        markFailStarted();
        return new Promise((r) => { resolveFail = r; });
      })
      .mockResolvedValueOnce(jsonResponse({ data: [{ id: "gpt-v2" }] }))
      .mockImplementationOnce(() => {
        markThrowStarted();
        return new Promise((_r, rej) => { rejectThrow = rej; });
      })
      .mockResolvedValueOnce(jsonResponse({ data: [{ id: "gpt-v3" }] })));

    await discoverProviderModels("openai", conn);

    // Older forced refresh returns HTTP 503 after newer forced refresh succeeds with gpt-v2.
    const olderFailPromise = discoverProviderModels("openai", conn, { forceRefresh: true });
    await failStarted;
    const newerV2 = await discoverProviderModels("openai", conn, { forceRefresh: true });
    expect(newerV2.models.map((m) => m.id)).toEqual(["gpt-v2"]);
    resolveFail(jsonResponse({ error: "stale 503" }, 503));
    const olderFailResult = await olderFailPromise;
    expect(olderFailResult.models.map((m) => m.id)).toEqual(["gpt-v2"]);
    expect(getDiscoveryStatus().cache["openai:oa-force-race"].lastError).toBeNull();

    // Older forced refresh throws after newer forced refresh succeeds with gpt-v3.
    const olderThrowPromise = discoverProviderModels("openai", conn, { forceRefresh: true });
    await throwStarted;
    const newerV3 = await discoverProviderModels("openai", conn, { forceRefresh: true });
    expect(newerV3.models.map((m) => m.id)).toEqual(["gpt-v3"]);
    rejectThrow(new Error("stale network boom"));
    const olderThrowResult = await olderThrowPromise;
    expect(olderThrowResult.models.map((m) => m.id)).toEqual(["gpt-v3"]);
    expect(getDiscoveryStatus().cache["openai:oa-force-race"].lastError).toBeNull();
  });

  it("keeps CODEX_CLIENT_VERSION at or above every minimal_client_version in codex/models.json", () => {
    const modelsJsonPath = path.resolve(process.cwd(), "../open-sse/config/codex/models.json");
    const altPath = path.resolve(process.cwd(), "open-sse/config/codex/models.json");
    const catalog = JSON.parse(fs.readFileSync(fs.existsSync(modelsJsonPath) ? modelsJsonPath : altPath, "utf8"));
    const parseSemver = (v) => String(v).split(".").map((n) => Number.parseInt(n, 10) || 0);
    const compareSemver = (a, b) => {
      const pa = parseSemver(a);
      const pb = parseSemver(b);
      for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const diff = (pa[i] || 0) - (pb[i] || 0);
        if (diff !== 0) return diff;
      }
      return 0;
    };
    const mins = (catalog.models || [])
      .map((m) => m?.minimal_client_version)
      .filter((v) => typeof v === "string" && v.trim());
    expect(mins.length).toBeGreaterThan(0);
    for (const minVer of mins) {
      expect(compareSemver(CODEX_CLIENT_VERSION, minVer)).toBeGreaterThanOrEqual(0);
    }
  });

  it("sends ChatGPT-Account-Id on Codex model discovery when present on the connection", async () => {
    const seenHeaders = [];
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
      seenHeaders.push(init?.headers || {});
      return jsonResponse({ models: [{ slug: "gpt-6-luna" }] });
    }));

    await discoverProviderModels("codex", {
      id: "cx-acct-id",
      provider: "codex",
      authType: "oauth",
      accessToken: "tok-1",
      providerSpecificData: { chatgptAccountId: "acct-123" },
    });
    await discoverProviderModels("codex", {
      id: "cx-no-acct-id",
      provider: "codex",
      authType: "oauth",
      accessToken: "tok-2",
    });

    expect(seenHeaders[0]["ChatGPT-Account-Id"]).toBe("acct-123");
    expect(seenHeaders[1]["ChatGPT-Account-Id"]).toBeUndefined();
  });
});
