// An upstream that answers 200 and then streams an error before any content
// has failed: account cooldown, next combo model, a real error if all fail.
// Runs the real path (handleChat → combo → accounts in a temporary database →
// chatCore → executor); only the upstream HTTP call is stubbed.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-stream-opening-"));
const originalDataDir = process.env.DATA_DIR;
process.env.DATA_DIR = tempDir;
delete global._dbAdapter;

const fetchMock = vi.hoisted(() => vi.fn());
const combos = vi.hoisted(() => new Map());
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: (...a) => fetchMock(...a) }));
vi.mock("@/sse/services/model.js", () => ({
  getModelInfo: async (m) => (m.includes("/") ? { provider: m.split("/")[0], model: m.split("/")[1] } : { provider: null, model: m }),
  getComboModels: async (m) => combos.get(m) ?? null,
  comboLookupName: (name) => name,
}));

const db = await import("@/lib/db/index.js");
const { handleChat } = await import("@/sse/handlers/chat.js");
const { readStreamOpening, retryDelayMs } = await import("open-sse/utils/streamOpening.js");
const { respondWithEarlyHeaders } = await import("open-sse/utils/earlyHeaders.js");

const LIMIT = "Daily IP request limit reached (10/day). Try again in 69522s.";
// The body the live gateway was sent, byte for byte.
const LIMIT_BODY = `: connected\n\n: gate 61ms\n\ndata: {"error":{"message":"${LIMIT}","type":"invalid_request_error"}}\n\ndata: [DONE]\n\n`;

const encoder = new TextEncoder();
const data = (obj) => `data: ${JSON.stringify(obj)}\n\n`;
const chunk = (delta, finish = null) => data({ id: "chatcmpl-test", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta, finish_reason: finish }] });
const HEALTHY = `${chunk({ role: "assistant", content: "" })}${chunk({ content: "hello" })}${chunk({}, "stop")}data: [DONE]\n\n`;
const SSE = { status: 200, headers: { "content-type": "text/event-stream" } };
const sse = (text) => new Response(text, SSE);

/** A stream the test feeds by hand. */
function openSse() {
  let ctrl;
  const state = { cancelled: false };
  const body = new ReadableStream({ start(c) { ctrl = c; }, cancel() { state.cancelled = true; } });
  return { response: new Response(body, SSE), state, push: (text) => ctrl.enqueue(encoder.encode(text)), close: () => ctrl.close(), error: (e) => ctrl.error(e) };
}

let seq = 0;
let providers;
const providerId = (i) => `openai-compatible-chat-opening-${seq}-${i}`;

beforeAll(() => db.updateSettings({ requireApiKey: false, limitHoldEnabled: false }));
afterAll(() => {
  try { global._dbAdapter?.instance?.close?.(); } catch {}
  delete global._dbAdapter;
  fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});
beforeEach(async () => {
  seq++;
  fetchMock.mockReset();
  combos.clear();
  providers = [providerId(1), providerId(2), providerId(3)];
  for (const [i, provider] of providers.entries()) {
    await db.createProviderConnection({
      provider, authType: "apikey", name: "key", apiKey: "placeholder", priority: 1, isActive: true,
      providerSpecificData: { baseUrl: `https://up${i + 1}.example.test/v1` },
    });
  }
  combos.set("neon", providers.map((p) => `${p}/m`));
});

// replies: one per upstream (up1, up2, up3), as a function making its Response.
function upstreams(...replies) {
  fetchMock.mockImplementation(async (url) => replies[Number(/up(\d)\./.exec(String(url))[1]) - 1]());
}
const called = () => fetchMock.mock.calls.map(([url]) => /up\d/.exec(String(url))[0]);
const chat = (body = {}, options = { earlyHeaders: true }) => handleChat(new Request("http://localhost/v1/chat/completions", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ model: "neon", stream: true, messages: [{ role: "user", content: "reply with just: hi" }], ...body }),
}), null, options);
const lockMs = async (provider) => {
  const [conn] = await db.getProviderConnections({ provider });
  return new Date(conn.modelLock_m || 0).getTime() - Date.now();
};

const quota429 = () => new Response(JSON.stringify({ error: { message: "quota" } }), { status: 429, headers: { "content-type": "application/json" } });

