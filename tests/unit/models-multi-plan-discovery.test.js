// Multi-account providers with distinct plan tiers (e.g. a ChatGPT Free Codex
// account ordered ahead of a Plus account) must union models across plans so
// paid-tier models remain visible in /v1/models and auto-combos.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from "vitest";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "models-multi-plan-"));
const originalDataDir = process.env.DATA_DIR;
process.env.DATA_DIR = tempDir;
delete global._dbAdapter;

const db = await import("@/lib/db/index.js");
const { getAdapter } = await import("@/lib/db/driver.js");
const { resetModelDiscoveryState } = await import("@/lib/modelDiscovery/service.js");
const { writeDiscoveryCache, recordDiscoveryError, cacheKeyFor } = await import("@/lib/modelDiscovery/cache.js");
const { buildModelsList } = await import("@/app/api/v1/models/route.js");

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function clearConnections() {
  const existing = await db.getProviderConnections();
  for (const conn of existing) {
    await db.deleteProviderConnection(conn.id);
  }
}

beforeEach(async () => {
  await getAdapter();
  await clearConnections();
  resetModelDiscoveryState();
  vi.restoreAllMocks();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

afterAll(() => {
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("buildModelsList multi-plan model discovery", () => {
  it("unions discovered Codex models across Free and Plus accounts without querying duplicate plans", async () => {
    await db.createProviderConnection({
      provider: "codex",
      authType: "oauth",
      name: "free-1",
      priority: 1,
      accessToken: "tok-free-1",
      isActive: true,
      providerSpecificData: { chatgptPlanType: "free" },
    });
    await db.createProviderConnection({
      provider: "codex",
      authType: "oauth",
      name: "free-2",
      priority: 2,
      accessToken: "tok-free-2",
      isActive: true,
      providerSpecificData: { chatgptPlanType: "free" },
    });
    await db.createProviderConnection({
      provider: "codex",
      authType: "oauth",
      name: "plus-1",
      priority: 3,
      accessToken: "tok-plus-1",
      isActive: true,
      providerSpecificData: { chatgptPlanType: "plus" },
    });

    const seenTokens = [];
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
      const auth = init?.headers?.Authorization || "";
      seenTokens.push(auth);
      if (auth === "Bearer tok-plus-1") {
        return jsonResponse({ models: [{ slug: "gpt-6-astra" }, { slug: "gpt-6-luna" }, { slug: "gpt-6.1-sol" }] });
      }
      return jsonResponse({ models: [{ slug: "gpt-6-luna" }, { slug: "gpt-5.6-terra" }] });
    }));

    const models = await buildModelsList(["llm"]);
    const ids = models.map((m) => m.id);

    expect(ids).toContain("cx/gpt-6-luna");
    expect(ids).toContain("cx/gpt-5.6-terra");
    expect(ids).toContain("cx/gpt-6-astra");
    expect(ids).toContain("cx/gpt-6.1-sol");
    // Only one free representative + one plus representative queried.
    expect(seenTokens).toHaveLength(2);
    expect(seenTokens).toContain("Bearer tok-free-1");
    expect(seenTokens).toContain("Bearer tok-plus-1");
    expect(seenTokens).not.toContain("Bearer tok-free-2");
  });

  it("falls back to the next account in the same plan bucket when the first account fails discovery", async () => {
    await db.createProviderConnection({
      provider: "codex",
      authType: "oauth",
      name: "plus-dead",
      priority: 1,
      accessToken: "tok-plus-dead",
      isActive: true,
      providerSpecificData: { chatgptPlanType: "plus" },
    });
    await db.createProviderConnection({
      provider: "codex",
      authType: "oauth",
      name: "plus-live",
      priority: 2,
      accessToken: "tok-plus-live",
      isActive: true,
      providerSpecificData: { chatgptPlanType: "plus" },
    });

    const seenTokens = [];
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
      const auth = init?.headers?.Authorization || "";
      seenTokens.push(auth);
      if (auth === "Bearer tok-plus-dead") {
        return jsonResponse({ error: "unauthorized" }, 401);
      }
      return jsonResponse({ models: [{ slug: "gpt-6-live-only" }, { slug: "gpt-6-luna" }] });
    }));

    const models = await buildModelsList(["llm"]);
    const ids = models.map((m) => m.id);

    expect(seenTokens).toEqual(["Bearer tok-plus-dead", "Bearer tok-plus-live"]);
    expect(ids).toContain("cx/gpt-6-live-only");
    expect(ids).toContain("cx/gpt-6-luna");
  });

  it("retains static Codex LLM models when one plan bucket succeeds and another times out", async () => {
    vi.useFakeTimers();
    try {
      await db.createProviderConnection({
        provider: "codex",
        authType: "oauth",
        name: "free-ok",
        priority: 1,
        accessToken: "tok-free-ok",
        isActive: true,
        providerSpecificData: { chatgptPlanType: "free" },
      });
      await db.createProviderConnection({
        provider: "codex",
        authType: "oauth",
        name: "plus-hang",
        priority: 2,
        accessToken: "tok-plus-hang",
        isActive: true,
        providerSpecificData: { chatgptPlanType: "plus" },
      });

      vi.stubGlobal("fetch", vi.fn((_url, init) => {
        if (init?.headers?.Authorization === "Bearer tok-free-ok") {
          return Promise.resolve(jsonResponse({ models: [{ slug: "gpt-6-live-free" }] }));
        }
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        });
      }));

      const timedOut = [];
      const pending = buildModelsList(["llm"], {
        onLiveTimeout: (id, meta) => timedOut.push({ id, ...meta }),
      });
      await vi.advanceTimersByTimeAsync(9000);
      const models = await pending;
      const ids = models.map((m) => m.id);

      expect(timedOut).toEqual([{ id: "codex", alias: "cx" }]);
      expect(ids).toContain("cx/gpt-6-live-free");
      // Static Codex Plus models remain available while the Plus bucket is timed out.
      expect(ids).toContain("cx/gpt-6-astra");
    } finally {
      vi.useRealTimers();
    }
  });
  it("skips an account whose cached list stopped refreshing for one that still answers", async () => {
    const dead = await db.createProviderConnection({
      provider: "claude",
      authType: "oauth",
      name: "lost-access",
      priority: 1,
      accessToken: "tok-dead",
      isActive: true,
    });
    await db.createProviderConnection({
      provider: "claude",
      authType: "oauth",
      name: "live",
      priority: 2,
      accessToken: "tok-live",
      isActive: true,
    });
    const key = cacheKeyFor("claude", dead.id);
    writeDiscoveryCache(key, {
      provider: "claude",
      connectionId: dead.id,
      models: [{ id: "claude-opus-5-5" }],
      source: "live",
      fetchedAt: Date.now() - 24 * 60 * 60 * 1000,
    });
    recordDiscoveryError(key, "Failed to fetch models: 403");

    vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
      if (init?.headers?.Authorization === "Bearer tok-live") {
        return jsonResponse({ data: [{ id: "claude-new-model-9" }, { id: "claude-opus-5-5" }] });
      }
      return jsonResponse({ error: { type: "permission_error" } }, 403);
    }));

    const ids = (await buildModelsList(["llm"])).map((m) => m.id);

    expect(ids).toContain("cc/claude-new-model-9");
    expect(ids).toContain("cc/claude-opus-5-5");
  });
  it("reports a timeout behind a stale list so the catalog is rebuilt soon", async () => {
    vi.useFakeTimers();
    try {
      const dead = await db.createProviderConnection({
        provider: "claude",
        authType: "oauth",
        name: "lost-access",
        priority: 1,
        accessToken: "tok-dead",
        isActive: true,
      });
      await db.createProviderConnection({
        provider: "claude",
        authType: "oauth",
        name: "hangs",
        priority: 2,
        accessToken: "tok-hang",
        isActive: true,
      });
      const key = cacheKeyFor("claude", dead.id);
      writeDiscoveryCache(key, {
        provider: "claude",
        connectionId: dead.id,
        models: [{ id: "claude-stale-only" }],
        source: "live",
        fetchedAt: Date.now() - 24 * 60 * 60 * 1000,
      });
      recordDiscoveryError(key, "Failed to fetch models: 403");

      vi.stubGlobal("fetch", vi.fn((_url, init) => {
        if (init?.headers?.Authorization === "Bearer tok-dead") {
          return Promise.resolve(jsonResponse({ error: { type: "permission_error" } }, 403));
        }
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        });
      }));

      const timedOut = [];
      const pending = buildModelsList(["llm"], {
        onLiveTimeout: (id, meta) => timedOut.push({ id, ...meta }),
      });
      await vi.advanceTimersByTimeAsync(9000);
      const ids = (await pending).map((m) => m.id);

      expect(timedOut).toEqual([{ id: "claude", alias: "cc" }]);
      expect(ids).toContain("cc/claude-stale-only");
    } finally {
      vi.useRealTimers();
    }
  });
});
