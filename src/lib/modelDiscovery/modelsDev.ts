// Read chat model lists from the daily-synced models.dev catalog files in
// DATA_DIR (written by src/lib/modelCatalog/sync.js). Used as the discovery
// source for providers without a /models API and as a fallback when a live
// /models fetch fails on a cold cache.

import fs from "node:fs";
import path from "node:path";
import { getDataDir } from "@/lib/dataDir.js";
import { deriveModelName } from "open-sse/providers/models/namePatterns.js";
import { isModelsDevChatModel, type DiscoveredModel } from "./parsers.js";

interface SlimModelEntry {
  i?: string[];
  c?: number;
  o?: number;
  r?: boolean;
}

type SlimCatalog = Record<string, Record<string, SlimModelEntry>>;

interface EndpointIndex {
  providers?: Array<{ id: string; models?: string[] }>;
}

let cachedPath: string | null = null;
let cachedMtime = -1;
let cachedRaw: SlimCatalog | null = null;

function rawFile(): string {
  return path.join(getDataDir(), "model-catalog-raw.json");
}

function endpointsFile(): string {
  return path.join(getDataDir(), "model-catalog-endpoints.json");
}

function loadRawCatalog(): { data: SlimCatalog | null; mtime: number } {
  let file: string;
  try {
    file = rawFile();
  } catch {
    return { data: null, mtime: -1 };
  }
  let mtime = -1;
  try {
    mtime = fs.statSync(file).mtimeMs;
  } catch {
    cachedPath = file;
    cachedMtime = -1;
    cachedRaw = null;
    return { data: null, mtime: -1 };
  }

  if (cachedPath === file && cachedMtime === mtime) {
    return { data: cachedRaw, mtime };
  }

  cachedPath = file;
  cachedMtime = mtime;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    cachedRaw = parsed && typeof parsed === "object" ? (parsed as SlimCatalog) : null;
  } catch {
    cachedRaw = null;
  }
  return { data: cachedRaw, mtime };
}

/**
 * Return chat models listed for a models.dev provider id, along with the sync
 * timestamp (mtimeMs) when available. Returns an empty array when the catalog
 * has not synced yet or doesn't contain that provider.
 */
export function getModelsDevProviderModels(modelsDevProviderId: string): {
  models: DiscoveredModel[];
  fetchedAt: number | null;
} {
  if (!modelsDevProviderId) return { models: [], fetchedAt: null };
  // Never read the developer's real ~/.9router catalog from unit tests that did not isolate DATA_DIR.
  if (process.env.VITEST && !process.env.DATA_DIR) return { models: [], fetchedAt: null };

  const { data, mtime } = loadRawCatalog();
  const providerModels = data?.[modelsDevProviderId];
  if (providerModels && typeof providerModels === "object") {
    const models: DiscoveredModel[] = [];
    for (const [id, meta] of Object.entries(providerModels)) {
      if (!id || !isModelsDevChatModel(id)) continue;
      const entry: DiscoveredModel = {
        id,
        name: deriveModelName(id),
      };
      if (typeof meta?.c === "number" && meta.c > 0) entry.contextLength = meta.c;
      if (typeof meta?.o === "number" && meta.o > 0) entry.maxOutputTokens = meta.o;
      models.push(entry);
    }
    if (models.length > 0) {
      return { models, fetchedAt: mtime > 0 ? Math.floor(mtime) : null };
    }
  }

  // Fallback to model-catalog-endpoints.json if raw wasn't written yet.
  try {
    const file = endpointsFile();
    const stat = fs.statSync(file);
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as EndpointIndex;
    const match = parsed?.providers?.find((p) => p.id === modelsDevProviderId);
    if (match?.models?.length) {
      const models: DiscoveredModel[] = match.models
        .filter((id) => typeof id === "string" && isModelsDevChatModel(id))
        .map((id) => ({ id, name: deriveModelName(id) }));
      return { models, fetchedAt: Math.floor(stat.mtimeMs) };
    }
  } catch {
    // not synced yet
  }

  return { models: [], fetchedAt: null };
}

export function getModelsDevCatalogStatus(): {
  available: boolean;
  fetchedAt: number | null;
} {
  if (process.env.VITEST && !process.env.DATA_DIR) {
    return { available: false, fetchedAt: null };
  }
  try {
    const { data, mtime } = loadRawCatalog();
    if (data && mtime > 0) {
      return { available: true, fetchedAt: Math.floor(mtime) };
    }
  } catch {
    // fall through to endpoints index check
  }
  try {
    const stat = fs.statSync(endpointsFile());
    if (stat.mtimeMs > 0) {
      return { available: true, fetchedAt: Math.floor(stat.mtimeMs) };
    }
  } catch {
    // not synced yet
  }
  return { available: false, fetchedAt: null };
}

export function resetModelsDevCache(): void {
  cachedPath = null;
  cachedMtime = -1;
  cachedRaw = null;
}
