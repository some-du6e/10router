/**
 * Translator: OpenAI Responses API → OpenAI Chat Completions
 * 
 * Responses API uses: { input: [...], instructions: "..." }
 * Chat API uses: { messages: [...] }
 */
import { register } from "../index.js";
import { FORMATS } from "../formats.js";
import { normalizeResponsesInput } from "../formats/responsesApi.js";
import { ROLE, OPENAI_BLOCK, RESPONSES_ITEM, TOOL_TYPE, TOOL_CHOICE } from "../schema/index.js";
import { isWireToolName, qualifyToolName } from "../concerns/toolNamespace.js";
import { imagePartUrl, omittedText, responsesContentPartToChat, responsesOutputToChatContent, scrubInlineBase64, toolContentText } from "../concerns/toolContent.js";

// Responses API enforces max 64 chars on call_id (#393)
const MAX_CALL_ID_LEN = 64;
const clampCallId = (id) => (typeof id === "string" && id.length > MAX_CALL_ID_LEN ? id.substring(0, MAX_CALL_ID_LEN) : id);

/**
 * Convert OpenAI Responses API request to OpenAI Chat Completions format
 */
export function openaiResponsesToOpenAIRequest(model, body, stream, credentials) {
  if (!body.input) return body;

  const result = { ...body };
  result.messages = [];

  // Convert instructions to system message
  if (body.instructions) {
    result.messages.push({ role: ROLE.SYSTEM, content: body.instructions });
  }

  // Group items by conversation turn
  let currentAssistantMsg = null;
  let pendingToolResults = [];
  let pendingReasoning = "";
  let pendingReasoningEncrypted = "";
  const additionalTools = [];
  const customToolNames = new Set();
  // wire name → { namespace, name }, so the response hop can hand the client back
  // the name and namespace it declared (only for namespaced or renamed tools)
  const toolNamespaces = new Map();
  // Prior turns' custom tool calls, by the client's { namespace, name }
  const historyCustomCalls = [];

  const inputItems = normalizeResponsesInput(body.input);
  if (!inputItems) return body;

  // Extract reasoning text from summary[].text (encrypted_content is continuity-only)
  const extractReasoningText = (item) => {
    if (Array.isArray(item.summary)) {
      const txt = item.summary.map(s => s?.text || "").filter(Boolean).join("\n");
      if (txt) return txt;
    }
    if (Array.isArray(item.content)) {
      const txt = item.content.map(c => c?.text || "").filter(Boolean).join("\n");
      if (txt) return txt;
    }
    return "";
  };

  const attachPendingReasoning = (msg) => {
    if (pendingReasoning) msg.reasoning_content = pendingReasoning;
    if (pendingReasoningEncrypted) msg.encrypted_content = pendingReasoningEncrypted;
    pendingReasoning = "";
    pendingReasoningEncrypted = "";
  };

  for (const item of inputItems) {
    // Determine item type - Droid CLI sends role-based items without 'type' field
    // Fallback: if no type but has role property, treat as message
    const itemType = item.type || (item.role ? RESPONSES_ITEM.MESSAGE : null);

    if (itemType === RESPONSES_ITEM.MESSAGE) {
      // Flush any pending assistant message with tool calls
      if (currentAssistantMsg) {
        result.messages.push(currentAssistantMsg);
        currentAssistantMsg = null;
      }
      // Flush pending tool results
      if (pendingToolResults.length > 0) {
        for (const tr of pendingToolResults) {
          result.messages.push(tr);
        }
        pendingToolResults = [];
      }

      // Convert content: input_text → text, output_text → text, input_image → image_url
      const content = Array.isArray(item.content) ? item.content.map(responsesContentPartToChat) : item.content;
      const msg = { role: item.role, content };
      // Attach buffered reasoning to assistant turn (required by xiaomi-mimo + store=false continuity)
      if (item.role === ROLE.ASSISTANT) attachPendingReasoning(msg);
      else {
        pendingReasoning = "";
        pendingReasoningEncrypted = "";
      }
      result.messages.push(msg);
    }
    else if (itemType === RESPONSES_ITEM.FUNCTION_CALL || itemType === RESPONSES_ITEM.CUSTOM_TOOL_CALL) {
      // Start or append to assistant message with tool_calls
      if (!currentAssistantMsg) {
        currentAssistantMsg = {
          role: ROLE.ASSISTANT,
          content: null,
          tool_calls: []
        };
        attachPendingReasoning(currentAssistantMsg);
      }
      // Skip items with empty/missing name — Codex/OpenAI reject nameless tool calls (#444)
      if (!item.name || typeof item.name !== "string" || item.name.trim() === "") continue;
      const namespace = typeof item.namespace === "string" && item.namespace ? item.namespace : null;
      if (itemType === RESPONSES_ITEM.CUSTOM_TOOL_CALL) historyCustomCalls.push({ namespace, name: item.name });
      // A prior turn's call carries its namespace; keep it so the next hop can restore it
      if (namespace) toolNamespaces.set(item.name, { namespace, name: item.name });
      const toolInput = itemType === RESPONSES_ITEM.CUSTOM_TOOL_CALL
        ? { input: typeof item.input === "string" ? item.input : JSON.stringify(item.input ?? "") }
        : item.arguments;
      currentAssistantMsg.tool_calls.push({
        id: item.call_id,
        type: OPENAI_BLOCK.FUNCTION,
        namespace: item.namespace || undefined,
        function: {
          name: item.name,
          arguments: typeof toolInput === "string" ? toolInput : JSON.stringify(toolInput ?? {})
        }
      });
    }
    else if (itemType === RESPONSES_ITEM.FUNCTION_CALL_OUTPUT || itemType === RESPONSES_ITEM.CUSTOM_TOOL_CALL_OUTPUT) {
      // Flush assistant message first if exists
      if (currentAssistantMsg) {
        result.messages.push(currentAssistantMsg);
        currentAssistantMsg = null;
      }
      // Flush any pending tool results first
      if (pendingToolResults.length > 0) {
        for (const tr of pendingToolResults) {
          result.messages.push(tr);
        }
        pendingToolResults = [];
      }
      // Add tool result immediately
      result.messages.push({
        role: ROLE.TOOL,
        tool_call_id: item.call_id,
        content: responsesOutputToChatContent(item.output)
      });
    }
    else if (itemType === RESPONSES_ITEM.ADDITIONAL_TOOLS) {
      if (Array.isArray(item.tools)) additionalTools.push(...item.tools);
    }
    else if (itemType === RESPONSES_ITEM.REASONING) {
      // Buffer reasoning text; attached to next assistant message/function_call.
      // Also stash encrypted_content so a later openai→responses hop can restore
      // the store=false continuity blob (Grok CLI / Codex multi-turn).
      const txt = extractReasoningText(item);
      if (txt) pendingReasoning = pendingReasoning ? `${pendingReasoning}\n${txt}` : txt;
      if (typeof item.encrypted_content === "string" && item.encrypted_content) {
        // Prefer attaching to the next assistant message we create
        pendingReasoningEncrypted = item.encrypted_content;
      }
      continue;
    }
  }

  // Flush remaining
  if (currentAssistantMsg) {
    result.messages.push(currentAssistantMsg);
  }
  if (pendingToolResults.length > 0) {
    for (const tr of pendingToolResults) {
      result.messages.push(tr);
    }
  }

  // Convert tools format.
  const responseTools = assignWireNames(flattenNamespaceTools([
    ...(Array.isArray(body.tools) ? body.tools : []),
    ...additionalTools,
  ]), toolNamespaces);
  const wireByRef = wireNamesByRef(toolNamespaces);
  renameHistoryCalls(result.messages, wireByRef);
  if (Array.isArray(body.tools) || additionalTools.length > 0) {
    result.tools = responseTools
      .map(({ tool, name }) => {
        // Already in Chat Completions format: { type: "function", function: { name, ... } }
        if (tool.function) return name === tool.function.name ? tool : { ...tool, function: { ...tool.function, name } };
        // Responses API function/custom tool: { type, name, description, parameters|format }.
        // Chat Completions has no freeform custom-tool declaration, so expose custom
        // tools as functions with one raw `input` string while retaining their names
        // in translator-only metadata for the response conversion.
        if (tool.type === TOOL_TYPE.CUSTOM) {
          customToolNames.add(name);
          const formatHint = [tool.format?.syntax, tool.format?.definition].filter(Boolean).join("\n");
          return {
            type: OPENAI_BLOCK.FUNCTION,
            function: {
              name,
              description: [String(tool.description || ""), formatHint].filter(Boolean).join("\n\n"),
              parameters: {
                type: "object",
                properties: {
                  input: {
                    type: "string",
                    description: "Raw freeform input for this custom tool"
                  }
                },
                required: ["input"],
                additionalProperties: false
              }
            }
          };
        }
        // Responses API function tool: { type: "function", name, description, parameters }
        return {
          type: OPENAI_BLOCK.FUNCTION,
          function: {
            name,
            description: String(tool.description || ""),
            parameters: normalizeToolParameters(tool.parameters),
            strict: tool.strict
          }
        };
      });
    // Only hosted or deferred tools: upstreams reject an empty list or a choice with nothing to call.
    if (result.tools.length === 0) {
      delete result.tools;
      delete result.tool_choice;
    }
  }
  // A prior turn's custom call to a tool no longer declared still comes back as
  // custom. A declared tool's own type wins, so a plain function that shares a
  // custom tool's client name is never turned into a custom call.
  const declared = new Set(responseTools.map(({ name }) => name));
  for (const { namespace, name } of historyCustomCalls) {
    const wire = wireByRef.get(toolRefKey(namespace, name)) ?? name;
    if (!declared.has(wire)) customToolNames.add(wire);
  }
  if (result.tool_choice !== undefined) result.tool_choice = wireToolChoice(result.tool_choice, wireByRef, declared);
  if (customToolNames.size > 0) result._customToolNames = [...customToolNames];
  if (toolNamespaces.size > 0) result._toolNamespaces = Object.fromEntries(toolNamespaces);

  // Cleanup Responses API specific fields
  // Map Responses-only max_output_tokens to Chat max_tokens (avoid leaking unknown field upstream)
  if (result.max_output_tokens !== undefined) {
    if (result.max_tokens === undefined) result.max_tokens = result.max_output_tokens;
    delete result.max_output_tokens;
  }

  delete result.input;
  delete result.instructions;
  delete result.include;
  delete result.prompt_cache_key;
  delete result.store;
  if (typeof result.reasoning?.effort === "string") {
    result.reasoning_effort = result.reasoning.effort;
  }
  delete result.reasoning;
  delete result.client_metadata;

  return result;
}