describe("an error streamed before any content", () => {
  it("moves the combo on to the next model and cools the account down", async () => {
    upstreams(quota429, () => sse(LIMIT_BODY), () => sse(HEALTHY));
    const res = await chat();
    const text = await res.text();

    expect(called()).toEqual(["up1", "up2", "up3"]);
    expect(res.status).toBe(200);
    expect(text).toContain("hello");
    expect(text).not.toContain("Daily IP");
    // "Try again in 69522s", under the 30-minute cap on reported resets.
    expect(await lockMs(providers[1])).toBeGreaterThan(29 * 60_000);
    expect(await lockMs(providers[1])).toBeLessThanOrEqual(30 * 60_000);
    expect(await lockMs(providers[2])).toBeLessThanOrEqual(0);
  });

  it("answers with the error's status and message when every model fails", async () => {
    upstreams(() => sse(LIMIT_BODY), () => sse(LIMIT_BODY), () => sse(LIMIT_BODY));
    const res = await chat();
    expect(called()).toEqual(["up1", "up2", "up3"]);
    expect(res.status).toBe(429);
    expect((await res.json()).error.message).toContain(LIMIT);
  });

  it("falls back for a client that gets no early headers, too", async () => {
    upstreams(() => sse(LIMIT_BODY), () => sse(HEALTHY), () => sse(HEALTHY));
    expect(await (await chat({}, {})).text()).toContain("hello");
    expect(called()).toEqual(["up1", "up2"]);
  });

  it("falls back when the connection breaks before any content", async () => {
    upstreams(() => {
      const up = openSse();
      up.push(": connected\n\n");
      setTimeout(() => up.error(new Error("socket hang up")), 5);
      return up.response;
    }, () => sse(HEALTHY), () => sse(HEALTHY));
    expect(await (await chat()).text()).toContain("hello");
    expect(called()).toEqual(["up1", "up2"]);
  });
});

describe("a stream that ends without content", () => {
  it("falls back", async () => {
    upstreams(() => sse(`: connected\n\n${chunk({ role: "assistant" })}`), () => sse(HEALTHY), () => sse(HEALTHY));
    expect(await (await chat()).text()).toContain("hello");
    expect(called()).toEqual(["up1", "up2"]);
  });
});

describe("a retry after a token refresh", () => {
  it("reports the error the retry streamed, not the 401 before it", async () => {
    const { handleChatCore } = await import("open-sse/handlers/chatCore.js");
    const { getExecutor } = await import("open-sse/executors/index.js");
    const refresh = vi.spyOn(getExecutor(providers[0]), "refreshCredentials").mockResolvedValue({ accessToken: "new" });
    fetchMock.mockResolvedValueOnce(new Response("{}", { status: 401 })).mockResolvedValueOnce(sse(LIMIT_BODY));
    const result = await handleChatCore({
      body: { model: "m", stream: true, messages: [{ role: "user", content: "hi" }] },
      modelInfo: { provider: providers[0], model: "m" },
      credentials: { accessToken: "old", providerSpecificData: { baseUrl: "https://up1.example.test/v1" } },
    });
    refresh.mockRestore();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ success: false, status: 429 });
    expect(result.error).toContain(LIMIT);
  });
});

describe("a stream whose content has started", () => {
  it("reaches the client before the upstream finishes, and an error then is not retried", async () => {
    const up = openSse();
    upstreams(() => up.response, () => sse(HEALTHY), () => sse(HEALTHY));
    up.push(`: connected\n\n${chunk({ role: "assistant" })}${chunk({ content: "partial" })}`);
    const res = await chat();
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (!text.includes("partial")) text += decoder.decode((await reader.read()).value);
    expect(text).not.toContain(LIMIT);

    up.push(LIMIT_BODY);
    up.close();
    for (let r = await reader.read(); !r.done; r = await reader.read()) text += decoder.decode(r.value);
    expect(text).toContain(LIMIT);
    expect(called()).toEqual(["up1"]);
  });
});

