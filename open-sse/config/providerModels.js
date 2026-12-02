import { PROVIDERS } from "./providers.js";
import REGISTRY from "../providers/registry/index.js";
// PROVIDER_MODELS now built from providers/registry (transport + models co-located)
import { PROVIDER_MODELS } from "../providers/index.js";
import { modelQuotaFamily, modelStrip, modelTargetFormat, modelSupportedFormats } from "../providers/models/schema.js";
import { findModelById } from "../providers/models/modelIdMatch.js";
import { resolveModelRules } from "../providers/models/modelRules.js";
export { PROVIDER_MODELS };


// Helper functions
export function getProviderModels(aliasOrId) {
  return PROVIDER_MODELS[aliasOrId] || [];
}

export function getDefaultModel(aliasOrId) {
  const models = PROVIDER_MODELS[aliasOrId];
  return models?.[0]?.id || null;
}

// Find a registry entry by id: the exact spelling, else the same id with its
// version separators spelled the other way ("claude-sonnet-4-5" ~= "claude-sonnet-4.5",
// modelIdMatch.ts). Callers that send upstream use the entry's own id.
function findModel(models, modelId) {
  return findModelById(models, modelId);
}

export function isValidModel(aliasOrId, modelId, passthroughProviders = new Set()) {
  if (passthroughProviders.has(aliasOrId)) return true;
  const models = PROVIDER_MODELS[aliasOrId];
  if (!models) return false;
  return !!findModel(models, modelId);
}

export function findModelName(aliasOrId, modelId) {
  const models = PROVIDER_MODELS[aliasOrId];
  if (!models) return modelId;
  const found = findModel(models, modelId);
  return found?.name || modelId;
}

function modelsFor(aliasOrId) {
  return PROVIDER_MODELS[aliasOrId] || PROVIDER_MODELS[PROVIDER_ID_TO_ALIAS[aliasOrId]];
}

export function getModelTargetFormat(aliasOrId, modelId) {
  const models = modelsFor(aliasOrId);
  const explicit = models ? modelTargetFormat(findModel(models, modelId)) : null;
  if (explicit) return explicit;
  return resolveModelRules(aliasOrId, modelId).targetFormat || null;
}

// Declared upstream formats for a model (registry `supportedFormats`). Drives the
// per-model guard on the sourceFormat-matched transport; null when undeclared.
export function getModelSupportedFormats(aliasOrId, modelId) {
  const models = modelsFor(aliasOrId);
  const explicit = models ? modelSupportedFormats(findModel(models, modelId)) : null;
  if (explicit) return explicit;
  return resolveModelRules(aliasOrId, modelId).supportedFormats || null;
}

export function getModelType(aliasOrId, modelId) {
  const models = modelsFor(aliasOrId);
  const found = models ? findModel(models, modelId) : null;
  const explicit = found?.kind || found?.type || null;
  if (explicit) return explicit;
  return resolveModelRules(aliasOrId, modelId).kind || null;
}

export function getModelUpstreamId(aliasOrId, modelId) {
  // Split off thinking suffix "(level)" so lookup hits the base id; re-append it to
  // the result so downstream applyThinking still sees the suffix (body.model is stripped separately).
  const sufMatch = typeof modelId === "string" ? modelId.match(/\([^()]+\)\s*$/) : null;
  const suffix = sufMatch ? sufMatch[0] : "";
  const baseId = suffix ? modelId.slice(0, sufMatch.index).trim() : modelId;
  const models = modelsFor(aliasOrId);
  const found = findModel(models, baseId);
  const resolvedId = found?.upstreamModelId || found?.id || resolveModelRules(aliasOrId, baseId).upstreamModelId;
  if (resolvedId) {
    const presetMatch = resolvedId.match(/\([^()]+\)\s*$/);
    const presetSuffix = presetMatch?.[0] || "";
    const resolvedBase = presetSuffix ? resolvedId.slice(0, presetMatch.index).trim() : resolvedId;
    return resolvedBase + (suffix || presetSuffix);
  }
  return baseId + suffix;
}

export function getModelQuotaFamily(aliasOrId, modelId) {
  const models = modelsFor(aliasOrId);
  const found = models ? findModel(models, modelId) : null;
  if (found?.quotaFamily) return found.quotaFamily;
  const ruleFamily = resolveModelRules(aliasOrId, modelId).quotaFamily;
  if (ruleFamily) return ruleFamily;
  return modelQuotaFamily(found);
}

// OAuth short aliases — derived from registry `alias` (single source). everything else: alias = id.
// vertex/vertex-partner keep alias=id (kept via the `|| id` fallback in consumers).
export const OAUTH_ALIASES = Object.fromEntries(
  REGISTRY.filter(r => r.alias && r.alias !== r.id).map(r => [r.id, r.alias])
);

// Derived from PROVIDERS — no need to maintain manually
export const PROVIDER_ID_TO_ALIAS = Object.fromEntries(
  Object.keys(PROVIDERS).map(id => [id, OAUTH_ALIASES[id] || id])
);

export function getModelsByProviderId(providerId) {
  const alias = PROVIDER_ID_TO_ALIAS[providerId] || OAUTH_ALIASES[providerId] || providerId;
  return PROVIDER_MODELS[alias] || [];
}

// Get strip list for a model entry (explicit opt-in or provider pattern rule)
// Returns array of content types to strip, e.g. ["image", "audio"]
export function getModelStrip(alias, modelId) {
  const found = findModel(modelsFor(alias), modelId);
  if (found?.strip) return found.strip;
  const ruleStrip = resolveModelRules(alias, modelId).strip;
  if (ruleStrip) return [...ruleStrip];
  return modelStrip(found);
}
