// The opening of an upstream SSE reply: everything before its first real content.
//
// Some upstreams answer 200 and then send their failure as an event ("Daily IP
// request limit reached"), often after comments or a role-only chunk. Nothing
// has reached the client at that point, so the attempt can still fail like any
// HTTP error: account cooldown, next account, next combo model. This reads up to
// the first content, then hands the stream on byte for byte. Once content was
// seen the stream is never judged again, so nothing is ever replayed after it.
import { HTTP_STATUS, STREAM_OPENING_MAX_BYTES } from "../config/runtimeConfig.js";
import {
  LIMIT_REFUSAL_TEXT, RESPONSES_REQUEST_ERROR_CODES, SAME_REQUEST_ERROR_LIMIT_PATTERNS, STREAM_ERROR_STATUS,
} from "../config/errorConfig.js";
import { RESPONSES_ITEM } from "../translator/schema/index.js";
import { isLimitError } from "./limitHold.js";

type Json = Record<string, any>;

const STATUS_BY_NAME = new Map<string, number>(Object.entries(STREAM_ERROR_STATUS));

export interface StreamError {
  status: number;
  message: string;
  resetsAtMs: number | null;
  /** The event as the upstream sent it, shaped `{ error }` for an executor's parseError. */
  body: string;
}

type Verdict = "wait" | "content" | { error: StreamError };

const isObject = (value: unknown): value is Json => value !== null && typeof value === "object" && !Array.isArray(value);
const isBlank = (value: unknown): boolean => value == null || value === "" || (Array.isArray(value) && value.length === 0);

const UNIT_MS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
const RETRY_IN = /\b(?:try again|retry|resets?)\s+(?:in|after)\s+((?:\d+(?:\.\d+)?\s*(?:ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?)\b\s*,?\s*|\d+(?:\.\d+)?(?:ms|[smhd])(?=\d))+)/i;

/** How long an error's text says to wait ("Try again in 69522s", "in 6m0s"), in ms. */
export function retryDelayMs(text: string): number | null {
  const wait = RETRY_IN.exec(text)?.[1];
  if (!wait) return null;
  let total = 0;
  for (const [, amount, unit] of wait.matchAll(/(\d+(?:\.\d+)?)\s*([a-z]+)/gi)) {
    const name = unit.toLowerCase();
    total += Number(amount) * UNIT_MS[name === "ms" || name.startsWith("milli") ? "ms" : name[0]];
  }
  return total > 0 ? total : null;
}

const httpStatus = (value: unknown): number | null => {
  const n = typeof value === "number" ? value : typeof value === "string" && /^\d{3}$/.test(value) ? Number(value) : 0;
  return n >= 400 && n <= 599 ? n : null;
};

// The status the upstream should have answered with. Its own number or error
// type decides, except that limit wording beats a generic "invalid request".
function statusOf(error: Json, message: string): number {
  const stated = [error.status, error.status_code, error.code].map(httpStatus).find(Boolean)
    || [error.code, error.type, error.status].map((name) => STATUS_BY_NAME.get(String(name ?? "").toLowerCase())).find(Boolean);
  if (stated && stated !== HTTP_STATUS.BAD_REQUEST) return stated;
  const tooLong = SAME_REQUEST_ERROR_LIMIT_PATTERNS.some((pattern) => pattern.test(message));
  if (!tooLong && (retryDelayMs(message) || isLimitError(0, message) || LIMIT_REFUSAL_TEXT.test(message))) return HTTP_STATUS.RATE_LIMITED;
  return stated || HTTP_STATUS.BAD_GATEWAY;
}

function toStreamError(raw: unknown): StreamError {
  const error: Json = isObject(raw) ? raw : { message: String(raw) };
  const text = error.message ?? error.detail ?? error.code ?? error.type;
  const message = typeof text === "string" && text ? text : JSON.stringify(raw);
  const status = statusOf(error, message);
  const seconds = [error.resets_in_seconds, error.retry_after].find((n) => typeof n === "number" && n > 0);
  const waitMs = seconds ? seconds * 1000 : retryDelayMs(message);
  const limited = status === HTTP_STATUS.RATE_LIMITED || status === HTTP_STATUS.SERVICE_UNAVAILABLE;
  return { status, message, resetsAtMs: limited && waitMs ? Date.now() + waitMs : null, body: JSON.stringify({ error }) };
}

// The error an event carries, in any upstream format: OpenAI and Gemini
// `{error}`, Claude `{type:"error",error}`, Responses `{type:"error",message}`
// and `response.failed`.
function errorIn(event: Json, name: string): unknown {
  if (event.error) return event.error;
  if (name === "response.failed") return event.response?.error || "upstream reported response.failed";
  return name === "error" ? event : null;
}

// Openers that carry no output yet. Anything not known to be one is content, so
// an unfamiliar stream is passed on at once rather than held.
function isOpener(event: Json, name: string): boolean {
  if (Array.isArray(event.choices)) {
    return event.choices.every((choice: Json) => !choice?.finish_reason && !choice?.text && !choice?.message
      && Object.entries(choice?.delta || {}).every(([key, value]) => key === "role" || isBlank(value)));
  }
  if (["message_start", "ping", "response.created", "response.queued", "response.in_progress"].includes(name)) return true;
  if (name === "response.output_item.added") {
    const { type, content, summary, encrypted_content } = event.item || {};
    return (type === RESPONSES_ITEM.MESSAGE && isBlank(content))
      || (type === RESPONSES_ITEM.REASONING && isBlank(summary) && isBlank(content) && isBlank(encrypted_content));
  }
  if (name === "response.content_part.added") return event.part?.type === RESPONSES_ITEM.OUTPUT_TEXT && !event.part.text;
  if (name === "content_block_start") {
    const block = event.content_block;
    return (block?.type === "text" && !block.text) || (block?.type === "thinking" && !block.thinking);
  }
  return false;
}

