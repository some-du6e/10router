import { PROVIDER_MODELS, PROVIDER_ID_TO_ALIAS, getModelKind } from "@/shared/constants/models";
import {
  AI_PROVIDERS,
  getProviderAlias,
  isAnthropicCompatibleProvider,
  isOpenAICompatibleProvider,
} from "@/shared/constants/providers";
import { getProviderConnections, getCombos, getCustomModels, getModelAliases } from "@/lib/localDb";
import { getDisabledModels } from "@/lib/disabledModelsDb";
import { modelIdListHas } from "open-sse/providers/models/modelIdMatch.js";
import { capabilitiesFromServiceKind, getCapabilitiesForModel } from "open-sse/providers/capabilities.js";
import { filterModelsForRequest } from "@/sse/services/keyLimits.js";
import { resolveConnectionPlan } from "@/shared/utils/planCapability.js";
import {
  LIVE_CATALOG_TIMEOUT_MS,
  LiveCatalogTimeoutError,
  withLiveCatalogTimeout,
  discoverProviderModels,
  getProviderDiscoveryConfig,
} from "@/lib/modelDiscovery/service.js";

export { LIVE_CATALOG_TIMEOUT_MS, LiveCatalogTimeoutError, withLiveCatalogTimeout };

const parseOpenAIStyleModels = (data) => {
  if (Array.isArray(data)) return data;
  return data?.data || data?.models || data?.results || [];
};

// Header sent by fetchCompatibleModelIds to detect cross-instance /models fetches
// and break recursive loops between 10router instances connected to each other.
const INTERNAL_MODELS_FETCH_HEADER = "x-9r-internal-models-fetch";

// LLM kind sentinel — combos/models with no explicit kind default to LLM
const LLM_KIND = "llm";

// Map per-model `type` field (in PROVIDER_MODELS) to service kind.
// Models without `type` are treated as LLM.
const MODEL_TYPE_TO_KIND = {
  image: "image",
  tts: "tts",
  embedding: "embedding",
  stt: "stt",
  imageToText: "imageToText",
  video: "video",
};

function modelKind(model) {
  const k = model?.kind || model?.type;
  if (!k) return LLM_KIND;
  return MODEL_TYPE_TO_KIND[k] || LLM_KIND;
}

// For dynamic/unknown model IDs (compatible providers, alias map, custom models)
// fall back to provider-level kind matching when per-model type is unavailable.
function inferKindFromUnknownModelId(modelId) {
  const lower = String(modelId).toLowerCase();
  if (/embed/.test(lower)) return "embedding";
  if (/tts|speech|audio|voice/.test(lower)) return "tts";
  if (/image|imagen|dall-?e|flux|sdxl|sd-|stable-diffusion/.test(lower)) return "image";
  return LLM_KIND;
}

async function fetchCompatibleModelIds(connection) {
  if (!connection?.apiKey) return [];

  const baseUrl = typeof connection?.providerSpecificData?.baseUrl === "string"
    ? connection.providerSpecificData.baseUrl.trim().replace(/\/$/, "")
    : "";

  if (!baseUrl) return [];

  let url = `${baseUrl}/models`;
  const headers = {
    "Content-Type": "application/json",
  };

  if (isOpenAICompatibleProvider(connection.provider)) {
    headers.Authorization = `Bearer ${connection.apiKey}`;
  } else if (isAnthropicCompatibleProvider(connection.provider)) {
    if (url.endsWith("/messages/models")) {
      url = url.slice(0, -9);
    } else if (url.endsWith("/messages")) {
      url = `${url.slice(0, -9)}/models`;
    }
    headers["x-api-key"] = connection.apiKey;
    headers["anthropic-version"] = "2023-06-01";
    headers.Authorization = `Bearer ${connection.apiKey}`;
  } else {
    return [];
  }

  try {
    const controller = new AbortController();
    // Armed until the body is read: a body that stalls after its headers
    // would otherwise hold up the whole model list.
    const timeoutId = setTimeout(() => controller.abort(), 5000);
    let data;
    try {
      const response = await fetch(url, {
        method: "GET",
        headers: { ...headers, [INTERNAL_MODELS_FETCH_HEADER]: "1" },
        cache: "no-store",
        signal: controller.signal,
      });
      if (!response.ok) return [];
      data = await response.json();
    } finally {
      clearTimeout(timeoutId);
    }
    const rawModels = parseOpenAIStyleModels(data);

    return Array.from(
      new Set(
        rawModels
          .map((model) => model?.id || model?.name || model?.model)
          .filter((modelId) => typeof modelId === "string" && modelId.trim() !== "")
      )
    );
  } catch {
    return [];
  }
}

