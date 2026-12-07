import { stripRetiredSettings } from "../helpers/retiredSettings.js";
import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";
import { bumpConfigGenerationSync } from "../helpers/configGeneration.js";

// getSettings() is called several times per routed request (chat handler,
// auth account selection, limit-hold config), each of which hit the DB,
// JSON.parse, stripRetiredSettings, and a defaults merge — one of them inside
// the global account-selection mutex. Cache the merged result briefly.
const SETTINGS_CACHE_TTL_MS = 5000;

// Kept on global so the middleware bundle and the route-handler bundle, which
// each get their own copy of this module, share one cache: a save in a route
// must reach the copy proxy.js reads requireLogin from.
if (!global._settingsCache) global._settingsCache = { value: null, ts: 0, generation: 0 };
const cache = global._settingsCache;

export function invalidateSettingsCache() {
  cache.generation += 1;
  cache.value = null;
  cache.ts = 0;
}

const DEFAULT_SETTINGS = {
  usageHubEnabled: false,
  cloudEnabled: false,
  tunnelEnabled: false,
  tunnelUrl: "",
  tunnelProvider: "cloudflare",
  tailscaleEnabled: false,
  tailscaleUrl: "",
  stickyRoundRobinLimit: 3,
  // Pin a Codex conversation to one account so its stable prompt_cache_key
  // actually hits the (per-account) upstream prompt cache. Opt-in: it trades
  // some load-balancing freedom for cache continuity.
  codexSessionAffinity: false,
  // Restrict the Claude Code OAuth upstream (`claude` / `cc`) to genuine
  // Claude Code clients speaking the Anthropic Messages API. On by default.
  claudeCodeTunnelOnly: true,
  // Restrict the Antigravity OAuth upstream (`antigravity` / `ag`) to genuine
  // Antigravity clients (CLI, App, IDE). On by default.
  antigravityTunnelOnly: true,
  // Rate-limit hold: instead of failing when a provider limit is hit, keep the
  // client's stream open, print a status line, and retry when the limit resets.
  // Per-API-key `limitHold` overrides this; keyless requests use it directly.
  limitHoldEnabled: false,
  // Hold for the session-pinned account even when other accounts are free.
  // Off by default: rotating is instant, waiting can cost hours to save a cache.
  limitHoldOnPinned: false,
  providerStrategies: {},
  // Global proxy layer: a pool id, "__direct__", or null to use the system outbound proxy.
  globalProxyPoolId: null,
  quotaVisibility: {},
  comboStrategy: "fallback",
  comboStickyRoundRobinLimit: 1,
  comboStrategies: {},
  // Billing sets auto combos skip (see AUTO_COMBO_BILLING_SETS in sse/services/autoCombo.ts).
  autoComboBlockedBilling: ["payg", "freeTier", "custom"],
  // Provider prefixes (e.g. "sfff") that auto combos never route to.
  autoComboExcludedProviders: [],
  capacityAdapter: {
    vision: { enabled: true, roundRobin: false, models: [] },
    pdf: { enabled: false, roundRobin: false, models: [] },
    audioInput: { enabled: true, roundRobin: false, models: [] },
    videoInput: { enabled: false, roundRobin: false, models: [] },
  },
  requireLogin: true,
  requireApiKey: true,
  tunnelDashboardAccess: true,
  authMode: "password",
  ssoType: "oidc",
  oidcIssuerUrl: "",
  oidcClientId: "",
  oidcClientSecret: "",
  oidcScopes: "openid profile email",
  oidcLoginLabel: "Sign in with OIDC",
  samlEntryPoint: "",
  samlIssuer: "urn:9router:sp",
  samlCert: "",
  samlLoginLabel: "Sign in with SAML SSO",
  samlAttributeEmail: "email",
  samlAttributeName: "name",
  enableObservability: false,
  // Old grid layout on the providers page. Escape hatch only; will be removed.
  legacyProvidersView: false,
  // Request bodies can contain prompts, tool calls, and provider responses.
  // Keep them hidden from the dashboard unless the user explicitly opts in.
  showSensitiveRequestDetails: false,
  observabilityMaxRecords: 1000,
  observabilityBatchSize: 20,
  observabilityFlushIntervalMs: 5000,
  // Full prompt/provider payload retention is opt-in through the setting below.
  observabilityMaxJsonSize: 5,
  outboundProxyEnabled: false,
  outboundProxyUrl: "",
  outboundNoProxy: "",
};

async function readRaw() {
  const db = await getAdapter();
  const row = db.get(`SELECT data FROM settings WHERE id = 1`);
  return row ? parseJson(row.data, {}) : {};
}

// Merge raw settings with defaults; backward-compat for missing keys
export function mergeWithDefaults(raw) {
  const merged = { ...DEFAULT_SETTINGS, ...stripRetiredSettings(raw) };
  for (const [key, defVal] of Object.entries(DEFAULT_SETTINGS)) {
    if (merged[key] === undefined) {
      if (
        key === "outboundProxyEnabled" &&
        typeof merged.outboundProxyUrl === "string" &&
        merged.outboundProxyUrl.trim()
      ) {
        merged[key] = true;
      } else {
        merged[key] = defVal;
      }
    }
  }
  return merged;
}

export async function getSettings() {
  // Callers get a deep copy so a stray assignment, even into a nested object
  // like providerStrategies, can't leak into the cache.
  if (cache.value && (Date.now() - cache.ts) < SETTINGS_CACHE_TTL_MS) {
    return structuredClone(cache.value);
  }
  // A read that started before an invalidation must not cache stale settings.
  const startGeneration = cache.generation;
  const settings = mergeWithDefaults(await readRaw());
  if (startGeneration === cache.generation) {
    cache.value = settings;
    cache.ts = Date.now();
  }
  return structuredClone(settings);
}

// Atomic read-merge-write inside transaction (prevents losing concurrent updates)
export async function updateSettings(updates) {
  const db = await getAdapter();
  let next;
  db.transaction(function () {
    const row = db.get(`SELECT data FROM settings WHERE id = 1`);
    const current = row ? parseJson(row.data, {}) : {};
    next = { ...stripRetiredSettings(current), ...stripRetiredSettings(updates) };
    db.run(
      `INSERT INTO settings(id, data) VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data`,
      [stringifyJson(next)],
    );
    bumpConfigGenerationSync(db);
  });
  invalidateSettingsCache();
  return mergeWithDefaults(next);
}

export async function isCloudEnabled() {
  const settings = await getSettings();
  return settings.cloudEnabled === true;
}

export async function getCloudUrl() {
  const settings = await getSettings();
  return (
    settings.cloudUrl ||
    process.env.CLOUD_URL ||
    process.env.NEXT_PUBLIC_CLOUD_URL ||
    ""
  );
}

export async function exportSettings() {
  return stripRetiredSettings(await readRaw());
}
