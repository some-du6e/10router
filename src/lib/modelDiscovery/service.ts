// Unified live model discovery service.
//
// Resolution order for every LLM provider:
//   1. Account's live /models endpoint (or bespoke live resolver), cached on
//      disk per connection with stale-while-revalidate and in-flight dedupe.
//   2. Daily-synced models.dev catalog (for providers with no /models API, or
//      as a cold-cache fallback when a live endpoint is down).
//   3. Built-in static registry list (offline first boot / explicit static).
//
// A failed refresh never wipes the last good cached model list; it records
// `lastError` and keeps serving the cached entries.

import { PROVIDER_DISCOVERY } from "open-sse/providers/index.js";
import { getModelsByProviderId } from "open-sse/config/providerModels.js";
import { resolveOllamaLocalHost } from "open-sse/config/providers.js";
import { modelVersionKey } from "open-sse/providers/models/modelIdMatch.js";
import { ANTIGRAVITY_CONFIG } from "@/lib/oauth/constants/oauth";
import { ANTIGRAVITY_IDE_USER_AGENT } from "open-sse/providers/shared.js";
import { normalizeCloudCodeProjectId } from "open-sse/services/usage/shared.js";
import { resolveKiroModels } from "open-sse/services/kiroModels.js";
import { resolveKimchiModels } from "open-sse/services/kimchiModels.js";
import { resolveQoderModels } from "open-sse/services/qoderModels.js";
import { resolveCopilotModels } from "open-sse/services/copilotModels.js";
import { resolveClinepassModels } from "open-sse/services/clinepassModels.js";
import { resolveGrokCliModels } from "open-sse/services/grokCliModels.js";
import { resolveCursorModels } from "open-sse/services/cursorModels.js";
import { resolveZedModels } from "open-sse/shared/zedAuth.js";
import {
  refreshGoogleToken,
  refreshCodexToken,
  refreshClaudeOAuthToken,
  saveRefreshedCredentials,
  updateProviderCredentials,
} from "@/sse/services/tokenRefresh";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { toProxyOptions } from "@/lib/network/proxyRouting.js";
import { resolveConnectionPlan } from "@/shared/utils/planCapability.js";
import {
  applyModelFilter,
  parseAntigravityModels,
  parseCodexModels,
  parseGeminiModels,
  parseOllamaModels,
  parseOpenAIStyleModels,
  parsePublicModels,
  type DiscoveredModel,
} from "./parsers.js";
import {
  cacheKeyFor,
  listDiscoveryCache,
  readDiscoveryCache,
  recordDiscoveryError,
  resetDiscoveryCache,
  writeDiscoveryCache,
  type DiscoverySource,
} from "./cache.js";
import {
  getModelsDevCatalogStatus,
  getModelsDevProviderModels,
  resetModelsDevCache,
} from "./modelsDev.js";

// The longest one provider's live catalog may take. Past it the caller falls
// back to cached/static models so one hung upstream can't stall /v1/models.
export const LIVE_CATALOG_TIMEOUT_MS = 8000;
export const DISCOVERY_TTL_MS = 15 * 60 * 1000;
const MAX_GEMINI_PAGES = 20;

const ANTIGRAVITY_MODELS_URL = "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels";
export const CODEX_CLIENT_VERSION = "0.174.0";
const CODEX_MODELS_URL = `https://chatgpt.com/backend-api/codex/models?client_version=${CODEX_CLIENT_VERSION}`;
const ANTHROPIC_VERSION = "2023-06-01";
const ANTHROPIC_OAUTH_BETA = "oauth-2025-04-20";

export interface DiscoveryConfig {
  style: "openai" | "anthropic" | "gemini" | "ollama" | "ollama-local" | "public" | "custom" | "models-dev" | "static";
  url?: string;
  filter?: string;
  parser?: string;
  resolver?: string;
  providerId?: string;
  modelsDevId?: string;
  reason?: string;
}

export interface ConnectionLike {
  id?: string;
  provider?: string;
  authType?: string;
  apiKey?: string;
  accessToken?: string;
  refreshToken?: string;
  email?: string;
  displayName?: string;
  projectId?: string;
  providerSpecificData?: Record<string, unknown>;
}

export interface DiscoverOptions {
  forceRefresh?: boolean;
  skipLive?: boolean;
  ttlMs?: number;
  timeoutMs?: number;
  onLiveTimeout?: (providerId: string) => void;
}

export interface DiscoverResult {
  models: DiscoveredModel[];
  source: DiscoverySource;
  fetchedAt: number | null;
  stale?: boolean;
  warning?: string;
  error?: string;
  status?: number;
}

