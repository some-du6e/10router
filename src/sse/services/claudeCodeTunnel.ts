import { FORMATS } from "open-sse/translator/formats.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import { detectClientTool } from "open-sse/utils/clientDetector.js";
import { buildErrorBody } from "open-sse/utils/error.js";

export const CLAUDE_CODE_TUNNEL_PROVIDER = "claude";

export const CLAUDE_CODE_TUNNEL_ERROR =
  "Claude Code tunnel is enabled: only Claude Code clients can use the claude (cc) upstream. Disable it under Providers → Claude Code to allow other clients.";

type HeadersInput = Headers | Record<string, string> | null | undefined;

function normalizeHeaders(headers: HeadersInput): Record<string, string> {
  if (!headers) return {};
  if (typeof (headers as Headers).forEach === "function") {
    const out: Record<string, string> = {};
    (headers as Headers).forEach((value, key) => {
      out[key.toLowerCase()] = value;
    });
    return out;
  }
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === "string") out[key.toLowerCase()] = value;
  }
  return out;
}

/**
 * Whether Claude Code tunnel mode is enabled. Defaults to on unless explicitly
 * set to `false` in settings.
 */
export function isClaudeCodeTunnelEnabled(
  settings: { claudeCodeTunnelOnly?: unknown } | null | undefined,
): boolean {
  return settings?.claudeCodeTunnelOnly !== false;
}

/**
 * Whether the incoming request is a genuine Claude Code client speaking the
 * Anthropic Messages API (lossless native passthrough into the `claude` upstream).
 */
export function isClaudeCodeTunnelClient({
  headers,
  body,
  sourceFormat,
}: {
  headers?: HeadersInput;
  body?: Record<string, unknown> | null;
  sourceFormat?: string | null;
}): boolean {
  if (sourceFormat !== FORMATS.CLAUDE) return false;
  return detectClientTool(normalizeHeaders(headers), body || {}) === "claude";
}

/**
 * Whether routing to `provider` is blocked for this request by Claude Code tunnel mode.
 */
export function isClaudeCodeTunnelBlocked({
  provider,
  settings,
  headers,
  body,
  sourceFormat,
}: {
  provider?: string | null;
  settings?: { claudeCodeTunnelOnly?: unknown } | null;
  headers?: HeadersInput;
  body?: Record<string, unknown> | null;
  sourceFormat?: string | null;
}): boolean {
  if (provider !== CLAUDE_CODE_TUNNEL_PROVIDER) return false;
  if (!isClaudeCodeTunnelEnabled(settings)) return false;
  return !isClaudeCodeTunnelClient({ headers, body, sourceFormat });
}

/**
 * 403 refusal shaped like the client's API: Anthropic error envelope on Messages,
 * OpenAI error envelope everywhere else.
 */
export function claudeCodeTunnelRefusal(sourceFormat?: string | null): Response {
  const { error } = buildErrorBody(HTTP_STATUS.FORBIDDEN, CLAUDE_CODE_TUNNEL_ERROR);
  const body = sourceFormat === FORMATS.CLAUDE
    ? { type: "error", error: { type: "permission_error", message: error.message } }
    : { error: { ...error, type: "permission_error", code: "claude_code_tunnel_only" } };
  return new Response(JSON.stringify(body), {
    status: HTTP_STATUS.FORBIDDEN,
    headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
  });
}

/**
 * Drop direct `claude` (`cc`) members from a combo or adapter list when the
 * caller is blocked by Claude Code tunnel mode. Nested combo names resolve to
 * no provider here and stay in the list so their own members are checked when
 * expanded.
 */
export async function filterClaudeTunnelModels(
  models: string[],
  blocked: boolean,
  resolveProvider: (modelStr: string) => Promise<string | null | undefined>,
): Promise<{ models: string[]; removedAny: boolean }> {
  if (!blocked || !Array.isArray(models) || models.length === 0) {
    return { models, removedAny: false };
  }
  const providers = await Promise.all(models.map((m) => resolveProvider(m).catch(() => null)));
  const kept: string[] = [];
  let removedAny = false;
  for (let i = 0; i < models.length; i++) {
    if (providers[i] === CLAUDE_CODE_TUNNEL_PROVIDER) {
      removedAny = true;
    } else {
      kept.push(models[i]);
    }
  }
  return { models: kept, removedAny };
}
