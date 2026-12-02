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
      const existing = cachedByProvider.get(entry.provider);
      if (!existing) {
        cachedByProvider.set(entry.provider, {
          models: [...entry.models],
          fetchedAt: entry.fetchedAt,
          lastError: entry.lastError || null,
          source: entry.source,
        });
      } else {
        const seen = new Set(existing.models.map((m) => m.id));
        for (const m of entry.models) {
          if (m?.id && !seen.has(m.id)) {
            seen.add(m.id);
            existing.models.push(m);
          }
        }
        if (entry.fetchedAt > existing.fetchedAt) {
          existing.fetchedAt = entry.fetchedAt;
          existing.lastError = entry.lastError || null;
          existing.source = entry.source;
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
        const routedModel = `${providerAlias}/${modelId}`;
        const existingIdx = modelIndexByRouted.get(routedModel);
        if (existingIdx !== undefined) {
          const target = models[existingIdx];
          target.discovered = true;
          target.source = meta.source;
          target.fetchedAt = meta.fetchedAt;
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
          source: meta.source,
          fetchedAt: meta.fetchedAt,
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
        const age = now - cached.fetchedAt;
        const stale = !(age >= 0 && age < DISCOVERY_TTL_MS);
        const source = stale ? "cache" : (cached.source || "live");
        mergeDiscoveredForProvider(providerId, cached.models, {
          source,
          fetchedAt: cached.fetchedAt,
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

    // Custom models ride along; their stored caps override the name heuristic
    const seenFull = new Set(models.flatMap((m) => [m.fullModel, m.routedModel]));
    const customModels = (await getCustomModels()).filter((m) => {
      if (!m?.id || (m.kind || m.type || "llm") !== "llm") return false;
      if (isModelDisabled(m.providerAlias, m.id)) return false;
      const providerId = resolveProviderId(m.providerAlias);
      const providerAlias = getProviderAlias(providerId) || m.providerAlias;
      return !seenFull.has(`${m.providerAlias}/${m.id}`) && !seenFull.has(`${providerAlias}/${m.id}`);
    });
    for (const m of customModels) {
      const fullModel = `${m.providerAlias}/${m.id}`;
      const c = getCapabilitiesForModel(m.providerAlias, m.id);
      models.push({
        provider: m.providerAlias,
        providerId: resolveProviderId(m.providerAlias),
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
      });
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
