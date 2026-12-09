import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderCredentials: vi.fn(),
  markAccountUnavailable: vi.fn(),
  clearAccountError: vi.fn(),
  getSettings: vi.fn(),
  getModelInfo: vi.fn(),
  getComboModels: vi.fn(),
  handleChatCore: vi.fn(),
}));

vi.mock("open-sse/index.js", () => ({}));
vi.mock("@/sse/services/auth.js", () => ({
  getProviderCredentials: mocks.getProviderCredentials,
  markAccountUnavailable: mocks.markAccountUnavailable,
  clearAccountError: mocks.clearAccountError,
  extractApiKey: vi.fn(() => null),
  isValidApiKey: vi.fn(() => true),
}));
vi.mock("@/lib/localDb", () => ({ getSettings: mocks.getSettings }));
vi.mock("@/sse/services/model.js", () => ({
  getModelInfo: mocks.getModelInfo,
  getComboModels: mocks.getComboModels,
  comboLookupName: (model) => model,
}));
vi.mock("open-sse/handlers/chatCore.js", () => ({ handleChatCore: mocks.handleChatCore }));
vi.mock("open-sse/services/combo.js", async (importOriginal) => ({
  handleComboChat: (await importOriginal()).handleComboChat,
  handleFusionChat: (await importOriginal()).handleFusionChat,
  detectRequiredCapabilities: vi.fn(() => new Set()),
}));
vi.mock("open-sse/services/capacityAdapter.js", () => ({
  augmentModelsWithCapacityAdapter: vi.fn((models) => models),
  withCapacityAdapterStripping: vi.fn((fn) => fn),
  getActiveAdapterStrategy: vi.fn(),
}));
vi.mock("open-sse/utils/bypassHandler.js", () => ({ handleBypassRequest: vi.fn(() => null) }));
vi.mock("@/sse/utils/logger.js", () => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  maskKey: vi.fn((key) => key),
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({
  updateProviderCredentials: vi.fn(),
  checkAndRefreshToken: vi.fn(async (_provider, credentials) => credentials),
}));
vi.mock("open-sse/services/projectId.js", () => ({ getProjectIdForConnection: vi.fn() }));
vi.mock("@/sse/services/claudeBuiltinSearch.js", () => ({
  enrichClaudeBuiltinSearch: vi.fn(async (body) => body),
  answerClaudeSideSearch: vi.fn(async () => null),
}));

const { handleChat } = await import("../../src/sse/handlers/chat.js");
const logger = await import("@/sse/utils/logger.js");

function request(client = null) {
  return new Request("http://router.test/v1/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(client ? { "user-agent": client } : {}) },
    body: JSON.stringify({ model: "opencode-go/glm-5.2", messages: [] }),
  });
}

function account(connectionId, connectionName) {
  return { connectionId, connectionName, apiKey: `${connectionId}-key`, providerSpecificData: {} };
}