/**
 * Flatten Responses `namespace` container tools into their nested function tools.
 *
 * Chat Completions has no namespace concept, so a container like
 * `{ type: "namespace", name: "functions", tools: [...] }` must be unwrapped or every
 * tool inside it is lost (the container itself has no callable schema). Each entry
 * keeps the namespace it came from so `assignWireNames` can map calls back.
 *
 * `defer_loading: true` tools are skipped at either level: they are delivered on
 * demand via tool_search and are not part of the initial callable set. Hosted
 * tools (`web_search`, `local_shell`, …) are skipped too: Chat and Claude
 * upstreams can't run them, and a plain function standing in for one would
 * never get a result.
 */
function flattenNamespaceTools(tools) {
  const flat = [];
  for (const tool of tools) {
    if (!tool || typeof tool !== "object") continue;
    if (tool.defer_loading === true) continue;
    if (tool.type !== RESPONSES_ITEM.NAMESPACE) {
      if (isClientTool(tool)) flat.push({ tool, namespace: null });
      continue;
    }
    const ns = typeof tool.name === "string" && tool.name ? tool.name : null;
    for (const nested of Array.isArray(tool.tools) ? tool.tools : []) {
      if (!nested || typeof nested !== "object") continue;
      if (nested.defer_loading === true) continue;
      if (isClientTool(nested)) flat.push({ tool: nested, namespace: ns });
    }
  }
  return flat;
}

