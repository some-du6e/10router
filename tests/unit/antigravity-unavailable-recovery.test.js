import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  connections: [],
  updates: [],
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: vi.fn(async ({ provider } = {}) =>
    provider ? state.connections.filter((c) => c.provider === provider) : state.connections,
  ),
  getProviderConnectionById: vi.fn(async (id) => state.connections.find((c) => c.id === id) || null),
  updateProviderConnection: vi.fn(async (id, patch) => {
    state.updates.push({ id, patch });
    const conn = state.connections.find((c) => c.id === id);
    if (conn) Object.assign(conn, patch);
    return conn || null;
  }),
}));

vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: vi.fn(async () => ({})),
}));

vi.mock("@/lib/network/proxyRouting.js", () => ({
  toProxyOptions: vi.fn(() => ({})),
}));

const { GET, POST } = await import("@/app/api/models/availability/route.js");
const { testSingleConnection } = await import("@/app/api/providers/[id]/test/testUtils.js");

describe("stale unavailable connection recovery", () => {
  beforeEach(() => {
    state.connections = [];
    state.updates = [];
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("clears stale unavailable status via clearCooldown on __all when per-model lock has expired", async () => {
    state.connections = [
      {
        id: "ag-stale",
        provider: "antigravity",
        authType: "oauth",
        email: "user@example.com",
        isActive: true,
        testStatus: "unavailable",
        errorCode: 403,
        lastError: "[403]: Verify your account to continue.",
        lastErrorAt: "2026-11-30T23:02:24.841Z",
        "modelLock_gemini-4-neon": "2026-11-30T23:04:24.840Z",
        backoffLevel: 2,
      },
    ];

    const before = await (await GET()).json();
    expect(before.models).toEqual([
      expect.objectContaining({
        provider: "antigravity",
        model: "__all",
        status: "unavailable",
        connectionId: "ag-stale",
      }),
    ]);

    const res = await POST(
      new Request("http://localhost/api/models/availability", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "clearCooldown", provider: "antigravity", model: "__all" }),
      }),
    );
    expect(res.status).toBe(200);
    expect(state.connections[0]).toMatchObject({
      testStatus: "active",
      lastError: null,
      errorCode: null,
      lastErrorAt: null,
      backoffLevel: 0,
    });

    const after = await (await GET()).json();
    expect(after.models).toEqual([]);
  });

  it("clears errorCode and backoffLevel when a passing Antigravity connection test recovers an unavailable row", async () => {
    state.connections = [
      {
        id: "ag-test-recover",
        provider: "antigravity",
        authType: "oauth",
        accessToken: "valid-token",
        refreshToken: "valid-refresh",
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        testStatus: "unavailable",
        errorCode: 403,
        lastError: "[403]: Verify your account to continue.",
        lastErrorAt: "2026-11-30T23:02:24.841Z",
        backoffLevel: 3,
      },
    ];

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ cloudaicompanionProject: "aicode-consumers" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );

    const result = await testSingleConnection("ag-test-recover");
    expect(result.valid).toBe(true);
    expect(state.connections[0]).toMatchObject({
      testStatus: "active",
      lastError: null,
      errorCode: null,
      lastErrorAt: null,
      backoffLevel: 0,
    });
  });
});
