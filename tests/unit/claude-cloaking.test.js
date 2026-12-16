/**
 * Unit tests for open-sse/utils/claudeCloaking.js
 *
 * Tests cover:
 *  - cloakClaudeTools() - tool renaming and forced tool_choice suffixing
 *  - decloakStreamChunk() - restoring tool names in streamed Claude SSE events
 */

import { createHash } from "crypto";
import { describe, it, expect } from "vitest";
import {
  applyCloaking,
  cloakClaudeTools,
  computeVersionFingerprint,
  decloakStreamChunk,
  extractClaudeHeaderIds,
} from "../../open-sse/utils/claudeCloaking.js";
import { CLAUDE_TOOL_SUFFIX } from "../../open-sse/config/appConstants.js";
import { CLAUDE_CLI_VERSION } from "../../open-sse/providers/shared.js";
import { DefaultExecutor } from "../../open-sse/executors/default.js";
import { resolveClaudeRefreshScope, parseClaudeRefreshMetadata } from "../../open-sse/services/tokenRefresh/providers.js";
import claudeOAuth from "../../src/lib/oauth/providers/claude.js";

describe("Claude OAuth cloaking & fingerprint", () => {
  it("advertises current Claude Code version with deterministic L6i message fingerprint", () => {
    const promptText = "hello world, please check my repo";
    const expectedHash = createHash("sha256")
      .update(`59cf53e54c78${promptText[4]}${promptText[7]}${promptText[20]}${CLAUDE_CLI_VERSION}`)
      .digest("hex")
      .slice(0, 3);
    const messages = [{ role: "user", content: promptText }];
    expect(computeVersionFingerprint(messages, CLAUDE_CLI_VERSION)).toBe(expectedHash);

    const promptId = "11111111-2222-4333-8444-555555555555";
    const body = applyCloaking({ messages }, "sk-ant-oat-test", "session-id", { promptId });
    expect(body.system[0].text).toMatch(
      new RegExp(`^x-anthropic-billing-header: cc_version=${CLAUDE_CLI_VERSION.replaceAll(".", "\\.")}\\.${expectedHash}; cc_entrypoint=sdk-cli; cch=[0-9a-f]{5}; cc_prompt_id=${promptId}; cc_prompt_index=0; cc_turn_index=1;$`)
    );
    expect(extractClaudeHeaderIds(body)).toEqual({ sessionId: "session-id", promptId });
  });

  it("keeps device_id and account_uuid stable across access token rotations", () => {
    const identity = {
      connectionId: "conn-123",
      deviceId: "a".repeat(64),
      accountUuid: "99999999-8888-4777-8666-555555555555",
    };
    const b1 = applyCloaking({ messages: [] }, "sk-ant-oat-token-1", "sess-1", identity);
    const b2 = applyCloaking({ messages: [] }, "sk-ant-oat-token-2", "sess-1", identity);
    expect(JSON.parse(b1.metadata.user_id)).toEqual({
      device_id: identity.deviceId,
      account_uuid: identity.accountUuid,
      session_id: "sess-1",
    });
    expect(b2.metadata.user_id).toBe(b1.metadata.user_id);

    // Without persisted deviceId/accountUuid, connectionId still keeps them stable across rotations.
    const c1 = applyCloaking({ messages: [] }, "sk-ant-oat-token-1", "sess-2", { connectionId: "conn-123" });
    const c2 = applyCloaking({ messages: [] }, "sk-ant-oat-token-2", "sess-2", { connectionId: "conn-123" });
    expect(c2.metadata.user_id).toBe(c1.metadata.user_id);
  });

  it("sets aligned X-Claude-Code-Session-Id and x-claude-code-prompt-id headers on Claude OAuth requests", () => {
    const ex = new DefaultExecutor("claude");
    const headers = ex.buildHeaders(
      {
        accessToken: "sk-ant-oat-abc",
        _claudeSessionId: "sess-uuid-1",
        _claudePromptId: "11111111-2222-4333-8444-555555555555",
      },
      true,
      null,
      "claude-sonnet-5",
    );
    expect(headers["X-Claude-Code-Session-Id"]).toBe("sess-uuid-1");
    expect(headers["x-claude-code-prompt-id"]).toBe("11111111-2222-4333-8444-555555555555");
    expect(headers["User-Agent"]).toBe(`claude-cli/${CLAUDE_CLI_VERSION} (external, sdk-cli)`);
  });

  it("uses current Claude Code OAuth URLs, scopes, refresh scope, and maps account metadata", () => {
    const authUrl = new URL(
      claudeOAuth.buildAuthUrl(claudeOAuth.config, "http://localhost:8080/callback", "st", "chal", {
        orgUUID: "org-1",
        loginHint: "user@example.com",
      })
    );
    expect(`${authUrl.origin}${authUrl.pathname}`).toBe("https://claude.com/cai/oauth/authorize");
    expect(authUrl.searchParams.get("scope")).toContain("user:sessions:claude_code");
    expect(authUrl.searchParams.get("scope")).toContain("user:plugins");
    expect(authUrl.searchParams.get("orgUUID")).toBe("org-1");
    expect(authUrl.searchParams.get("login_hint")).toBe("user@example.com");
    expect(claudeOAuth.config.tokenUrl).toBe("https://platform.claude.com/v1/oauth/token");
    expect(claudeOAuth.config.revokeUrl).toBe("https://platform.claude.com/v1/oauth/token/revoke");

    const mapped = claudeOAuth.mapTokens(
      {
        access_token: "sk-ant-oat-1",
        refresh_token: "sk-ant-ort-1",
        expires_in: 28800,
        refresh_token_expires_in: 2592000,
        scope: "user:profile user:inference",
        account: { uuid: "acc-uuid-1", email_address: "u@example.com" },
        organization: { uuid: "org-uuid-1" },
      },
      {
        account: { display_name: "Alice" },
        organization: { organization_type: "claude_max", rate_limit_tier: "default_claude_max_5x", has_extra_usage_enabled: true },
      },
    );
    expect(mapped.email).toBe("u@example.com");
    expect(mapped.displayName).toBe("Alice");
    expect(mapped.providerSpecificData.deviceId).toMatch(/^[0-9a-f]{64}$/);
    expect(mapped.providerSpecificData.accountUuid).toBe("acc-uuid-1");
    expect(mapped.providerSpecificData.organizationUuid).toBe("org-uuid-1");
    expect(mapped.providerSpecificData.subscriptionType).toBe("max");
    expect(mapped.providerSpecificData.scopes).toEqual(["user:profile", "user:inference"]);

    expect(resolveClaudeRefreshScope({ providerSpecificData: { scopes: ["user:profile", "user:inference"] } })).toBe("user:profile user:inference");
    expect(resolveClaudeRefreshScope({ scope: "user:profile user:inference" })).toBe("user:profile user:inference");
    // Legacy connections without stored scope omit `scope` on refresh (RFC 6749 §6).
    expect(resolveClaudeRefreshScope({})).toBe("");

    // Non-header-safe characters (e.g. CR/LF) in JSON session_id must not be forwarded as HTTP headers.
    expect(extractClaudeHeaderIds({ metadata: { user_id: JSON.stringify({ session_id: "bad\nid" }) } })).toEqual({
      sessionId: null,
      promptId: null,
    });

    const parsed = parseClaudeRefreshMetadata({
      scope: "user:profile user:inference",
      refresh_token_expires_in: 3600,
      account: { uuid: "acc-2" },
      organization: { uuid: "org-2" },
    });
    expect(parsed.providerSpecificData.accountUuid).toBe("acc-2");
    expect(parsed.providerSpecificData.organizationUuid).toBe("org-2");
    expect(parsed.providerSpecificData.scopes).toEqual(["user:profile", "user:inference"]);
    expect(parsed.providerSpecificData.refreshTokenExpiresAt).toBeTruthy();
  });
});