const isClientTool = (tool) => !tool.type || tool.type === TOOL_TYPE.FUNCTION || tool.type === TOOL_TYPE.CUSTOM;

/**
 * Pick the name each flattened tool is declared under upstream, and record in
 * `namespaces` how to turn that name back into the client's `{ name, namespace }`.
 * A name used by more than one tool is qualified with its namespace; unique names
 * are sent as-is. A name upstreams reject (`.`, `::`, too long) is sanitized, at
 * the top level too. A tool declared twice under the same namespace is kept once.
 */
function assignWireNames(flat, namespaces) {
  const seen = new Map();
  const entries = [];
  for (const entry of flat) {
    const name = entry.tool.function?.name ?? entry.tool.name;
    // Nameless or blank: nothing an upstream could declare or call.
    if (typeof name !== "string" || !name.trim()) continue;
    const ns = entry.namespace ?? "";
    if (!seen.has(ns)) seen.set(ns, new Set());
    if (seen.get(ns).has(name)) continue;
    seen.get(ns).add(name);
    entries.push({ ...entry, name });
  }

  const counts = new Map();
  for (const { name } of entries) counts.set(name, (counts.get(name) || 0) + 1);
  const keepsName = ({ name, namespace }) => isWireToolName(name) && (!namespace || counts.get(name) === 1);
  const taken = new Set(entries.filter(keepsName).map((e) => e.name));

  // Drop any namespace a prior turn's call recorded under a name declared now.
  for (const { name } of entries) namespaces.delete(name);

  return entries.map((entry) => {
    const { name, namespace } = entry;
    if (keepsName(entry)) {
      if (namespace) namespaces.set(name, { namespace, name });
      return entry;
    }
    let wire = qualifyToolName(namespace, name);
    for (let i = 2; taken.has(wire); i++) wire = qualifyToolName(namespace, `${name}_${i}`);
    taken.add(wire);
    namespaces.set(wire, { namespace, name });
    return { ...entry, name: wire };
  });
}