describe("chat account failure responses", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-23T12:00:00.000Z"));
    mocks.getSettings.mockResolvedValue({});
    mocks.getModelInfo.mockResolvedValue({ provider: "opencode-go", model: "glm-5.2" });
    mocks.getComboModels.mockResolvedValue(null);
    mocks.markAccountUnavailable.mockResolvedValue({ shouldFallback: true });
  });

  afterEach(() => vi.useRealTimers());

  it("returns every account failure with rate-limit retry metadata", async () => {
    const retryAfter = "2026-08-23T12:05:00.000Z";
    mocks.getProviderCredentials
      .mockResolvedValueOnce(account("primary", "Primary"))
      .mockResolvedValueOnce(account("backup", "Backup"))
      .mockResolvedValueOnce({
        allRateLimited: true,
        retryAfter,
        retryAfterHuman: "reset after 5m",
        lastErrorCode: 429,
      });
    mocks.handleChatCore
      .mockResolvedValueOnce({ success: false, status: 429, error: '{"error":{"message":"Weekly usage limit reached."}}' })
      .mockResolvedValueOnce({ success: false, status: 429, error: '{"error":{"message":"Monthly usage limit reached."}}' });

    const response = await handleChat(request());
    const body = await response.json();

    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("300");
    expect(body.error.message).toContain("All 2 accounts unavailable for [opencode-go/glm-5.2]");
    expect(body.error.message).toContain("Primary (HTTP 429): Weekly usage limit reached.");
    expect(body.error.message).toContain("Backup (HTTP 429): Monthly usage limit reached.");
    expect(body.error.message).toContain("reset after 5m");
  });

  it("tells markAccountUnavailable which key the failed request used", async () => {
    mocks.getProviderCredentials
      .mockResolvedValueOnce(account("only", "Only account"))
      .mockResolvedValueOnce(null);
    mocks.handleChatCore.mockResolvedValueOnce({ success: false, status: 401, error: "Invalid API key" });

    await handleChat(request());

    expect(mocks.markAccountUnavailable.mock.calls[0][0]).toBe("only");
    expect(mocks.markAccountUnavailable.mock.calls[0][6]).toBe("only-key");
  });

  it("summarizes attempted accounts when no more credentials remain", async () => {
    mocks.getProviderCredentials
      .mockResolvedValueOnce(account("only", "Only account"))
      .mockResolvedValueOnce(null);
    mocks.handleChatCore.mockResolvedValueOnce({
      success: false,
      status: 503,
      error: "Upstream unavailable",
    });

    const response = await handleChat(request());
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBeNull();
    expect(body.error.message).toBe(
      "All 1 accounts unavailable for [opencode-go/glm-5.2]. Only account (HTTP 503): Upstream unavailable"
    );
  });  describe("a custom endpoint where one key is refused the request and the rest are dead", () => {
    const provider = "openai-compatible-example";
    const refusal = "messages.1.content.0: unknown block type 'example_block'";

    beforeEach(() => {
      mocks.getModelInfo.mockResolvedValue({ provider, model: "demo" });
      mocks.handleChatCore
        .mockResolvedValueOnce({ success: false, status: 400, error: refusal })
        .mockResolvedValueOnce({ success: false, status: 403, error: "Not authorized" });
    });

    it("reports the 400 when the dead key is locked", async () => {
      mocks.getProviderCredentials
        .mockResolvedValueOnce(account("live", "Live"))
        .mockResolvedValueOnce(account("dead", "Dead"))
        .mockResolvedValueOnce({
          allRateLimited: true,
          retryAfter: "2026-08-23T12:05:00.000Z",
          retryAfterHuman: "reset after 5m",
          lastErrorCode: 403,
          lastError: "Not authorized",
        });

      const response = await handleChat(request());
      const body = await response.json();

      expect(response.status).toBe(400);
      expect(response.headers.get("Retry-After")).toBe("300");
      expect(body.error.message).toBe(`[${provider}/demo] ${refusal} (reset after 5m)`);
      // The refused key isn't locked; the server log still lists every key.
      expect(mocks.markAccountUnavailable).toHaveBeenCalledTimes(1);
      const logged = logger.warn.mock.calls.map((call) => call.join(" ")).join("\n");
      expect(logged).toContain(`All 2 accounts unavailable for [${provider}/demo]`);
      expect(logged).toContain("Dead (HTTP 403): Not authorized");
    });

    it("reports the 400 when no key is left", async () => {
      mocks.getProviderCredentials
        .mockResolvedValueOnce(account("live", "Live"))
        .mockResolvedValueOnce(account("dead", "Dead"))
        .mockResolvedValueOnce(null);

      const response = await handleChat(request());
      const body = await response.json();

      expect(response.status).toBe(400);
      expect(response.headers.get("Retry-After")).toBeNull();
      expect(body.error.message).toContain(`Live (HTTP 400): ${refusal}`);
      expect(body.error.message).toContain("Dead (HTTP 403): Not authorized");
    });
  });

  it("names a custom endpoint by its prefix, not its internal id", async () => {
    mocks.getModelInfo.mockResolvedValue({ provider: "openai-compatible-chat-k3j2h", model: "demo", prefix: "llms" });
    mocks.getProviderCredentials
      .mockResolvedValueOnce(account("only", "Only account"))
      .mockResolvedValueOnce(null);
    mocks.handleChatCore.mockResolvedValueOnce({ success: false, status: 503, error: "Upstream unavailable" });

    const body = await (await handleChat(request())).json();

    expect(body.error.message).toBe("All 1 accounts unavailable for [llms/demo]. Only account (HTTP 503): Upstream unavailable");
  });

  it("names a custom endpoint by its prefix when it has no key", async () => {
    mocks.getModelInfo.mockResolvedValue({ provider: "openai-compatible-chat-k3j2h", model: "demo", prefix: "llms" });
    mocks.getProviderCredentials.mockResolvedValueOnce(null);

    const body = await (await handleChat(request())).json();

    expect(body.error.message).toBe("No active credentials for provider: llms");
  });

  it("automatically stops Codex after trying every limited account", async () => {
    mocks.getProviderCredentials
      .mockResolvedValueOnce(account("primary", "Primary"))
      .mockResolvedValueOnce(account("backup", "Backup"))
      .mockResolvedValueOnce(null);
    mocks.handleChatCore.mockResolvedValue({ success: false, status: 429, error: "Quota exhausted" });
    const response = await handleChat(request("codex-tui"));
    expect(response.status).toBe(400);
    expect(await response.text()).toBe("All your accounts have hit their limits.");
    expect(mocks.handleChatCore).toHaveBeenCalledTimes(2);
  });

  it("keeps Codex retrying when the provider is at capacity, not out of quota", async () => {
    const capacity = '[429]: {"error":{"type":"rate_limit_error","code":"turn_rate_limit_exceeded","message":"Codex is at capacity, please try again later"}}';
    mocks.getProviderCredentials
      .mockResolvedValueOnce(account("plus", "Plus"))
      .mockResolvedValueOnce(null);
    mocks.handleChatCore.mockResolvedValue({ success: false, status: 429, error: capacity });
    const response = await handleChat(request("codex-tui"));
    expect(response.status).toBe(429);
    expect(response.headers.has("x-should-retry")).toBe(false);
    expect(await response.text()).not.toContain("hit their limits");
  });

  it("keeps Codex retrying when every locked account is only waiting out capacity", async () => {
    mocks.getProviderCredentials
      .mockResolvedValueOnce(account("plus", "Plus"))
      .mockResolvedValueOnce({
        allRateLimited: true, allLimitsExhausted: false, lastErrorCode: 429,
        retryAfter: "2026-08-23T12:00:04.000Z", retryAfterHuman: "reset after 4s",
      });
    mocks.handleChatCore.mockResolvedValue({ success: false, status: 429, error: "[429]: Codex is at capacity, please try again later" });
    const response = await handleChat(request("codex-tui"));
    expect(response.status).toBe(429);
    expect(response.headers.has("x-should-retry")).toBe(false);
  });

  it("does not stop Codex when an outage precedes a limited account", async () => {
    mocks.getProviderCredentials
      .mockResolvedValueOnce(account("primary", "Primary"))
      .mockResolvedValueOnce(account("backup", "Backup"))
      .mockResolvedValueOnce(null);
    mocks.handleChatCore
      .mockResolvedValueOnce({ success: false, status: 503, error: "Unavailable" })
      .mockResolvedValueOnce({ success: false, status: 429, error: "Quota exhausted" });
    const response = await handleChat(request("codex-tui"));
    expect(response.status).toBe(429);
    expect(response.headers.has("x-should-retry")).toBe(false);
  });

  it("stops Codex on confirmed cached limits", async () => {
    mocks.getProviderCredentials.mockResolvedValueOnce({
      allRateLimited: true, allLimitsExhausted: true, lastErrorCode: 429,
      retryAfter: "2026-08-23T12:05:00.000Z", retryAfterHuman: "reset after 5m",
    });
    expect((await handleChat(request("codex-tui"))).status).toBe(400);
    expect(mocks.handleChatCore).not.toHaveBeenCalled();
  });

  it("keeps unconfirmed cooldowns retryable for Codex", async () => {
    mocks.getProviderCredentials.mockResolvedValueOnce({
      allRateLimited: true, allLimitsExhausted: false, lastErrorCode: 429,
      retryAfter: "2026-08-23T12:05:00.000Z", retryAfterHuman: "reset after 5m",
    });
    expect((await handleChat(request("codex-tui"))).status).toBe(429);
  });

  it.each([true, false])("checks all fallback models before stopping, all limited: %s", async (allLimited) => {
    mocks.getComboModels.mockResolvedValue(["provider/first", "provider/second"]);
    mocks.getProviderCredentials
      .mockResolvedValueOnce(account("first", "First"))
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(account("second", "Second"))
      .mockResolvedValueOnce(null);
    mocks.handleChatCore
      .mockResolvedValueOnce({ success: false, status: allLimited ? 429 : 500, error: allLimited ? "Quota exhausted" : "Unavailable" })
      .mockResolvedValueOnce({ success: false, status: 429, error: "Quota exhausted" });
    const response = await handleChat(request("codex-tui"));
    expect(response.status).toBe(allLimited ? 400 : 500);
    expect(response.headers.get("x-should-retry")).toBe(allLimited ? "false" : null);
    expect(mocks.handleChatCore).toHaveBeenCalledTimes(2);
  });

  it.each(["timeout", "empty", "limited"])("keeps fusion %s outcomes distinct from confirmed limits", async (secondOutcome) => {
    mocks.getSettings.mockResolvedValue({
      comboStrategy: "fusion", comboStrategies: {
        "opencode-go/glm-5.2": { fusionTuning: { panelHardTimeoutMs: 20 } },
      },
    });
    mocks.getComboModels.mockResolvedValue(["first", "second"]);
    mocks.getModelInfo.mockImplementation(async (model) => ({ provider: model, model: "demo" }));
    const attempted = new Set();
    mocks.getProviderCredentials.mockImplementation(async (provider) => {
      if (attempted.has(provider)) return null;
      attempted.add(provider);
      return account(provider, provider);
    });
    mocks.handleChatCore.mockImplementation(async ({ modelInfo }) => {
      if (modelInfo.provider === "second" && secondOutcome === "timeout") return new Promise(() => {});
      if (modelInfo.provider === "second" && secondOutcome === "empty") {
        return { success: true, response: new Response("{}", { headers: { "content-type": "application/json" } }) };
      }
      return { success: false, status: 429, error: "Quota exhausted" };
    });
    const pending = handleChat(request("codex-tui"));
    await vi.advanceTimersByTimeAsync(30);
    const response = await pending;
    expect(response.status).toBe(secondOutcome === "limited" ? 400 : 503);
    expect(response.headers.get("x-should-retry")).toBe(secondOutcome === "limited" ? "false" : null);
  });

});
