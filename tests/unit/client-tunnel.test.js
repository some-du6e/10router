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
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-client-tunnel-"));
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

async function setup({ providers = ["claude", "antigravity", "kiro", "anthropic"], settings = null, catalogIds = [] } = {}) {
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

const ANTIGRAVITY_HEADERS = {
  "user-agent": "antigravity/cli/1.5.25 (aidev_client; os_type=linux; arch=amd64; auth_method=gateway)",
};

describe("Client-only tunnels (Claude Code + Antigravity, default-on)", () => {
  it("defaults both claudeCodeTunnelOnly and antigravityTunnelOnly to true in settingsRepo", async () => {
    const { getSettings } = await import("@/lib/db/repos/settingsRepo.js");
    const settings = await getSettings();
    expect(settings.claudeCodeTunnelOnly).toBe(true);
    expect(settings.antigravityTunnelOnly).toBe(true);
  });

  it("allows genuine Claude Code clients on /v1/messages to use cc/* and claude/*, but blocks them from ag/*", async () => {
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

    // Claude Code client is NOT an Antigravity client -> blocked from ag/*
    const res3 = await handleChat(
      makeRequest("/v1/messages", {
        model: "ag/gemini-4-neon",
        max_tokens: 32,
        messages: [{ role: "user", content: "hi" }],
      }, CLAUDE_CODE_HEADERS),
    );
    expect(res3.status).toBe(403);
    const body3 = await res3.json();
    expect(body3.type).toBe("error");
    expect(body3.error?.message).toContain("Antigravity tunnel is enabled");

    expect(coreCalls.calls.map((c) => `${c.provider}/${c.model}`)).toEqual([
      "claude/claude-opus-5-5",
      "claude/claude-sonnet-5",
    ]);
  });

  it("allows genuine Antigravity clients to use ag/* and antigravity/*, but blocks them from cc/*", async () => {
    const { handleChat } = await setup();

    const res1 = await handleChat(
      makeRequest("/v1/chat/completions", {
        model: "ag/gemini-4-neon",
        messages: [{ role: "user", content: "hi" }],
      }, ANTIGRAVITY_HEADERS),
    );
    expect(res1.status).toBe(200);

    const res2 = await handleChat(
      makeRequest("/v1/chat/completions", {
        model: "antigravity/claude-sonnet-5-5",
        userAgent: "antigravity",
        messages: [{ role: "user", content: "hi" }],
      }, {}),
    );
    expect(res2.status).toBe(200);

    // Antigravity client is NOT a Claude Code client -> blocked from cc/*
    const res3 = await handleChat(
      makeRequest("/v1/chat/completions", {
        model: "cc/claude-opus-5-5",
        messages: [{ role: "user", content: "hi" }],
      }, ANTIGRAVITY_HEADERS),
    );
    expect(res3.status).toBe(403);
    const body3 = await res3.json();
    expect(body3.error?.code).toBe("claude_code_tunnel_only");

    expect(coreCalls.calls.map((c) => `${c.provider}/${c.model}`)).toEqual([
      "antigravity/gemini-4-neon",
      "antigravity/claude-sonnet-5-5",
    ]);
  });

  it("blocks non-matching clients from both cc/* and ag/* with 403 without locking accounts", async () => {
    const { db, handleChat } = await setup();

    const openAiCc = await handleChat(
      makeRequest("/v1/chat/completions", {
        model: "cc/claude-opus-5-5",
        messages: [{ role: "user", content: "hi" }],
      }, { "user-agent": "OpenAI/JS 4.0.0" }),
    );
    expect(openAiCc.status).toBe(403);
    expect((await openAiCc.json()).error?.code).toBe("claude_code_tunnel_only");

    const openAiAg = await handleChat(
      makeRequest("/v1/chat/completions", {
        model: "ag/gemini-4-neon",
        messages: [{ role: "user", content: "hi" }],
      }, { "user-agent": "OpenAI/JS 4.0.0" }),
    );
    expect(openAiAg.status).toBe(403);
    const agBody = await openAiAg.json();
    expect(agBody.error?.code).toBe("antigravity_tunnel_only");
    expect(agBody.error?.message).toContain("Antigravity tunnel is enabled");

    const anthropicSdkCc = await handleChat(
      makeRequest("/v1/messages", {
        model: "cc/claude-opus-5-5",
        max_tokens: 32,
        messages: [{ role: "user", content: "hi" }],
      }, { "user-agent": "Anthropic/JS 0.50.0", "anthropic-version": "2023-06-01" }),
    );
    expect(anthropicSdkCc.status).toBe(403);
    const anthropicBody = await anthropicSdkCc.json();
    expect(anthropicBody.type).toBe("error");
    expect(anthropicBody.error?.type).toBe("permission_error");
    expect(anthropicBody.error?.message).toContain("Claude Code tunnel is enabled");

    expect(coreCalls.calls).toHaveLength(0);
    for (const p of ["claude", "antigravity"]) {
      const conns = await db.getProviderConnections({ provider: p });
      expect(conns[0].rateLimitedUntil ?? null).toBeNull();
      expect(conns[0].lastError ?? null).toBeNull();
    }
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

  it("does not block anthropic API key or other providers for arbitrary clients", async () => {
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

  it("skips cc/* and ag/* in user combos for non-matching clients and falls back cleanly", async () => {
    const { db, handleChat } = await setup();
    await db.createCombo({
      name: "opus-mix",
      models: ["cc/claude-opus-5-5", "ag/claude-opus-5-5", "kr/claude-opus-5-5"],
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

  it("routes a mixed [cc/*, ag/*] combo to each native client and blocks non-native clients with 403", async () => {
    const { db, handleChat } = await setup();
    await db.createCombo({
      name: "tunnel-only-mix",
      models: ["cc/claude-opus-5-5", "ag/claude-opus-5-5"],
    });

    // Cursor gets 403 naming both tunnels.
    const cursorRes = await handleChat(
      makeRequest("/v1/chat/completions", {
        model: "tunnel-only-mix",
        messages: [{ role: "user", content: "hi" }],
      }, { "user-agent": "cursor/1.0" }),
    );
    expect(cursorRes.status).toBe(403);
    expect((await cursorRes.json()).error?.code).toBe("client_tunnel_only");

    // Antigravity client skips cc/* and uses ag/*.
    const agRes = await handleChat(
      makeRequest("/v1/chat/completions", {
        model: "tunnel-only-mix",
        messages: [{ role: "user", content: "hi" }],
      }, ANTIGRAVITY_HEADERS),
    );
    expect(agRes.status).toBe(200);

    // Claude Code client uses cc/*.
    const ccRes = await handleChat(
      makeRequest("/v1/messages", {
        model: "tunnel-only-mix",
        max_tokens: 32,
        messages: [{ role: "user", content: "hi" }],
      }, CLAUDE_CODE_HEADERS),
    );
    expect(ccRes.status).toBe(200);

    expect(coreCalls.calls.map((c) => `${c.provider}/${c.model}`)).toEqual([
      "antigravity/claude-opus-5-5",
      "claude/claude-opus-5-5",
    ]);
  });

  it("preserves the remaining provider's real status code when tunnel targets are skipped in a combo", async () => {
    const { db, handleChat } = await setup();
    await db.createCombo({
      name: "opus-mix-429",
      models: ["cc/claude-opus-5-5", "ag/claude-opus-5-5", "kr/claude-opus-5-5"],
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

  it("skips cc/* and ag/* in auto combos for non-native clients and returns 403 if only tunnel providers serve the model", async () => {
    const { handleChat } = await setup({
      catalogIds: [
        "kr/claude-opus-5.5",
        "cc/claude-opus-5-5",
        "ag/claude-opus-5-5",
        "cc/claude-haiku-5-5",
        "ag/gemini-4-neon",
      ],
    });

    const res1 = await handleChat(
      makeRequest("/v1/chat/completions", {
        model: "claude-opus-5-5",
        messages: [{ role: "user", content: "hi" }],
      }, { "user-agent": "cursor/1.0" }),
    );
    expect(res1.status).toBe(200);
    expect(coreCalls.calls.map((c) => c.provider)).toEqual(["kiro"]);

    const res2 = await handleChat(
      makeRequest("/v1/chat/completions", {
        model: "claude-haiku-5-5",
        messages: [{ role: "user", content: "hi" }],
      }, { "user-agent": "cursor/1.0" }),
    );
    expect(res2.status).toBe(403);
    expect((await res2.json()).error?.code).toBe("claude_code_tunnel_only");

    const res3 = await handleChat(
      makeRequest("/v1/chat/completions", {
        model: "gemini-4-neon",
        messages: [{ role: "user", content: "hi" }],
      }, { "user-agent": "cursor/1.0" }),
    );
    expect(res3.status).toBe(403);
    expect((await res3.json()).error?.code).toBe("antigravity_tunnel_only");
    expect(coreCalls.calls).toHaveLength(1);
  });

  it("allows non-native clients independently when each tunnel setting is disabled", async () => {
    const { handleChat } = await setup({
      settings: { claudeCodeTunnelOnly: false, antigravityTunnelOnly: true },
    });

    const ccRes = await handleChat(
      makeRequest("/v1/chat/completions", {
        model: "cc/claude-opus-5-5",
        messages: [{ role: "user", content: "hi" }],
      }, { "user-agent": "cursor/1.0" }),
    );
    expect(ccRes.status).toBe(200);

    const agBlocked = await handleChat(
      makeRequest("/v1/chat/completions", {
        model: "ag/gemini-4-neon",
        messages: [{ role: "user", content: "hi" }],
      }, { "user-agent": "cursor/1.0" }),
    );
    expect(agBlocked.status).toBe(403);
  });

  it("allows non-native clients on ag/* when antigravityTunnelOnly is disabled", async () => {
    const { handleChat } = await setup({
      settings: { antigravityTunnelOnly: false },
    });

    const agRes = await handleChat(
      makeRequest("/v1/chat/completions", {
        model: "ag/gemini-4-neon",
        messages: [{ role: "user", content: "hi" }],
      }, { "user-agent": "cursor/1.0" }),
    );
    expect(agRes.status).toBe(200);
    expect(coreCalls.calls.map((c) => `${c.provider}/${c.model}`)).toEqual(["antigravity/gemini-4-neon"]);
  });

  it("validates claudeCodeTunnelOnly and antigravityTunnelOnly as booleans in PATCH /api/settings", async () => {
    await setup();
    const { PATCH, GET } = await import("@/app/api/settings/route.js");

    expect((await PATCH(makeRequest("/api/settings", { claudeCodeTunnelOnly: "no" }))).status).toBe(400);
    expect((await PATCH(makeRequest("/api/settings", { antigravityTunnelOnly: 0 }))).status).toBe(400);

    const ok = await PATCH(makeRequest("/api/settings", { claudeCodeTunnelOnly: false, antigravityTunnelOnly: false }));
    expect(ok.status).toBe(200);
    const saved = await ok.json();
    expect(saved.claudeCodeTunnelOnly).toBe(false);
    expect(saved.antigravityTunnelOnly).toBe(false);

    const read = await (await GET()).json();
    expect(read.claudeCodeTunnelOnly).toBe(false);
    expect(read.antigravityTunnelOnly).toBe(false);
  });

  it("replaces a tunnel-blocked fusion judge with an eligible panel model instead of failing 403", async () => {
    const { db, handleChat } = await setup({
      settings: {
        comboStrategies: {
          "fusion-blocked-judge": {
            fallbackStrategy: "fusion",
            judgeModel: "cc/claude-opus-5-5",
          },
        },
      },
    });
    await db.createCombo({
      name: "fusion-blocked-judge",
      models: ["kiro/claude-opus-5-5", "anthropic/claude-opus-5-5"],
    });

    const res = await handleChat(
      makeRequest("/v1/chat/completions", {
        model: "fusion-blocked-judge",
        messages: [{ role: "user", content: "hi" }],
      }, { "user-agent": "cursor/1.0" }),
    );
    expect(res.status).toBe(200);
    expect(coreCalls.calls.every((c) => c.provider !== "claude")).toBe(true);
  });

  it("preserves the structured 403 tunnel refusal envelope through parent fallback and fusion combos", async () => {
    const { db, handleChat } = await setup({
      settings: {
        comboStrategies: {
          "outer-fusion": { fallbackStrategy: "fusion" },
        },
      },
    });
    await db.createCombo({ name: "inner-cc", models: ["cc/claude-opus-5-5"] });
    await db.createCombo({ name: "outer-fallback", models: ["inner-cc"] });
    await db.createCombo({ name: "outer-fusion", models: ["inner-cc"] });

    // Parent fallback combo on OpenAI format preserves code & type.
    const fbOpenAi = await handleChat(
      makeRequest("/v1/chat/completions", {
        model: "outer-fallback",
        messages: [{ role: "user", content: "hi" }],
      }, { "user-agent": "cursor/1.0" }),
    );
    expect(fbOpenAi.status).toBe(403);
    const fbOpenAiBody = await fbOpenAi.json();
    expect(fbOpenAiBody.error?.code).toBe("claude_code_tunnel_only");
    expect(fbOpenAiBody.error?.type).toBe("permission_error");

    // Parent fallback combo on /v1/messages preserves Anthropic envelope.
    const fbClaude = await handleChat(
      makeRequest("/v1/messages", {
        model: "outer-fallback",
        max_tokens: 32,
        messages: [{ role: "user", content: "hi" }],
      }, { "user-agent": "Anthropic/JS 0.50.0", "anthropic-version": "2023-06-01" }),
    );
    expect(fbClaude.status).toBe(403);
    const fbClaudeBody = await fbClaude.json();
    expect(fbClaudeBody.type).toBe("error");
    expect(fbClaudeBody.error?.type).toBe("permission_error");

    // Parent fusion combo of tunnel-blocked nested combos returns 403, not 503.
    const fusRes = await handleChat(
      makeRequest("/v1/chat/completions", {
        model: "outer-fusion",
        messages: [{ role: "user", content: "hi" }],
      }, { "user-agent": "cursor/1.0" }),
    );
    expect(fusRes.status).toBe(403);
    const fusBody = await fusRes.json();
    expect(fusBody.error?.code).toBe("claude_code_tunnel_only");
    expect(coreCalls.calls).toHaveLength(0);
  });
});