const toolRefKey = (namespace, name) => `${namespace || ""}\u0000${name}`;

// Reverse lookup from the client's (namespace, name) to the wire name.
function wireNamesByRef(namespaces) {
  const byRef = new Map();
  for (const [wire, { namespace, name }] of namespaces) byRef.set(toolRefKey(namespace, name), wire);
  return byRef;
}

// History calls must use the same upstream names as the declarations. A renamed
// call drops its namespace: the wire name already carries it, and a Chat → Responses
// hop (github, zed executors) would otherwise replay a namespace on a flat tool.
function renameHistoryCalls(messages, byRef) {
  if (byRef.size === 0) return;
  for (const msg of messages) {
    for (const tc of msg.tool_calls || []) {
      const wire = tc.function && byRef.get(toolRefKey(tc.namespace, tc.function.name));
      if (!wire || wire === tc.function.name) continue;
      tc.function.name = wire;
      delete tc.namespace;
    }
  }
}

// Responses forces a tool with `{ type: "function" | "custom", name, namespace? }`;
// Chat (and the Claude translator after it) take `{ type: "function", function: { name } }`,
// naming the tool as it is declared upstream. A forced tool that isn't declared
// (dropped as deferred, hosted or nameless, or a bare name only declared
// qualified) becomes "auto", as in the codex executor: upstreams 400 on it.
function wireToolChoice(choice, byRef, declared) {
  const isForced = (choice?.type === TOOL_TYPE.FUNCTION || choice?.type === TOOL_TYPE.CUSTOM)
    && typeof choice.name === "string";
  if (!isForced) return choice;
  const name = byRef.get(toolRefKey(choice.namespace, choice.name)) ?? choice.name;
  return declared.has(name) ? { type: OPENAI_BLOCK.FUNCTION, function: { name } } : TOOL_CHOICE.AUTO;
}

/**
 * Ensure object schema always has properties field (required by Codex Responses API)
 */
function normalizeToolParameters(params) {
  if (!params) return { type: "object", properties: {} };
  if (params.type === "object" && !params.properties) return { ...params, properties: {} };
  return params;
}

/**
 * Build a Responses `reasoning` input item from Chat Completions assistant fields.
 * Preserves encrypted blobs needed by store=false multi-turn (Grok CLI / Codex).
 * Returns null when the message has nothing useful to re-send.
 */