function judge(line: string, eventName: string): Verdict {
  const data = line.startsWith("data:") ? line.slice(5).trim() : line.startsWith("{") ? line : "";
  if (!data) return "wait";
  if (data === "[DONE]") return "content";
  let event: unknown;
  // Not JSON: the stream transform drops such a line, so it isn't content.
  try { event = JSON.parse(data); } catch { return "wait"; }
  if (!isObject(event)) return "content";
  const name = typeof event.type === "string" ? event.type : eventName;
  const error = errorIn(event, name);
  if (error) {
    // A Responses client acts on these itself (Codex compacts on
    // context_length_exceeded), and no other account would answer differently.
    const code = isObject(error) ? error.code : null;
    if ((name === "response.failed" || name === "error") && RESPONSES_REQUEST_ERROR_CODES.has(code)) return "content";
    return { error: toStreamError(error) };
  }
  return isOpener(event, name) ? "wait" : "content";
}

const isEventStream = (response: Response): boolean => {
  const type = (response.headers?.get?.("content-type") || "").toLowerCase();
  return !type || type.includes("text/event-stream");
};

/**
 * Read `response` up to its first content. Resolves to a response that streams
 * exactly what the upstream sent or, when the upstream reported an error first,
 * to an error response with the status it stands for and the parsed error as
 * `streamError`. Rejects when the connection fails, stalls or ends first, as a
 * fetch that never answered does.
 *
 * @param holdMs - pass the stream on after this long even without content, for
 *   a client whose response headers wait on it. 0: no limit.
 * @param stallMs - fail after this long without a byte
 * @param passOn - pass the stream on as it is once this aborts, content or not
 * @param signal - ends the read with an AbortError when the attempt is dropped
 */
export async function readStreamOpening(
  response: Response,
  { holdMs = 0, stallMs = 0, passOn = null, signal = null }: { holdMs?: number; stallMs?: number; passOn?: AbortSignal | null; signal?: AbortSignal | null } = {},
): Promise<Response> {
  if (!response?.ok || !response.body || !isEventStream(response)) return response;

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const held: Uint8Array[] = [];
  let heldBytes = 0;
  let firstByteAt = 0;
  let buffer = "";
  let eventName = "";
  // A read still waiting when the hold ran out; the passed-on stream takes it over.
  let pending: ReturnType<typeof reader.read> | null = null;
  let holdTimer: ReturnType<typeof setTimeout> | undefined;
  const holdOver = new Promise<"hold">((resolve) => {
    passOn?.addEventListener("abort", () => resolve("hold"), { once: true });
    if (holdMs > 0) holdTimer = setTimeout(resolve, holdMs, "hold");
  });
  let onAbort = () => {};
  const aborted = new Promise<"aborted">((resolve) => { onAbort = () => resolve("aborted"); });
  if (signal?.aborted) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });

  const scan = (text: string, atEnd: boolean): Verdict => {
    const lines = (buffer + text).split("\n");
    buffer = atEnd ? "" : lines.pop() || "";
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) eventName = "";
      else if (line.startsWith("event:")) eventName = line.slice(6).trim();
      else {
        const verdict = judge(line, eventName);
        if (verdict !== "wait") return verdict;
      }
    }
    return "wait";
  };

  try {
    let verdict: Verdict = "wait";
    while (verdict === "wait" && heldBytes < STREAM_OPENING_MAX_BYTES) {
      pending = reader.read();
      let stallTimer: ReturnType<typeof setTimeout> | undefined;
      const stalled = new Promise<"stalled">((resolve) => {
        if (stallMs > 0) stallTimer = setTimeout(resolve, stallMs, "stalled");
      });
      const next = await Promise.race([aborted, pending, holdOver, stalled]).finally(() => clearTimeout(stallTimer));
      if (next === "aborted") throw new DOMException("The operation was aborted", "AbortError");
      if (next === "hold") break;
      if (next === "stalled") throw new Error("upstream stream stalled before any content");
      pending = null;
      if (next.done) {
        verdict = scan(decoder.decode(), true);
        if (verdict === "wait") throw new Error("upstream stream ended before any content");
        break;
      }
      firstByteAt ||= Date.now();
      held.push(next.value);
      heldBytes += next.value.byteLength;
      verdict = scan(decoder.decode(next.value, { stream: true }), false);
    }
    if (typeof verdict === "object") {
      reader.cancel().catch(() => {});
      const { error } = verdict;
      const failed = new Response(error.body, { status: error.status, headers: { "Content-Type": "application/json" } });
      return Object.assign(failed, { streamError: error });
    }
  } catch (error) {
    pending?.catch(() => {});
    reader.cancel().catch(() => {});
    throw error;
  } finally {
    clearTimeout(holdTimer);
    signal?.removeEventListener("abort", onAbort);
  }

  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const chunk = held.shift();
      if (chunk) { controller.enqueue(chunk); return; }
      const read = pending || reader.read();
      pending = null;
      const { done, value } = await read;
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel: (reason) => reader.cancel(reason),
  }, { highWaterMark: 0 });
  // What a cut-short reply is charged from: the upstream's first byte, not when
  // its opening had been read.
  const upstreamStartedAt = (response as Response & { upstreamStartedAt?: number }).upstreamStartedAt || firstByteAt;
  return Object.assign(
    new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers }),
    upstreamStartedAt ? { upstreamStartedAt } : {},
  );
}
