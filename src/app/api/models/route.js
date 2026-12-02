import { NextResponse } from "next/server";
import { getModelAliases, setModelAlias, getCustomModels } from "@/models";
import { getDisabledModels } from "@/lib/disabledModelsDb";
import { modelIdListHas } from "open-sse/providers/models/modelIdMatch.js";
import { AI_MODELS } from "@/shared/constants/config";
import { getProviderAlias, resolveProviderId } from "@/shared/constants/providers";
import { getCapabilitiesForModel } from "open-sse/providers/capabilities.js";
import { PROVIDER_DISCOVERY } from "open-sse/providers/index.js";
import { listDiscoveryCache } from "@/lib/modelDiscovery/cache.js";
import { getModelsDevProviderModels } from "@/lib/modelDiscovery/modelsDev.js";
import { DISCOVERY_TTL_MS } from "@/lib/modelDiscovery/service.js";

function stripProviderPrefix(modelId, providerId, providerAlias) {
  let clean = String(modelId || "").trim();
  if (!clean) return "";
  if (providerAlias && clean.startsWith(`${providerAlias}/`)) {
    clean = clean.slice(providerAlias.length + 1);
  } else if (providerId && clean.startsWith(`${providerId}/`)) {
    clean = clean.slice(providerId.length + 1);
  }
  return clean.trim();
}