function buildReasoningInputItem(msg) {
  if (!msg || typeof msg !== "object") return null;

  const encrypted =
    (typeof msg.encrypted_content === "string" && msg.encrypted_content) ||
    (typeof msg.reasoning_encrypted_content === "string" && msg.reasoning_encrypted_content) ||
    (typeof msg.reasoning?.encrypted_content === "string" && msg.reasoning.encrypted_content) ||
    "";

  let summaryText = "";
  if (typeof msg.reasoning_content === "string" && msg.reasoning_content.trim()) {
    summaryText = msg.reasoning_content;
  } else if (typeof msg.reasoning === "string" && msg.reasoning.trim()) {
    summaryText = msg.reasoning;
  } else if (Array.isArray(msg.reasoning_details)) {
    summaryText = msg.reasoning_details
      .map((d) => (typeof d?.text === "string" ? d.text : typeof d?.content === "string" ? d.content : ""))
      .filter(Boolean)
      .join("\n");
  }

  if (!encrypted && !summaryText) return null;

  const item = { type: RESPONSES_ITEM.REASONING };
  if (summaryText) {
    item.summary = [{ type: RESPONSES_ITEM.SUMMARY_TEXT, text: summaryText }];
  }
  // encrypted_content is the continuity token for store=false backends
  if (encrypted) item.encrypted_content = encrypted;
  return item;
}

// Chat image_url { url, detail } (or a bare url string) → Responses input_image,
// whose image_url is the url string. One with no url becomes a placeholder.
function chatImageToResponses(part, textType = RESPONSES_ITEM.INPUT_TEXT) {
  const url = imagePartUrl(part);
  if (!url) return { type: textType, text: omittedText(part) };
  return { type: RESPONSES_ITEM.INPUT_IMAGE, image_url: url, detail: part.image_url?.detail || "auto" };
}

/**
 * Convert OpenAI Chat Completions to OpenAI Responses API format
 */
