// ChatGPT Sound (the Codex "audiogen" plugin): sound effects, ambience,
// instrumental music and speech, as stereo WAV. Codex reaches it as tools on
// ChatGPT's hosted MCP server, so this calls those tools directly, with no
// model turn. Contract: codex-rs/codex-mcp/src/mcp/mod.rs (URL, product SKU)
// and the plugin's generate-audio skill (arguments, statuses, polling).
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { PROVIDER_MEDIA } from "../../providers/index.js";
import { HTTP_STATUS } from "../../config/runtimeConfig.js";
import { parseUpstreamError } from "../../utils/error.js";
import { proxyAwareFetch } from "../../utils/proxyFetch.js";
import { AudioError } from "./error.js";
import type { AudioAdapter, AudioContext, AudioCredentials } from "./types.js";

type Json = Record<string, unknown>;
interface Clip { url: string; size: number }
interface Outcome {
  state: "ready" | "pending" | "unknown" | "unconfirmed" | "blocked" | "voice_required" | "limited" | "failed";
  taskId: string | null;
  waitMs: number;
  clip: Clip | null;
  message: string;
}

interface SoundConfig {
  baseUrl: string;
  headers: Record<string, string>;
  defaultSeconds: number;
  maxSeconds: number;
  pollTimeoutMs: number;
}
const CONFIG = (PROVIDER_MEDIA as Record<string, { audioConfig: SoundConfig }>)["codex"].audioConfig;
const POLL_TOOL = "sound.get_audio_result";
const UNKNOWN_TOOL_CODE = -32001;
const CALL_TIMEOUT_MS = 5 * 60_000;
const DOWNLOAD_TIMEOUT_MS = 60_000;
const DEFAULT_WAIT_S = 10;
const MIN_WAIT_S = 3;
const MAX_WAIT_S = 60;
const MAX_CLIP_BYTES = 116_000_000;
// Passed to the tool unchanged when the client sends them.
const PASSTHROUGH = ["seed", "sections", "transcript", "transcript_mode", "sampling"];
const CAPTION_FIELDS = ["language", "keywords", "genres", "instruments"];

const isObject = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
// proxyFetch.js is JavaScript, so its `= null` default reads as "only null".
const proxyOptions = (credentials: AudioCredentials) => credentials.providerSpecificData as unknown as null;
const bad = (message: string) => new AudioError(HTTP_STATUS.BAD_REQUEST, message, "request");

export function buildToolCall(body: Json): { name: string; args: Json } {
  const seconds = body.seconds === undefined ? CONFIG.defaultSeconds : body.seconds;
  if (typeof seconds !== "number" || !(seconds >= 0.1 && seconds <= CONFIG.maxSeconds)) {
    throw bad(`seconds must be a number from 0.1 to ${CONFIG.maxSeconds}`);
  }
  const args: Json = { seconds: Math.round(seconds * 10) / 10 };
  const caption: Json = {};
  if (typeof body.prompt === "string" && body.prompt.trim()) caption.description = body.prompt.trim();
  for (const key of CAPTION_FIELDS) if (body[key] != null) caption[key] = body[key];
  if (Object.keys(caption).length) args.caption = caption;
  for (const key of PASSTHROUGH) if (body[key] != null) args[key] = body[key];

  if (body.voice_id == null) {
    if (body.caption_only_speech != null) args.caption_only_speech = body.caption_only_speech;
    return { name: "sound.generate_audio", args };
  }
  if (typeof body.voice_id !== "string" || !body.voice_id.trim()) throw bad("voice_id must be a non-empty string");
  // Speech in a saved or library voice goes through the extend tool.
  return { name: "sound.extend_audio", args: { ...args, voice_id: body.voice_id.trim() } };
}

// The JSON-RPC reply with this id, from a JSON or SSE body.
export function readRpcReply(text: string, id: string): Json | null {
  const candidates = text.trimStart().startsWith("{")
    ? [text]
    : text.split(/\r?\n\r?\n/).map((frame) => frame.split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .join("\n"));
  for (const candidate of candidates) {
    try {
      const message: unknown = JSON.parse(candidate);
      if (isObject(message) && message.id === id) return message;
    } catch { /* a ping or an empty frame */ }
  }
  return null;
}

