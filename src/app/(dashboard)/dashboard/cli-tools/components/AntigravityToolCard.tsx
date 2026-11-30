"use client";

import { useState, useEffect, useRef, useCallback, type ComponentType } from "react";
import Image from "next/image";
import {
  Card as RawCard,
  Button as RawButton,
  ModelSelectModal as RawModelSelectModal,
  ManualConfigModal as RawManualConfigModal,
} from "@/shared/components";
import RawBaseUrlSelect from "./BaseUrlSelect";
import { rememberEndpoint } from "./cliEndpointPresets";
import RawApiKeySelect from "./ApiKeySelect";

const Card = RawCard as unknown as ComponentType<Record<string, unknown>>;
const Button = RawButton as unknown as ComponentType<Record<string, unknown>>;
const ModelSelectModal = RawModelSelectModal as unknown as ComponentType<Record<string, unknown>>;
const ManualConfigModal = RawManualConfigModal as unknown as ComponentType<Record<string, unknown>>;
const BaseUrlSelect = RawBaseUrlSelect as unknown as ComponentType<Record<string, unknown>>;
const ApiKeySelect = RawApiKeySelect as unknown as ComponentType<Record<string, unknown>>;
import { matchKnownEndpoint } from "./cliEndpointMatch";
import {
  KEEP_EXISTING_KEY,
  initialKeySelection,
  isKeepExistingKey,
  keepOptionLabel,
} from "@/lib/cliTools/keepKey.js";
import {
  applyAntigravityAdminSettings,
  buildAntigravityEnvSnippet,
  normalizeAntigravityGatewayUrl,
  type AntigravityWireProtocol,
} from "@/lib/antigravityConfig.js";

const ENDPOINT = "/api/cli-tools/antigravity-settings";

interface ApiKeyItem {
  id: string;
  key: string;
  name?: string;
}

interface AntigravityStatus {
  installed?: boolean;
  has10Router?: boolean;
  writable?: boolean;
  configPath?: string;
  userSettingsPath?: string;
  platform?: string;
  keyStatus?: { set?: boolean; ownKeyId?: string | null };
  settings?: {
    gateway?: {
      enabled?: boolean;
      url?: string;
      wireProtocol?: AntigravityWireProtocol;
    } | null;
    models?: {
      defaultModelId?: string;
      listCount?: number;
    } | null;
    userModel?: string | null;
  } | null;
  error?: string;
}

interface AntigravityToolCardProps {
  tool: {
    id: string;
    name: string;
    image?: string;
    description?: string;
    requiresExternalUrl?: boolean;
    notes?: Array<{ type: string; text: string }>;
  };
  isExpanded: boolean;
  onToggle: () => void;
  baseUrl?: string;
  hasActiveProviders: boolean;
  apiKeys?: ApiKeyItem[];
  activeProviders?: unknown[];
  cloudEnabled?: boolean;
  cloudUrl?: string;
  initialStatus?: AntigravityStatus | null;
  tunnelEnabled?: boolean;
  tunnelPublicUrl?: string;
  tailscaleEnabled?: boolean;
  tailscaleUrl?: string;
}