// GET /api/models - Get models with aliases, capabilities, and discovered catalogs
export async function GET() {
  try {
    const modelAliases = await getModelAliases();
    const disabled = await getDisabledModels();

    const isModelDisabled = (providerOrAlias, modelId) => {
      const providerId = resolveProviderId(providerOrAlias);
      const alias = getProviderAlias(providerId) || providerOrAlias;
      return (
        modelIdListHas(disabled[alias], modelId) ||
        modelIdListHas(disabled[providerId], modelId) ||
        modelIdListHas(disabled[providerOrAlias], modelId)
      );
    };

    const models = AI_MODELS
      .filter((m) => !isModelDisabled(m.provider, m.model))
      .map((m) => {
        const providerId = resolveProviderId(m.provider);
        const fullModel = `${m.provider}/${m.model}`;
        const providerAlias = getProviderAlias(providerId) || m.provider;
        const routedModel = `${providerAlias}/${m.model}`;
        const c = getCapabilitiesForModel(m.provider, m.model);
        return {
          ...m,
          providerId,
          fullModel,
          routedModel,
          alias: modelAliases[fullModel] || m.model,
          source: "static",
          caps: {
            vision: c.vision,
            search: c.search,
            reasoning: c.reasoning,
            contextWindow: c.contextWindow,
            maxOutput: c.maxOutput,
          },
        };
      });

    const modelIndexByRouted = new Map();
    for (let i = 0; i < models.length; i++) {
      modelIndexByRouted.set(models[i].routedModel, i);
      modelIndexByRouted.set(models[i].fullModel, i);
    }

    // Merge cached live catalogs + local models.dev catalogs (non-blocking, no network).
    const now = Date.now();
    const cacheEntries = listDiscoveryCache();
    const cachedByProvider = new Map();
    for (const entry of Object.values(cacheEntries)) {
      if (!entry?.provider || !Array.isArray(entry.models) || entry.models.length === 0) continue;
      const entryAge = now - entry.fetchedAt;
      const entryStale = !(entryAge >= 0 && entryAge < DISCOVERY_TTL_MS);
      const entrySource = entryStale ? "cache" : (entry.source || "live");
      const existing = cachedByProvider.get(entry.provider);
      if (!existing) {
        const modelMap = new Map();
        for (const m of entry.models) {
          if (m?.id) {
            modelMap.set(m.id, {
              ...m,
              _entryFetchedAt: entry.fetchedAt,
              _entrySource: entrySource,
            });
          }
        }
        cachedByProvider.set(entry.provider, {
          modelMap,
          newestFetchedAt: entry.fetchedAt,
          oldestFetchedAt: entry.fetchedAt,
          anyStale: entryStale,
          lastError: entry.lastError || null,
          source: entry.source,
        });
      } else {
        for (const m of entry.models) {
          if (!m?.id) continue;
          const prev = existing.modelMap.get(m.id);
          if (!prev || entry.fetchedAt > prev._entryFetchedAt) {
            existing.modelMap.set(m.id, {
              ...m,
              _entryFetchedAt: entry.fetchedAt,
              _entrySource: entrySource,
            });
          }
        }
        if (entryStale) existing.anyStale = true;
        if (entry.fetchedAt < existing.oldestFetchedAt) existing.oldestFetchedAt = entry.fetchedAt;
        if (entry.fetchedAt > existing.newestFetchedAt) {
          existing.newestFetchedAt = entry.fetchedAt;
          existing.source = entry.source;
        }
        if (entry.lastError && (!existing.lastError || entry.fetchedAt >= existing.newestFetchedAt)) {
          existing.lastError = entry.lastError;
        }
      }
    }

    const catalogMeta = {};
    const mergeDiscoveredForProvider = (providerId, discoveredList, meta) => {
      const providerAlias = getProviderAlias(providerId) || providerId;
      catalogMeta[providerId] = meta;

      for (const m of discoveredList) {
        const modelId = stripProviderPrefix(m?.id, providerId, providerAlias);
        if (!modelId || isModelDisabled(providerId, modelId)) continue;
        const modelSource = m._entrySource || meta.source;
        const modelFetchedAt = m._entryFetchedAt ?? meta.fetchedAt;
        const routedModel = `${providerAlias}/${modelId}`;
        const existingIdx = modelIndexByRouted.get(routedModel);
        if (existingIdx !== undefined) {
          const target = models[existingIdx];
          target.discovered = true;
          target.source = modelSource;
          target.fetchedAt = modelFetchedAt;
          if (Number.isFinite(m.contextLength) && m.contextLength > 0) {
            target.caps.contextWindow = m.contextLength;
          }
          if (Number.isFinite(m.maxOutputTokens) && m.maxOutputTokens > 0) {
            target.caps.maxOutput = m.maxOutputTokens;
          }
          continue;
        }

        const c = getCapabilitiesForModel(providerId, modelId);
        const contextWindow = Number.isFinite(m.contextLength) && m.contextLength > 0
          ? m.contextLength
          : c.contextWindow;
        const maxOutput = Number.isFinite(m.maxOutputTokens) && m.maxOutputTokens > 0
          ? m.maxOutputTokens
          : c.maxOutput;

        const entry = {
          provider: providerAlias,
          providerId,
          model: modelId,
          name: m.name || modelId,
          ...(m.kind ? { kind: m.kind } : {}),
          fullModel: routedModel,
          routedModel,
          alias: modelAliases[routedModel] || modelAliases[`${providerId}/${modelId}`] || modelId,
          discovered: true,
          source: modelSource,
          fetchedAt: modelFetchedAt,
          caps: {
            vision: c.vision,
            search: c.search,
            reasoning: c.reasoning,
            contextWindow,
            maxOutput,
          },
        };
        modelIndexByRouted.set(routedModel, models.length);
        models.push(entry);
      }
    };

    for (const [providerId, cfg] of Object.entries(PROVIDER_DISCOVERY || {})) {
      const cached = cachedByProvider.get(providerId);
      if (cached) {
        const stale = cached.anyStale;
        const source = stale ? "cache" : (cached.source || "live");
        const fetchedAt = stale ? cached.oldestFetchedAt : cached.newestFetchedAt;
        mergeDiscoveredForProvider(providerId, Array.from(cached.modelMap.values()), {
          source,
          fetchedAt,
          stale,
          lastError: cached.lastError,
          strategy: cfg.style,
        });
        continue;
      }

      if (cfg.style === "models-dev") {
        const dev = getModelsDevProviderModels(cfg.providerId || providerId);
        if (dev.models.length > 0) {
          mergeDiscoveredForProvider(providerId, dev.models, {
            source: "models-dev",
            fetchedAt: dev.fetchedAt,
            stale: false,
            lastError: null,
            strategy: cfg.style,
          });
          continue;
        }
      }

      catalogMeta[providerId] = {
        source: "static",
        fetchedAt: null,
        stale: false,
        lastError: null,
        strategy: cfg.style,
      };
    }

    // Custom models ride along; their stored caps override discovery/name heuristics
    const customModels = (await getCustomModels()).filter((m) => {
      if (!m?.id || (m.kind || m.type || "llm") !== "llm") return false;
      return !isModelDisabled(m.providerAlias, m.id);
    });
    for (const m of customModels) {
      const providerId = resolveProviderId(m.providerAlias);
      const providerAlias = getProviderAlias(providerId) || m.providerAlias;
      const fullModel = `${m.providerAlias}/${m.id}`;
      const routedModel = `${providerAlias}/${m.id}`;
      const existingIdx = modelIndexByRouted.get(routedModel) ?? modelIndexByRouted.get(fullModel);
      if (existingIdx !== undefined) {
        if (m.caps && typeof m.caps === "object") {
          models[existingIdx].caps = {
            ...models[existingIdx].caps,
            ...m.caps,
          };
        }
        continue;
      }
      const c = getCapabilitiesForModel(m.providerAlias, m.id);
      const entry = {
        provider: m.providerAlias,
        providerId,
        model: m.id,
        name: m.name || m.id,
        fullModel,
        routedModel: fullModel,
        alias: modelAliases[fullModel] || m.id,
        source: "custom",
        caps: {
          vision: c.vision,
          search: c.search,
          reasoning: c.reasoning,
          contextWindow: c.contextWindow,
          maxOutput: c.maxOutput,
          ...(m.caps || {}),
        },
      };
      modelIndexByRouted.set(fullModel, models.length);
      modelIndexByRouted.set(routedModel, models.length);
      models.push(entry);
    }

    return NextResponse.json({ models, catalogMeta });
  } catch (error) {
    console.log("Error fetching models:", error);
    return NextResponse.json({ error: "Failed to fetch models" }, { status: 500 });
  }
}

// PUT /api/models - Update model alias
export async function PUT(request) {
  try {
    const body = await request.json();
    const { model, alias } = body;

    if (!model || !alias) {
      return NextResponse.json({ error: "Model and alias required" }, { status: 400 });
    }

    const modelAliases = await getModelAliases();

    // Check if alias already exists for different model
    const existingModel = Object.entries(modelAliases).find(
      ([key, val]) => val === alias && key !== model
    );

    if (existingModel) {
      return NextResponse.json({ error: "Alias already in use" }, { status: 400 });
    }

    // Update alias
    await setModelAlias(model, alias);

    return NextResponse.json({ success: true, model, alias });
  } catch (error) {
    console.log("Error updating alias:", error);
    return NextResponse.json({ error: "Failed to update alias" }, { status: 500 });
  }
}