export function readOutcome(result: Json): Outcome {
  const blocks = Array.isArray(result.content) ? result.content.filter(isObject) : [];
  const text = blocks.filter((b) => b.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n");
  const data = isObject(result.structuredContent) ? result.structuredContent : {};
  const status = String(data.status ?? "").toLowerCase();
  const clip = blocks.map(readClip).find(Boolean) ?? null;
  const taskId = typeof data.task_id === "string" ? data.task_id : text.match(/task[_ ]id["'\s:=`]+([\w-]+)/i)?.[1] ?? null;
  const wait = Number(data.retry_after_seconds ?? text.match(/(?:in|after|wait)\s+(\d+)\s*s/i)?.[1]) || DEFAULT_WAIT_S;

  let state: Outcome["state"];
  if (clip && !result.isError) state = "ready";
  else if (/blocked|content_policy/.test(status) || /moderation_blocked|content_policy_violation|\bblocked\b/i.test(text)) state = "blocked";
  else if (status === "voice_required" || /\bvoice_required\b/.test(text)) state = "voice_required";
  else if (status === "unconfirmed" || /\bunconfirmed\b/i.test(text)) state = "unconfirmed";
  else if (status === "resource_exhausted" || (result.isError && /resource_exhausted|(usage|rate|plan)[ _]limit|quota/i.test(text))) state = "limited";
  else if (result.isError || status === "failed" || status === "error") state = "failed";
  else if (status === "pending" || (!status && /\b(pending|in progress|still generating)\b/i.test(text))) state = "pending";
  else state = "unknown";

  return { state, taskId, waitMs: Math.min(MAX_WAIT_S, Math.max(MIN_WAIT_S, wait)) * 1000, clip, message: text.slice(0, 500) };
}

function readClip(block: Json): Clip | null {
  if (block.type !== "resource_link" || block.mimeType !== "audio/wav" || !isObject(block._meta)) return null;
  const url = block._meta["openai/downloadUrl"];
  if (typeof url !== "string" || typeof block.size !== "number") return null;
  return { url, size: block.size };
}

async function callTool(name: string, args: Json, credentials: AudioCredentials, deadline: number, signal?: AbortSignal | null): Promise<Outcome> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new AudioError(HTTP_STATUS.GATEWAY_TIMEOUT, "Sound is still generating", "upstream");
  const id = randomUUID();
  const timeout = AbortSignal.timeout(Math.min(CALL_TIMEOUT_MS, remaining));
  const response = await proxyAwareFetch(CONFIG.baseUrl, {
    method: "POST",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: {
      ...CONFIG.headers,
      "Authorization": `Bearer ${credentials.accessToken || ""}`,
      ...(credentials.providerSpecificData?.chatgptAccountId
        ? { "ChatGPT-Account-ID": credentials.providerSpecificData.chatgptAccountId }
        : {}),
      "Content-Type": "application/json",
      "Accept": "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
    // strictProxy: when a proxy drops the connection, the fetch would otherwise
    // send the call again directly, which could start a second clip.
  }, proxyOptions({ providerSpecificData: { ...credentials.providerSpecificData, strictProxy: true } }));

  if (!response.ok) {
    const { statusCode, message } = await parseUpstreamError(response);
    // The server refused the call itself, so no clip was started.
    const aboutAccount = [401, 402, 403, 429].includes(statusCode);
    throw new AudioError(statusCode, message, aboutAccount ? "account" : "upstream");
  }
  const reply = readRpcReply(await response.text(), id);
  if (isObject(reply?.error)) {
    const { code, message } = reply.error;
    if (code === UNKNOWN_TOOL_CODE) {
      throw new AudioError(HTTP_STATUS.FORBIDDEN, "This ChatGPT account doesn't have Sound. It needs a paid plan, and a workspace admin can turn it off.", "unsupported");
    }
    throw new AudioError(code === -32602 ? HTTP_STATUS.BAD_REQUEST : HTTP_STATUS.BAD_GATEWAY, `Sound: ${String(message)}`, code === -32602 ? "request" : "upstream");
  }
  if (!isObject(reply?.result)) throw new AudioError(HTTP_STATUS.BAD_GATEWAY, "Sound returned no result", "upstream");
  return readOutcome(reply.result);
}

async function download(clip: Clip, { credentials, signal }: AudioContext): Promise<Uint8Array<ArrayBuffer>> {
  const { protocol, hostname } = new URL(clip.url);
  if (protocol !== "https:" || !hostname.endsWith(".oaiusercontent.com") || !(clip.size > 44 && clip.size <= MAX_CLIP_BYTES)) {
    throw new AudioError(HTTP_STATUS.BAD_GATEWAY, "Sound returned an unexpected download link", "upstream");
  }
  const timeout = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
  // The link is signed: it takes no account headers.
  const response = await proxyAwareFetch(clip.url, {
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  }, proxyOptions(credentials));
  if (!response.ok) throw new AudioError(HTTP_STATUS.BAD_GATEWAY, `Sound download failed (${response.status})`, "upstream");
  // Never buffers more than the size Sound declared.
  const bytes = new Uint8Array(clip.size);
  let received = 0;
  for await (const chunk of response.body ?? []) {
    if (received + chunk.byteLength <= clip.size) bytes.set(chunk, received);
    received += chunk.byteLength;
    if (received > clip.size) break;
  }
  if (received !== clip.size || Buffer.from(bytes.buffer, 0, 4).toString("latin1") !== "RIFF") {
    throw new AudioError(HTTP_STATUS.BAD_GATEWAY, "Sound download was incomplete", "upstream");
  }
  return bytes;
}

const adapter: AudioAdapter = {
  async generate(body, context) {
    const { credentials, signal } = context;
    const { name, args } = buildToolCall(body);
    const deadline = Date.now() + CONFIG.pollTimeoutMs;
    let outcome = await callTool(name, args, credentials, deadline, signal);
    let taskId = outcome.taskId;
    let checkedUnknown = false;
    let resumed = false;

    // From here a clip may exist upstream. Nothing below may start a second one.
    try {
      while (outcome.state !== "ready") {
        taskId ??= outcome.taskId;
        if (outcome.state === "blocked") throw bad("Sound blocked this request under its content policy");
        if (outcome.state === "voice_required") throw bad("Speech needs a voice_id, or caption_only_speech: true to go without one");
        if (outcome.state === "limited") {
          throw new AudioError(HTTP_STATUS.RATE_LIMITED, outcome.message || "Sound limit reached", taskId ? "upstream" : "account");
        }
        if (outcome.state === "pending" && taskId && Date.now() + outcome.waitMs < deadline) {
          await sleep(outcome.waitMs, undefined, { signal: signal ?? undefined });
          outcome = await callTool(POLL_TOOL, { task_id: taskId }, credentials, deadline, signal);
        } else if (outcome.state === "unknown" && taskId && !checkedUnknown) {
          checkedUnknown = true;
          outcome = await callTool(POLL_TOOL, { task_id: taskId }, credentials, deadline, signal);
        } else if (outcome.state === "unconfirmed" && taskId && !resumed) {
          // Saved but not started: the same call with its id resumes that task.
          resumed = true;
          outcome = await callTool(name, { ...args, retry_task_id: taskId }, credentials, deadline, signal);
        } else if (outcome.state === "pending") {
          throw new AudioError(HTTP_STATUS.GATEWAY_TIMEOUT, "Sound is still generating", "upstream");
        } else {
          throw new AudioError(HTTP_STATUS.BAD_GATEWAY, outcome.message || "Sound generation failed", "upstream");
        }
      }
      return { bytes: await download(outcome.clip!, context), format: "wav" };
    } catch (error) {
      if (!taskId || signal?.aborted || (error instanceof AudioError && error.blame === "request")) throw error;
      // The clip belongs to this account, so another one can't finish it. A 401
      // or 429 would tell the client that nothing was started.
      const status = error instanceof AudioError && error.status === HTTP_STATUS.GATEWAY_TIMEOUT ? error.status : HTTP_STATUS.BAD_GATEWAY;
      const message = error instanceof Error ? error.message : String(error);
      throw new AudioError(status, `${message} (Sound task ${taskId})`, "upstream");
    }
  },
};

export default adapter;
