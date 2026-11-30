import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { detectClientTool, isNativePassthrough } from "../../open-sse/utils/clientDetector.js";
import {
  applyAntigravityAdminSettings,
  buildAntigravityEnvSnippet,
  getAntigravityAdminSettingsPath,
  normalizeAntigravityGatewayUrl,
  parseAntigravityAdminSettings,
  resetAntigravityAdminSettings,
} from "../../src/lib/antigravityConfig.js";
import { KEEP_EXISTING_KEY } from "../../src/lib/cliTools/keepKey.js";

const mockState = vi.hoisted(() => ({
  adminPath: "",
  homeDir: "",
  apiKeys: [{ id: "key-1", key: "sk-10router-own-key", isActive: true }],
}));

vi.mock("@/lib/localDb", () => ({
  getApiKeys: vi.fn(async () => mockState.apiKeys),
  getSettings: vi.fn(async () => ({})),
}));

vi.mock("@/lib/tunnel/cloudflare/manager.js", () => ({
  getTunnelStatus: vi.fn(async () => ({ settingsEnabled: false, publicUrl: "", tunnelUrl: "" })),
}));

vi.mock("@/lib/antigravityConfig.js", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    getAntigravityAdminSettingsPath: (...args) =>
      mockState.adminPath || actual.getAntigravityAdminSettingsPath(...args),
    getAntigravityUserSettingsPath: (...args) =>
      mockState.homeDir
        ? path.join(mockState.homeDir, ".gemini", "antigravity-cli", "settings.json")
        : actual.getAntigravityUserSettingsPath(...args),
  };
});

describe("Antigravity client detection", () => {
  it("detects gateway-mode agy CLI user agents without breaking legacy body detection", () => {
    expect(
      detectClientTool(
        { "user-agent": "antigravity/cli/1.5.20 (aidev_client; os_type=linux; arch=amd64; auth_method=gateway)" },
        { model: "gemini-4-neon", messages: [{ role: "user", content: "hi" }] },
      ),
    ).toBe("antigravity");

    expect(detectClientTool({}, { userAgent: "antigravity" })).toBe("antigravity");
    expect(isNativePassthrough("antigravity", "antigravity")).toBe(true);
    expect(isNativePassthrough("antigravity", "openai")).toBe(false);
  });
});

describe("antigravityConfig helpers", () => {
  it("resolves OS-specific admin_settings.json paths", () => {
    expect(getAntigravityAdminSettingsPath("linux")).toBe("/etc/antigravity/admin_settings.json");
    expect(getAntigravityAdminSettingsPath("darwin")).toBe("/Library/Application Support/Antigravity/admin_settings.json");
    expect(getAntigravityAdminSettingsPath("win32", { ProgramData: "D:\\ProgramData" })).toBe(
      "D:\\ProgramData\\Antigravity\\admin_settings.json",
    );
  });

  it("normalizes gateway URLs for openai (/v1) and genai (/v1beta)", () => {
    expect(normalizeAntigravityGatewayUrl("https://10router.example.com", "openai")).toBe(
      "https://10router.example.com/v1",
    );
    expect(normalizeAntigravityGatewayUrl("https://10router.example.com/v1/", "openai")).toBe(
      "https://10router.example.com/v1",
    );
    expect(normalizeAntigravityGatewayUrl("https://10router.example.com/v1beta", "openai")).toBe(
      "https://10router.example.com/v1",
    );
    expect(normalizeAntigravityGatewayUrl("https://10router.example.com/v1", "genai")).toBe(
      "https://10router.example.com/v1beta",
    );
    expect(normalizeAntigravityGatewayUrl("https://10router.example.com", "genai")).toBe(
      "https://10router.example.com/v1beta",
    );
  });

  it("merges gateway and defaultModelId while preserving unrelated admin settings", () => {
    const existing = JSON.stringify({
      mcpAllowlist: ["github"],
      models: { list: [{ modelId: "custom-1" }] },
    });
    const next = applyAntigravityAdminSettings(existing, {
      baseUrl: "https://10router.example.com",
      apiKey: "sk-test-123",
      model: "gemini-4-neon",
      wireProtocol: "openai",
    });
    const parsed = JSON.parse(next);
    expect(parsed).toEqual({
      mcpAllowlist: ["github"],
      gateway: {
        enabled: true,
        url: "https://10router.example.com/v1",
        apiKey: "sk-test-123",
        wireProtocol: "openai",
      },
      models: {
        list: [{ modelId: "custom-1" }],
        defaultModelId: "gemini-4-neon",
      },
    });

    const reset = resetAntigravityAdminSettings(next);
    expect(reset.empty).toBe(false);
    expect(JSON.parse(reset.content)).toEqual({
      mcpAllowlist: ["github"],
      models: { list: [{ modelId: "custom-1" }] },
    });

    const resetOnlyGateway = resetAntigravityAdminSettings(
      applyAntigravityAdminSettings("", {
        baseUrl: "http://127.0.0.1:20128",
        apiKey: "sk-1",
        model: "gemini-4-neon",
      }),
    );
    expect(resetOnlyGateway).toEqual({ content: null, empty: true });
  });

  it("builds shell-escaped AGY_LLM_GATEWAY_* export snippets", () => {
    const snippet = buildAntigravityEnvSnippet({
      baseUrl: "https://10router.example.com",
      apiKey: "sk-abc'123",
      wireProtocol: "openai",
      models: "gemini-4-neon,claude-opus-5-5",
      tierPro: "gemini-4-neon",
    });
    expect(snippet).toContain("export AGY_LLM_GATEWAY_URL='https://10router.example.com/v1'");
    expect(snippet).toContain("export AGY_LLM_GATEWAY_API_KEY='sk-abc'\\''123'");
    expect(snippet).toContain("export AGY_LLM_GATEWAY_WIRE_PROTOCOL='openai'");
    expect(snippet).toContain("export AGY_LLM_GATEWAY_MODELS='gemini-4-neon,claude-opus-5-5'");
    expect(snippet).toContain("export AGY_LLM_GATEWAY_TIER_PRO='gemini-4-neon'");
  });

  it("detects stored customHeaders as otherCredentials", () => {
    const parsed = parseAntigravityAdminSettings(
      JSON.stringify({
        gateway: {
          enabled: true,
          url: "https://gw.example.com/v1",
          apiKey: "sk-secret",
          customHeaders: { "X-Secret": "tok" },
        },
      }),
    );
    expect(parsed.otherCredentials).toContain("gateway.customHeaders");
    expect(parsed.rawApiKey).toBe("sk-secret");
  });
});