// Provider matches kindFilter when its serviceKinds intersect the requested kinds.
// LLM is the default kind for providers missing serviceKinds.
function providerMatchesKinds(providerId, kindFilter) {
  const provider = AI_PROVIDERS[providerId];
  const kinds = Array.isArray(provider?.serviceKinds) && provider.serviceKinds.length > 0
    ? provider.serviceKinds
    : [LLM_KIND];
  return kindFilter.some((k) => kinds.includes(k));
}

// Combo matches kindFilter when its `kind` field is in the list.
// Combos with no kind are treated as LLM.
function comboMatchesKinds(combo, kindFilter) {
  const kind = combo?.kind || LLM_KIND;
  return kindFilter.includes(kind);
}

// A provider's ids before any live lookup: the connection's chosen models,
// else the static table.
function staticModelIds(conn, providerModels) {
  const enabledModels = conn?.providerSpecificData?.enabledModels;
  const hasExplicitEnabledModels = Array.isArray(enabledModels) && enabledModels.length > 0;
  const rawModelIds = hasExplicitEnabledModels
    ? Array.from(new Set(enabledModels.filter((modelId) => typeof modelId === "string" && modelId.trim() !== "")))
    : providerModels.map((model) => model.id);
  return {
    rawModelIds,
    hasExplicitEnabledModels,
    liveModelKindById: new Map(),
    liveCapabilitiesById: new Map(),
    liveLimitsById: new Map(),
  };
}

// The prefix a provider's model ids are listed under: the connection's own
// prefix, else the provider's alias.
function outputAliasFor(providerId, conn) {
  const staticAlias = PROVIDER_ID_TO_ALIAS[providerId] || providerId;
  return (conn?.providerSpecificData?.prefix || getProviderAlias(providerId) || staticAlias).trim();
}

/**
 * Group a provider's active connections by plan tier so multi-account discovery
 * queries one representative per distinct plan (e.g. ChatGPT Free + Plus) and
 * falls back within a bucket if its first connection fails, without hammering
 * the upstream for every key on the same tier.
 */
function groupConnectionsByPlan(conns) {
  const buckets = new Map();
  for (const conn of conns) {
    const plan = resolveConnectionPlan(conn) || "__default__";
    const list = buckets.get(plan);
    if (list) list.push(conn);
    else buckets.set(plan, [conn]);
  }
  return [...buckets.values()];
}

async function discoverAcrossConnections(providerId, conns, discoveryCfg, { skipLiveCatalogs, onLiveTimeout }) {
  const primaryConn = conns[0];
  if (discoveryCfg.style === "public" || conns.length <= 1) {
    let timedOut = false;
    const discovered = await discoverProviderModels(providerId, primaryConn, {
      skipLive: skipLiveCatalogs,
      onLiveTimeout: (id) => {
        timedOut = true;
        onLiveTimeout?.(id, { alias: outputAliasFor(providerId, primaryConn) });
      },
    });
    const models = discovered.source !== "static" && discovered.models.length > 0 ? discovered.models : [];
    return { models, timedOut };
  }

  const deadline = Date.now() + LIVE_CATALOG_TIMEOUT_MS;
  const buckets = groupConnectionsByPlan(conns);
  let anyBucketTimedOut = false;
  const bucketResults = await Promise.allSettled(buckets.map(async (bucket) => {
    let timedOut = false;
    // A cached list whose last refresh failed is a frozen snapshot: the account
    // lost access, so the rest of the bucket gets a turn before we settle for it.
    let staleFallback = null;
    for (const candidate of bucket) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        timedOut = true;
        break;
      }
      let candidateTimedOut = false;
      try {
        const discovered = await discoverProviderModels(providerId, candidate, {
          skipLive: skipLiveCatalogs,
          timeoutMs: remainingMs,
          onLiveTimeout: () => { candidateTimedOut = true; },
        });
        if (discovered.source !== "static" && discovered.models.length > 0) {
          if (!discovered.error) return discovered.models;
          staleFallback ??= discovered.models;
        }
        if (candidateTimedOut) timedOut = true;
      } catch (err) {
        if (err instanceof LiveCatalogTimeoutError) timedOut = true;
        console.log(`Live model fetch failed for ${providerId}: ${err?.message || err}`);
      }
    }
    if (staleFallback) return staleFallback;
    if (timedOut) {
      anyBucketTimedOut = true;
      onLiveTimeout?.(providerId, { alias: outputAliasFor(providerId, primaryConn) });
    }
    return [];
  }));

  const seenIds = new Set();
  const merged = [];
  for (const outcome of bucketResults) {
    if (outcome.status !== "fulfilled") continue;
    for (const model of outcome.value) {
      if (!model?.id || seenIds.has(model.id)) continue;
      seenIds.add(model.id);
      merged.push(model);
    }
  }
  return { models: merged, timedOut: anyBucketTimedOut };
}

