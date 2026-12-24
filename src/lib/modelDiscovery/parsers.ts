// Pure parsers and per-provider filters for upstream model listing payloads.
// Kept I/O-free so every parser and filter is trivially testable.

import { FILTERS as SUGGESTED_FILTERS } from "@/app/api/providers/suggested-models/filters.js";
import { deriveModelName } from "open-sse/providers/models/namePatterns.js";

export interface DiscoveredModel {
  id: string;
  name?: string;
  kind?: string;
  type?: string;
  upstreamModelId?: string;
  quotaFamily?: string;
  capabilities?: Record<string, unknown>;
  contextLength?: number;
  maxOutputTokens?: number;
  rateMultiplier?: number;
  description?: string;
  isDefault?: boolean;
  isVL?: boolean;
  isReasoning?: boolean;
  version?: string;
  [key: string]: unknown;
}

const OPENAI_NON_CHAT = /(?:^|[-_.])(embedding|embed|tts|whisper|transcribe|realtime|audio|image|dall-?e|moderation|sora|babbage|davinci|ada|curie)(?:$|[-_.])|^omni-moderation|^text-moderation|^text-embedding|^text-davinci|^text-curie|^text-babbage|^text-ada|^code-/i;
const GEMINI_NON_CHAT = /(?:^|[-_.])(embedding|embed|aqa|imagen|veo|tts|image)(?:$|[-_.])/i;
const XAI_NON_CHAT = /(?:^|[-_.])(image|video|imagine)(?:$|[-_.])/i;
const MODELS_DEV_NON_CHAT = /embed|tts|asr|transcri|realtime|audio|image|moderation|rerank|search|translate|guard|-ocr|-mt-|^qwen-mt/i;

// The kinds 10router files models under. An upstream's own `type` ("model" from
// Anthropic, "language" from Vercel) means something else, and read through
// `kind || type` it would hide chat models from the dashboard and pickers.
const MODEL_KINDS = new Set(["llm", "image", "tts", "stt", "embedding", "imageToText", "video", "audio", "systemone"]);

export function withModelKind(model: DiscoveredModel): DiscoveredModel {
  const declared = model.kind || model.type;
  if (declared && MODEL_KINDS.has(declared)) return model.kind ? model : { ...model, kind: declared };
  const { type: _upstreamType, ...rest } = model;
  return { ...rest, kind: "llm" };
}

function dedupeById(models: DiscoveredModel[]): DiscoveredModel[] {
  const seen = new Set<string>();
  const out: DiscoveredModel[] = [];
  for (const m of models) {
    const id = typeof m?.id === "string" ? m.id.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ ...m, id, name: m.name || deriveModelName(id) });
  }
  return out;
}