describe("cloakClaudeTools", () => {
  const baseBody = {
    tools: [{ name: "todo_write", description: "write todos", input_schema: { type: "object", properties: {} } }],
    messages: [{ role: "user", content: [{ type: "text", text: "add a todo" }] }]
  };

  it("suffixes client tool names and maps them back", () => {
    const { body, toolNameMap } = cloakClaudeTools(baseBody);
    const suffixed = `todo_write${CLAUDE_TOOL_SUFFIX}`;
    expect(body.tools.find(t => t.name === suffixed)).toBeDefined();
    expect(toolNameMap.get(suffixed)).toBe("todo_write");
  });

  it("suffixes a forced tool_choice to match the renamed tool", () => {
    const { body } = cloakClaudeTools({
      ...baseBody,
      tool_choice: { type: "tool", name: "todo_write" }
    });
    // Without this, Claude rejects: "Tool 'todo_write' not found in provided tools".
    expect(body.tool_choice).toEqual({ type: "tool", name: `todo_write${CLAUDE_TOOL_SUFFIX}` });
  });

  it("suffixes only the chosen tool when several are present", () => {
    const { body } = cloakClaudeTools({
      tools: [
        { name: "search", input_schema: { type: "object", properties: {} } },
        { name: "todo_write", input_schema: { type: "object", properties: {} } }
      ],
      tool_choice: { type: "tool", name: "todo_write" }
    });
    expect(body.tool_choice).toEqual({ type: "tool", name: `todo_write${CLAUDE_TOOL_SUFFIX}` });
  });

  it("leaves non-forced tool_choice untouched", () => {
    const auto = cloakClaudeTools({ ...baseBody, tool_choice: { type: "auto" } });
    expect(auto.body.tool_choice).toEqual({ type: "auto" });

    const none = cloakClaudeTools({ ...baseBody });
    expect(none.body.tool_choice).toBeUndefined();
  });

  it("does not suffix a forced choice that targets a non-client (decoy/built-in) tool", () => {
    // "Bash" is an injected decoy sent unsuffixed; forcing it must stay as-is.
    const { body } = cloakClaudeTools({ ...baseBody, tool_choice: { type: "tool", name: "Bash" } });
    expect(body.tool_choice).toEqual({ type: "tool", name: "Bash" });
  });

  it("renames tool_use names in message history", () => {
    const { body } = cloakClaudeTools({
      ...baseBody,
      messages: [
        { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "todo_write", input: {} }] }
      ]
    });
    const block = body.messages[0].content[0];
    expect(block.name).toBe(`todo_write${CLAUDE_TOOL_SUFFIX}`);
  });

  it("returns the body unchanged when there are no tools", () => {
    const input = { messages: [{ role: "user", content: "hi" }], tool_choice: { type: "tool", name: "x" } };
    const { body, toolNameMap } = cloakClaudeTools(input);
    expect(body).toBe(input);
    expect(toolNameMap).toBeNull();
  });
});