/**
 * One provider's model ids, with what its live/discovered catalog says about
 * them. A compatible endpoint with no models listed is asked for its /models
 * (5 s); a registered LLM provider goes through the shared discovery service
 * (disk-cached live catalog, models.dev, or static fallback). Non-LLM static
 * models on multi-kind providers (image/tts/stt/embedding) are preserved.
 */
async function resolveProviderModelIds(providerId, conns, { kindFilter, skipDynamicFetch, skipLiveCatalogs, onLiveTimeout }) {
  const connList = Array.isArray(conns) ? conns : [conns];
  const conn = connList[0];
  const staticAlias = PROVIDER_ID_TO_ALIAS[providerId] || providerId;
  const staticEntries = (PROVIDER_MODELS[staticAlias] || []).filter((m) => !m?.hidden);
  const result = staticModelIds(conn, staticEntries);
  const isCompatibleProvider = isOpenAICompatibleProvider(providerId) || isAnthropicCompatibleProvider(providerId);

  if (isCompatibleProvider && result.rawModelIds.length === 0 && !skipDynamicFetch) {
    result.rawModelIds = await fetchCompatibleModelIds(conn);
  }

  const discoveryCfg = !isCompatibleProvider ? getProviderDiscoveryConfig(providerId) : null;
  const shouldDiscoverLlm = Boolean(
    discoveryCfg &&
    discoveryCfg.style !== "static" &&
    kindFilter.includes(LLM_KIND) &&
    !result.hasExplicitEnabledModels &&
    !skipLiveCatalogs
  );

  if (shouldDiscoverLlm) {
    try {
      const { models: discoveredModels, timedOut } = await discoverAcrossConnections(providerId, connList, discoveryCfg, {
        skipLiveCatalogs,
        onLiveTimeout,
      });
      if (discoveredModels.length > 0) {
        const nonLlmStaticIds = staticEntries
          .filter((m) => modelKind(m) !== LLM_KIND)
          .map((m) => m.id);
        // If another plan bucket timed out, retain static LLM models as fallback
        // alongside the live models from the buckets that succeeded.
        const staticLlmFallbackIds = timedOut
          ? staticEntries.filter((m) => modelKind(m) === LLM_KIND).map((m) => m.id)
          : [];
        result.rawModelIds = [...discoveredModels.map((m) => m.id), ...staticLlmFallbackIds, ...nonLlmStaticIds];
        result.liveModelKindById = new Map(discoveredModels.filter((m) => m?.id).map((m) => [m.id, modelKind(m)]));
        result.liveCapabilitiesById = new Map(discoveredModels.filter((m) => m?.id && m.capabilities).map((m) => [m.id, m.capabilities]));
        result.liveLimitsById = new Map(
          discoveredModels
            .filter((m) => m?.id && (Number.isFinite(m.contextLength) || Number.isFinite(m.maxOutputTokens)))
            .map((m) => [m.id, { contextLength: m.contextLength, maxOutputTokens: m.maxOutputTokens }]),
        );
      }
    } catch (err) {
      if (err instanceof LiveCatalogTimeoutError) onLiveTimeout?.(providerId, { alias: outputAliasFor(providerId, conn) });
      console.log(`Live model fetch failed for ${providerId}: ${err?.message || err}`);
    }
  }
  return result;
}