function ModelPickerRow({
  label,
  help,
  value,
  placeholder,
  onChange,
  onSelect,
  disabled,
}: {
  label: string;
  help?: string;
  value: string;
  placeholder: string;
  onChange: (value: string) => void;
  onSelect: () => void;
  disabled: boolean;
}) {
  return (
    <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr_auto] sm:items-center sm:gap-2">
      <div className="sm:text-right">
        <span className="text-xs font-semibold text-text-main sm:text-sm">{label}</span>
        {help && <p className="mt-0.5 text-[10px] leading-tight text-text-muted">{help}</p>}
      </div>
      <span className="material-symbols-outlined hidden text-text-muted text-[14px] sm:inline">arrow_forward</span>
      <div className="relative w-full min-w-0">
        <input
          type="text"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder={placeholder}
          className="w-full min-w-0 pl-2 pr-7 py-2 bg-surface rounded border border-border text-xs focus:outline-none focus:ring-1 focus:ring-primary/50 sm:py-1.5"
        />
        {value && (
          <button
            type="button"
            onClick={() => onChange("")}
            className="absolute right-1 top-1/2 -translate-y-1/2 p-0.5 text-text-muted hover:text-red-500 rounded transition-colors"
            title="Clear"
          >
            <span className="material-symbols-outlined text-[14px]">close</span>
          </button>
        )}
      </div>
      <button
        type="button"
        onClick={onSelect}
        disabled={disabled}
        className={`w-full sm:w-auto rounded border px-2 py-2 text-xs transition-colors sm:py-1.5 whitespace-nowrap sm:shrink-0 ${
          !disabled
            ? "bg-surface border-border text-text-main hover:border-primary cursor-pointer"
            : "opacity-50 cursor-not-allowed border-border"
        }`}
      >
        Select
      </button>
    </div>
  );
}

