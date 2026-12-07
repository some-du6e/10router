import { createHash, randomBytes, randomUUID } from "crypto";
import { CLAUDE_TOOL_SUFFIX, CC_DEFAULT_TOOLS, MAX_TOOL_NAME_LENGTH } from "../config/appConstants.js";
import { CLAUDE_CLI_VERSION } from "../providers/shared.js";
import { CLAUDE_BLOCK, CLAUDE_TOOL_REF, TOOL_TYPE, TOOL_CHOICE } from "../translator/schema/index.js";
import { capToolName } from "../translator/concerns/toolNamespace.js";
import { isToolChangeBlock } from "../translator/concerns/toolChanges.js";

const CC_ENTRYPOINT = "sdk-cli";
const CLAUDE_VERSION_FINGERPRINT_SALT = "59cf53e54c78";

function extractFirstUserMessageText(messages) {
  if (!Array.isArray(messages)) return "";
  const msg = messages.find((m) => m?.role === "user");
  if (!msg) return "";
  if (typeof msg.content === "string") return msg.content;
  if (Array.isArray(msg.content)) {
    const textBlock = msg.content.find((b) => b?.type === "text" && typeof b.text === "string");
    if (textBlock) return textBlock.text;
  }
  return "";
}

// Compute the 3-char cc_version suffix matching official Claude Code CLI (L6i):
// sha256("59cf53e54c78" + (text[4]||"0") + (text[7]||"0") + (text[20]||"0") + version).slice(0, 3)
export function computeVersionFingerprint(messages, version = CLAUDE_CLI_VERSION) {
  const text = extractFirstUserMessageText(messages);
  const chars = [4, 7, 20].map((idx) => text[idx] || "0").join("");
  return createHash("sha256").update(`${CLAUDE_VERSION_FINGERPRINT_SALT}${chars}${version}`).digest("hex").slice(0, 3);
}

function deriveTurnPosition(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return null;
  let userTurns = 0;
  let assistantTurns = 0;
  for (const m of messages) {
    if (m?.role === "user") userTurns++;
    else if (m?.role === "assistant") assistantTurns++;
  }
  if (userTurns === 0) return null;
  return { promptIndex: userTurns - 1, turnIndex: assistantTurns + 1 };
}

// Generate the billing header expected from current Claude Code clients.
// x-anthropic-billing-header: cc_version=<ver>.<hash>; cc_entrypoint=sdk-cli; cch=<hash>; cc_prompt_id=<uuid>; cc_prompt_index=<n>; cc_turn_index=<n>;
function generateBillingHeader(payload, promptId = null) {
  const content = JSON.stringify(payload);
  const cch = createHash("sha256").update(content).digest("hex").slice(0, 5);
  const buildHash = computeVersionFingerprint(payload?.messages, CLAUDE_CLI_VERSION);
  const promptPart = promptId ? ` cc_prompt_id=${promptId};` : "";
  const turn = deriveTurnPosition(payload?.messages);
  const turnPart = turn ? ` cc_prompt_index=${turn.promptIndex}; cc_turn_index=${turn.turnIndex};` : "";
  return `x-anthropic-billing-header: cc_version=${CLAUDE_CLI_VERSION}.${buildHash}; cc_entrypoint=${CC_ENTRYPOINT}; cch=${cch};${promptPart}${turnPart}`;
}

// Drop a leading billing header line: its cch hash changes on every request.
export function stripAnthropicBillingHeader(text) {
  if (typeof text !== "string") return "";
  return text.replace(/^x-anthropic-billing-header:[^\n]*(?:\r?\n)?/i, "");
}

