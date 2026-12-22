import { detectClientTool } from "./clientDetector.js";

/**
 * Does the client want one JSON reply whatever the provider? `stream: false`,
 * or no `stream` with an Accept that takes JSON but not SSE (the Anthropic and
 * OpenAI SDKs send `Accept: application/json` on a non-streaming call and leave
 * `stream` out). Antigravity's gateway client leaves `stream` out of its web
 * search call and sends no Accept at all, but reads only JSON. When true,
 * chatCore's clientReceivesStream is false for every provider.
 *
 * @param {{ stream?: unknown, messages?: unknown }} body
 * @param {Record<string, string> | null} [headers] - the client's request headers, lowercase names
 * @returns {boolean}
 */
export function clientDemandsJson(body, headers = null) {
  if (body.stream === false) return true;
  if (body.stream === true) return false;
  const accept = (headers?.accept || "").toLowerCase();
  // `messages` keeps this off raw v1internal bodies, which always stream.
  if (!accept.includes("text/event-stream") && Array.isArray(body.messages)
    && detectClientTool(headers || {}, body) === "antigravity") return true;
  return accept.includes("application/json") && !accept.includes("text/event-stream");
}
