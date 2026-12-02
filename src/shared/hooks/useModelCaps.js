"use client";

import { useState, useEffect, useCallback } from "react";
import { getCapabilitiesForModel } from "open-sse/providers/capabilities.js";

// Module cache: one /api/models fetch shared by every useModelCaps instance.
let cache = null; // { byFull, byId, discoveredByProvider, catalogMeta } | null
let inflight = null;
let cacheGeneration = 0;
let inflightGeneration = 0;

function emptyMaps() {
  return { byFull: {}, byId: {}, discoveredByProvider: {}, catalogMeta: {} };
}

export function resetModelCapsCache() {
  cacheGeneration += 1;
  cache = null;
  inflight = null;
}

function buildMaps(models, catalogMeta = {}) {
  const byFull = {};
  const byId = {};
  const discoveredByProvider = {};
  const seenByProvider = {};

  for (const m of models || []) {
    if (m.caps) {
      if (m.fullModel) byFull[m.fullModel] = m.caps;
      if (m.routedModel) byFull[m.routedModel] = m.caps;
      if (m.model) byId[m.model] = m.caps;
    }
    if (m.discovered && m.model) {
      const keys = [m.providerId, m.provider].filter(Boolean);
      const item = {
        id: m.model,
        name: m.name || m.model,
        ...(m.kind ? { kind: m.kind } : {}),
        source: m.source,
        fetchedAt: m.fetchedAt ?? null,
        caps: m.caps || null,
      };
      for (const k of keys) {
        if (!discoveredByProvider[k]) {
          discoveredByProvider[k] = [];
          seenByProvider[k] = new Set();
        }
        if (!seenByProvider[k].has(item.id)) {
          seenByProvider[k].add(item.id);
          discoveredByProvider[k].push(item);
        }
      }
    }
  }
  return { byFull, byId, discoveredByProvider, catalogMeta: catalogMeta || {} };
}

export function loadModelCaps() {
  if (cache) return Promise.resolve(cache);
  if (inflight && inflightGeneration === cacheGeneration) return inflight;
  const gen = cacheGeneration;
  inflightGeneration = gen;
  const request = fetch("/api/models", { cache: "no-store" })
    .then(async (res) => {
      if (!res.ok) throw new Error(`models ${res.status}`);
      const data = await res.json();
      const maps = buildMaps(data.models, data.catalogMeta);
      if (gen !== cacheGeneration) {
        return loadModelCaps();
      }
      cache = maps;
      return cache;
    })
    .catch(() => {
      if (gen !== cacheGeneration) {
        return loadModelCaps();
      }
      // Keep null so a later mount can retry
      return emptyMaps();
    })
    .finally(() => {
      if (inflight === request) inflight = null;
    });
  inflight = request;
  return request;
}

export function formatRelativeAge(timestampMs, nowMs = Date.now()) {
  if (typeof timestampMs !== "number" || !Number.isFinite(timestampMs) || timestampMs <= 0) {
    return null;
  }
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (diffSec < 60) return "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d ago`;
}

export function formatCatalogSourceLabel(meta, nowMs = Date.now()) {
  if (!meta || !meta.source) return null;
  const sourceNames = {
    live: "Live",
    cache: "Cached",
    "models-dev": "models.dev",
    static: "Static",
  };
  const label = sourceNames[meta.source] || meta.source;
  const age = formatRelativeAge(meta.fetchedAt, nowMs);
  return age ? `${label} · ${age}` : label;
}

// Resolve caps from a "provider/model" string or a bare model id.
function resolveCaps(byFull, byId, key) {
  if (!key) return null;
  if (byFull[key]) return byFull[key];
  const bare = key.includes("/") ? key.slice(key.indexOf("/") + 1) : key;
  if (byId[bare]) return byId[bare];
  const provider = key.includes("/") ? key.slice(0, key.indexOf("/")) : null;
  const c = getCapabilitiesForModel(provider, bare);
  return {
    vision: c.vision,
    search: c.search,
    reasoning: c.reasoning,
    contextWindow: c.contextWindow,
    maxOutput: c.maxOutput,
  };
}

export function useModelCaps() {
  const [byFull, setByFull] = useState(() => cache?.byFull || {});
  const [byId, setById] = useState(() => cache?.byId || {});
  const [discoveredByProvider, setDiscoveredByProvider] = useState(() => cache?.discoveredByProvider || {});
  const [catalogMeta, setCatalogMeta] = useState(() => cache?.catalogMeta || {});

  useEffect(() => {
    let alive = true;
    const sync = (maps) => {
      if (!alive) return;
      setByFull(maps.byFull);
      setById(maps.byId);
      setDiscoveredByProvider(maps.discoveredByProvider);
      setCatalogMeta(maps.catalogMeta);
    };
    if (cache) {
      sync(cache);
    } else {
      loadModelCaps().then(sync);
    }
    // Custom or discovered models change at runtime — drop the shared cache and refetch
    const invalidate = () => {
      resetModelCapsCache();
      loadModelCaps().then(sync);
    };
    window.addEventListener("customModelChanged", invalidate);
    window.addEventListener("modelsCatalogChanged", invalidate);
    return () => {
      alive = false;
      window.removeEventListener("customModelChanged", invalidate);
      window.removeEventListener("modelsCatalogChanged", invalidate);
    };
  }, []);

  const getCaps = useCallback(
    (key) => resolveCaps(byFull, byId, key),
    [byFull, byId],
  );

  const getProviderModels = useCallback(
    (providerIdOrAlias) => {
      if (!providerIdOrAlias) return null;
      const list = discoveredByProvider[providerIdOrAlias];
      return Array.isArray(list) && list.length > 0 ? list : null;
    },
    [discoveredByProvider],
  );

  const getCatalogMeta = useCallback(
    (providerId) => (providerId ? (catalogMeta[providerId] || null) : null),
    [catalogMeta],
  );

  return { getCaps, getProviderModels, getCatalogMeta, catalogMeta };
}