describe("readStreamOpening", () => {
  const open = (text, options) => readStreamOpening(sse(text), options);

  it("passes a healthy stream on byte for byte, split anywhere", async () => {
    const text = `: connected\r\n\r\n${chunk({ role: "assistant" })}${chunk({ content: "héllo" })}data: [DONE]\n\n`;
    const bytes = encoder.encode(text);
    const body = new ReadableStream({ start(c) { for (const b of bytes) c.enqueue(new Uint8Array([b])); c.close(); } });
    const res = await readStreamOpening(new Response(body, SSE));
    expect(await res.text()).toBe(text);
  });

  it("reads an error split across chunks, and one with no newline after it", async () => {
    const bytes = encoder.encode(LIMIT_BODY);
    const body = new ReadableStream({ start(c) { for (const b of bytes) c.enqueue(new Uint8Array([b])); c.close(); } });
    expect((await readStreamOpening(new Response(body, SSE))).status).toBe(429);
    expect((await open('data: {"error":{"message":"boom"}}')).status).toBe(502);
  });

  it.each([
    ["Claude", 'event: message_start\ndata: {"type":"message_start","message":{}}\n\nevent: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n', 503],
    ["Gemini", data({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Out of quota" } }), 429],
    ["Responses", data({ type: "response.created", response: {} }) + data({ type: "response.failed", response: { error: { code: "server_error", message: "x" } } }), 502],
    ["a role-only chunk first", chunk({ role: "assistant", content: "" }) + data({ error: { message: "bad key", code: "invalid_api_key" } }), 401],
    ["Responses, after empty items", data({ type: "response.output_item.added", item: { type: "reasoning", summary: [] } })
      + data({ type: "response.output_item.added", item: { type: "message", content: [] } })
      + data({ type: "response.content_part.added", part: { type: "output_text", text: "" } })
      + data({ type: "response.failed", response: { error: { code: "rate_limit_exceeded", message: "x" } } }), 429],
    ["a prompt too long", data({ error: { type: "invalid_request_error", message: "input tokens exceed the context window" } }), 400],
    ["a bare string", data({ error: "nope" }), 502],
  ])("knows the error of %s", async (_name, text, status) => {
    expect((await open(text)).status).toBe(status);
  });

  it.each([
    ["reasoning", chunk({ reasoning_content: "hm" })],
    ["a tool call", chunk({ tool_calls: [{ index: 0, function: { name: "f" } }] })],
    ["a Responses function call", data({ type: "response.output_item.added", item: { type: "function_call", name: "f" } })],
    ["an unfamiliar event", data({ something: 1 })],
    ["Codex's own context_length_exceeded", data({ type: "response.failed", response: { error: { code: "context_length_exceeded" } } })],
  ])("takes %s as content", async (_name, text) => {
    const res = await open(text + LIMIT_BODY);
    expect(res.ok).toBe(true);
    expect(await res.text()).toBe(text + LIMIT_BODY);
  });

  it("lets a quiet stream through after holdMs without losing the read in flight", async () => {
    const up = openSse();
    up.push(": connected\n\n");
    const res = await readStreamOpening(up.response, { holdMs: 20 });
    up.push(HEALTHY);
    up.close();
    expect(await res.text()).toBe(`: connected\n\n${HEALTHY}`);
  });

  it("fails a stream that goes silent, and stops when the client leaves", async () => {
    const silent = openSse();
    await expect(readStreamOpening(silent.response, { stallMs: 20 })).rejects.toThrow("stalled");
    expect(silent.state.cancelled).toBe(true);

    const left = openSse();
    const abort = new AbortController();
    const reading = readStreamOpening(left.response, { signal: abort.signal });
    abort.abort();
    await expect(reading).rejects.toMatchObject({ name: "AbortError" });
    expect(left.state.cancelled).toBe(true);
  });

  it("keeps early headers and keepalives going while it waits", async () => {
    const up = openSse();
    const res = await respondWithEarlyHeaders({ run: () => readStreamOpening(up.response), sourceFormat: "openai", delayMs: 10, keepaliveMs: 10 });
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    for (let i = 0; i < 3; i++) expect(decoder.decode((await reader.read()).value)).toBe(": keepalive\n\n");
    up.push(HEALTHY);
    up.close();
    let text = "";
    for (let r = await reader.read(); !r.done; r = await reader.read()) text += decoder.decode(r.value);
    expect(text).toContain("hello");
  });
});

describe("retryDelayMs", () => {
  it.each([
    [LIMIT, 69_522_000], ["Please try again in 6m0s.", 360_000], ["retry after 2 minutes", 120_000],
    ["Try again in 1h 30m", 5_400_000], ["try again in 250ms", 250], ["try again later", null],
  ])("%s", (text, ms) => expect(retryDelayMs(text)).toBe(ms));
});