export function openaiToOpenAIResponsesRequest(model, body, stream, credentials) {
  // Body already in Responses API format (e.g. Cursor CLI calling /chat/completions with input[])
  if (body.input) {
    const out = { ...body, model, stream: true };
    if (out.max_output_tokens === undefined) {
      if (out.max_completion_tokens !== undefined) out.max_output_tokens = out.max_completion_tokens;
      else if (out.max_tokens !== undefined) out.max_output_tokens = out.max_tokens;
    }
    delete out.max_tokens;
    delete out.max_completion_tokens;
    return out;
  }

  const result = {
    model,
    input: [],
    stream: true,
    store: false
  };

  // Extract system message as instructions
  let hasSystemMessage = false;
  const messages = body.messages || [];

  for (const msg of messages) {
    if (msg.role === ROLE.SYSTEM || msg.role === ROLE.DEVELOPER) {
      // Use the first instruction-bearing message as instructions.
      // OpenAI recommends role="developer" for GPT-5/Codex as the system-level prompt.
      if (!hasSystemMessage) {
        result.instructions = typeof msg.content === "string" ? msg.content : "";
        hasSystemMessage = true;
      }
      continue; // Skip instruction messages in input
    }

    // Convert user/assistant messages to input items
    if (msg.role === ROLE.USER || msg.role === ROLE.ASSISTANT) {
      // Multi-turn continuity for store=false Responses backends (Codex / Grok CLI):
      // re-emit a reasoning item before the assistant message when the chat-format
      // history carried reasoning text and/or encrypted_content from a prior turn.
      if (msg.role === ROLE.ASSISTANT) {
        const reasoningItem = buildReasoningInputItem(msg);
        if (reasoningItem) result.input.push(reasoningItem);
      }

      const contentType = msg.role === ROLE.USER ? RESPONSES_ITEM.INPUT_TEXT : RESPONSES_ITEM.OUTPUT_TEXT;
      const content = typeof msg.content === "string"
        ? [{ type: contentType, text: msg.content }]
        : Array.isArray(msg.content)
          ? msg.content.map(c => {
            if (c.type === OPENAI_BLOCK.TEXT) return { type: contentType, text: c.text };
            if (c.type === OPENAI_BLOCK.IMAGE_URL) return chatImageToResponses(c, contentType);
            if (c.type === RESPONSES_ITEM.INPUT_IMAGE) return c;
            if (c.type === OPENAI_BLOCK.INPUT_AUDIO) return c;
            // Serialize any unknown type (tool_use, tool_result, thinking, etc.) as text
            const text = c.text || c.content || JSON.stringify(c);
            return { type: contentType, text: typeof text === "string" ? text : JSON.stringify(text) };
          })
          : [];

      // Only push a message block if content is non-empty.
      // Assistant messages with only tool_calls have content: null — skip the
      // message block in that case; the tool_calls are pushed separately below.
      if (content.length > 0) {
        result.input.push({
          type: RESPONSES_ITEM.MESSAGE,
          role: msg.role,
          content
        });
      }
    }

    // Convert tool calls
    if (msg.role === ROLE.ASSISTANT && msg.tool_calls) {
      for (const tc of msg.tool_calls) {
        result.input.push({
          type: RESPONSES_ITEM.FUNCTION_CALL,
          call_id: clampCallId(tc.id),
          name: tc.function?.name || "_unknown",
          // Responses rejects a namespaced call replayed without its namespace
          ...(tc.namespace ? { namespace: tc.namespace } : {}),
          arguments: tc.function?.arguments || "{}"
        });
      }
    }

    // Convert tool results: a string, or with images the input_text / input_image
    // array Responses takes as a tool output. Text gets the same scrub as on
    // every other target, so a screenshot's data: URL doesn't go out as text.
    if (msg.role === ROLE.TOOL) {
      const hasMedia = Array.isArray(msg.content) && msg.content.some(c => c?.type === OPENAI_BLOCK.IMAGE_URL || c?.type === OPENAI_BLOCK.INPUT_AUDIO);
      const output = typeof msg.content === "string"
        ? scrubInlineBase64(msg.content)
        : hasMedia
          ? msg.content
            .map(c => (c?.type === OPENAI_BLOCK.IMAGE_URL
              ? chatImageToResponses(c)
              : c?.type === OPENAI_BLOCK.INPUT_AUDIO ? c
              : { type: RESPONSES_ITEM.INPUT_TEXT, text: toolContentText([c]) }))
            .filter(c => c.type !== RESPONSES_ITEM.INPUT_TEXT || c.text)
          : Array.isArray(msg.content)
            ? scrubInlineBase64(msg.content.map(c => c.text || JSON.stringify(c)).join(""))
            : scrubInlineBase64(JSON.stringify(msg.content));
      result.input.push({
        type: RESPONSES_ITEM.FUNCTION_CALL_OUTPUT,
        call_id: clampCallId(msg.tool_call_id),
        output
      });
    }
  }

  // If no system message, leave instructions empty (will be filled by executor)
  if (!hasSystemMessage) {
    result.instructions = "";
  }

  // Convert tools format
  if (body.tools && Array.isArray(body.tools)) {
    result.tools = body.tools.map(tool => {
      if (tool.type === OPENAI_BLOCK.FUNCTION) {
        return {
          type: OPENAI_BLOCK.FUNCTION,
          name: tool.function.name,
          description: String(tool.function.description || ""),
          parameters: normalizeToolParameters(tool.function.parameters),
          strict: tool.function.strict
        };
      }
      return tool;
    });
  }

  // Pass through other relevant fields
  if (body.response_format) {
    const { json_schema, ...format } = body.response_format;
    result.text = { format: { ...format, ...json_schema } };
  }
  if (body.tool_choice !== undefined) {
    result.tool_choice = body.tool_choice?.type === OPENAI_BLOCK.FUNCTION
      ? { type: OPENAI_BLOCK.FUNCTION, name: body.tool_choice.function?.name || body.tool_choice.name }
      : body.tool_choice;
  }
  if (body.parallel_tool_calls !== undefined) result.parallel_tool_calls = body.parallel_tool_calls;
  if (body.temperature !== undefined) result.temperature = body.temperature;
  if (body.max_output_tokens !== undefined) {
    result.max_output_tokens = body.max_output_tokens;
  } else if (body.max_completion_tokens !== undefined) {
    result.max_output_tokens = body.max_completion_tokens;
  } else if (body.max_tokens !== undefined) {
    result.max_output_tokens = body.max_tokens;
  }
  if (body.top_p !== undefined) result.top_p = body.top_p;
  if (body.reasoning !== undefined) result.reasoning = body.reasoning;
  if (body.reasoning_effort !== undefined) result.reasoning = { effort: body.reasoning_effort, summary: "auto" };
  if (body.service_tier !== undefined) result.service_tier = body.service_tier;
  if (body.prompt_cache_key !== undefined) result.prompt_cache_key = body.prompt_cache_key;

  return result;
}

// Register both directions
register(FORMATS.OPENAI_RESPONSES, FORMATS.OPENAI, openaiResponsesToOpenAIRequest, null);
register(FORMATS.OPENAI, FORMATS.OPENAI_RESPONSES, openaiToOpenAIResponsesRequest, null);