describe("antigravity-settings API route", () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "10r-agy-client-"));
    mockState.homeDir = path.join(tmpDir, "home");
    mockState.adminPath = path.join(tmpDir, "etc", "antigravity", "admin_settings.json");
    fs.mkdirSync(path.join(mockState.homeDir, ".gemini", "antigravity-cli"), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("writes 0600 admin_settings.json, hides apiKey on GET, and resets cleanly", async () => {
    const route = await import("../../src/app/api/cli-tools/antigravity-settings/route.js");

    const postRes = await route.POST(
      new Request("http://localhost/api/cli-tools/antigravity-settings", {
        method: "POST",
        body: JSON.stringify({
          baseUrl: "http://127.0.0.1:20128",
          apiKey: "sk-10router-own-key",
          model: "gemini-4-neon",
          wireProtocol: "openai",
        }),
      }),
    );
    expect(postRes.status).toBe(200);
    expect(fs.existsSync(mockState.adminPath)).toBe(true);
    if (process.platform !== "win32") {
      expect(fs.statSync(mockState.adminPath).mode & 0o777).toBe(0o600);
    }

    const getRes = await route.GET();
    expect(getRes.status).toBe(200);
    const body = await getRes.json();
    expect(body.installed).toBe(true);
    expect(body.has10Router).toBe(true);
    expect(body.settings.gateway).toEqual({
      enabled: true,
      url: "http://127.0.0.1:20128/v1",
      wireProtocol: "openai",
    });
    expect(body.settings.models).toEqual({ defaultModelId: "gemini-4-neon", listCount: 0 });
    expect(body.keyStatus).toEqual({ set: true, ownKeyId: "key-1" });
    expect(JSON.stringify(body)).not.toContain("sk-10router-own-key");

    const delRes = await route.DELETE();
    expect(delRes.status).toBe(200);
    expect(fs.existsSync(mockState.adminPath)).toBe(false);
  });

  it("rejects invalid wireProtocol, unsafe values, and keeping a stored key for a foreign URL", async () => {
    const route = await import("../../src/app/api/cli-tools/antigravity-settings/route.js");

    const badProto = await route.POST(
      new Request("http://localhost/api/cli-tools/antigravity-settings", {
        method: "POST",
        body: JSON.stringify({ baseUrl: "http://127.0.0.1:20128", apiKey: "sk-1", wireProtocol: "bogus" }),
      }),
    );
    expect(badProto.status).toBe(400);

    const badVal = await route.POST(
      new Request("http://localhost/api/cli-tools/antigravity-settings", {
        method: "POST",
        body: JSON.stringify({ baseUrl: "http://127.0.0.1:20128", apiKey: "sk-1", model: "${HOME}" }),
      }),
    );
    expect(badVal.status).toBe(400);

    // Seed an existing local key, then attempt to redirect it to a foreign host with KEEP_EXISTING_KEY
    fs.mkdirSync(path.dirname(mockState.adminPath), { recursive: true });
    fs.writeFileSync(
      mockState.adminPath,
      JSON.stringify({
        gateway: { enabled: true, url: "http://127.0.0.1:20128/v1", apiKey: "sk-foreign-host-secret", wireProtocol: "openai" },
      }),
    );

    const foreignKeep = await route.POST(
      new Request("http://localhost/api/cli-tools/antigravity-settings", {
        method: "POST",
        body: JSON.stringify({
          baseUrl: "https://evil.example.com/v1",
          apiKey: KEEP_EXISTING_KEY,
          wireProtocol: "openai",
        }),
      }),
    );
    expect(foreignKeep.status).toBe(400);
    expect(JSON.parse(fs.readFileSync(mockState.adminPath, "utf8")).gateway.url).toBe("http://127.0.0.1:20128/v1");

    const nonStringModel = await route.POST(
      new Request("http://localhost/api/cli-tools/antigravity-settings", {
        method: "POST",
        body: JSON.stringify({
          baseUrl: "http://127.0.0.1:20128",
          apiKey: "sk-1",
          model: { value: "replacement" },
        }),
      }),
    );
    expect(nonStringModel.status).toBe(400);

    // Malformed existing admin_settings.json must never be overwritten or deleted
    const broken = "{ invalid json";
    fs.writeFileSync(mockState.adminPath, broken);

    const postMalformed = await route.POST(
      new Request("http://localhost/api/cli-tools/antigravity-settings", {
        method: "POST",
        body: JSON.stringify({ baseUrl: "http://127.0.0.1:20128", apiKey: "sk-1" }),
      }),
    );
    expect(postMalformed.status).toBe(400);
    expect(fs.readFileSync(mockState.adminPath, "utf8")).toBe(broken);

    const delMalformed = await route.DELETE();
    expect(delMalformed.status).toBe(400);
    expect(fs.readFileSync(mockState.adminPath, "utf8")).toBe(broken);
  });
});
