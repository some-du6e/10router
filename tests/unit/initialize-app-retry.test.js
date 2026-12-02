// The deferred startup (quota notifications, auto-ping, token refresh, tunnel)
// runs once per process at boot, so a failure there, such as the database not
// being ready yet, must be retried rather than leave them stopped until restart.
import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/localDb", () => ({ cleanupProviderConnections: async () => {}, getSettings: async () => ({}) }));
vi.mock("@/lib/tunnel", () => ({}));
vi.mock("@/lib/mcp/stdioSseBridge", () => ({ killAllBridges: () => {} }));
vi.mock("@/lib/auth/setupBootstrap", () => ({ ensureSetupToken: async () => {} }));
vi.mock("@/lib/upgrades/retireIdeProxy.js", () => ({ retireIdeProxy: async () => {} }));
vi.mock("@/lib/upgrades/retireTokenSaver.js", () => ({ retireTokenSaver: () => {} }));

const { runHeavyStartupWithRetry, HEAVY_STARTUP_RETRY_MS } = await import("@/shared/services/initializeApp.js");

describe("deferred startup", () => {
  it("retries after a failure until it succeeds", async () => {
    const run = vi.fn()
      .mockRejectedValueOnce(new Error("[DB] init failed"))
      .mockRejectedValueOnce(new Error("[DB] init failed"))
      .mockResolvedValueOnce(undefined);
    const pending = [];
    const schedule = vi.fn((fn, ms) => { pending.push({ fn, ms }); return {}; });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    await runHeavyStartupWithRetry(run, schedule);
    expect(run).toHaveBeenCalledTimes(1);
    expect(pending).toHaveLength(1);
    expect(pending[0].ms).toBe(HEAVY_STARTUP_RETRY_MS);

    await pending.shift().fn();
    expect(run).toHaveBeenCalledTimes(2);
    await pending.shift().fn();
    expect(run).toHaveBeenCalledTimes(3);
    expect(pending).toHaveLength(0);
    error.mockRestore();
  });

  it("schedules nothing when startup succeeds", async () => {
    const schedule = vi.fn();
    await runHeavyStartupWithRetry(async () => {}, schedule);
    expect(schedule).not.toHaveBeenCalled();
  });
});
