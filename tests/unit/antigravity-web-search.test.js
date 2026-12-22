// Antigravity's search_web in gateway mode, sent as agy 1.6 sends it (no
// `stream`, no Accept, no tools), through the real chat core and executor.
import { afterEach, describe, expect, it, vi } from "vitest";

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));
vi.mock("../../open-sse/utils/proxyFetch.js", async (importOriginal) => ({
  ...(await importOriginal()),
  default: fetchMock,
  proxyAwareFetch: fetchMock,
}));
vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
}));

const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");

const UA = "antigravity/cli/1.5.25 (aidev_client; os_type=darwin; arch=arm64; auth_method=gateway)";
const searchBody = () => ({
  model: "gemini-3.8-flash",
  messages: [
    { role: "system", content: [{ type: "text", text: "You are a search engine bot. You will be given a query from a user. You MUST perform a web search." }] },
    { role: "user", content: "jellyfin 401" },
  ],
  stream_options: { include_usage: true },
});
const REPLY = { response: { responseId: "r1", modelVersion: "gemini-3.8-flash", candidates: [{ content: { role: "model", parts: [{ text: "found it" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, totalTokenCount: 7 } } };

async function send(body, userAgent = UA) {
  const sent = [];
  fetchMock.mockImplementation(async (url, init) => {
    sent.push({ url: String(url), body: JSON.parse(Buffer.from(init.body).toString()) });
    return String(url).includes("streamGenerateContent")
      ? new Response(`data: ${JSON.stringify(REPLY)}\n\n`, { headers: { "content-type": "text/event-stream" } })
      : Response.json(REPLY);
  });
  const result = await handleChatCore({
    body,
    modelInfo: { provider: "antigravity", model: "gemini-3.8-flash" },
    credentials: { accessToken: "t", projectId: "p", connectionId: "c1" },
    clientRawRequest: { endpoint: "/v1/chat/completions", body, headers: { "user-agent": userAgent } },
    connectionId: "c1",
  });
  return { sent, response: result.response };
}

afterEach(() => fetchMock.mockReset());

describe("Antigravity web search through the gateway", () => {
  it("answers one JSON completion and searches with Google Search", async () => {
    const { sent, response } = await send(searchBody());
    expect(response.headers.get("content-type")).toContain("application/json");
    expect((await response.json()).choices[0].message.content).toBe("found it");
    expect(sent).toHaveLength(1);
    expect(sent[0].body.request.tools).toEqual([{ googleSearch: {} }]);
  });

  // What a fusion combo sends each panel model: tools stripped, stream: false.
  it.each([
    ["a fusion panel call", { stream: false, stream_options: undefined }],
    ["a caller that said tool_choice none", { tool_choice: "none" }],
  ])("adds no search tool for %s", async (_name, extra) => {
    const { sent, response } = await send({ ...searchBody(), ...extra });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect((await response.json()).choices[0].message.content).toBe("found it");
    expect(sent[0].body.request.tools).toBeUndefined();
  });

  it("leaves an ordinary Antigravity turn streaming, without a search tool", async () => {
    const body = { ...searchBody(), stream: true, messages: [{ role: "user", content: "hi" }] };
    const { sent, response } = await send(body);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    await response.text();
    expect(sent[0].body.request.tools).toBeUndefined();
  });

  it("changes nothing for another client sending the same body", async () => {
    const { sent, response } = await send(searchBody(), "some-app/1.0");
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    await response.text();
    expect(sent[0].body.request.tools).toBeUndefined();
  });
});