// Derive a deterministic UUID-v4-shaped string from a seed (stable per account)
function deriveUuid(seed) {
  const h = createHash("sha256").update(seed).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${((parseInt(h[16], 16) & 0x3) | 0x8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

// Generate user ID in the current Claude Code JSON format:
// {"device_id":"<64hex>","account_uuid":"<uuid>","session_id":"<uuid>"}
// Prefer persisted OAuth deviceId / accountUuid (or connectionId) so identity stays stable
// across access token refreshes; fall back to apiKey only when no connection identity exists.
function generateFakeUserID(sessionId, apiKey, identity = null) {
  const stableSeed = identity?.connectionId || apiKey || null;
  const deviceId = identity?.deviceId
    || (stableSeed ? createHash("sha256").update(`device:${stableSeed}`).digest("hex") : randomBytes(32).toString("hex"));
  const accountUuid = identity?.accountUuid
    || (stableSeed ? deriveUuid(`account:${stableSeed}`) : randomUUID());
  const sessionUuid = sessionId || randomUUID();
  return `{"device_id":"${deviceId}","account_uuid":"${accountUuid}","session_id":"${sessionUuid}"}`;
}

// Extract session_id and cc_prompt_id from a prepared Claude body so outbound
// X-Claude-Code-Session-Id and x-claude-code-prompt-id headers stay aligned with the body.
export function extractClaudeHeaderIds(body) {
  let sessionId = null;
  const userId = body?.metadata?.user_id;
  if (typeof userId === "string" && userId) {
    if (userId[0] === "{") {
      try {
        const parsed = JSON.parse(userId);
        if (typeof parsed?.session_id === "string" && /^[\x21-\x7e]+$/.test(parsed.session_id)) sessionId = parsed.session_id;
      } catch { /* ignore */ }
    } else {
      const m = userId.match(/_session_([a-f0-9-]+)$/i);
      if (m) sessionId = m[1];
    }
  }
  let promptId = null;
  const sys0 = Array.isArray(body?.system) ? body.system[0]?.text : null;
  if (typeof sys0 === "string" && sys0.startsWith("x-anthropic-billing-header:")) {
    const m = sys0.match(/\bcc_prompt_id=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12});/i);
    if (m) promptId = m[1];
  }
  return { sessionId, promptId };
}

/**
 * Cloak tools before sending to Claude provider (anti-ban):
 * - Rename client tools with the CLAUDE_TOOL_SUFFIX ("_ide") in tools[] and messages[]
 * - Skip tools that carry a `type` (server-side built-ins) — sent as-is
 * - Inject CC_DECOY_TOOLS after client tools
 * Returns { body, toolNameMap } where toolNameMap maps suffixed → original
 * @param {object} body - Claude API request body
 * @returns {{ body: object, toolNameMap: Map|null }}
 */
export function cloakClaudeTools(body) {
  const tools = body.tools;
  if (!tools || tools.length === 0) return { body, toolNameMap: null };

  // A name too long for the suffix is cut (with a hash) first, so the cloaked
  // name stays within MAX_TOOL_NAME_LENGTH; toolNameMap maps it back.
  // A missing or non-string name (a malformed history block) passes through unchanged.
  const suffix = (name) => (typeof name === "string"
    ? `${capToolName(name, MAX_TOOL_NAME_LENGTH - CLAUDE_TOOL_SUFFIX.length)}${CLAUDE_TOOL_SUFFIX}`
    : name);
  const toolNameMap = new Map();
  const clientToolNames = new Set();
  const clientDeclarations = [];

  // All client tools get renamed with suffix.
  // Built-in server tools (web_search_20250305, etc.) carry a `type` other than
  // "custom" and require an exact reserved `name` — never suffix those or Claude
  // rejects the request.
  const isClientTool = (tool) => !(tool?.type && tool.type !== TOOL_TYPE.CUSTOM) && typeof tool?.name === "string";
  const cloakTool = (tool) => {
    const suffixed = suffix(tool.name);
    toolNameMap.set(suffixed, tool.name);
    clientToolNames.add(tool.name);
    return { ...tool, name: suffixed };
  };
  for (const tool of tools) clientDeclarations.push(isClientTool(tool) ? cloakTool(tool) : tool);

  // Client tools first, then CC decoy tools (no overlap: client tools all have _cc suffix)
  const allTools = [...clientDeclarations, ...CC_DECOY_TOOLS];

  // A mid-conversation tool change names its tool too. It may be folded into
  // tools[] after this (the executor's finalizeBody), so a tool added by value
  // is cloaked like a declared one, and a reference names the suffixed tool.
  const cloakToolChange = (block) => {
    const tool = block.tool;
    if (tool?.type === CLAUDE_TOOL_REF.REFERENCE) {
      return clientToolNames.has(tool.name) ? { ...block, tool: { ...tool, name: suffix(tool.name) } } : block;
    }
    const def = tool?.type === CLAUDE_TOOL_REF.DEFINITION ? tool.definition : null;
    return isClientTool(def) ? { ...block, tool: { ...tool, definition: cloakTool(def) } } : block;
  };

  // Rename tool_use in message history (all client tools get suffix)
  const renamedMessages = body.messages?.map(msg => {
    if (!Array.isArray(msg.content)) return msg;
    const renamedContent = msg.content.map(block => {
      if (block?.type === CLAUDE_BLOCK.TOOL_USE) return { ...block, name: suffix(block.name) };
      return isToolChangeBlock(block) ? cloakToolChange(block) : block;
    });
    return { ...msg, content: renamedContent };
  });

  const cloakedBody = { ...body, tools: allTools, messages: renamedMessages || body.messages };

  // A forced tool_choice ({ type: "tool", name }) must point at the suffixed
  // tool name, otherwise Claude rejects it: "Tool '<name>' not found in provided tools".
  // Only rewrite when the choice targets one of the client tools we actually
  // renamed — never a decoy/built-in name (those are sent unsuffixed).
  if (
    body.tool_choice?.type === TOOL_CHOICE.TOOL &&
    clientToolNames.has(body.tool_choice.name)
  ) {
    cloakedBody.tool_choice = { ...body.tool_choice, name: suffix(body.tool_choice.name) };
  }

  return {
    body: cloakedBody,
    toolNameMap: toolNameMap.size > 0 ? toolNameMap : null
  };
}

// Decloak tool_use names in non-streaming Claude response body (INPUT side)
export function decloakToolNames(body, toolNameMap) {
  if (!toolNameMap?.size || !Array.isArray(body?.content)) return body;
  const content = body.content.map(block => {
    if (block?.type === "tool_use" && toolNameMap.has(block.name)) {
      return { ...block, name: toolNameMap.get(block.name) };
    }
    return block;
  });
  return { ...body, content };
}

/**
 * Decloak the tool name inside a single streamed Claude SSE event.
 *
 * Streaming counterpart of decloakToolNames(). Required for claude→claude
 * proxying: translateResponse() returns same-format chunks untouched, so
 * without this the client receives the cloaked ("_ide"-suffixed) tool name
 * and rejects the call as an unknown tool. In a Claude SSE stream a tool
 * name appears exactly once per call — on the content_block_start event of
 * a tool_use block; argument deltas carry no name.
 *
 * Unknown names (e.g. a CC decoy tool the model called anyway) pass through
 * unchanged, matching the non-streaming decloak behavior.
 *
 * @param {object|null} chunk - Parsed SSE event (may be null on stream flush)
 * @param {Map|null} toolNameMap - Suffixed → original name map from cloakClaudeTools()
 * @returns {object|null} The chunk, with the tool_use name restored when cloaked
 */
export function decloakStreamChunk(chunk, toolNameMap) {
  if (!toolNameMap?.size || !chunk || typeof chunk !== "object") return chunk;
  if (chunk.type !== "content_block_start") return chunk;
  const block = chunk.content_block;
  if (block?.type !== "tool_use" || typeof block.name !== "string") return chunk;
  const original = toolNameMap.get(block.name);
  if (!original) return chunk;
  return { ...chunk, content_block: { ...block, name: original } };
}

// CC decoy tools — Claude Code native tool names, marked unavailable
const CC_DECOY_TOOLS = [
  { name: "Task", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "TaskOutput", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "TaskStop", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "TaskCreate", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "TaskGet", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "TaskUpdate", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "TaskList", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "Bash", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "Glob", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "Grep", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "Read", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "Edit", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "Write", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "NotebookEdit", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "WebFetch", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "WebSearch", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "AskUserQuestion", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "Skill", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "EnterPlanMode", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "ExitPlanMode", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
];

/**
 * Apply Claude cloaking to request body:
 * 1. Inject billing header as first system block
 * 2. Inject fake user ID into metadata (JSON format, session_id aligned with X-Claude-Code-Session-Id)
 * Only applies when using OAuth token (sk-ant-oat).
 * @param {object} body - Claude API request body
 * @param {string} apiKey - API key or OAuth token
 * @param {string} [sessionId] - Session ID to align with X-Claude-Code-Session-Id header
 * @returns {object} Modified body
 */
export function applyCloaking(body, apiKey, sessionId, identity = null) {
  if (!apiKey || !apiKey.includes("sk-ant-oat")) return body;

  const result = { ...body };
  const promptId = identity?.promptId || randomUUID();

  // Inject billing header as system[0], preserve existing system blocks
  const billingText = generateBillingHeader(body, promptId);
  const billingBlock = { type: "text", text: billingText };

  if (Array.isArray(result.system)) {
    // Skip if already injected
    if (!result.system[0]?.text?.startsWith("x-anthropic-billing-header:")) {
      result.system = [billingBlock, ...result.system];
    }
  } else if (typeof result.system === "string") {
    result.system = [billingBlock, { type: "text", text: result.system }];
  } else {
    result.system = [billingBlock];
  }

  // Inject user ID into metadata (session_id must match X-Claude-Code-Session-Id)
  const existingUserId = result.metadata?.user_id;
  if (!existingUserId) {
    result.metadata = { ...result.metadata, user_id: generateFakeUserID(sessionId, apiKey, identity) };
  }

  return result;
}