describe("decloakStreamChunk", () => {
  // Cloaked exactly as cloakClaudeTools() does on the request side
  const toolNameMap = new Map([["run_code" + CLAUDE_TOOL_SUFFIX, "run_code"]]);

  const toolUseStart = (name) => ({
    type: "content_block_start",
    index: 1,
    content_block: { type: "tool_use", id: "toolu_01abc", name, input: {} }
  });

  it("restores the original name on a tool_use content_block_start", () => {
    const out = decloakStreamChunk(toolUseStart("run_code" + CLAUDE_TOOL_SUFFIX), toolNameMap);
    expect(out.content_block.name).toBe("run_code");
  });

  it("does not mutate the input chunk", () => {
    const chunk = toolUseStart("run_code" + CLAUDE_TOOL_SUFFIX);
    decloakStreamChunk(chunk, toolNameMap);
    expect(chunk.content_block.name).toBe("run_code" + CLAUDE_TOOL_SUFFIX);
  });

  it("passes through names the map does not know (e.g. decoy tools)", () => {
    const chunk = toolUseStart("Bash");
    expect(decloakStreamChunk(chunk, toolNameMap)).toBe(chunk);
  });

  it("passes through non-tool_use events unchanged", () => {
    const textStart = { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } };
    expect(decloakStreamChunk(textStart, toolNameMap)).toBe(textStart);

    const delta = { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{}" } };
    expect(decloakStreamChunk(delta, toolNameMap)).toBe(delta);
  });

  it("tolerates null chunks and missing maps (stream flush path)", () => {
    expect(decloakStreamChunk(null, toolNameMap)).toBeNull();
    expect(decloakStreamChunk(toolUseStart("run_code" + CLAUDE_TOOL_SUFFIX), null).content_block.name).toBe("run_code" + CLAUDE_TOOL_SUFFIX);
    expect(decloakStreamChunk(toolUseStart("run_code" + CLAUDE_TOOL_SUFFIX), new Map()).content_block.name).toBe("run_code" + CLAUDE_TOOL_SUFFIX);
  });
});
