import { FORMATS } from "../translator/formats.js";
import { detectClientTool } from "./clientDetector.js";

const SEARCH_PROMPT = "You are a search engine bot.";
const GEMINI_TARGETS = new Set<string>([FORMATS.GEMINI, FORMATS.GEMINI_CLI, FORMATS.ANTIGRAVITY, FORMATS.VERTEX]);

type Message = { role?: string; content?: unknown };
type Body = { messages?: unknown; tools?: unknown; [key: string]: unknown };

function firstText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const text = content.find((block) => typeof block?.text === "string")?.text;
  return text || "";
}

/**
 * In gateway mode, Antigravity's `search_web` tool asks a model to "search the
 * web" but declares no search tool, so a Gemini model answers from memory or
 * not at all. Returns the body with Google Search added for a Gemini upstream;
 * any other request comes back as the same object.
 */
export function withAntigravitySearchTool<T extends Body>(body: T, headers: Record<string, string> | null | undefined, targetFormat: string): T {
  if (!GEMINI_TARGETS.has(targetFormat) || !Array.isArray(body.messages)) return body;
  if (Array.isArray(body.tools) && body.tools.length > 0) return body;
  // Antigravity leaves both out. A set `stream` is a fusion panel call, which
  // must run without tools; `tool_choice: "none"` is the caller saying no.
  if (body.stream !== undefined || body.tool_choice === "none") return body;
  if (detectClientTool(headers || {}, body) !== "antigravity") return body;
  const system = (body.messages as Message[]).find((m) => m?.role === "system");
  if (!firstText(system?.content).startsWith(SEARCH_PROMPT)) return body;
  return { ...body, tools: [{ type: "google_search" }] };
}
