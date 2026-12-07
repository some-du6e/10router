import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const coreCalls = vi.hoisted(() => ({ calls: [], results: [] }));
const catalog = vi.hoisted(() => ({ ids: [] }));

vi.mock("open-sse/handlers/chatCore.js", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    handleChatCore: async (args) => {
      coreCalls.calls.push({
        provider: args.modelInfo?.provider,
        model: args.modelInfo?.model,
        userAgent: args.userAgent,
      });
      if (coreCalls.results.length > 0) return coreCalls.results.shift();
      return {
        success: true,
        status: 200,
        response: Response.json({
          id: "msg_test",
          type: "message",
          role: "assistant",
          content: [{ type: "text", text: `ok:${args.modelInfo?.provider}/${args.modelInfo?.model}` }],
        }),
      };
    },
  };
});

vi.mock("@/app/api/v1/models/route.js", () => ({
  buildModelsList: async () => catalog.ids.map((id) => ({ id, object: "model", owned_by: id.split("/")[0] })),
}));

let tempDir;
const originalDataDir = process.env.DATA_DIR;

beforeEach(() => {
  coreCalls.calls = [];
  coreCalls.results = [];
  catalog.ids = [];
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-cc-tunnel-"));
  process.env.DATA_DIR = tempDir;
  delete global._dbAdapter;
  delete global._settingsCache;
  delete global._autoComboCatalog;
  vi.resetModules();
});

