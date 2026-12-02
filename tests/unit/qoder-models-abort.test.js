import { describe, expect, it, vi } from "vitest";

const fetchState = vi.hoisted(() => ({
  proxyAwareFetch: vi.fn(),
}));

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: fetchState.proxyAwareFetch,
}));

const { resolveQoderModels } = await import("../../open-sse/services/qoderModels.js");

describe("resolveQoderModels abort propagation", () => {
  it("keeps the abort signal active through a stalled catalog response body read", async () => {
    let bodySignalAborted = false;
    let seenSignal;
    let markBodyStarted;
    const bodyStarted = new Promise((r) => { markBodyStarted = r; });

    fetchState.proxyAwareFetch.mockImplementationOnce(async (_url, init) => {
      seenSignal = init?.signal;
      return {
        ok: true,
        status: 200,
        json: () => new Promise((_resolve, reject) => {
          init.signal.addEventListener("abort", () => {
            bodySignalAborted = true;
            reject(new Error("aborted during body read"));
          });
          markBodyStarted();
        }),
      };
    });

    const controller = new AbortController();
    const pending = resolveQoderModels(
      {
        accessToken: "qoder-access",
        providerSpecificData: { userId: "u-stalled" },
      },
      { forceRefresh: true, signal: controller.signal },
    );

    await bodyStarted;
    expect(seenSignal).toBeDefined();
    expect(seenSignal.aborted).toBe(false);

    controller.abort("timeout");
    const result = await pending;
    expect(bodySignalAborted).toBe(true);
    expect(result).toBeNull();
  });
});
