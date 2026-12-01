import path from "path";
import os from "os";

export const ANTIGRAVITY_WIRE_PROTOCOLS = ["openai", "genai"] as const;
export type AntigravityWireProtocol = (typeof ANTIGRAVITY_WIRE_PROTOCOLS)[number];

export interface AntigravityGatewaySummary {
  enabled: boolean;
  url: string;
  wireProtocol: AntigravityWireProtocol;
  hasApiKey: boolean;
}

export interface AntigravityModelsSummary {
  defaultModelId: string;
  listCount: number;
}

export interface ParsedAntigravityAdminSettings {
  gateway: AntigravityGatewaySummary | null;
  models: AntigravityModelsSummary | null;
  rawApiKey: string | null;
  otherCredentials: string[];
  parsed: Record<string, unknown>;
  parseError: string | null;
}

export class InvalidAntigravityAdminSettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidAntigravityAdminSettingsError";
  }
}

export function isValidWireProtocol(value: unknown): value is AntigravityWireProtocol {
  return value === "openai" || value === "genai";
}

export function getAntigravityAdminSettingsPath(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (platform === "darwin") {
    return "/Library/Application Support/Antigravity/admin_settings.json";
  }
  if (platform === "win32") {
    const programData = env.ProgramData || env.PROGRAMDATA || "C:\\ProgramData";
    return path.win32.join(programData, "Antigravity", "admin_settings.json");
  }
  return "/etc/antigravity/admin_settings.json";
}

export function getAntigravityUserSettingsPath(homedir: string = os.homedir()): string {
  return path.join(homedir, ".gemini", "antigravity-cli", "settings.json");
}

export function normalizeAntigravityGatewayUrl(
  baseUrl: string,
  wireProtocol: AntigravityWireProtocol = "openai",
): string {
  const trimmed = String(baseUrl || "").trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (wireProtocol === "genai") {
    if (/\/v1beta$/i.test(trimmed)) return trimmed;
    const root = trimmed.replace(/\/v1$/i, "");
    return `${root}/v1beta`;
  }
  if (/\/v1$/i.test(trimmed)) return trimmed;
  const root = trimmed.replace(/\/v1beta$/i, "");
  return `${root}/v1`;
}

function asObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function parseAntigravityAdminSettings(raw: string): ParsedAntigravityAdminSettings {
  let parsed: Record<string, unknown> = {};
  let parseError: string | null = null;
  if (typeof raw === "string" && raw.trim()) {
    try {
      const value = JSON.parse(raw);
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        parseError = "Existing admin_settings.json must contain a JSON object";
      } else {
        parsed = value as Record<string, unknown>;
      }
    } catch {
      parseError = "Existing admin_settings.json contains invalid JSON";
    }
  }

  const gw = asObject(parsed.gateway);
  const url = typeof gw.url === "string" ? gw.url.trim() : "";
  const enabled = gw.enabled === true;
  const wireProtocol: AntigravityWireProtocol = isValidWireProtocol(gw.wireProtocol)
    ? gw.wireProtocol
    : "openai";
  const rawApiKey = typeof gw.apiKey === "string" && gw.apiKey.trim() ? gw.apiKey.trim() : null;

  const otherCredentials: string[] = [];
  const customHeaders = asObject(gw.customHeaders);
  const headers = asObject(gw.headers);
  if (Object.keys(customHeaders).length > 0) otherCredentials.push("gateway.customHeaders");
  if (Object.keys(headers).length > 0) otherCredentials.push("gateway.headers");
  if (typeof gw.clientKeyPath === "string" && gw.clientKeyPath.trim()) {
    otherCredentials.push("gateway.clientKeyPath");
  }

  const hasGateway = Boolean(url || enabled || rawApiKey || gw.wireProtocol);
  const gateway: AntigravityGatewaySummary | null = hasGateway
    ? {
        enabled,
        url,
        wireProtocol,
        hasApiKey: Boolean(rawApiKey),
      }
    : null;

  const modelsObj = asObject(parsed.models);
  const defaultModelId = typeof modelsObj.defaultModelId === "string" ? modelsObj.defaultModelId.trim() : "";
  const listCount = Array.isArray(modelsObj.list) ? modelsObj.list.length : 0;
  const models: AntigravityModelsSummary | null =
    defaultModelId || listCount > 0 ? { defaultModelId, listCount } : null;

  return { gateway, models, rawApiKey, otherCredentials, parsed, parseError };
}