/**
 * Build OpenAI-format models list filtered by service kinds.
 * @param {string[]} kindFilter - List of service kinds to include (e.g. ["llm"], ["webSearch","webFetch"]).
 * @param {object} [options] - skipDynamicFetch, skipLiveCatalogs, and
 *   onLiveTimeout(providerId, { alias }), told when a provider's live catalog
 *   timed out and its static models stood in; `alias` is the prefix its ids
 *   are listed under.
 */
export async function buildModelsList(kindFilter, options = {}) {
  // When this header is present, the /v1/models request came from another
  // 10router instance's fetchCompatibleModelIds — skip dynamic fetch to break
  // cross-instance recursive loops.
  const skipDynamicFetch = options.skipDynamicFetch === true;
  // Static lists only, no live provider catalogs: for callers that can't wait.
  const skipLiveCatalogs = options.skipLiveCatalogs === true;
  let connections = [];
  try {
    connections = await getProviderConnections();
    connections = connections.filter(c => c.isActive !== false);
  } catch (e) {
    console.log("Could not fetch providers, returning all models");
  }

  let combos = [];
  try {
    combos = await getCombos();
  } catch (e) {
    console.log("Could not fetch combos");
  }

  let customModels = [];
  try {
    customModels = await getCustomModels();
  } catch (e) {
    console.log("Could not fetch custom models");
  }

  let modelAliases = {};
  try {
    modelAliases = await getModelAliases();
  } catch (e) {
    console.log("Could not fetch model aliases");
  }

  let disabledByAlias = {};
  try {
    disabledByAlias = await getDisabledModels();
  } catch (e) {
    console.log("Could not fetch disabled models");
  }
  const isDisabled = (alias, modelId) => modelIdListHas(disabledByAlias[alias], modelId);

  const activeConnectionsByProvider = new Map();
  for (const conn of connections) {
    const list = activeConnectionsByProvider.get(conn.provider);
    if (list) list.push(conn);
    else activeConnectionsByProvider.set(conn.provider, [conn]);
  }

  const models = [];

  // Combos first (filtered by kind). Web combos expose `kind` so AI knows search vs fetch.
  for (const combo of combos) {
    if (!comboMatchesKinds(combo, kindFilter)) continue;
    const entry = {
      id: combo.name,
      object: "model",
      owned_by: "combo",
    };
    if (combo.kind === "webSearch" || combo.kind === "webFetch") {
      entry.kind = combo.kind;
    }
    models.push(entry);
  }

  if (connections.length === 0) {
    // DB unavailable -> return static models, filtered by per-model kind
    const aliasToProviderId = Object.fromEntries(
      Object.entries(PROVIDER_ID_TO_ALIAS).map(([id, alias]) => [alias, id])
    );
    for (const [alias, providerModels] of Object.entries(PROVIDER_MODELS)) {
      const providerId = aliasToProviderId[alias] || alias;
      if (!providerMatchesKinds(providerId, kindFilter)) continue;
      for (const model of providerModels) {
        if (model?.hidden) continue;
        if (!kindFilter.includes(modelKind(model))) continue;
        if (isDisabled(alias, model.id)) continue;
        models.push({
          id: `${alias}/${model.id}`,
          object: "model",
          owned_by: alias,
        });
      }
    }

    for (const customModel of customModels) {
      if (!customModel?.id || (customModel.type && customModel.type !== "llm")) continue;
      // Custom models without active connection are LLM-only by current schema
      if (!kindFilter.includes(LLM_KIND)) continue;
      const providerAlias = customModel.providerAlias;
      if (!providerAlias) continue;

      const modelId = String(customModel.id).trim();
      if (!modelId) continue;

      models.push({
        id: `${providerAlias}/${modelId}`,
        object: "model",
        owned_by: providerAlias,
      });
    }
  } else {
    // Each provider's model ids are fetched at once, in parallel, so the whole
    // list takes as long as its slowest provider (each capped), not their sum.
    const providers = [...activeConnectionsByProvider.entries()]
      .filter(([providerId]) => providerMatchesKinds(providerId, kindFilter));
    const resolved = await Promise.allSettled(providers.map(([providerId, conns]) =>
      resolveProviderModelIds(providerId, conns, { kindFilter, skipDynamicFetch, skipLiveCatalogs, onLiveTimeout: options.onLiveTimeout })));

    for (const [index, [providerId, conns]] of providers.entries()) {
      const conn = conns[0];
      const staticAlias = PROVIDER_ID_TO_ALIAS[providerId] || providerId;
      const outputAlias = outputAliasFor(providerId, conn);
      const providerModels = (PROVIDER_MODELS[staticAlias] || []).filter((m) => !m?.hidden);

      // Build kind lookup for static models so we can filter even when only IDs are exposed
      const staticModelKindById = new Map(
        providerModels.map((m) => [m.id, modelKind(m)])
      );
      const outcome = resolved[index];
      const { rawModelIds, liveModelKindById, liveCapabilitiesById, liveLimitsById } = outcome.status === "fulfilled"
        ? outcome.value
        : staticModelIds(conn, providerModels);

      const modelIds = rawModelIds
        .map((modelId) => {
          if (modelId.startsWith(`${outputAlias}/`)) {
            return modelId.slice(outputAlias.length + 1);
          }
          if (modelId.startsWith(`${staticAlias}/`)) {
            return modelId.slice(staticAlias.length + 1);
          }
          if (modelId.startsWith(`${providerId}/`)) {
            return modelId.slice(providerId.length + 1);
          }
          return modelId;
        })
        .filter((modelId) => typeof modelId === "string" && modelId.trim() !== "");

      const customModelKindById = new Map();
      const customModelIds = customModels
        .filter((m) => {
          if (!m?.id) return false;
          const kind = getModelKind(m) || LLM_KIND;
          // imageToText custom models are vision-capable chat models: expose them
          // both in the default LLM list and in /v1/models/image-to-text.
          if (!kindFilter.includes(kind) && !(kind === "imageToText" && kindFilter.includes(LLM_KIND))) return false;
          const alias = m.providerAlias;
          return alias === staticAlias || alias === outputAlias || alias === providerId;
        })
        .map((m) => {
          const modelId = String(m.id).trim();
          if (modelId) customModelKindById.set(modelId, getModelKind(m) || LLM_KIND);
          return modelId;
        })
        .filter((modelId) => modelId !== "");

      const aliasModelIds = Object.values(modelAliases || {})
        .filter((fullModel) => {
          if (typeof fullModel !== "string" || !fullModel.includes("/")) return false;
          return (
            fullModel.startsWith(`${outputAlias}/`) ||
            fullModel.startsWith(`${staticAlias}/`) ||
            fullModel.startsWith(`${providerId}/`)
          );
        })
        .map((fullModel) => {
          if (fullModel.startsWith(`${outputAlias}/`)) {
            return fullModel.slice(outputAlias.length + 1);
          }
          if (fullModel.startsWith(`${staticAlias}/`)) {
            return fullModel.slice(staticAlias.length + 1);
          }
          if (fullModel.startsWith(`${providerId}/`)) {
            return fullModel.slice(providerId.length + 1);
          }
          return fullModel;
        })
        .filter((modelId) => typeof modelId === "string" && modelId.trim() !== "");

      const mergedModelIds = Array.from(new Set([...modelIds, ...customModelIds, ...aliasModelIds]));

      for (const modelId of mergedModelIds) {
        // Resolve kind: prefer custom/live metadata, then static, then ID heuristics.
        const customKind = customModelKindById.get(modelId);
        const liveKind = liveModelKindById.get(modelId);
        const kind = customKind || liveKind || staticModelKindById.get(modelId) || inferKindFromUnknownModelId(modelId);
        // imageToText custom models stay in the LLM list (vision-capable chat models)
        const allowAsLlm = kind === "imageToText" && kindFilter.includes(LLM_KIND);
        if (!kindFilter.includes(kind) && !allowAsLlm) continue;
        if (isDisabled(outputAlias, modelId) || isDisabled(staticAlias, modelId)) continue;

        const model = {
          id: `${outputAlias}/${modelId}`,
          object: "model",
          owned_by: outputAlias,
        };
        // Live-catalog resolvers (kiro/qoder/github/clinepass) mostly only return
        // { id, name } — no per-model capability data. Fall back to the same
        // pattern-matched capabilities the dashboard uses (useModelCaps.js) so
        // dynamically-discovered LLM models still surface vision/reasoning/search/tools.
        const caps = liveCapabilitiesById.get(modelId)
          || capabilitiesFromServiceKind(customKind || liveKind)
          || (kind === LLM_KIND ? getCapabilitiesForModel(providerId, modelId) : null);
        if (caps) model.capabilities = caps;
        // Token limits under the snake_case names the OpenAI/OpenRouter
        // convention uses. `capabilities.contextWindow` is camelCase and nested,
        // so clients matching context_length find nothing, fall back to guessing
        // the window from the model name, and guess high — a 372k model read as
        // 1.05M never reaches its compaction threshold and hard-fails upstream.
        // Emitted at top level because not every client recurses into nested
        // objects; the camelCase `capabilities` block stays for compatibility.
        if (kind === LLM_KIND || allowAsLlm) {
          const liveLimits = liveLimitsById?.get(modelId);
          let contextWindow = Number.isFinite(liveLimits?.contextLength) ? liveLimits.contextLength : caps?.contextWindow;
          let maxOutput = Number.isFinite(liveLimits?.maxOutputTokens) ? liveLimits.maxOutputTokens : caps?.maxOutput;
          // Live-catalog and service-kind capabilities are usually partial
          // (often just { tools: true }), so fill the gaps from the static
          // table rather than emitting null and leaving clients to guess.
          if (!Number.isFinite(contextWindow) || !Number.isFinite(maxOutput)) {
            const fallback = getCapabilitiesForModel(providerId, modelId);
            if (!Number.isFinite(contextWindow)) contextWindow = fallback.contextWindow;
            if (!Number.isFinite(maxOutput)) maxOutput = fallback.maxOutput;
          }
          if (Number.isFinite(contextWindow)) model.context_length = contextWindow;
          if (Number.isFinite(maxOutput)) model.max_completion_tokens = maxOutput;
        }
        models.push(model);
      }

      // Web search/fetch — provider IS the model, expose as {alias}/search and/or {alias}/fetch with explicit kind
      const providerInfo = AI_PROVIDERS[providerId];
      if (kindFilter.includes("webSearch") && providerInfo?.searchConfig) {
        models.push({
          id: `${outputAlias}/search`,
          object: "model",
          kind: "webSearch",
          owned_by: outputAlias,
        });
      }
      if (kindFilter.includes("webFetch") && providerInfo?.fetchConfig) {
        models.push({
          id: `${outputAlias}/fetch`,
          object: "model",
          kind: "webFetch",
          owned_by: outputAlias,
        });
      }
    }
  }

  const dedupedModels = [];
  const seenModelIds = new Set();
  for (const model of models) {
    if (!model?.id || seenModelIds.has(model.id)) continue;
    seenModelIds.add(model.id);
    dedupedModels.push(model);
  }

  return dedupedModels;
}

/**
 * Handle CORS preflight
 */
export async function OPTIONS() {
  return new Response(null, {
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "*",
    },
  });
}

/**
 * GET /v1/models - OpenAI compatible models list (LLM/chat models only by default).
 * For other capabilities use /v1/models/{kind} (image, tts, stt, embedding, image-to-text, web).
 */
export async function GET(request) {
  try {
    // Detect cross-instance recursive /models fetch (another 10router fetching our /models)
    const skipDynamicFetch = request?.headers?.get(INTERNAL_MODELS_FETCH_HEADER) === "1";
    // A key with a model allowlist sees only the models it may use.
    const data = await filterModelsForRequest(request, await buildModelsList([LLM_KIND], { skipDynamicFetch }));
    return Response.json({ object: "list", data }, {
      headers: { "Access-Control-Allow-Origin": "*" },
    });
  } catch (error) {
    console.log("Error fetching models:", error);
    return Response.json(
      { error: { message: error.message, type: "server_error" } },
      { status: 500 }
    );
  }
}
