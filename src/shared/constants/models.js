// Import directly from file to avoid pulling in server-side dependencies via index.js
export {
  PROVIDER_MODELS,
  getProviderModels,
  getDefaultModel,
  isValidModel as isValidModelCore,
  findModelName,
  getModelTargetFormat,
  getModelStrip,
  PROVIDER_ID_TO_ALIAS,
  getModelUpstreamId,
  getModelQuotaFamily
} from "open-sse/config/providerModels.js";

import { AI_PROVIDERS, isOpenAICompatibleProvider } from "./providers.js";
import {
  PROVIDER_MODELS as MODELS,
  isValidModel as isValidModelLoose,
  getModelsByProviderId as getAllModelsByProviderId,
} from "open-sse/config/providerModels.js";
import { KNOWN_MODEL_KINDS } from "open-sse/providers/models/schema.js";

export function getModelsByProviderId(providerId) {
  return getAllModelsByProviderId(providerId).filter((m) => !m?.hidden);
}

// Providers that accept any model (passthrough)
const PASSTHROUGH_PROVIDERS = new Set(
  Object.entries(AI_PROVIDERS)
    .filter(([, p]) => p.passthroughModels)
    .map(([key]) => key)
);

// Wrap isValidModel with passthrough providers
export function isValidModel(aliasOrId, modelId) {
  if (isOpenAICompatibleProvider(aliasOrId)) return true;
  if (PASSTHROUGH_PROVIDERS.has(aliasOrId)) return true;
  return isValidModelLoose(aliasOrId, modelId);
}

// Legacy AI_MODELS for backward compatibility
export const AI_MODELS = Object.entries(MODELS).flatMap(([alias, models]) =>
  models.filter((m) => !m?.hidden).map(m => ({ provider: alias, model: m.id, name: m.name }))
);

export const getModelKind = (m, fallback = null) => {
  if (typeof m?.kind === "string" && KNOWN_MODEL_KINDS.has(m.kind)) return m.kind;
  if (typeof m?.type === "string" && KNOWN_MODEL_KINDS.has(m.type)) return m.type;
  return fallback;
};

// Capacity metadata for UI badges — icon + label + color per capability.
export const CAPACITY_META = {
  vision: { icon: "visibility", label: "Vision", desc: "Supports image input", color: "text-blue-500" },
  // search: temporarily hidden (feature not wired yet)
  reasoning: { icon: "neurology", label: "Reasoning", desc: "Supports reasoning / thinking", color: "text-amber-500" },
};
