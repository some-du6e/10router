// Disk-backed JSON cache for discovered provider model catalogs.
//
// Stored next to model-catalog.json in DATA_DIR (not in SQLite, so the Go
// gateway's DB schema and config-generation hooks stay untouched). Writes are
// atomic (temp file + rename) and failures are swallowed so a read-only data
// directory never breaks model listing.

import fs from "node:fs";
import path from "node:path";
import { getDataDir } from "@/lib/dataDir.js";
import { stripForeignModelType, type DiscoveredModel } from "./parsers.js";

export type DiscoverySource = "live" | "cache" | "models-dev" | "static";

export interface DiscoveryCacheEntry {
  provider: string;
  connectionId: string;
  models: DiscoveredModel[];
  source: "live" | "models-dev";
  fetchedAt: number;
  lastError?: string | null;
}

interface CacheFileShape {
  v: 1;
  entries: Record<string, DiscoveryCacheEntry>;
}

const CACHE_FILENAME = "model-discovery-cache.json";

let loadedFile: string | null = null;
let loadedMtime = -1;
let memoryEntries: Record<string, DiscoveryCacheEntry> = {};

function isDiskPersistenceEnabled(): boolean {
  // Never read or write the developer's real ~/.9router directory from unit
  // tests that did not isolate DATA_DIR.
  return !(process.env.VITEST && !process.env.DATA_DIR);
}

export function getDiscoveryCacheFile(): string {
  return path.join(getDataDir(), CACHE_FILENAME);
}

function sanitizeDiscoveredModel(raw: unknown): DiscoveredModel | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.id !== "string") return null;
  const id = rec.id.trim();
  if (!id) return null;
  const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : id;
  const model: DiscoveredModel = stripForeignModelType({ ...rec, id, name });
  if (rec.contextLength !== undefined && !(typeof rec.contextLength === "number" && Number.isFinite(rec.contextLength) && rec.contextLength > 0)) {
    delete model.contextLength;
  }
  if (rec.maxOutputTokens !== undefined && !(typeof rec.maxOutputTokens === "number" && Number.isFinite(rec.maxOutputTokens) && rec.maxOutputTokens > 0)) {
    delete model.maxOutputTokens;
  }
  return model;
}

function sanitizeCacheEntry(raw: unknown): DiscoveryCacheEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.provider !== "string" || !rec.provider.trim()) return null;
  if (typeof rec.connectionId !== "string" || !rec.connectionId.trim()) return null;
  if (rec.source !== "live" && rec.source !== "models-dev") return null;
  if (typeof rec.fetchedAt !== "number" || !Number.isFinite(rec.fetchedAt)) return null;
  if (!Array.isArray(rec.models) || rec.models.length === 0) return null;

  const models: DiscoveredModel[] = [];
  for (const item of rec.models) {
    const clean = sanitizeDiscoveredModel(item);
    if (!clean) return null;
    models.push(clean);
  }

  return {
    provider: rec.provider,
    connectionId: rec.connectionId,
    models,
    source: rec.source,
    fetchedAt: rec.fetchedAt,
    lastError: typeof rec.lastError === "string" ? rec.lastError : null,
  };
}

function ensureLoaded(): Record<string, DiscoveryCacheEntry> {
  if (!isDiskPersistenceEnabled()) {
    return memoryEntries;
  }
  let file: string;
  try {
    file = getDiscoveryCacheFile();
  } catch {
    return memoryEntries;
  }
  let mtime = -1;
  try {
    mtime = fs.statSync(file).mtimeMs;
  } catch {
    if (loadedFile !== file) {
      loadedFile = file;
      loadedMtime = -1;
      memoryEntries = {};
    }
    return memoryEntries;
  }

  if (loadedFile === file && loadedMtime === mtime) {
    return memoryEntries;
  }

  loadedFile = file;
  loadedMtime = mtime;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<CacheFileShape>;
    if (
      parsed &&
      parsed.v === 1 &&
      typeof parsed.entries === "object" &&
      parsed.entries !== null &&
      !Array.isArray(parsed.entries)
    ) {
      const next: Record<string, DiscoveryCacheEntry> = {};
      for (const [k, rawEntry] of Object.entries(parsed.entries)) {
        const clean = sanitizeCacheEntry(rawEntry);
        if (clean) next[k] = clean;
      }
      memoryEntries = next;
    } else {
      memoryEntries = {};
    }
  } catch {
    memoryEntries = {};
  }
  return memoryEntries;
}

function flushToDisk(): void {
  if (!isDiskPersistenceEnabled()) return;
  let file: string;
  try {
    file = getDiscoveryCacheFile();
  } catch {
    return;
  }
  const payload: CacheFileShape = { v: 1, entries: memoryEntries };
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(payload), "utf8");
    fs.renameSync(tmp, file);
    loadedFile = file;
    try {
      loadedMtime = fs.statSync(file).mtimeMs;
    } catch {
      loadedMtime = -1;
    }
  } catch {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup failure
    }
  }
}

export function cacheKeyFor(providerId: string, connectionId?: string | null): string {
  return `${providerId}:${connectionId || "public"}`;
}

export function readDiscoveryCache(key: string): DiscoveryCacheEntry | null {
  const entries = ensureLoaded();
  const entry = entries[key];
  if (!entry || !Array.isArray(entry.models)) return null;
  return entry;
}

export function writeDiscoveryCache(key: string, entry: DiscoveryCacheEntry): void {
  ensureLoaded();
  memoryEntries[key] = entry;
  flushToDisk();
}

export function recordDiscoveryError(key: string, errorMessage: string): void {
  const entries = ensureLoaded();
  const existing = entries[key];
  if (!existing) return;
  memoryEntries[key] = { ...existing, lastError: errorMessage };
  flushToDisk();
}

export function listDiscoveryCache(): Record<string, DiscoveryCacheEntry> {
  return { ...ensureLoaded() };
}

export function resetDiscoveryCache(): void {
  loadedFile = null;
  loadedMtime = -1;
  memoryEntries = {};
}
