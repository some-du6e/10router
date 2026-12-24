// POST /v1/audio/generations through the real handler and Codex adapter, with
// only the network, accounts and settings faked. The rule that matters most:
// once Sound may have started a clip, no second one is ever requested.
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  getProviderCredentials: vi.fn(),
  markAccountUnavailable: vi.fn(async () => ({ shouldFallback: true })),
  clearAccountError: vi.fn(async () => {}),
  updateProviderCredentials: vi.fn(async () => {}),
  refreshCredentials: vi.fn(),
}));

vi.mock("open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: mocks.fetch, default: mocks.fetch }));
vi.mock("node:timers/promises", async (original) => ({ ...(await original()), setTimeout: vi.fn(async () => {}) }));
vi.mock("open-sse/executors/index.js", () => ({ getExecutor: () => ({ refreshCredentials: mocks.refreshCredentials }) }));
vi.mock("@/sse/services/auth.js", () => ({
  getProviderCredentials: mocks.getProviderCredentials,
  markAccountUnavailable: mocks.markAccountUnavailable,
  clearAccountError: mocks.clearAccountError,
  extractApiKey: () => null,
  isValidApiKey: vi.fn(),
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({
  checkAndRefreshToken: async (_provider, credentials) => credentials,
  updateProviderCredentials: mocks.updateProviderCredentials,
}));
vi.mock("@/sse/services/keyLimits.js", () => ({ checkApiKeyLimits: async () => null }));
vi.mock("@/sse/services/model.js", () => ({
  getModelInfo: async (id) => ({ provider: id.startsWith("cx/") ? "codex" : "openai", model: id.split("/")[1] }),
}));
vi.mock("@/lib/localDb", () => ({ getSettings: async () => ({ requireApiKey: false }) }));
vi.mock("@/sse/utils/logger.js", () => ({ request: vi.fn(), info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }));

const { handleAudioGeneration } = await import("@/sse/handlers/audioGeneration.js");

const WAV = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(60, 1)]);
const LINK = "https://sdmnttest.oaiusercontent.com/clip?sig=x";
const ready = {
  content: [
    { type: "resource_link", mimeType: "application/octet-stream", size: 9, _meta: { "openai/downloadUrl": `${LINK}dat` } },
    { type: "resource_link", mimeType: "audio/wav", size: WAV.length, _meta: { "openai/downloadUrl": LINK } },
    { type: "text", text: "Completed" },
  ],
};
const status = (value, extra) => ({ content: [], structuredContent: { status: value, task_id: "task-1", ...extra } });

let calls;
// Each reply answers one MCP call: a tool result, { rpcError }, or { http }.
function upstream(...replies) {
  mocks.fetch.mockImplementation(async (url, init, proxy) => {
    if (!url.startsWith("https://chatgpt.com/")) {
      calls.push({ url, headers: init.headers });
      return new Response(WAV);
    }
    const rpc = JSON.parse(init.body);
    calls.push({ url, headers: init.headers, strictProxy: proxy.strictProxy, ...rpc.params });
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    if (reply.http) return Response.json({ error: { message: "nope" } }, { status: reply.http });
    const message = { jsonrpc: "2.0", id: rpc.id, ...(reply.rpcError ? { error: reply.rpcError } : { result: reply }) };
    return new Response(`event: message\ndata: ${JSON.stringify(message)}\n\n`, { headers: { "content-type": "text/event-stream" } });
  });
}
const post = (body) => handleAudioGeneration(new Request("http://localhost/v1/audio/generations", {
  method: "POST", body: JSON.stringify({ model: "cx/sound", prompt: "rain", ...body }),
}));
const toolNames = () => calls.map((c) => c.name).filter(Boolean);

beforeEach(() => {
  vi.clearAllMocks();
  calls = [];
  const accounts = ["a", "b"].map((id) => ({
    connectionId: id, connectionName: id, accessToken: `token-${id}`, providerSpecificData: { chatgptAccountId: `acct-${id}` },
  }));
  mocks.getProviderCredentials.mockImplementation(async (_p, excluded) => accounts.find((a) => !excluded.has(a.connectionId)) ?? null);
});

describe("POST /v1/audio/generations", () => {
  it("returns the WAV, and keeps the account's token off the signed download", async () => {
    upstream(ready);
    const res = await post({ seconds: 4.04, seed: 7 });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("audio/wav");
    expect(Buffer.from(await res.arrayBuffer()).equals(WAV)).toBe(true);
    expect(calls[0]).toMatchObject({ name: "sound.generate_audio", arguments: { seconds: 4, seed: 7, caption: { description: "rain" } } });
    expect(calls[0].headers).toMatchObject({ "Authorization": "Bearer token-a", "ChatGPT-Account-ID": "acct-a", "X-OpenAI-Product-Sku": "codex" });
    // A dropped proxy connection must not be replayed directly.
    expect(calls[0].strictProxy).toBe(true);
    expect(calls[1]).toEqual({ url: LINK, headers: undefined });
    expect(mocks.clearAccountError).toHaveBeenCalled();
  });

  it("returns base64 JSON on request", async () => {
    upstream(ready);
    const body = await (await post({ response_format: "json" })).json();
    expect(body.data).toEqual([{ b64_json: WAV.toString("base64"), format: "wav" }]);
  });

  it("speaks a transcript in a chosen voice", async () => {
    upstream(ready);
    const transcript = [{ start: 0, end: 2, text: "Welcome home." }];
    await post({ prompt: undefined, voice_id: "voice_1", transcript, seconds: 3 });
    expect(calls[0]).toMatchObject({ name: "sound.extend_audio", arguments: { voice_id: "voice_1", transcript, seconds: 3 } });
  });

  it("polls a pending clip by its task id", async () => {
    upstream(status("pending"), status("pending"), ready);
    expect((await post()).status).toBe(200);
    expect(toolNames()).toEqual(["sound.generate_audio", "sound.get_audio_result", "sound.get_audio_result"]);
    expect(calls[1].arguments).toEqual({ task_id: "task-1" });
  });

  it("resumes an unconfirmed task once, with its own id", async () => {
    upstream(status("unconfirmed"), status("unconfirmed"));
    expect((await post()).status).toBe(502);
    expect(toolNames()).toEqual(["sound.generate_audio", "sound.generate_audio"]);
    expect(calls[1].arguments.retry_task_id).toBe("task-1");
  });

  it.each([
    ["a dropped connection", [new Error("socket hang up")], 502, 1],
    ["a failed task", [status("failed")], 502, 1],
    ["a task whose outcome stays unknown", [status("unknown"), status("unknown")], 502, 2],
    ["a rate limit while polling", [status("pending"), { http: 429 }], 502, 2],
    ["a rejected token while polling", [status("pending"), { http: 401 }], 502, 2],
    ["a content block", [status("blocked")], 400, 1],
  ])("never starts a second clip after %s", async (_name, replies, expected, count) => {
    upstream(...replies);
    expect((await post()).status).toBe(expected);
    expect(toolNames()).toHaveLength(count);
    expect(toolNames().filter((n) => n === "sound.generate_audio")).toHaveLength(1);
    expect(mocks.markAccountUnavailable).not.toHaveBeenCalled();
    expect(mocks.refreshCredentials).not.toHaveBeenCalled();
  });

  it.each(["pending", "unknown", "unconfirmed"])("sends nothing more for a task left %s at the deadline", async (state) => {
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => start + (calls.length ? 960_001 : 0));
    try {
      upstream(status(state), ready);
      expect((await post()).status).toBe(504);
      expect(toolNames()).toEqual(["sound.generate_audio"]);
    } finally {
      clock.mockRestore();
    }
  });

  it("skips an account without Sound, without locking it", async () => {
    upstream({ rpcError: { code: -32001, message: "Unknown tool" } }, ready);
    expect((await post()).status).toBe(200);
    expect(calls[1].headers.Authorization).toBe("Bearer token-b");
    expect(mocks.markAccountUnavailable).not.toHaveBeenCalled();
  });

  it("says a paid plan is needed when no account has Sound", async () => {
    const none = { rpcError: { code: -32001, message: "Unknown tool" } };
    upstream(none, none);
    const res = await post();
    expect(res.status).toBe(403);
    expect((await res.json()).error.message).toMatch(/paid plan/);
  });

  it("locks a rate-limited account and uses the next", async () => {
    upstream({ http: 429 }, ready);
    expect((await post()).status).toBe(200);
    expect(mocks.markAccountUnavailable).toHaveBeenCalledWith("a", 429, "nope", "codex", "sound");
  });

  it("lets a browser read the reply when every account is locked", async () => {
    mocks.getProviderCredentials.mockResolvedValue({ allRateLimited: true, retryAfter: new Date(Date.now() + 60_000).toISOString(), retryAfterHuman: "reset after 1m" });
    const res = await post();
    expect(res.ok).toBe(false);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("refreshes a rejected token, saves it, and sends again", async () => {
    mocks.refreshCredentials.mockResolvedValue({ accessToken: "fresh" });
    upstream({ http: 401 }, ready);
    expect((await post()).status).toBe(200);
    expect(calls[1].headers.Authorization).toBe("Bearer fresh");
    expect(mocks.updateProviderCredentials).toHaveBeenCalledWith("a", { accessToken: "fresh" });
  });

  it.each([
    [{ prompt: " " }], [{ seconds: 181 }], [{ seconds: "5" }], [{ response_format: "mp3" }], [{ model: "openai/x" }], [{ model: "cx/gpt-5.5" }], [{ voice_id: 5 }],
  ])("refuses %j before reaching ChatGPT", async (body) => {
    expect((await post(body)).status).toBe(400);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("refuses a download longer than Sound declared", async () => {
    const short = structuredClone(ready);
    short.content[1].size = WAV.length - 4;
    upstream(short);
    expect((await post()).status).toBe(502);
  });

  it("refuses a download link outside OpenAI's file hosts", async () => {
    const elsewhere = structuredClone(ready);
    elsewhere.content[1]._meta["openai/downloadUrl"] = "https://oaiusercontent.com.example.com/x";
    upstream(elsewhere);
    expect((await post()).status).toBe(502);
    expect(calls).toHaveLength(1);
  });
});
