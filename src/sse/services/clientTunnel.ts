import { FORMATS } from "open-sse/translator/formats.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import { detectClientTool } from "open-sse/utils/clientDetector.js";
import { parseModel } from "open-sse/services/model.js";

export type ClientTunnelProvider = "claude" | "antigravity";
export type ClientTunnelSettingsKey = "claudeCodeTunnelOnly" | "antigravityTunnelOnly";

type HeadersInput = Headers | Record<string, string> | null | undefined;

export interface ClientTunnelRequest {
  headers?: HeadersInput;
  body?: Record<string, unknown> | null;
  sourceFormat?: string | null;
}

export interface ClientTunnelSettings {
  claudeCodeTunnelOnly?: unknown;
  antigravityTunnelOnly?: unknown;
}

export interface ClientTunnelSpec {
  provider: ClientTunnelProvider;
  alias: string;
  label: string;
  settingsKey: ClientTunnelSettingsKey;
  errorCode: string;
  errorMessage: string;
  matchesClient: (normalizedHeaders: Record<string, string>, body: Record<string, unknown>, sourceFormat?: string | null) => boolean;
}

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

export const CLIENT_TUNNELS: Record<ClientTunnelProvider, ClientTunnelSpec> = {
  claude: {
    provider: "claude",
    alias: "cc",
    label: "Claude Code",
    settingsKey: "claudeCodeTunnelOnly",
    errorCode: "claude_code_tunnel_only",
    errorMessage:
      "Claude Code tunnel is enabled: only Claude Code clients can use the claude (cc) upstream. Disable it under Providers → Claude Code to allow other clients.",
    matchesClient: (headers, body, sourceFormat) =>
      sourceFormat === FORMATS.CLAUDE && detectClientTool(headers, body) === "claude",
  },
  antigravity: {
    provider: "antigravity",
    alias: "ag",
    label: "Antigravity",
    settingsKey: "antigravityTunnelOnly",
    errorCode: "antigravity_tunnel_only",
    errorMessage:
      "Antigravity tunnel is enabled: only Antigravity clients can use the antigravity (ag) upstream. Disable it under Providers → Antigravity to allow other clients.",
    matchesClient: (headers, body) =>
      detectClientTool(headers, body) === "antigravity",
  },
};

export const CLIENT_TUNNEL_PROVIDERS = Object.keys(CLIENT_TUNNELS) as ClientTunnelProvider[];

export function getClientTunnelSpec(provider?: string | null): ClientTunnelSpec | null {
  if (!provider || !Object.prototype.hasOwnProperty.call(CLIENT_TUNNELS, provider)) return null;
  return CLIENT_TUNNELS[provider as ClientTunnelProvider];
}

/**
 * Whether client-only tunnel mode is enabled for `provider`. Defaults to on
 * unless explicitly set to `false` in settings.
 */
export function isClientTunnelEnabled(
  provider: ClientTunnelProvider,
  settings: ClientTunnelSettings | null | undefined,
): boolean {
  const spec = CLIENT_TUNNELS[provider];
  return settings?.[spec.settingsKey] !== false;
}

/**
 * Whether the incoming request is a genuine native client for `provider`.
 */
export function isClientTunnelAllowedClient(
  provider: ClientTunnelProvider,
  { headers, body, sourceFormat }: ClientTunnelRequest,
): boolean {
  const spec = CLIENT_TUNNELS[provider];
  return spec.matchesClient(normalizeHeaders(headers), body || {}, sourceFormat);
}

/**
 * Returns the set of tunnel-gated providers this request is NOT allowed to use.
 */
export function blockedClientTunnels({
  settings,
  headers,
  body,
  sourceFormat,
}: ClientTunnelRequest & { settings?: ClientTunnelSettings | null }): Set<ClientTunnelProvider> {
  const blocked = new Set<ClientTunnelProvider>();
  const normalized = normalizeHeaders(headers);
  const reqBody = body || {};
  for (const provider of CLIENT_TUNNEL_PROVIDERS) {
    if (isClientTunnelEnabled(provider, settings) && !CLIENT_TUNNELS[provider].matchesClient(normalized, reqBody, sourceFormat)) {
      blocked.add(provider);
    }
  }
  return blocked;
}

/**
 * Whether routing to `provider` is blocked for this request by its client tunnel.
 */
export function getBlockedClientTunnel({
  provider,
  settings,
  headers,
  body,
  sourceFormat,
}: ClientTunnelRequest & { provider?: string | null; settings?: ClientTunnelSettings | null }): ClientTunnelSpec | null {
  const spec = getClientTunnelSpec(provider);
  if (!spec) return null;
  if (!isClientTunnelEnabled(spec.provider, settings)) return null;
  if (spec.matchesClient(normalizeHeaders(headers), body || {}, sourceFormat)) return null;
  return spec;
}

/**
 * 403 refusal shaped like the client's API: Anthropic error envelope on Messages,
 * OpenAI error envelope everywhere else.
 */
export function clientTunnelRefusal(
  providers: ClientTunnelProvider | Iterable<ClientTunnelProvider>,
  sourceFormat?: string | null,
): Response {
  const list = typeof providers === "string" ? [providers] : Array.from(new Set(providers));
  let message: string;
  let code: string;
  if (list.length === 1) {
    const spec = CLIENT_TUNNELS[list[0]];
    message = spec.errorMessage;
    code = spec.errorCode;
  } else {
    const names = list.map((p) => `${CLIENT_TUNNELS[p].label} (${CLIENT_TUNNELS[p].alias})`).join(", ");
    message = `Client-only tunnel is enabled for ${names}: this client cannot use any target in the requested combo. Disable the tunnel under Providers to allow other clients.`;
    code = "client_tunnel_only";
  }

  const body = sourceFormat === FORMATS.CLAUDE
    ? { type: "error", error: { type: "permission_error", message } }
    : { error: { message, type: "permission_error", code } };
  return new Response(JSON.stringify(body), {
    status: HTTP_STATUS.FORBIDDEN,
    headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
  });
}

/**
 * Synchronously drop direct tunnel-gated members from a combo or adapter list
 * when the caller is blocked. Uses pure prefix parsing so unvisited combo
 * members are never looked up ahead of time; nested combos and aliases stay in
 * the list and are enforced lazily on expansion.
 */
export function filterClientTunnelModels(
  models: string[],
  blockedProviders: ReadonlySet<ClientTunnelProvider>,
): { models: string[]; removedProviders: ClientTunnelProvider[] } {
  if (!blockedProviders || blockedProviders.size === 0 || !Array.isArray(models) || models.length === 0) {
    return { models, removedProviders: [] };
  }
  const kept: string[] = [];
  const removed = new Set<ClientTunnelProvider>();
  for (const modelStr of models) {
    const parsed = parseModel(modelStr) as { provider?: string | null } | null;
    const provider = parsed?.provider as ClientTunnelProvider | undefined;
    if (provider && blockedProviders.has(provider)) {
      removed.add(provider);
    } else {
      kept.push(modelStr);
    }
  }
  return { models: kept, removedProviders: [...removed] };
}