export interface ApplyAntigravityOptions {
  baseUrl: string;
  apiKey: string;
  model?: string;
  wireProtocol?: AntigravityWireProtocol;
}

export function applyAntigravityAdminSettings(
  existingRaw: string,
  options: ApplyAntigravityOptions,
): string {
  const { parsed, parseError } = parseAntigravityAdminSettings(existingRaw);
  if (parseError) {
    throw new InvalidAntigravityAdminSettingsError(parseError);
  }
  const wireProtocol: AntigravityWireProtocol = isValidWireProtocol(options.wireProtocol)
    ? options.wireProtocol
    : "openai";
  const normalizedUrl = normalizeAntigravityGatewayUrl(options.baseUrl, wireProtocol);

  const next: Record<string, unknown> = { ...parsed };
  const existingGateway = asObject(parsed.gateway);
  next.gateway = {
    ...existingGateway,
    enabled: true,
    url: normalizedUrl,
    apiKey: options.apiKey,
    wireProtocol,
  };

  const modelId = typeof options.model === "string" ? options.model.trim() : "";
  const existingModels = asObject(parsed.models);
  if (modelId) {
    next.models = {
      ...existingModels,
      defaultModelId: modelId,
    };
  } else if ("defaultModelId" in existingModels) {
    const rest = { ...existingModels };
    delete rest.defaultModelId;
    if (Object.keys(rest).length > 0) {
      next.models = rest;
    } else {
      delete next.models;
    }
  }

  return `${JSON.stringify(next, null, 2)}\n`;
}

export function resetAntigravityAdminSettings(existingRaw: string): {
  content: string | null;
  empty: boolean;
} {
  const { parsed, parseError } = parseAntigravityAdminSettings(existingRaw);
  if (parseError) {
    throw new InvalidAntigravityAdminSettingsError(parseError);
  }
  const next: Record<string, unknown> = { ...parsed };
  delete next.gateway;

  if (next.models && typeof next.models === "object" && !Array.isArray(next.models)) {
    const restModels = { ...(next.models as Record<string, unknown>) };
    delete restModels.defaultModelId;
    if (Object.keys(restModels).length > 0) {
      next.models = restModels;
    } else {
      delete next.models;
    }
  }

  if (Object.keys(next).length === 0) {
    return { content: null, empty: true };
  }
  return { content: `${JSON.stringify(next, null, 2)}\n`, empty: false };
}

function shellSingleQuote(value: string): string {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

export interface AntigravityEnvOptions {
  baseUrl: string;
  apiKey: string;
  wireProtocol?: AntigravityWireProtocol;
  models?: string;
  tierPro?: string;
  tierFlash?: string;
  tierFlashLite?: string;
}

export function buildAntigravityEnvSnippet(options: AntigravityEnvOptions): string {
  const wireProtocol: AntigravityWireProtocol = isValidWireProtocol(options.wireProtocol)
    ? options.wireProtocol
    : "openai";
  const url = normalizeAntigravityGatewayUrl(options.baseUrl, wireProtocol);
  const lines = [
    `export AGY_LLM_GATEWAY_URL=${shellSingleQuote(url)}`,
    `export AGY_LLM_GATEWAY_API_KEY=${shellSingleQuote(options.apiKey)}`,
    `export AGY_LLM_GATEWAY_WIRE_PROTOCOL=${shellSingleQuote(wireProtocol)}`,
  ];

  const models = typeof options.models === "string" ? options.models.trim() : "";
  if (models) lines.push(`export AGY_LLM_GATEWAY_MODELS=${shellSingleQuote(models)}`);

  const tierPro = typeof options.tierPro === "string" ? options.tierPro.trim() : "";
  if (tierPro) lines.push(`export AGY_LLM_GATEWAY_TIER_PRO=${shellSingleQuote(tierPro)}`);

  const tierFlash = typeof options.tierFlash === "string" ? options.tierFlash.trim() : "";
  if (tierFlash) lines.push(`export AGY_LLM_GATEWAY_TIER_FLASH=${shellSingleQuote(tierFlash)}`);

  const tierFlashLite = typeof options.tierFlashLite === "string" ? options.tierFlashLite.trim() : "";
  if (tierFlashLite) lines.push(`export AGY_LLM_GATEWAY_TIER_FLASH_LITE=${shellSingleQuote(tierFlashLite)}`);

  return lines.join("\n");
}
