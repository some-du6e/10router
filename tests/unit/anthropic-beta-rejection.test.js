// Anthropic-compatible gateways that 400 on unknown anthropic-beta flags
// (one gateway's wording, captured 2026-10-19).
import { describe, it, expect, vi, beforeEach } from "vitest";

const fetchMock = vi.fn();
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: (...args) => fetchMock(...args),
}));

const { DefaultExecutor, claudeRefusedBetas, clearClaudeRefusedBetas } = await import("../../open-sse/executors/default.js");
const { filterBetaHeaders, parseRejectedBetas } = await import("../../open-sse/utils/anthropicBeta.js");

const BETA_REJECT_400 = "{\"message\":\"Unexpected value(s) `oauth-2025-04-20`, `redact-thinking-2026-02-12` for the `anthropic-beta` header. Please consult our documentation at platform.claude.com/docs or try again without the header.\"}";

function res(status, text = "") {
  return { status, ok: status >= 200 && status < 300, headers: { get: () => "" }, clone: () => ({ text: async () => text }) };
}

const creds = (psd = {}) => ({
  apiKey: "k",
  providerSpecificData: { baseUrl: "https://acme.contoso-cloud.example/api/v1", ...psd },
});
const sentBeta = (call) => call[1].headers["anthropic-beta"] ?? call[1].headers["Anthropic-Beta"];

// The executor has no static beta header for these nodes, so give it one as a
// client preset / custom header would.
function exec() {
  const ex = new DefaultExecutor("anthropic-compatible-test");
  ex.config = { ...ex.config, headers: { "anthropic-beta": "claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14,redact-thinking-2026-02-12" } };
  return ex;
}

beforeEach(() => { fetchMock.mockReset(); clearClaudeRefusedBetas(); });

describe("parseRejectedBetas", () => {
  it("reads every backticked flag the gateway names", () => {
    expect(parseRejectedBetas(BETA_REJECT_400)).toEqual(["oauth-2025-04-20", "redact-thinking-2026-02-12"]);
  });
  it("ignores unrelated 400s", () => {
    expect(parseRejectedBetas("{\"message\":\"messages: at least one message is required\"}")).toEqual([]);
    expect(parseRejectedBetas("")).toEqual([]);
  });
});

describe("filterBetaHeaders", () => {
  it("always drops claude-code-20250219 and the remembered flags", () => {
    const h = filterBetaHeaders({ "anthropic-beta": "claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14" }, { dropped: ["oauth-2025-04-20"] });
    expect(h["anthropic-beta"]).toBe("interleaved-thinking-2025-05-14");
  });
  it("removes the header when nothing is left", () => {
    const h = filterBetaHeaders({ "Anthropic-Beta": "claude-code-20250219" });
    expect("Anthropic-Beta" in h).toBe(false);
  });
  it("stripAll removes every flag", () => {
    const h = filterBetaHeaders({ "anthropic-beta": "interleaved-thinking-2025-05-14" }, { stripAll: true });
    expect("anthropic-beta" in h).toBe(false);
  });
  it("keepFirstParty leaves claude-code-20250219 for Anthropic's own host", () => {
    const h = filterBetaHeaders({ "Anthropic-Beta": "claude-code-20250219,oauth-2025-04-20,fast-mode-2026-02-01" }, { dropped: ["fast-mode-2026-02-01"], keepFirstParty: true });
    expect(h["Anthropic-Beta"]).toBe("claude-code-20250219,oauth-2025-04-20");
  });
  it("keepFirstParty still removes every flag when stripAll", () => {
    const h = filterBetaHeaders({ "Anthropic-Beta": "claude-code-20250219" }, { stripAll: true, keepFirstParty: true });
    expect("Anthropic-Beta" in h).toBe(false);
  });
});

