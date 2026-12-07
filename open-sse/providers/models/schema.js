import { deriveModelName } from "./namePatterns.js";

// Spell a model id's short version separators as dots ("claude-sonnet-4-5" →
// "claude-sonnet-4.5"), leaving dates and word hyphens alone. The rule lives
// in modelIdMatch.ts, which registry lookups use to match either spelling.
export { modelVersionKey as normalizeModelId } from "./modelIdMatch.js";

// Model defaults centralized (was scattered as `m.kind || "llm"`, `quotaFamily || "normal"`, etc.)
export const MODEL_DEFAULTS = {
  kind: "llm",
  quotaFamily: "normal",
  strip: [],
  targetFormat: null
};

// Recognized 10router model/service kinds. Upstream API payloads (e.g.
// Anthropic `/v1/models` returning `type: "model"`) must not be mistaken
// for a non-LLM media kind.
export const KNOWN_MODEL_KINDS = new Set([
  "llm",
  "embedding",
  "image",
  "imageToText",
  "tts",
  "stt",
  "video",
  "music",
  "webSearch",
  "webFetch",
  "systemone",
]);

// Normalize a registry model entry: accept terse "id" string, fill name via regex when omitted.
// Override always wins (raw spread last); name falls back to regex → id.
export function normalizeModel(raw) {
  const model = typeof raw === "string" ? { id: raw } : raw;
  if (model.name !== undefined) return model;
  return { ...model, name: deriveModelName(model.id) };
}

// Resolve model kind with default (accepts legacy `type` field)
export function modelKind(model) {
  if (typeof model?.kind === "string" && KNOWN_MODEL_KINDS.has(model.kind)) return model.kind;
  if (typeof model?.type === "string" && KNOWN_MODEL_KINDS.has(model.type)) return model.type;
  return MODEL_DEFAULTS.kind;
}
export function modelQuotaFamily(model) {
  return model?.quotaFamily || MODEL_DEFAULTS.quotaFamily;
}
export function modelStrip(model) {
  return model?.strip || [];
}
export function modelTargetFormat(model) {
  return model?.targetFormat || MODEL_DEFAULTS.targetFormat;
}

// Per-model declared upstream formats (e.g. ["openai", "claude"]). Guards the
// sourceFormat-matched transport for multi-endpoint providers whose models differ
// in endpoint support (opencode-go: kimi/glm only do /chat/completions, minimax/qwen
// also do /messages, deepseek also does /responses).
export function modelSupportedFormats(model) {
  return model?.supportedFormats || null;
}