export function parseOpenAIStyleModels(data: unknown): DiscoveredModel[] {
  const raw = Array.isArray(data)
    ? data
    : (data as Record<string, unknown> | null)?.data ??
      (data as Record<string, unknown> | null)?.models ??
      (data as Record<string, unknown> | null)?.results ??
      [];
  if (!Array.isArray(raw)) return [];

  const models: DiscoveredModel[] = [];
  for (const item of raw) {
    if (typeof item === "string") {
      models.push({ id: item, name: deriveModelName(item) });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id = String(rec.id ?? rec.slug ?? rec.model ?? rec.name ?? "").trim();
    if (!id) continue;
    const name = String(rec.display_name ?? rec.displayName ?? rec.name ?? "").trim() || deriveModelName(id);
    models.push({ ...rec, id, name });
  }
  return dedupeById(models);
}

export function parseOllamaModels(data: unknown): DiscoveredModel[] {
  const raw = Array.isArray(data)
    ? data
    : (data as Record<string, unknown> | null)?.models ??
      (data as Record<string, unknown> | null)?.data ??
      [];
  if (!Array.isArray(raw)) return [];

  const models: DiscoveredModel[] = [];
  for (const item of raw) {
    if (typeof item === "string") {
      models.push({ id: item, name: item });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id = String(rec.model ?? rec.name ?? rec.id ?? "").trim();
    if (!id) continue;
    const name = String(rec.name ?? rec.model ?? id).trim();
    models.push({ ...rec, id, name });
  }
  return dedupeById(models);
}

export function parseGeminiModels(data: unknown): DiscoveredModel[] {
  const raw = (data as Record<string, unknown> | null)?.models;
  if (!Array.isArray(raw)) return [];

  const models: DiscoveredModel[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const methods = rec.supportedGenerationMethods;
    if (Array.isArray(methods) && !methods.includes("generateContent")) continue;
    const rawName = String(rec.name ?? rec.id ?? "").trim();
    if (!rawName) continue;
    const id = rawName.replace(/^models\//, "");
    const displayName = String(rec.displayName ?? "").trim() || deriveModelName(id);
    const contextLength = Number(rec.inputTokenLimit);
    const maxOutputTokens = Number(rec.outputTokenLimit);
    const entry: DiscoveredModel = { id, name: displayName };
    if (Number.isFinite(contextLength) && contextLength > 0) entry.contextLength = contextLength;
    if (Number.isFinite(maxOutputTokens) && maxOutputTokens > 0) entry.maxOutputTokens = maxOutputTokens;
    models.push(entry);
  }
  return dedupeById(models);
}

export function parseAntigravityModels(data: unknown): DiscoveredModel[] {
  const payload = data as { models?: unknown } | null;
  if (Array.isArray(payload?.models)) {
    const models: DiscoveredModel[] = [];
    for (const item of payload.models) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      if (rec.isInternal || rec.disabled) continue;
      const id = String(rec.id ?? rec.model ?? rec.name ?? "").trim();
      if (!id || /^tab_/i.test(id)) continue;
      const name = String(rec.displayName ?? rec.name ?? id).trim() || id;
      models.push({ id, name });
    }
    return dedupeById(models);
  }
  if (!payload?.models || typeof payload.models !== "object") {
    return [];
  }

  const seenDisplayNames = new Set<string>();
  const entries = Object.entries(payload.models as Record<string, Record<string, unknown>>)
    .filter(([id, info]) => !info?.isInternal && !info?.disabled && !/^tab_/i.test(id));
  // Prefer canonical IDs (e.g. gemini-3.5-flash-lite, gemini-4-hydrogen-high)
  // over legacy/tiered aliases (gemini-2.5-flash*, *-tiered-*) when Google
  // gives multiple IDs the exact same displayName.
  const aliasRank = (id: string): number => {
    if (/^gemini-2\.5-/.test(id)) return 2;
    if (/-tiered(?:$|-)/i.test(id)) return 1;
    return 0;
  };
  entries.sort(([idA], [idB]) => aliasRank(idA) - aliasRank(idB));

  const models: DiscoveredModel[] = [];
  for (const [id, info] of entries) {
    const displayName = typeof info?.displayName === "string" ? info.displayName.trim() : "";
    if (displayName) {
      if (seenDisplayNames.has(displayName)) continue;
      seenDisplayNames.add(displayName);
    }
    const name = displayName || (typeof info?.name === "string" ? info.name : id);
    models.push({ id, name });
  }
  return dedupeById(models);
}

export function appendCodexReviewModels(models: DiscoveredModel[]): DiscoveredModel[] {
  return models.flatMap((model) => {
    const id = String(model?.id ?? model?.slug ?? model?.model ?? model?.name ?? "").trim();
    if (!id) return [];
    const name = String(model?.display_name ?? model?.displayName ?? model?.name ?? id).trim() || id;
    const normalized: DiscoveredModel = { ...model, id, name };
    const isChatModel = (model?.type || model?.kind || "llm") !== "image" && !id.toLowerCase().includes("embed");
    if (!isChatModel || id.endsWith("-review")) return [normalized];
    return [
      normalized,
      {
        ...normalized,
        id: `${id}-review`,
        name: `${name} Review`,
        upstreamModelId: id,
        quotaFamily: "review",
      },
    ];
  });
}

export function parseCodexModels(data: unknown): DiscoveredModel[] {
  return dedupeById(appendCodexReviewModels(parseOpenAIStyleModels(data)));
}

// Vercel AI Gateway's coding-agent catalog, read with a Token Pass account's
// token and team, marks the models the pass pays for with `token_pass: true`.
export function parseVercelTokenPassModels(data: unknown): DiscoveredModel[] {
  const raw = (data as Record<string, unknown> | null)?.data;
  if (!Array.isArray(raw)) return [];
  return parseOpenAIStyleModels(
    raw.filter((m) => {
      const rec = m as Record<string, unknown> | null;
      return rec?.token_pass === true && (rec.type === undefined || rec.type === "language");
    }),
  );
}

export function parsePublicModels(data: unknown, parserName?: string): DiscoveredModel[] {
  const raw = Array.isArray(data)
    ? data
    : (data as Record<string, unknown> | null)?.data ??
      (data as Record<string, unknown> | null)?.models ??
      [];
  if (!Array.isArray(raw)) return [];

  const filterMap = SUGGESTED_FILTERS as Record<string, (list: unknown[]) => DiscoveredModel[]>;
  if (parserName && typeof filterMap[parserName] === "function") {
    return dedupeById(filterMap[parserName](raw));
  }
  return parseOpenAIStyleModels(raw);
}

export function applyModelFilter(models: DiscoveredModel[], filterName?: string): DiscoveredModel[] {
  if (!filterName) return models;
  switch (filterName) {
    case "openai-chat":
      return models.filter((m) => !OPENAI_NON_CHAT.test(m.id));
    case "gemini-chat":
      return models.filter((m) => !GEMINI_NON_CHAT.test(m.id));
    case "xai-chat":
      return models.filter((m) => !XAI_NON_CHAT.test(m.id));
    default:
      return models;
  }
}

export function isModelsDevChatModel(id: string, meta?: { modalities?: { output?: string[] } } | null): boolean {
  const outputs = meta?.modalities?.output;
  if (Array.isArray(outputs) && outputs.length > 0 && !outputs.every((o) => o === "text")) {
    return false;
  }
  return !MODELS_DEV_NON_CHAT.test(id);
}