afterEach(() => {
  try { global._dbAdapter?.instance?.close?.(); } catch {}
  delete global._dbAdapter;
  delete global._settingsCache;
  delete global._autoComboCatalog;
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

async function setup({ providers = ["claude", "kiro", "anthropic"], settings = null, catalogIds = [] } = {}) {
  catalog.ids = catalogIds;
  const db = await import("@/lib/localDb.js");
  await db.updateSettings({ requireApiKey: false, ...(settings || {}) });
  for (const provider of providers) {
    await db.createProviderConnection({
      provider,
      authType: provider === "anthropic" ? "apikey" : "oauth",
      name: `${provider}-acct`,
      apiKey: provider === "anthropic" ? "sk-ant-test" : undefined,
      accessToken: provider === "anthropic" ? undefined : "tok-test",
      isActive: true,
    });
  }
  if (catalogIds.length > 0) {
    const auto = await import("@/sse/services/autoCombo.ts");
    await auto.warmAutoComboCatalog();
  }
  const { handleChat } = await import("@/sse/handlers/chat.ts");
  return { db, handleChat };
}

function makeRequest(endpoint, body, headers = {}) {
  return new Request(`http://localhost:20128${endpoint}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

const CLAUDE_CODE_HEADERS = {
  "user-agent": "claude-cli/2.1.337 (external, cli)",
  "x-app": "cli",
  "anthropic-version": "2023-06-01",
};

describe("Claude Code tunnel (default-on)", () => {
  it("defaults claudeCodeTunnelOnly to true in settingsRepo", async () => {
    const { getSettings } = await import("@/lib/db/repos/settingsRepo.js");
    const settings = await getSettings();
    expect(settings.claudeCodeTunnelOnly).toBe(true);
  });

  it("allows genuine Claude Code clients on /v1/messages to use cc/* and claude/*", async () => {
    const { handleChat } = await setup();

    const res1 = await handleChat(
      makeRequest("/v1/messages", {
        model: "cc/claude-opus-5-5",
        max_tokens: 32,
        messages: [{ role: "user", content: "hi" }],
      }, CLAUDE_CODE_HEADERS),
    );
    expect(res1.status).toBe(200);

    const res2 = await handleChat(
      makeRequest("/v1/messages", {
        model: "claude/claude-sonnet-5",
        max_tokens: 32,
        messages: [{ role: "user", content: "hi" }],
      }, { ...CLAUDE_CODE_HEADERS, "x-app": "cli-bg" }),
    );
    expect(res2.status).toBe(200);
    expect(coreCalls.calls.map((c) => `${c.provider}/${c.model}`)).toEqual([
      "claude/claude-opus-5-5",
      "claude/claude-sonnet-5",
    ]);
  });

  it("blocks non-Claude-Code clients on /v1/chat/completions and /v1/messages with 403 without locking accounts", async () => {
    const { db, handleChat } = await setup();

    const openAiRes = await handleChat(
      makeRequest("/v1/chat/completions", {
        model: "cc/claude-opus-5-5",
        messages: [{ role: "user", content: "hi" }],
      }, { "user-agent": "OpenAI/JS 4.0.0" }),
    );
    expect(openAiRes.status).toBe(403);
    const openAiBody = await openAiRes.json();
    expect(openAiBody.error?.code).toBe("claude_code_tunnel_only");
    expect(openAiBody.error?.message).toContain("Claude Code tunnel is enabled");

    const anthropicSdkRes = await handleChat(
      makeRequest("/v1/messages", {
        model: "cc/claude-opus-5-5",
        max_tokens: 32,
        messages: [{ role: "user", content: "hi" }],
      }, { "user-agent": "Anthropic/JS 0.50.0", "anthropic-version": "2023-06-01" }),
    );
    expect(anthropicSdkRes.status).toBe(403);
    const anthropicBody = await anthropicSdkRes.json();
    expect(anthropicBody.type).toBe("error");
    expect(anthropicBody.error?.type).toBe("permission_error");
    expect(anthropicBody.error?.message).toContain("Claude Code tunnel is enabled");

    // Never reached handleChatCore and never locked or errored the Claude account.
    expect(coreCalls.calls).toHaveLength(0);
    const conns = await db.getProviderConnections({ provider: "claude" });
    expect(conns[0].rateLimitedUntil ?? null).toBeNull();
    expect(conns[0].lastError ?? null).toBeNull();
  });

  it("blocks claude-cli user-agent when request is OpenAI format (/v1/chat/completions)", async () => {
    const { handleChat } = await setup();

    const res = await handleChat(
      makeRequest("/v1/chat/completions", {
        model: "cc/claude-opus-5-5",
        messages: [{ role: "user", content: "hi" }],
      }, CLAUDE_CODE_HEADERS),
    );
    expect(res.status).toBe(403);
    expect(coreCalls.calls).toHaveLength(0);
  });

  it("does not block anthropic API key or other providers for non-Claude-Code clients", async () => {
    const { handleChat } = await setup();

    const res = await handleChat(
      makeRequest("/v1/chat/completions", {
        model: "anthropic/claude-opus-5-5",
        messages: [{ role: "user", content: "hi" }],
      }, { "user-agent": "curl/8.5.0" }),
    );
    expect(res.status).toBe(200);
    expect(coreCalls.calls).toHaveLength(1);
    expect(coreCalls.calls[0].provider).toBe("anthropic");
  });

  it("skips cc/* in user combos for non-Claude-Code clients and falls back cleanly", async () => {
    const { db, handleChat } = await setup();
    await db.createCombo({
      name: "opus-mix",
      models: ["cc/claude-opus-5-5", "kr/claude-opus-5-5"],
    });

    const res = await handleChat(
      makeRequest("/v1/chat/completions", {
        model: "opus-mix",
        messages: [{ role: "user", content: "hi" }],
      }, { "user-agent": "cursor/1.0" }),
    );
    expect(res.status).toBe(200);
    expect(coreCalls.calls.map((c) => `${c.provider}/${c.model}`)).toEqual(["kiro/claude-opus-5-5"]);
  });

  it("preserves the remaining provider's real status code when cc/* is skipped in a combo", async () => {
    const { db, handleChat } = await setup();
    await db.createCombo({
      name: "opus-mix-429",
      models: ["cc/claude-opus-5-5", "kr/claude-opus-5-5"],
    });
    coreCalls.results.push({
      success: false,
      status: 429,
      error: "Kiro rate limit",
      response: Response.json({ error: { message: "Kiro rate limit" } }, { status: 429 }),
    });

    const res = await handleChat(
      makeRequest("/v1/chat/completions", {
        model: "opus-mix-429",
        messages: [{ role: "user", content: "hi" }],
      }, { "user-agent": "cursor/1.0" }),
    );
    expect(res.status).toBe(429);
    expect(coreCalls.calls.map((c) => c.provider)).toEqual(["kiro"]);
  });

  it("returns 403 when every member of a combo targets claude/cc", async () => {
    const { db, handleChat } = await setup();
    await db.createCombo({
      name: "cc-only",
      models: ["cc/claude-opus-5-5", "claude/claude-sonnet-5"],
    });

    const res = await handleChat(
      makeRequest("/v1/chat/completions", {
        model: "cc-only",
        messages: [{ role: "user", content: "hi" }],
      }, { "user-agent": "cursor/1.0" }),
    );
    expect(res.status).toBe(403);
    expect(coreCalls.calls).toHaveLength(0);
  });

  it("skips cc/* in auto combos for non-Claude-Code clients and returns 403 if only cc serves the model", async () => {
    const { handleChat } = await setup({
      catalogIds: ["kr/claude-opus-5.5", "cc/claude-opus-5-5", "cc/claude-haiku-5-5"],
    });

    // Multi-provider auto combo: skips cc and routes to kiro.
    const res1 = await handleChat(
      makeRequest("/v1/chat/completions", {
        model: "claude-opus-5-5",
        messages: [{ role: "user", content: "hi" }],
      }, { "user-agent": "cursor/1.0" }),
    );
    expect(res1.status).toBe(200);
    expect(coreCalls.calls.map((c) => c.provider)).toEqual(["kiro"]);

    // cc-only auto combo: returns 403 tunnel refusal.
    const res2 = await handleChat(
      makeRequest("/v1/chat/completions", {
        model: "claude-haiku-5-5",
        messages: [{ role: "user", content: "hi" }],
      }, { "user-agent": "cursor/1.0" }),
    );
    expect(res2.status).toBe(403);
    expect(coreCalls.calls).toHaveLength(1);
  });

  it("allows non-Claude-Code clients to use cc/* when claudeCodeTunnelOnly is disabled", async () => {
    const { handleChat } = await setup({ settings: { claudeCodeTunnelOnly: false } });

    const res = await handleChat(
      makeRequest("/v1/chat/completions", {
        model: "cc/claude-opus-5-5",
        messages: [{ role: "user", content: "hi" }],
      }, { "user-agent": "cursor/1.0" }),
    );
    expect(res.status).toBe(200);
    expect(coreCalls.calls.map((c) => `${c.provider}/${c.model}`)).toEqual(["claude/claude-opus-5-5"]);
  });

  it("validates claudeCodeTunnelOnly as a boolean in PATCH /api/settings", async () => {
    await setup();
    const { PATCH, GET } = await import("@/app/api/settings/route.js");

    const bad = await PATCH(makeRequest("/api/settings", { claudeCodeTunnelOnly: "no" }));
    expect(bad.status).toBe(400);

    const ok = await PATCH(makeRequest("/api/settings", { claudeCodeTunnelOnly: false }));
    expect(ok.status).toBe(200);
    expect((await ok.json()).claudeCodeTunnelOnly).toBe(false);

    const read = await GET();
    expect((await read.json()).claudeCodeTunnelOnly).toBe(false);
  });
});