describe("DefaultExecutor — anthropic-compatible beta rejection", () => {
  it("drops the flags the 400 names, retries once, and reports them", async () => {
    fetchMock.mockResolvedValueOnce(res(400, BETA_REJECT_400)).mockResolvedValueOnce(res(200));
    const onBetasRejected = vi.fn();
    const out = await exec().execute({ model: "claude-haiku-4-5", body: {}, stream: false, credentials: creds(), onBetasRejected });

    expect(out.response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sentBeta(fetchMock.mock.calls[0])).toBe("oauth-2025-04-20,interleaved-thinking-2025-05-14,redact-thinking-2026-02-12");
    expect(sentBeta(fetchMock.mock.calls[1])).toBe("interleaved-thinking-2025-05-14");
    expect(onBetasRejected).toHaveBeenCalledWith(["oauth-2025-04-20", "redact-thinking-2026-02-12"]);
    expect(out.droppedBetas).toEqual(["oauth-2025-04-20", "redact-thinking-2026-02-12"]);
  });

  it("skips the flags it already learned, so no failed first try", async () => {
    fetchMock.mockResolvedValueOnce(res(200));
    await exec().execute({ model: "m", body: {}, stream: false, credentials: creds({ droppedBetas: ["oauth-2025-04-20", "redact-thinking-2026-02-12"] }) });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sentBeta(fetchMock.mock.calls[0])).toBe("interleaved-thinking-2025-05-14");
  });

  it("stops once the 400 names nothing it still sends, but remembers what it learned", async () => {
    fetchMock.mockResolvedValue(res(400, BETA_REJECT_400));
    const onBetasRejected = vi.fn();
    const out = await exec().execute({ model: "m", body: {}, stream: false, credentials: creds(), onBetasRejected });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(out.response.status).toBe(400);
    expect(onBetasRejected).toHaveBeenCalledWith(["oauth-2025-04-20", "redact-thinking-2026-02-12"]);
  });

  it("leaves other 400s alone", async () => {
    fetchMock.mockResolvedValueOnce(res(400, "{\"message\":\"unknown model \\\"x\\\"\"}"));
    const out = await exec().execute({ model: "x", body: {}, stream: false, credentials: creds() });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(out.response.status).toBe(400);
  });

  it("never drops a flag it didn't send", async () => {
    fetchMock.mockResolvedValueOnce(res(400, "{\"message\":\"Unexpected value(s) `made-up-2099-01-01` for the `anthropic-beta` header.\"}"));
    await exec().execute({ model: "m", body: {}, stream: false, credentials: creds() });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("stripBeta sends no beta header and never retries", async () => {
    fetchMock.mockResolvedValueOnce(res(200));
    await exec().execute({ model: "m", body: {}, stream: false, credentials: creds({ stripBeta: true }) });
    const h = fetchMock.mock.calls[0][1].headers;
    expect(h["anthropic-beta"] ?? h["Anthropic-Beta"]).toBeUndefined();
  });

  it("does nothing for non-compatible providers", async () => {
    fetchMock.mockResolvedValueOnce(res(400, BETA_REJECT_400));
    const ex = new DefaultExecutor("openai");
    await ex.execute({ model: "m", body: {}, stream: false, credentials: { apiKey: "k" } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("DefaultExecutor — claude provider (api.anthropic.com)", () => {
  const claudeExec = () => new DefaultExecutor("claude");
  const CLAUDE_REJECT_400 = "{\"type\":\"error\",\"error\":{\"type\":\"invalid_request_error\",\"message\":\"Unexpected value(s) `fast-mode-2026-02-01` for the `anthropic-beta` header. Please consult our documentation at platform.claude.com/docs or try again without the header.\"}}";
  const claudeCreds = (psd = {}, connectionId = "conn-a") => ({ apiKey: "k", connectionId, providerSpecificData: { ...psd } });

  it("drops a flag Anthropic rejects on the claude provider and retries", async () => {
    fetchMock.mockResolvedValueOnce(res(400, CLAUDE_REJECT_400)).mockResolvedValueOnce(res(200));
    const onBetasRejected = vi.fn();
    const out = await claudeExec().execute({ model: "claude-opus-5-5", body: {}, stream: false, credentials: claudeCreds(), onBetasRejected });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sentBeta(fetchMock.mock.calls[0])).toContain("fast-mode-2026-02-01");
    expect(sentBeta(fetchMock.mock.calls[1])).not.toContain("fast-mode-2026-02-01");
    expect(out.response.status).toBe(200);
    expect(out.droppedBetas).toEqual(["fast-mode-2026-02-01"]);
  });

  // Claude Code keeps a refused flag in memory for the process and never writes
  // it to disk; so does the claude provider, per account and model.
  it("remembers a refused flag in memory, not on the connection", async () => {
    fetchMock.mockResolvedValueOnce(res(400, CLAUDE_REJECT_400)).mockResolvedValueOnce(res(200));
    const onBetasRejected = vi.fn();
    await claudeExec().execute({ model: "claude-opus-5-5", body: {}, stream: false, credentials: claudeCreds(), onBetasRejected });
    expect(onBetasRejected).not.toHaveBeenCalled();
    expect(claudeRefusedBetas(claudeCreds(), "claude-opus-5-5")).toEqual(["fast-mode-2026-02-01"]);
  });

  it("skips a flag this process learned on the next request for the same account and model", async () => {
    fetchMock.mockResolvedValueOnce(res(400, CLAUDE_REJECT_400)).mockResolvedValue(res(200));
    await claudeExec().execute({ model: "claude-opus-5-5", body: {}, stream: false, credentials: claudeCreds() });
    await claudeExec().execute({ model: "claude-opus-5-5", body: {}, stream: false, credentials: claudeCreds() });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(sentBeta(fetchMock.mock.calls[2])).not.toContain("fast-mode-2026-02-01");
  });

  const CONTEXT_1M_REJECT_400 = "{\"type\":\"error\",\"error\":{\"type\":\"invalid_request_error\",\"message\":\"Unexpected value(s) `context-1m-2025-08-07` for the `anthropic-beta` header.\"}}";
  const withSession = (session) => ({ ...claudeCreds(), rawHeaders: { "anthropic-beta": "context-1m-2025-08-07", "x-claude-code-session-id": session } });

  it("tries a refused 1M context flag again in a new Claude Code session", async () => {
    fetchMock.mockResolvedValueOnce(res(400, CONTEXT_1M_REJECT_400)).mockResolvedValue(res(200));
    await claudeExec().execute({ model: "claude-opus-5-5", body: {}, stream: false, credentials: withSession("s1") });
    await claudeExec().execute({ model: "claude-opus-5-5", body: {}, stream: false, credentials: withSession("s1") });
    await claudeExec().execute({ model: "claude-opus-5-5", body: {}, stream: false, credentials: withSession("s2") });
    expect(sentBeta(fetchMock.mock.calls[1])).not.toContain("context-1m-2025-08-07");
    expect(sentBeta(fetchMock.mock.calls[2])).not.toContain("context-1m-2025-08-07");
    expect(sentBeta(fetchMock.mock.calls[3])).toContain("context-1m-2025-08-07");
  });

  it("tries 1M context again after a compaction in the same session", async () => {
    const convo = (n) => ({ messages: Array.from({ length: n }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: "x" })) });
    fetchMock.mockResolvedValueOnce(res(400, CONTEXT_1M_REJECT_400)).mockResolvedValue(res(200));
    await claudeExec().execute({ model: "claude-opus-5-5", body: convo(41), stream: false, credentials: withSession("s1") });
    await claudeExec().execute({ model: "claude-opus-5-5", body: convo(43), stream: false, credentials: withSession("s1") });
    await claudeExec().execute({ model: "claude-opus-5-5", body: convo(1), stream: false, credentials: withSession("s1") });
    expect(sentBeta(fetchMock.mock.calls[2])).not.toContain("context-1m-2025-08-07");
    expect(sentBeta(fetchMock.mock.calls[3])).toContain("context-1m-2025-08-07");
  });

  it("tries 1M again after a compaction that leaves more messages than at the refusal", async () => {
    const convo = (n) => ({ messages: Array.from({ length: n }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: "x" })) });
    fetchMock.mockResolvedValueOnce(res(400, CONTEXT_1M_REJECT_400)).mockResolvedValue(res(200));
    await claudeExec().execute({ model: "claude-opus-5-5", body: convo(41), stream: false, credentials: withSession("s1") });
    await claudeExec().execute({ model: "claude-opus-5-5", body: convo(100), stream: false, credentials: withSession("s1") });
    await claudeExec().execute({ model: "claude-opus-5-5", body: convo(60), stream: false, credentials: withSession("s1") });
    expect(sentBeta(fetchMock.mock.calls[2])).not.toContain("context-1m-2025-08-07");
    expect(sentBeta(fetchMock.mock.calls[3])).toContain("context-1m-2025-08-07");
  });

  it("keeps other refused flags across sessions", async () => {
    fetchMock.mockResolvedValueOnce(res(400, CLAUDE_REJECT_400)).mockResolvedValue(res(200));
    await claudeExec().execute({ model: "claude-opus-5-5", body: {}, stream: false, credentials: withSession("s1") });
    await claudeExec().execute({ model: "claude-opus-5-5", body: {}, stream: false, credentials: withSession("s2") });
    expect(sentBeta(fetchMock.mock.calls[2])).not.toContain("fast-mode-2026-02-01");
  });

  it("still sends the flag for another model or another account", async () => {
    fetchMock.mockResolvedValueOnce(res(400, CLAUDE_REJECT_400)).mockResolvedValue(res(200));
    await claudeExec().execute({ model: "claude-opus-5-5", body: {}, stream: false, credentials: claudeCreds() });
    await claudeExec().execute({ model: "claude-sonnet-5-5", body: {}, stream: false, credentials: claudeCreds() });
    await claudeExec().execute({ model: "claude-opus-5-5", body: {}, stream: false, credentials: claudeCreds({}, "conn-b") });
    expect(sentBeta(fetchMock.mock.calls[2])).toContain("fast-mode-2026-02-01");
    expect(sentBeta(fetchMock.mock.calls[3])).toContain("fast-mode-2026-02-01");
  });

  it("skips a flag it already learned on the first try", async () => {
    fetchMock.mockResolvedValueOnce(res(200));
    await claudeExec().execute({ model: "claude-opus-5-5", body: {}, stream: false, credentials: claudeCreds({ droppedBetas: ["fast-mode-2026-02-01"] }) });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sentBeta(fetchMock.mock.calls[0])).not.toContain("fast-mode-2026-02-01");
    expect(sentBeta(fetchMock.mock.calls[0])).toContain("interleaved-thinking-2025-05-14");
  });

  it("keeps claude-code-20250219 after a learned drop: Anthropic never rejected it", async () => {
    fetchMock.mockResolvedValueOnce(res(400, CLAUDE_REJECT_400)).mockResolvedValueOnce(res(200));
    await claudeExec().execute({ model: "claude-opus-5-5", body: {}, stream: false, credentials: claudeCreds() });
    expect(sentBeta(fetchMock.mock.calls[1])).toContain("claude-code-20250219");
    expect(sentBeta(fetchMock.mock.calls[1])).toContain("oauth-2025-04-20");
    expect(sentBeta(fetchMock.mock.calls[1])).not.toContain("fast-mode-2026-02-01");
  });

  it("drops context_management when its beta is learned as rejected", async () => {
    fetchMock.mockResolvedValueOnce(res(200));
    await claudeExec().execute({
      model: "claude-opus-5-5",
      body: { model: "claude-opus-5-5", messages: [], context_management: { edits: [] } },
      stream: false,
      credentials: claudeCreds({ droppedBetas: ["context-management-2025-06-27"] }),
    });
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.context_management).toBeUndefined();
    expect(sentBeta(fetchMock.mock.calls[0])).not.toContain("context-management-2025-06-27");
  });

  it("keeps context_management while its beta is still sent", async () => {
    fetchMock.mockResolvedValueOnce(res(200));
    await claudeExec().execute({
      model: "claude-opus-5-5",
      body: { model: "claude-opus-5-5", messages: [], context_management: { edits: [] } },
      stream: false,
      credentials: claudeCreds(),
    });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).context_management).toEqual({ edits: [] });
  });

  it("stripBeta sends no beta line at all", async () => {
    fetchMock.mockResolvedValueOnce(res(200));
    await claudeExec().execute({ model: "claude-opus-5-5", body: {}, stream: false, credentials: claudeCreds({ stripBeta: true }) });
    const h = fetchMock.mock.calls[0][1].headers;
    expect(h["anthropic-beta"] ?? h["Anthropic-Beta"]).toBeUndefined();
  });

  it("remembers the flags it learned even when the retry throws", async () => {
    fetchMock.mockResolvedValueOnce(res(400, CLAUDE_REJECT_400)).mockRejectedValueOnce(new Error("socket hang up"));
    const onBetasRejected = vi.fn();
    const ex = claudeExec();
    // No transport-level retry: this test is about the error the caller sees.
    ex.config = { ...ex.config, retry: { 502: { attempts: 0, delayMs: 0 } } };
    await expect(ex.execute({ model: "claude-opus-5-5", body: {}, stream: false, credentials: claudeCreds(), onBetasRejected }))
      .rejects.toThrow("socket hang up");
    expect(claudeRefusedBetas(claudeCreds(), "claude-opus-5-5")).toEqual(["fast-mode-2026-02-01"]);
    expect(onBetasRejected).not.toHaveBeenCalled();
  });
});