interface LiveFetchOutcome {
  models: DiscoveredModel[];
  warning?: string;
  error?: string;
  status?: number;
}

export class LiveCatalogTimeoutError extends Error {
  providerId: string;
  constructor(providerId: string, timeoutMs: number) {
    super(`${providerId} model list timed out after ${timeoutMs} ms`);
    this.name = "LiveCatalogTimeoutError";
    this.providerId = providerId;
  }
}

export async function withLiveCatalogTimeout<T>(
  providerId: string,
  run: (signal: AbortSignal) => Promise<T> | T,
  timeoutMs = LIVE_CATALOG_TIMEOUT_MS,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new LiveCatalogTimeoutError(providerId, timeoutMs));
    }, timeoutMs);
  });
  try {
    return await Promise.race([Promise.resolve().then(() => run(controller.signal)), timedOut]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function getStaticProviderModels(providerId: string): DiscoveredModel[] {
  return (getModelsByProviderId(providerId) as DiscoveredModel[])
    .filter((m) => !m?.hidden)
    .map((m) => ({
      ...m,
      id: m.id,
      name: m.name || m.id,
    }));
}

function mergeWithStaticSeeds(providerId: string, dynamicModels: DiscoveredModel[]): DiscoveredModel[] {
  const staticChat = getStaticProviderModels(providerId).filter((m) => (m.kind || m.type || "llm") === "llm");
  const seenKeys = new Set(staticChat.map((m) => modelVersionKey(m.id.toLowerCase())));
  const merged = [...staticChat];
  for (const m of dynamicModels) {
    const key = modelVersionKey(m.id.toLowerCase());
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    merged.push(m);
  }
  return merged;
}

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

async function resolveConnectionRoute(connection?: ConnectionLike | null): Promise<{
  blockedReason: string | null;
  fetchImpl: FetchFn;
  proxyOptions: Record<string, unknown> | null;
}> {
  if (!connection) {
    return { blockedReason: null, fetchImpl: fetch, proxyOptions: null };
  }
  const route = toProxyOptions(
    await resolveConnectionProxyConfig(connection.providerSpecificData || {}, connection.provider || ""),
  ) as Record<string, unknown>;
  if (typeof route?.blockedReason === "string" && route.blockedReason) {
    return { blockedReason: route.blockedReason, fetchImpl: fetch, proxyOptions: null };
  }
  const useRoute = Boolean(
    route?.vercelRelayUrl || route?.direct || (route?.connectionProxyEnabled && route?.connectionProxyUrl),
  );
  const fetchImpl: FetchFn = useRoute
    ? async (url, options) => {
        const mod = await import("open-sse/utils/proxyFetch.js");
        return mod.proxyAwareFetch(url, options, route as unknown as null);
      }
    : fetch;
  return { blockedReason: null, fetchImpl, proxyOptions: useRoute ? route : null };
}

function isClaudeOAuthConnection(connection: ConnectionLike): boolean {
  if (connection.authType === "oauth") return true;
  if (typeof connection.accessToken === "string" && connection.accessToken.startsWith("sk-ant-oat")) return true;
  return Boolean(connection.accessToken && !connection.apiKey);
}

async function fetchAnthropicLive(
  url: string,
  connection: ConnectionLike,
  signal: AbortSignal,
): Promise<LiveFetchOutcome> {
  const { blockedReason, fetchImpl } = await resolveConnectionRoute(connection);
  if (blockedReason) return { models: [], error: `Request blocked: ${blockedReason}`, status: 502 };

  const oauth = isClaudeOAuthConnection(connection);
  const token = oauth ? connection.accessToken : (connection.apiKey || connection.accessToken);
  if (!token) return { models: [], error: "No valid token found", status: 401 };

  const buildHeaders = (t: string): Record<string, string> => (
    oauth
      ? {
          "Content-Type": "application/json",
          "anthropic-version": ANTHROPIC_VERSION,
          "anthropic-beta": ANTHROPIC_OAUTH_BETA,
          Authorization: `Bearer ${t}`,
        }
      : {
          "Content-Type": "application/json",
          "anthropic-version": ANTHROPIC_VERSION,
          "x-api-key": t,
        }
  );

  const requestUrl = (() => {
    try {
      const parsed = new URL(url);
      if (!parsed.searchParams.has("limit")) parsed.searchParams.set("limit", "1000");
      return parsed.toString();
    } catch {
      return url;
    }
  })();

  let response = await fetchImpl(requestUrl, { method: "GET", headers: buildHeaders(token), signal });
  if (oauth && (response.status === 401 || response.status === 403) && connection.refreshToken) {
    try {
      const refreshed = await refreshClaudeOAuthToken(connection.refreshToken);
      if (refreshed?.accessToken) {
        if (connection.id) await saveRefreshedCredentials(connection.id, refreshed);
        connection.accessToken = refreshed.accessToken;
        if (refreshed.refreshToken) connection.refreshToken = refreshed.refreshToken;
        response = await fetchImpl(requestUrl, { method: "GET", headers: buildHeaders(refreshed.accessToken), signal });
      }
    } catch {
      // keep original 401/403 response
    }
  }

  if (!response.ok) {
    return { models: [], error: `Failed to fetch models: ${response.status}`, status: response.status };
  }
  const data = await response.json();
  return { models: parseOpenAIStyleModels(data) };
}

async function fetchOAuthCustomLive(
  opts: {
    refreshFn: (conn: ConnectionLike, proxyOptions: Record<string, unknown> | null) => Promise<Record<string, unknown> | null>;
    fetchFn: (token: string, conn: ConnectionLike, fetchImpl: FetchFn, signal: AbortSignal) => Promise<Response>;
    parseFn: (data: unknown) => DiscoveredModel[];
    errorLabel: string;
  },
  connection: ConnectionLike,
  signal: AbortSignal,
): Promise<LiveFetchOutcome> {
  const { accessToken, refreshToken } = connection;
  if (!accessToken) return { models: [], error: "No valid token found", status: 401 };

  const { blockedReason, fetchImpl, proxyOptions } = await resolveConnectionRoute(connection);
  if (blockedReason) return { models: [], error: `Request blocked: ${blockedReason}`, status: 502 };

  let warning: string | undefined;
  try {
    let response = await opts.fetchFn(accessToken, connection, fetchImpl, signal);
    if (!response.ok && (response.status === 401 || response.status === 403) && refreshToken) {
      const refreshed = await opts.refreshFn(connection, proxyOptions);
      if (typeof refreshed?.accessToken === "string" && refreshed.accessToken) {
        if (connection.id) await saveRefreshedCredentials(connection.id, refreshed);
        connection.accessToken = refreshed.accessToken;
        if (typeof refreshed.refreshToken === "string" && refreshed.refreshToken) {
          connection.refreshToken = refreshed.refreshToken;
        }
        response = await opts.fetchFn(refreshed.accessToken, connection, fetchImpl, signal);
      }
    }
    if (response.ok) {
      const data = await response.json();
      const models = opts.parseFn(data);
      if (models.length > 0) return { models };
    } else {
      const errorText = await response.text().catch(() => "");
      const safeError = `${opts.errorLabel}: ${response.status}`;
      warning = `${safeError} ${errorText}`.trim();
      return { models: [], error: safeError, status: response.status, warning };
    }
  } catch (err) {
    warning = `${opts.errorLabel}: ${(err as Error)?.message || String(err)}`;
  }
  return { models: [], warning };
}

function mergeAntigravityConfiguredModels(liveModels: DiscoveredModel[]): DiscoveredModel[] {
  if (liveModels.length === 0) return [];
  const allStatic = (getModelsByProviderId("antigravity") || []) as Array<Record<string, unknown>>;
  const visibleStaticLlm: DiscoveredModel[] = [];
  const coveredIds = new Set<string>();
  const coveredUpstreamIds = new Set<string>();

  for (const m of allStatic) {
    const id = typeof m?.id === "string" ? m.id : "";
    const upstreamId = typeof m?.upstreamModelId === "string" ? m.upstreamModelId : "";
    const isLlm = !m?.kind || m.kind === "llm";
    if (upstreamId) {
      const lowerUpstream = upstreamId.toLowerCase();
      coveredUpstreamIds.add(lowerUpstream);
      const baseUpstream = lowerUpstream.replace(/\([^()]+\)\s*$/, "").trim();
      if (baseUpstream) coveredUpstreamIds.add(baseUpstream);
    }
    if (!id || !isLlm || m.hidden) continue;
    coveredIds.add(id.toLowerCase());
    visibleStaticLlm.push({
      ...m,
      id,
      name: typeof m.name === "string" && m.name ? m.name : id,
    });
  }

  const extras: DiscoveredModel[] = [];
  for (const model of liveModels) {
    const lower = model.id.toLowerCase();
    // Never replace configured tier aliases with their raw upstream IDs
    // (e.g. gemini-3.8-flash-tiered(high) when gemini-3.8-flash-high is configured).
    if (coveredIds.has(lower) || coveredUpstreamIds.has(lower)) continue;
    coveredIds.add(lower);
    extras.push(model);
  }
  return [...visibleStaticLlm, ...extras];
}

async function runCustomResolver(
  resolver: string,
  connection: ConnectionLike,
  signal: AbortSignal,
  forceRefresh: boolean,
): Promise<LiveFetchOutcome> {
  switch (resolver) {
    case "codex":
      return fetchOAuthCustomLive(
        {
          refreshFn: (conn, proxyOptions) => refreshCodexToken(conn.refreshToken, proxyOptions as unknown as null),
          fetchFn: (token, conn, fetchImpl, sig) => {
            const headers: Record<string, string> = {
              "Content-Type": "application/json",
              Accept: "application/json",
              Authorization: `Bearer ${token}`,
              originator: "codex_cli_rs",
            };
            const accountId = conn.providerSpecificData?.chatgptAccountId;
            if (typeof accountId === "string" && accountId.trim()) {
              headers["ChatGPT-Account-Id"] = accountId.trim();
            }
            return fetchImpl(CODEX_MODELS_URL, {
              method: "GET",
              headers,
              signal: sig,
            });
          },
          parseFn: parseCodexModels,
          errorLabel: "Failed to fetch Codex models",
        },
        connection,
        signal,
      );

    case "antigravity":
      return fetchOAuthCustomLive(
        {
          refreshFn: (conn, proxyOptions) =>
            refreshGoogleToken(
              conn.refreshToken,
              ANTIGRAVITY_CONFIG.clientId,
              ANTIGRAVITY_CONFIG.clientSecret,
              proxyOptions as unknown as null,
            ),
          fetchFn: (token, conn, fetchImpl, sig) => {
            const projectId =
              normalizeCloudCodeProjectId(conn.projectId) ||
              normalizeCloudCodeProjectId(conn.providerSpecificData?.projectId as string | undefined);
            const body = projectId ? { project: projectId } : {};
            return fetchImpl(ANTIGRAVITY_MODELS_URL, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${token}`,
                "User-Agent": ANTIGRAVITY_IDE_USER_AGENT,
              },
              body: JSON.stringify(body),
              signal: sig,
            });
          },
          parseFn: (data) => mergeAntigravityConfiguredModels(parseAntigravityModels(data)),
          errorLabel: "Failed to fetch Antigravity models",
        },
        connection,
        signal,
      );

    case "github": {
      const result = await resolveCopilotModels(
        {
          accessToken: connection.accessToken,
          refreshToken: connection.refreshToken,
          providerSpecificData: connection.providerSpecificData || {},
        },
        {
          log: console,
          forceRefresh,
          signal,
          onCredentialsRefreshed: async (refreshed: Record<string, unknown>) => {
            if (!connection.id) return;
            await updateProviderCredentials(connection.id, {
              copilotToken: refreshed.copilotToken,
              copilotTokenExpiresAt: refreshed.copilotTokenExpiresAt,
            });
          },
        },
      );
      return { models: (result?.models as DiscoveredModel[] | undefined) || [] };
    }

    case "kiro": {
      const result = await resolveKiroModels(
        {
          accessToken: connection.accessToken,
          refreshToken: connection.refreshToken,
          providerSpecificData: connection.providerSpecificData || {},
        },
        {
          log: console,
          forceRefresh,
          signal,
          onCredentialsRefreshed: async (refreshed: Record<string, unknown>) => {
            if (refreshed?.accessToken && connection.id) {
              await updateProviderCredentials(connection.id, refreshed);
              connection.accessToken = refreshed.accessToken as string;
              if (typeof refreshed.refreshToken === "string") connection.refreshToken = refreshed.refreshToken;
            }
          },
        },
      );
      const models = (result?.models as DiscoveredModel[] | undefined) || [];
      return models.length
        ? { models }
        : { models: [], warning: "Kiro returned no models; falling back to static catalog." };
    }

    case "qoder": {
      const { blockedReason, proxyOptions } = await resolveConnectionRoute(connection);
      if (blockedReason) return { models: [], error: `Request blocked: ${blockedReason}`, status: 502 };
      const result = await resolveQoderModels(
        {
          accessToken: connection.accessToken,
          apiKey: connection.apiKey,
          refreshToken: connection.refreshToken,
          email: connection.email,
          displayName: connection.displayName,
          providerSpecificData: connection.providerSpecificData || {},
        },
        {
          forceRefresh,
          signal,
          ...(proxyOptions ? { proxyOptions } : {}),
        },
      );
      const models = (result?.models as DiscoveredModel[] | undefined) || [];
      return models.length
        ? { models }
        : { models: [], warning: "Qoder returned no models; falling back to static catalog." };
    }

    case "kimchi": {
      const result = await resolveKimchiModels(
        {
          accessToken: connection.accessToken,
          apiKey: connection.apiKey,
          providerSpecificData: connection.providerSpecificData || {},
        },
        { forceRefresh, log: console },
      );
      const models = (result?.models as DiscoveredModel[] | undefined) || [];
      return models.length
        ? { models }
        : { models: [], warning: "Kimchi returned no live models; falling back to static catalog." };
    }

    case "clinepass": {
      const result = await resolveClinepassModels({
        accessToken: connection.accessToken,
        apiKey: connection.apiKey,
      });
      return { models: (result?.models as DiscoveredModel[] | undefined) || [] };
    }

    case "grok-cli": {
      const proxy = await resolveConnectionProxyConfig(connection.providerSpecificData || {}, connection.provider || "grok-cli");
      const proxyOptions = toProxyOptions(proxy) as Record<string, unknown>;
      if (typeof proxyOptions?.blockedReason === "string" && proxyOptions.blockedReason) {
        return { models: [], error: `Request blocked: ${proxyOptions.blockedReason}`, status: 502 };
      }
      const result = await resolveGrokCliModels(
        { ...connection, connectionId: connection.id },
        {
          log: console,
          signal,
          proxyOptions,
          onCredentialsRefreshed: async (refreshed: Record<string, unknown>) => {
            if (connection.id) await updateProviderCredentials(connection.id, refreshed);
          },
        },
      );
      const models = (result?.models as DiscoveredModel[] | undefined) || [];
      return models.length
        ? { models }
        : { models: [], warning: result?.warning || "Grok CLI returned no live models; using static catalog." };
    }

    case "cursor": {
      const result = await resolveCursorModels(
        {
          accessToken: connection.accessToken,
          providerSpecificData: connection.providerSpecificData || {},
        },
        { forceRefresh, signal, log: console },
      );
      const models = (result?.models as DiscoveredModel[] | undefined) || [];
      return models.length
        ? { models }
        : { models: [], warning: "Cursor returned no live models; falling back to static catalog." };
    }

    case "zed": {
      // No signal: resolveZedModels shares one in-flight /models fetch with chat
      // requests, so aborting it here would fail theirs too. The outer timeout
      // still cuts the list loose from it.
      const result = await resolveZedModels(
        {
          accessToken: connection.accessToken,
          providerSpecificData: connection.providerSpecificData || {},
        },
        forceRefresh ? { forceRefresh: true } : undefined,
      );
      const raw = (result?.models as Array<Record<string, unknown>> | undefined) || [];
      const models: DiscoveredModel[] = raw
        .filter((m) => !m.isDisabled)
        .map((m) => ({
          id: String(m.id || ""),
          name: String(m.name || m.id || ""),
          ...(m.supportsTools ? { capabilities: { tools: true } } : {}),
        }))
        .filter((m) => m.id !== "");
      return { models };
    }

    default:
      return { models: [] };
  }
}

async function fetchLiveModels(
  providerId: string,
  cfg: DiscoveryConfig,
  connection: ConnectionLike | null | undefined,
  signal: AbortSignal,
  forceRefresh: boolean,
): Promise<LiveFetchOutcome> {
  if (cfg.style === "public") {
    if (!cfg.url) return { models: [] };
    const { blockedReason, fetchImpl } = await resolveConnectionRoute(connection);
    if (blockedReason) return { models: [], error: `Request blocked: ${blockedReason}`, status: 502 };
    const response = await fetchImpl(cfg.url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal,
    });
    if (!response.ok) {
      return { models: [], error: `Failed to fetch models: ${response.status}`, status: response.status };
    }
    const data = await response.json();
    return { models: applyModelFilter(parsePublicModels(data, cfg.parser), cfg.filter) };
  }

  if (cfg.style === "ollama-local") {
    const url = `${resolveOllamaLocalHost(connection || {})}/api/tags`;
    const response = await fetch(url, {
      method: "GET",
      headers: { "Content-Type": "application/json" },
      signal,
    });
    if (!response.ok) {
      return { models: [], error: `Failed to fetch models: ${response.status}`, status: response.status };
    }
    const data = await response.json();
    return { models: parseOllamaModels(data) };
  }

  if (!connection) {
    return { models: [], error: "No connection provided", status: 401 };
  }

  if (cfg.style === "custom" && cfg.resolver) {
    return runCustomResolver(cfg.resolver, connection, signal, forceRefresh);
  }

  if (cfg.style === "anthropic" && cfg.url) {
    return fetchAnthropicLive(cfg.url, connection, signal);
  }

  const { blockedReason, fetchImpl } = await resolveConnectionRoute(connection);
  if (blockedReason) return { models: [], error: `Request blocked: ${blockedReason}`, status: 502 };

  if (cfg.style === "gemini" && cfg.url) {
    const apiKey = connection.apiKey;
    const accessToken = connection.accessToken;
    if (!apiKey && !accessToken) return { models: [], error: "No valid token found", status: 401 };
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (!apiKey && accessToken) headers.Authorization = `Bearer ${accessToken}`;

    const collected: DiscoveredModel[] = [];
    const seenTokens = new Set<string>();
    let pageToken = "";
    let completed = false;

    for (let page = 0; page < MAX_GEMINI_PAGES; page++) {
      const pageUrl = new URL(cfg.url);
      if (apiKey) pageUrl.searchParams.set("key", apiKey);
      if (pageToken) pageUrl.searchParams.set("pageToken", pageToken);
      const response = await fetchImpl(pageUrl.toString(), { method: "GET", headers, signal });
      if (!response.ok) {
        return { models: [], error: `Failed to fetch models: ${response.status}`, status: response.status };
      }
      const data = (await response.json()) as { nextPageToken?: unknown };
      collected.push(...parseGeminiModels(data));
      const next = typeof data?.nextPageToken === "string" ? data.nextPageToken.trim() : "";
      if (!next) {
        completed = true;
        break;
      }
      if (seenTokens.has(next)) {
        return { models: [], error: "Gemini model pagination returned a repeated page token", status: 502 };
      }
      seenTokens.add(next);
      pageToken = next;
    }

    if (!completed) {
      return { models: [], error: `Gemini model pagination exceeded ${MAX_GEMINI_PAGES} pages`, status: 502 };
    }

    const deduped: DiscoveredModel[] = [];
    const seenIds = new Set<string>();
    for (const model of collected) {
      if (seenIds.has(model.id)) continue;
      seenIds.add(model.id);
      deduped.push(model);
    }
    return { models: applyModelFilter(deduped, cfg.filter) };
  }

  if ((cfg.style === "openai" || cfg.style === "ollama") && cfg.url) {
    const token = connection.accessToken || connection.apiKey;
    if (!token) return { models: [], error: "No valid token found", status: 401 };
    const response = await fetchImpl(cfg.url, {
      method: "GET",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      signal,
    });
    if (!response.ok) {
      return { models: [], error: `Failed to fetch models: ${response.status}`, status: response.status };
    }
    const data = await response.json();
    const parsed = cfg.style === "ollama" ? parseOllamaModels(data) : parseOpenAIStyleModels(data);
    return { models: applyModelFilter(parsed, cfg.filter) };
  }

  return { models: [] };
}

const inFlight = new Map<string, { promise: Promise<LiveFetchOutcome>; generation: number }>();
const nextGenerationByKey = new Map<string, number>();
const committedGenerationByKey = new Map<string, number>();

function allocateGeneration(key: string): number {
  const next = (nextGenerationByKey.get(key) || 0) + 1;
  nextGenerationByKey.set(key, next);
  return next;
}

function commitDiscoveryCacheIfNewest(
  key: string,
  generation: number,
  entry: Parameters<typeof writeDiscoveryCache>[1],
): boolean {
  const lastCommitted = committedGenerationByKey.get(key) || 0;
  if (generation <= lastCommitted) return false;
  committedGenerationByKey.set(key, generation);
  writeDiscoveryCache(key, entry);
  return true;
}

function runLiveDeduped(
  key: string,
  providerId: string,
  cfg: DiscoveryConfig,
  connection: ConnectionLike | null | undefined,
  timeoutMs: number,
  forceRefresh: boolean,
): { promise: Promise<LiveFetchOutcome>; generation: number } {
  if (!forceRefresh) {
    const existing = inFlight.get(key);
    if (existing) return existing;
  }

  const generation = allocateGeneration(key);
  const promise = withLiveCatalogTimeout(
    providerId,
    (signal) => fetchLiveModels(providerId, cfg, connection, signal, forceRefresh),
    timeoutMs,
  );

  const entry = {
    generation,
    promise: promise.finally(() => {
      if (inFlight.get(key) === entry) inFlight.delete(key);
    }),
  };
  if (!forceRefresh) inFlight.set(key, entry);
  return entry;
}

export function getProviderDiscoveryConfig(providerId: string): DiscoveryConfig | null {
  return ((PROVIDER_DISCOVERY as Record<string, DiscoveryConfig>)[providerId]) || null;
}

/**
 * Discover models for a single provider (and optional account connection).
 */
export async function discoverProviderModels(
  providerId: string,
  connection?: ConnectionLike | null,
  options: DiscoverOptions = {},
): Promise<DiscoverResult> {
  const cfg = getProviderDiscoveryConfig(providerId);
  const {
    forceRefresh = false,
    skipLive = false,
    ttlMs = DISCOVERY_TTL_MS,
    timeoutMs = LIVE_CATALOG_TIMEOUT_MS,
    onLiveTimeout,
  } = options;

  if (!cfg || cfg.style === "static") {
    return {
      models: getStaticProviderModels(providerId),
      source: "static",
      fetchedAt: null,
    };
  }

  if (cfg.style === "models-dev") {
    const dev = getModelsDevProviderModels(cfg.providerId || providerId);
    if (dev.models.length > 0) {
      return {
        models: mergeWithStaticSeeds(providerId, dev.models),
        source: "models-dev",
        fetchedAt: dev.fetchedAt,
      };
    }
    return {
      models: getStaticProviderModels(providerId),
      source: "static",
      fetchedAt: null,
    };
  }

  if (skipLive) {
    return {
      models: getStaticProviderModels(providerId),
      source: "static",
      fetchedAt: null,
    };
  }

  const key = cacheKeyFor(providerId, cfg.style === "public" ? "public" : connection?.id);
  const cached = readDiscoveryCache(key);
  const now = Date.now();

  if (!forceRefresh && cached && cached.models.length > 0) {
    const age = now - cached.fetchedAt;
    if (age >= 0 && age < ttlMs) {
      return {
        models: cached.models,
        source: "cache",
        fetchedAt: cached.fetchedAt,
      };
    }
    // Stale-while-revalidate: serve last good list immediately and refresh in background.
    const bg = runLiveDeduped(key, providerId, cfg, connection, timeoutMs, false);
    bg.promise
      .then((outcome) => {
        if (outcome.models.length > 0) {
          commitDiscoveryCacheIfNewest(key, bg.generation, {
            provider: providerId,
            connectionId: cfg.style === "public" ? "public" : (connection?.id || "default"),
            models: outcome.models,
            source: "live",
            fetchedAt: Date.now(),
            lastError: null,
          });
        } else if (outcome.error || outcome.warning) {
          if (bg.generation > (committedGenerationByKey.get(key) || 0)) {
            recordDiscoveryError(key, outcome.error || outcome.warning || "Empty model list");
          }
        }
      })
      .catch((err) => {
        if (bg.generation > (committedGenerationByKey.get(key) || 0)) {
          recordDiscoveryError(key, (err as Error)?.message || String(err));
        }
      });
    return {
      models: cached.models,
      source: "cache",
      fetchedAt: cached.fetchedAt,
      stale: true,
    };
  }

  const liveRun = runLiveDeduped(key, providerId, cfg, connection, timeoutMs, forceRefresh);
  try {
    const outcome = await liveRun.promise;
    if (outcome.models.length > 0) {
      const fetchedAt = Date.now();
      commitDiscoveryCacheIfNewest(key, liveRun.generation, {
        provider: providerId,
        connectionId: cfg.style === "public" ? "public" : (connection?.id || "default"),
        models: outcome.models,
        source: "live",
        fetchedAt,
        lastError: null,
      });
      return {
        models: outcome.models,
        source: "live",
        fetchedAt,
      };
    }

    const msg = outcome.error || outcome.warning || "Upstream returned no models";
    const currentCached = readDiscoveryCache(key) || cached;
    const isNewest = liveRun.generation > (committedGenerationByKey.get(key) || 0);
    if (currentCached && currentCached.models.length > 0) {
      if (isNewest) recordDiscoveryError(key, msg);
      return {
        models: currentCached.models,
        source: "cache",
        fetchedAt: currentCached.fetchedAt,
        stale: isNewest,
        warning: outcome.warning || outcome.error,
        error: outcome.error,
        status: outcome.status,
      };
    }

    if (cfg.modelsDevId) {
      const dev = getModelsDevProviderModels(cfg.modelsDevId);
      if (dev.models.length > 0) {
        return {
          models: mergeWithStaticSeeds(providerId, dev.models),
          source: "models-dev",
          fetchedAt: dev.fetchedAt,
          warning: outcome.warning || outcome.error,
          error: outcome.error,
          status: outcome.status,
        };
      }
    }

    return {
      models: getStaticProviderModels(providerId),
      source: "static",
      fetchedAt: null,
      warning: outcome.warning,
      error: outcome.error,
      status: outcome.status,
    };
  } catch (err) {
    if (err instanceof LiveCatalogTimeoutError) {
      onLiveTimeout?.(providerId);
    }
    const msg = (err as Error)?.message || String(err);
    const currentCached = readDiscoveryCache(key) || cached;
    const isNewest = liveRun.generation > (committedGenerationByKey.get(key) || 0);
    if (currentCached && currentCached.models.length > 0) {
      if (isNewest) recordDiscoveryError(key, msg);
      return {
        models: currentCached.models,
        source: "cache",
        fetchedAt: currentCached.fetchedAt,
        stale: isNewest,
        warning: msg,
      };
    }
    if (cfg.modelsDevId) {
      const dev = getModelsDevProviderModels(cfg.modelsDevId);
      if (dev.models.length > 0) {
        return {
          models: mergeWithStaticSeeds(providerId, dev.models),
          source: "models-dev",
          fetchedAt: dev.fetchedAt,
          warning: msg,
        };
      }
    }
    return {
      models: getStaticProviderModels(providerId),
      source: "static",
      fetchedAt: null,
      warning: msg,
    };
  }
}

/**
 * Group a provider's active connections by plan tier so multi-account discovery
 * queries one representative per distinct plan (e.g. ChatGPT Free + Plus) and
 * falls back within a bucket if its first connection fails, without hammering
 * the upstream for every key on the same tier.
 */
export function groupConnectionsByPlan<T extends ConnectionLike>(conns: T[]): T[][] {
  const buckets = new Map<string, T[]>();
  for (const conn of conns) {
    const plan = resolveConnectionPlan(conn) || "__default__";
    const list = buckets.get(plan);
    if (list) list.push(conn);
    else buckets.set(plan, [conn]);
  }
  return [...buckets.values()];
}

/**
 * Discover models across all active connections of a provider, querying one
 * representative per distinct plan tier and unioning their catalogs.
 */
export async function discoverProviderModelsAcrossConnections(
  providerId: string,
  connections: ConnectionLike[],
  options: DiscoverOptions = {},
): Promise<DiscoverResult> {
  const activeConns = (connections || []).filter(Boolean);
  const cfg = getProviderDiscoveryConfig(providerId);
  if (!cfg || cfg.style === "public" || cfg.style === "static" || cfg.style === "models-dev" || activeConns.length <= 1) {
    return discoverProviderModels(providerId, activeConns[0] || null, options);
  }

  const buckets = groupConnectionsByPlan(activeConns);
  const timeoutMs = options.timeoutMs ?? LIVE_CATALOG_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;

  const bucketOutcomes = await Promise.all(
    buckets.map(async (bucket): Promise<DiscoverResult | null> => {
      let lastResult: DiscoverResult | null = null;
      for (const candidate of bucket) {
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) break;
        try {
          const res = await discoverProviderModels(providerId, candidate, {
            ...options,
            timeoutMs: remainingMs,
          });
          lastResult = res;
          if (res.source !== "static" && res.models.length > 0) {
            return res;
          }
        } catch (err) {
          lastResult = {
            models: [],
            source: "static",
            fetchedAt: null,
            error: (err as Error)?.message || String(err),
          };
        }
      }
      return lastResult;
    }),
  );

  const succeeded = bucketOutcomes.filter(
    (r): r is DiscoverResult => Boolean(r && r.source !== "static" && r.models.length > 0),
  );
  if (succeeded.length === 0) {
    return bucketOutcomes.find((r): r is DiscoverResult => Boolean(r)) || discoverProviderModels(providerId, activeConns[0], options);
  }

  const seenIds = new Set<string>();
  const mergedModels: DiscoveredModel[] = [];
  for (const res of succeeded) {
    for (const model of res.models) {
      if (!model?.id || seenIds.has(model.id)) continue;
      seenIds.add(model.id);
      mergedModels.push(model);
    }
  }

  const source: DiscoverySource = succeeded.some((r) => r.source === "live")
    ? "live"
    : succeeded.some((r) => r.source === "cache")
      ? "cache"
      : "models-dev";
  const fetchedAts = succeeded
    .map((r) => r.fetchedAt)
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0);
  const stale = succeeded.some((r) => Boolean(r.stale));
  const fetchedAt = fetchedAts.length > 0
    ? (stale ? Math.min(...fetchedAts) : Math.max(...fetchedAts))
    : null;
  const warning = succeeded.map((r) => r.warning).find(Boolean)
    || bucketOutcomes.map((r) => r?.warning || r?.error).find(Boolean);

  return {
    models: mergedModels,
    source,
    fetchedAt,
    ...(stale ? { stale: true } : {}),
    ...(warning ? { warning } : {}),
  };
}

export function getDiscoveryStatus() {
  return {
    providers: PROVIDER_DISCOVERY,
    cache: listDiscoveryCache(),
    modelsDev: getModelsDevCatalogStatus(),
  };
}

export function resetModelDiscoveryState(): void {
  inFlight.clear();
  nextGenerationByKey.clear();
  committedGenerationByKey.clear();
  resetDiscoveryCache();
  resetModelsDevCache();
}