export default function AntigravityToolCard({
  tool,
  isExpanded,
  onToggle,
  baseUrl = "",
  hasActiveProviders,
  apiKeys = [],
  activeProviders = [],
  cloudEnabled = false,
  cloudUrl = "",
  initialStatus = null,
  tunnelEnabled = false,
  tunnelPublicUrl = "",
  tailscaleEnabled = false,
  tailscaleUrl = "",
}: AntigravityToolCardProps) {
  const [status, setStatus] = useState<AntigravityStatus | null>(initialStatus);
  const [checking, setChecking] = useState(false);
  const [applying, setApplying] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [message, setMessage] = useState<{ type: "success" | "error"; text: string } | null>(null);
  const [selectedApiKeyOverride, setSelectedApiKeyOverride] = useState<string | null>(null);
  const [customBaseUrl, setCustomBaseUrl] = useState<string>("");
  const [wireProtocol, setWireProtocol] = useState<AntigravityWireProtocol>(
    initialStatus?.settings?.gateway?.wireProtocol === "genai" ? "genai" : "openai",
  );
  const [defaultModel, setDefaultModel] = useState<string>(
    initialStatus?.settings?.models?.defaultModelId || "",
  );
  const [gatewayModels, setGatewayModels] = useState<string>("");
  const [modelTarget, setModelTarget] = useState<"default" | "modelsList" | null>(null);
  const [modelAliases, setModelAliases] = useState<Record<string, string>>({});
  const [showManualConfigModal, setShowManualConfigModal] = useState(false);
  const hasFetchedStatus = useRef(Boolean(initialStatus));

  const configuredGateway = status?.settings?.gateway || null;
  const currentBaseUrl = configuredGateway?.url || "";
  const pointsHere = Boolean(
    currentBaseUrl && matchKnownEndpoint(currentBaseUrl, { tunnelPublicUrl, tailscaleUrl, cloudUrl }),
  );
  const configStatus = !status?.installed
    ? null
    : !configuredGateway?.enabled || !currentBaseUrl
      ? "not_configured"
      : pointsHere
        ? "configured"
        : "other";

  const keepLabel = keepOptionLabel({ keyStatus: status?.keyStatus, pointsHere });
  const derivedApiKey =
    (status
      ? initialKeySelection({ keyStatus: status.keyStatus, pointsHere, apiKeys })?.value
      : null) ?? (apiKeys?.[0]?.key || "");
  const selectedApiKey = selectedApiKeyOverride ?? derivedApiKey;

  const hydrateForm = useCallback((nextStatus: AntigravityStatus | null) => {
    const gw = nextStatus?.settings?.gateway;
    if (gw?.wireProtocol === "openai" || gw?.wireProtocol === "genai") {
      setWireProtocol(gw.wireProtocol);
    }
    setDefaultModel(nextStatus?.settings?.models?.defaultModelId || "");
  }, []);

  const fetchModelAliases = useCallback(async () => {
    try {
      const res = await fetch("/api/models/alias");
      const data = await res.json();
      if (res.ok) setModelAliases(data.aliases || {});
    } catch (error) {
      console.log("Error fetching model aliases:", error);
    }
  }, []);

  const checkStatus = useCallback(async ({ hydrate = false } = {}) => {
    setChecking(true);
    try {
      const res = await fetch(ENDPOINT);
      const data: AntigravityStatus = await res.json();
      setStatus(data);
      hasFetchedStatus.current = true;
      if (hydrate) hydrateForm(data);
    } catch (error: unknown) {
      setStatus({ installed: false, error: (error as Error)?.message || "Failed to check status" });
    } finally {
      setChecking(false);
    }
  }, [hydrateForm]);

  useEffect(() => {
    if (!isExpanded) return;
    let cancelled = false;
    const sync = async () => {
      if (!hasFetchedStatus.current) await checkStatus({ hydrate: true });
      if (!cancelled) await fetchModelAliases();
    };
    sync();
    return () => { cancelled = true; };
  }, [isExpanded, checkStatus, fetchModelAliases]);

  const getRawBaseUrl = () => {
    if (customBaseUrl) return customBaseUrl;
    if (baseUrl) return baseUrl;
    if (typeof window !== "undefined") {
      return window.location.origin.replace("://localhost", "://127.0.0.1");
    }
    return "http://127.0.0.1:20128";
  };

  const getEffectiveGatewayUrl = () =>
    normalizeAntigravityGatewayUrl(getRawBaseUrl(), wireProtocol);

  const handleApply = async () => {
    setApplying(true);
    setMessage(null);
    try {
      const keyToUse = isKeepExistingKey(selectedApiKey)
        ? KEEP_EXISTING_KEY
        : selectedApiKey?.trim()
          || (apiKeys?.length > 0 ? apiKeys[0].key : null)
          || (!cloudEnabled ? "sk_10router" : null);

      const gatewayUrl = getEffectiveGatewayUrl();
      const res = await fetch(ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          baseUrl: gatewayUrl,
          apiKey: keyToUse,
          model: defaultModel.trim(),
          wireProtocol,
        }),
      });
      const data = await res.json();
      if (res.ok) {
        rememberEndpoint(gatewayUrl, { tunnelPublicUrl, tailscaleUrl, cloudUrl });
        setMessage({ type: "success", text: data.message || "Antigravity gateway settings applied!" });
        checkStatus();
      } else {
        setMessage({ type: "error", text: data.error || "Failed to apply settings" });
      }
    } catch (error: unknown) {
      setMessage({ type: "error", text: (error as Error)?.message || "Failed to apply settings" });
    } finally {
      setApplying(false);
    }
  };

  const handleReset = async () => {
    setRestoring(true);
    setMessage(null);
    try {
      const res = await fetch(ENDPOINT, { method: "DELETE" });
      const data = await res.json();
      if (res.ok) {
        setMessage({ type: "success", text: data.message || "Antigravity gateway settings reset!" });
        setDefaultModel("");
        checkStatus();
      } else {
        setMessage({ type: "error", text: data.error || "Failed to reset settings" });
      }
    } catch (error: unknown) {
      setMessage({ type: "error", text: (error as Error)?.message || "Failed to reset settings" });
    } finally {
      setRestoring(false);
    }
  };

  const handleModelSelect = (model: { value: string }) => {
    if (modelTarget === "default") {
      setDefaultModel(model.value);
    } else if (modelTarget === "modelsList") {
      setGatewayModels((prev) => {
        const items = prev.split(",").map((s) => s.trim()).filter(Boolean);
        if (!items.includes(model.value)) items.push(model.value);
        return items.join(",");
      });
    }
    setModelTarget(null);
  };

  const getManualConfigs = () => {
    const keyToUse = isKeepExistingKey(selectedApiKey)
      ? "<YOUR_EXISTING_API_KEY>"
      : selectedApiKey?.trim()
        || (!cloudEnabled ? "sk_10router" : "<API_KEY_FROM_DASHBOARD>");
    const gatewayUrl = getEffectiveGatewayUrl();
    const adminPath = status?.configPath || "/etc/antigravity/admin_settings.json";
    const adminJson = applyAntigravityAdminSettings("", {
      baseUrl: gatewayUrl,
      apiKey: keyToUse,
      model: defaultModel.trim(),
      wireProtocol,
    });
    const envSnippet = buildAntigravityEnvSnippet({
      baseUrl: gatewayUrl,
      apiKey: keyToUse,
      wireProtocol,
      models: gatewayModels.trim(),
    });

    const configs = [
      {
        filename: `${adminPath} (CLI, App & IDE extensions — Linux: /etc/antigravity/admin_settings.json · macOS: /Library/Application Support/Antigravity/admin_settings.json · Windows: C:\\ProgramData\\Antigravity\\admin_settings.json)`,
        content: adminJson,
      },
      {
        filename: "Shell Environment Variables (per-terminal, no root required)",
        content: `${envSnippet}\n\n# Launch Antigravity CLI:\nagy${defaultModel.trim() ? ` --model '${defaultModel.trim().replace(/'/g, `'\\''`)}'` : ""}\n`,
      },
    ];
    return configs;
  };

  const canApplyLocally = Boolean(status?.installed && status?.writable !== false);

  return (
    <Card padding="xs" className="overflow-hidden">
      <div className="flex items-start justify-between gap-3 hover:cursor-pointer sm:items-center" onClick={onToggle}>
        <div className="flex min-w-0 items-center gap-3">
          <div className="size-8 flex items-center justify-center shrink-0">
            <Image
              src={tool.image || "/providers/antigravity.png"}
              alt={tool.name}
              width={32}
              height={32}
              className="size-8 object-contain rounded-lg"
              sizes="32px"
              onError={(e) => { (e.currentTarget as HTMLImageElement).style.display = "none"; }}
              loading="lazy"
              decoding="async"
            />
          </div>
          <div className="min-w-0">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <h3 className="font-medium text-sm">{tool.name}</h3>
              {configStatus === "configured" && (
                <span className="px-1.5 py-0.5 text-[10px] font-medium bg-green-500/10 text-green-600 dark:text-green-400 rounded-full">
                  Connected
                </span>
              )}
              {configStatus === "not_configured" && (
                <span className="px-1.5 py-0.5 text-[10px] font-medium bg-yellow-500/10 text-yellow-600 dark:text-yellow-400 rounded-full">
                  Not configured
                </span>
              )}
              {configStatus === "other" && (
                <span className="px-1.5 py-0.5 text-[10px] font-medium bg-blue-500/10 text-blue-600 dark:text-blue-400 rounded-full">
                  Other
                </span>
              )}
            </div>
            <p className="text-xs text-text-muted truncate">{tool.description}</p>
          </div>
        </div>
        <span className={`material-symbols-outlined text-text-muted text-[20px] transition-transform ${isExpanded ? "rotate-180" : ""}`}>
          expand_more
        </span>
      </div>

      {isExpanded && (
        <div className="mt-4 pt-4 border-t border-border flex flex-col gap-4">
          {checking && (
            <div className="flex items-center gap-2 text-text-muted">
              <span className="material-symbols-outlined animate-spin">progress_activity</span>
              <span>Checking Antigravity CLI...</span>
            </div>
          )}

          {!checking && (
            <>
              {status && !status.installed && (
                <div className="flex items-start gap-2 rounded-lg bg-yellow-500/10 border border-yellow-500/30 p-3 text-xs text-yellow-700 dark:text-yellow-300">
                  <span className="material-symbols-outlined text-[16px] mt-0.5 shrink-0">warning</span>
                  <div className="flex-1">
                    <p className="font-medium">Antigravity CLI (agy) not detected on this host</p>
                    <p className="mt-0.5 text-text-muted">
                      If Antigravity runs on another machine (or 10router is in Docker), configure your endpoint and key below, then copy the generated config from Manual Config.
                    </p>
                  </div>
                </div>
              )}

              {status?.installed && status?.writable === false && (
                <div className="flex items-start gap-2 rounded-lg bg-blue-500/10 border border-blue-500/30 p-3 text-xs text-blue-700 dark:text-blue-300">
                  <span className="material-symbols-outlined text-[16px] mt-0.5 shrink-0">info</span>
                  <div className="flex-1">
                    <p className="font-medium">System config requires elevated permissions</p>
                    <p className="mt-0.5">
                      <code className="font-mono">{status.configPath}</code> is not writable by this user. Use Manual Config to write it with sudo/Administrator privileges, or export the <code className="font-mono">AGY_LLM_GATEWAY_*</code> environment variables.
                    </p>
                  </div>
                </div>
              )}

              <div className="flex flex-col gap-2">
                {tool.notes && tool.notes.length > 0 && (
                  <div className="mb-2 flex flex-col gap-2">
                    {tool.notes.map((note, index) => (
                      <div
                        key={index}
                        className={`flex items-start gap-2 rounded p-2 text-xs ${
                          note.type === "warning"
                            ? "bg-yellow-500/10 text-yellow-600 dark:text-yellow-400"
                            : "bg-blue-500/10 text-blue-600 dark:text-blue-400"
                        }`}
                      >
                        <span className="material-symbols-outlined mt-0.5 text-[14px]">
                          {note.type === "warning" ? "warning" : "info"}
                        </span>
                        <span>{note.text}</span>
                      </div>
                    ))}
                  </div>
                )}

                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr] sm:items-center sm:gap-2">
                  <span className="text-xs font-semibold text-text-main sm:text-right sm:text-sm">Select Endpoint</span>
                  <span className="material-symbols-outlined hidden text-text-muted text-[14px] sm:inline">arrow_forward</span>
                  <BaseUrlSelect
                    value={customBaseUrl || getEffectiveGatewayUrl()}
                    onChange={setCustomBaseUrl}
                    requiresExternalUrl={tool.requiresExternalUrl}
                    tunnelEnabled={tunnelEnabled}
                    tunnelPublicUrl={tunnelPublicUrl}
                    tailscaleEnabled={tailscaleEnabled}
                    tailscaleUrl={tailscaleUrl}
                    cloudEnabled={cloudEnabled}
                    cloudUrl={cloudUrl}
                    currentUrl={currentBaseUrl}
                  />
                </div>

                {configuredGateway?.url && (
                  <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr] sm:items-center sm:gap-2">
                    <span className="text-xs font-semibold text-text-main sm:text-right sm:text-sm">Current</span>
                    <span className="material-symbols-outlined hidden text-text-muted text-[14px] sm:inline">arrow_forward</span>
                    <span className="min-w-0 truncate rounded bg-surface/40 px-2 py-2 text-xs text-text-muted sm:py-1.5">
                      {configuredGateway.url} · {configuredGateway.wireProtocol || "openai"}
                      {status?.settings?.models?.defaultModelId ? ` · ${status.settings.models.defaultModelId}` : ""}
                    </span>
                  </div>
                )}

                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr] sm:items-center sm:gap-2">
                  <span className="text-xs font-semibold text-text-main sm:text-right sm:text-sm">Wire Protocol</span>
                  <span className="material-symbols-outlined hidden text-text-muted text-[14px] sm:inline">arrow_forward</span>
                  <div className="flex flex-wrap gap-2">
                    {(["openai", "genai"] as const).map((proto) => (
                      <button
                        key={proto}
                        type="button"
                        onClick={() => setWireProtocol(proto)}
                        className={`rounded border px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                          wireProtocol === proto
                            ? "border-primary bg-primary/10 text-primary"
                            : "border-border bg-surface text-text-muted hover:border-primary/50"
                        }`}
                      >
                        {proto === "openai" ? "OpenAI (/v1) — Recommended" : "Gemini / GenAI (/v1beta)"}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr] sm:items-center sm:gap-2">
                  <span className="text-xs font-semibold text-text-main sm:text-right sm:text-sm">API Key</span>
                  <span className="material-symbols-outlined hidden text-text-muted text-[14px] sm:inline">arrow_forward</span>
                  <ApiKeySelect
                    value={selectedApiKey}
                    onChange={setSelectedApiKeyOverride}
                    apiKeys={apiKeys}
                    cloudEnabled={cloudEnabled}
                    keepExisting={Boolean(keepLabel)}
                    keepLabel={keepLabel || undefined}
                  />
                </div>

                <ModelPickerRow
                  label="Default Model"
                  help="Optional (models.defaultModelId)"
                  value={defaultModel}
                  placeholder="e.g. gemini-4-neon or claude-opus-5-5"
                  onChange={setDefaultModel}
                  onSelect={() => setModelTarget("default")}
                  disabled={!hasActiveProviders}
                />

                <ModelPickerRow
                  label="Env Model List"
                  help="Optional AGY_LLM_GATEWAY_MODELS"
                  value={gatewayModels}
                  placeholder="Comma-separated IDs (useful if /v1/models > 32)"
                  onChange={setGatewayModels}
                  onSelect={() => setModelTarget("modelsList")}
                  disabled={!hasActiveProviders}
                />
              </div>

              {message && (
                <div
                  className={`flex items-center gap-2 px-2 py-1.5 rounded text-xs ${
                    message.type === "success" ? "bg-green-500/10 text-green-600" : "bg-red-500/10 text-red-600"
                  }`}
                >
                  <span className="material-symbols-outlined text-[14px]">
                    {message.type === "success" ? "check_circle" : "error"}
                  </span>
                  <span>{message.text}</span>
                </div>
              )}

              <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                {canApplyLocally && (
                  <>
                    <Button
                      variant="primary"
                      size="sm"
                      onClick={handleApply}
                      loading={applying}
                      className="w-full sm:w-auto"
                    >
                      <span className="material-symbols-outlined text-[14px] mr-1">save</span>
                      Apply
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={handleReset}
                      disabled={!status?.has10Router}
                      loading={restoring}
                      className="w-full sm:w-auto"
                    >
                      <span className="material-symbols-outlined text-[14px] mr-1">restore</span>
                      Reset
                    </Button>
                  </>
                )}
                <Button
                  variant={canApplyLocally ? "ghost" : "primary"}
                  size="sm"
                  onClick={() => setShowManualConfigModal(true)}
                  className="w-full sm:w-auto"
                >
                  <span className="material-symbols-outlined text-[14px] mr-1">content_copy</span>
                  Manual Config
                </Button>
              </div>
            </>
          )}
        </div>
      )}

      {modelTarget && (
        <ModelSelectModal
          isOpen={Boolean(modelTarget)}
          onClose={() => setModelTarget(null)}
          onSelect={handleModelSelect}
          selectedModel={modelTarget === "default" ? defaultModel : ""}
          activeProviders={activeProviders}
          modelAliases={modelAliases}
          title={
            modelTarget === "default"
              ? "Select Default Model for Antigravity"
              : "Add Model to AGY_LLM_GATEWAY_MODELS"
          }
        />
      )}

      <ManualConfigModal
        isOpen={showManualConfigModal}
        onClose={() => setShowManualConfigModal(false)}
        title="Antigravity CLI / App - Manual Configuration"
        configs={getManualConfigs()}
      />
    </Card>
  );
}
