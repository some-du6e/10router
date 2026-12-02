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
        "claude-opus-6-high": { displayName: "Claude Opus 6 (High)" },
      },
    };
    expect(parseAntigravityModels(raw).map((m) => m.id)).toEqual([
      "gemini-3.5-flash-lite",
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
});
