import { stripRetiredSettings } from "./helpers/retiredSettings.js";
import { migrateLegacyHostPassword } from "./helpers/hostCredentials.js";
import { invalidatePricingCache } from "./repos/pricingRepo.js";
import { clearRequestDetailFullData as clearFullDataAfterImport } from "./repos/requestDetailsRepo.js";
import { rowToKey, toLimitHoldColumn, numberOrNull, toAllowedModelsColumn, toHolderViewColumn, reseedApiKeySpend } from "./repos/apiKeysRepo.js";
// Public API barrel — all DB functions
import { getAdapter } from "./driver.js";
import { stringifyJson, parseJson } from "./helpers/jsonCol.js";
import { setMetaSync } from "./helpers/metaStore.js";
import { bumpConfigGenerationSync } from "./helpers/configGeneration.js";
import { SESSION_EPOCH_META_KEY, newSessionEpoch } from "./helpers/sessionEpoch.js";

// Settings
export {
  getSettings, updateSettings, isCloudEnabled, getCloudUrl, exportSettings,
} from "./repos/settingsRepo.js";
import { invalidateSettingsCache } from "./repos/settingsRepo.js";
import { bumpConnectionsVersion } from "./repos/connectionsRepo.js";
import { bumpCombosVersion } from "./repos/combosRepo.js";

// Provider connections
export {
  getProviderConnections, getProviderConnectionById,
  createProviderConnection, updateProviderConnection,
  deleteProviderConnection, deleteProviderConnectionsByProvider,
  reorderProviderConnections, cleanupProviderConnections,
  AUTH_DEMOTE_PREFIX, getAuthDemoteKey, connectionsVersion,
} from "./repos/connectionsRepo.js";

// Provider nodes
export {
  getProviderNodes, getProviderNodeById,
  createProviderNode, updateProviderNode, deleteProviderNode,
} from "./repos/nodesRepo.js";

// Proxy pools
export {
  getProxyPools, getProxyPoolById,
  createProxyPool, updateProxyPool, deleteProxyPool,
} from "./repos/proxyPoolsRepo.js";

// Notification channels
export {
  getNotificationChannels, getNotificationChannelById,
  createNotificationChannel, updateNotificationChannel, deleteNotificationChannel,
} from "./repos/notificationChannelsRepo.js";

// API keys
export {
  getApiKeys, getApiKeyById, createApiKey, updateApiKey, deleteApiKey, validateApiKey,
  getApiKeyPolicy,
} from "./repos/apiKeysRepo.js";

// Management keys (scoped keys for /api/management/v1) and their audit log
export {
  createScopedManagementKey, getManagementKeys, getManagementKeyById, findManagementKeyBySecret,
  updateManagementKey, deleteManagementKey, touchManagementKey, createOwnedApiKey, updateApiKeyAs,
  setRowOwner, claimRowForManagementKey, getRowOwners, getOwnedRows, getRowOwner, getRowsOwnedBy,
  addManagementAudit, getManagementAudit, deleteRowAsManagementKey,
} from "./repos/managementKeysRepo.js";

// Combos
export {
  getCombos, getComboById, getComboByName,
  createCombo, updateCombo, deleteCombo, combosVersion,
} from "./repos/combosRepo.js";

// Aliases (model + custom)
export {
  getModelAliases, setModelAlias, deleteModelAlias,
  getCustomModels, addCustomModel, deleteCustomModel,
} from "./repos/aliasRepo.js";

// Pricing
export {
  getPricing, getPricingForModel, updatePricing, resetPricing, resetAllPricing,
} from "./repos/pricingRepo.js";

// Disabled models
export {
  getDisabledModels, getDisabledByProvider, disableModels, enableModels,
} from "./repos/disabledModelsRepo.js";

// Usage
export {
  statsEmitter, trackPendingRequest, getActiveRequests,
  saveRequestUsage, getUsageHistory, getUsageStats, getChartData,
  appendRequestLog, getRecentLogs, getConnectionValue, getConnectionDetail,
  getApiKeyUsageDetail, maskApiKey,
} from "./repos/usageRepo.js";

// Key lifespan estimate
export { getKeyLifespans } from "./repos/keyLifespanRepo.js";

// Request details
export {
  saveRequestDetail, getRequestDetails, getRequestDetailById, getRequestDetailFullData, clearRequestDetailFullData, CorruptFullDataError, getDistinctProviders,
} from "./repos/requestDetailsRepo.js";

// Quota notification state
export {
  getQuotaNotificationState, setQuotaNotificationState, deleteQuotaNotificationState,
} from "./repos/quotaNotificationStateRepo.js";

// Export/import full DB
export async function exportDb() {
  const db = await getAdapter();
  const { exportSettings } = await import("./repos/settingsRepo.js");

  const out = {
    settings: await exportSettings(),
    providerConnections: db.all(`SELECT * FROM providerConnections`).map((r) => ({ ...parseJson(r.data, {}), id: r.id, provider: r.provider, authType: r.authType, name: r.name, email: r.email, priority: r.priority, isActive: r.isActive === 1, createdAt: r.createdAt, updatedAt: r.updatedAt, ownerManagementKeyId: r.ownerManagementKeyId || null })),
    providerNodes: db.all(`SELECT * FROM providerNodes`).map((r) => ({ ...parseJson(r.data, {}), id: r.id, type: r.type, name: r.name, createdAt: r.createdAt, updatedAt: r.updatedAt })),
    proxyPools: db.all(`SELECT * FROM proxyPools`).map((r) => ({ ...parseJson(r.data, {}), id: r.id, isActive: r.isActive === 1, testStatus: r.testStatus, createdAt: r.createdAt, updatedAt: r.updatedAt })),
    notificationChannels: db.all(`SELECT * FROM notificationChannels`).map((r) => ({ ...parseJson(r.data, {}), id: r.id, name: r.name, type: r.type, isActive: r.isActive === 1, createdAt: r.createdAt, updatedAt: r.updatedAt })),
    apiKeys: db.all(`SELECT * FROM apiKeys`).map(rowToKey),
    combos: db.all(`SELECT * FROM combos`).map((r) => ({ id: r.id, name: r.name, kind: r.kind, models: parseJson(r.models, []), createdAt: r.createdAt, updatedAt: r.updatedAt })),
    modelAliases: {},
    customModels: [],
    pricing: {},
  };

  for (const r of db.all(`SELECT key, value FROM kv WHERE scope = 'modelAliases'`)) out.modelAliases[r.key] = parseJson(r.value);
  for (const r of db.all(`SELECT key, value FROM kv WHERE scope = 'customModels'`)) out.customModels.push(parseJson(r.value));
  for (const r of db.all(`SELECT key, value FROM kv WHERE scope = 'pricing'`)) out.pricing[r.key] = parseJson(r.value);

  return out;
}

export async function importDb(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Invalid database payload");
  }
  const db = await getAdapter();

  db.transaction(() => {
    // Management keys aren't in backups and aren't wiped. A row keeps the
    // management key it names only if that key exists here: ownership is never
    // invented for a key this install doesn't have.
    const liveManagementKeys = new Set(db.all(`SELECT id FROM managementKeys`).map((r) => r.id));
    const ownerOrNull = (id) => (typeof id === "string" && liveManagementKeys.has(id) ? id : null);
    // "dashboard", or a management key that exists here; anything else is dropped,
    // and a key that is off (or has an expiry) with no actor then counts as the dashboard's.
    const actorOrNull = (a) => (a === "dashboard" ? a : ownerOrNull(a));

    // The session epoch lives in _meta, which the import leaves alone. An import
    // that changes the dashboard password (or drops it, or can't be compared)
    // starts a new epoch, so sessions signed in under the old password end.
    let livePassword;
    try {
      const row = db.all(`SELECT data FROM settings WHERE id = 1`)[0];
      livePassword = row ? JSON.parse(row.data)?.password ?? null : null;
    } catch { /* unreadable: treated as changed */ }

    // Wipe all tables (keep _meta)
    db.run(`DELETE FROM settings`);
    db.run(`DELETE FROM providerConnections`);
    db.run(`DELETE FROM providerNodes`);
    db.run(`DELETE FROM proxyPools`);
    db.run(`DELETE FROM notificationChannels`);
    db.run(`DELETE FROM apiKeys`);
    db.run(`DELETE FROM combos`);
    db.run(`DELETE FROM kv WHERE scope IN ('modelAliases', 'customModels', 'pricing', 'quotaNotificationState')`);

    // Settings
    if (payload.settings) {
      migrateLegacyHostPassword(db, payload.settings, { cleanup: false });
      db.run(`INSERT INTO settings(id, data) VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data`, [stringifyJson(stripRetiredSettings(payload.settings))]);
    }
    const importedPassword = payload.settings?.password ?? null;
    if (livePassword === undefined || importedPassword !== livePassword) {
      setMetaSync(db, SESSION_EPOCH_META_KEY, newSessionEpoch());
    }

    for (const c of payload.providerConnections || []) {
      const { id, provider, authType, name, email, priority, isActive, createdAt, updatedAt, ownerManagementKeyId, ...rest } = c;
      db.run(
        `INSERT OR REPLACE INTO providerConnections(id, provider, authType, name, email, priority, isActive, data, createdAt, updatedAt, ownerManagementKeyId) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, provider, authType || "oauth", name || null, email || null, priority || null, isActive === false ? 0 : 1, stringifyJson(rest), createdAt || new Date().toISOString(), updatedAt || new Date().toISOString(), ownerOrNull(ownerManagementKeyId)]
      );
    }
    for (const n of payload.providerNodes || []) {
      const { id, type, name, createdAt, updatedAt, ...rest } = n;
      db.run(
        `INSERT OR REPLACE INTO providerNodes(id, type, name, data, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?)`,
        [id, type || null, name || null, stringifyJson(rest), createdAt || new Date().toISOString(), updatedAt || new Date().toISOString()]
      );
    }
    for (const p of payload.proxyPools || []) {
      const { id, isActive, testStatus, createdAt, updatedAt, ...rest } = p;
      db.run(
        `INSERT OR REPLACE INTO proxyPools(id, isActive, testStatus, data, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?)`,
        [id, isActive === false ? 0 : 1, testStatus || "unknown", stringifyJson(rest), createdAt || new Date().toISOString(), updatedAt || new Date().toISOString()]
      );
    }
    for (const channel of payload.notificationChannels || []) {
      const { id, name, type, isActive, createdAt, updatedAt, ...data } = channel;
      db.run(
        `INSERT OR REPLACE INTO notificationChannels(id, name, type, isActive, data, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?, ?)`,
        [id, name, type, isActive === false ? 0 : 1, stringifyJson(data), createdAt || new Date().toISOString(), updatedAt || new Date().toISOString()]
      );
    }
    for (const k of payload.apiKeys || []) {
      db.run(
        `INSERT OR REPLACE INTO apiKeys(id, key, name, machineId, isActive, limitHold, createdAt,
           budgetUsd, allowedModels, expiresAt, spendOffsetUsd, spendResetAt, spentUsd, requestCount, lastUsedAt,
           ownerManagementKeyId, disabledBy, expiresAtSetBy, holderView)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        // limitHold: null (or a pre-override backup) inherits the global setting.
        // A backup from before key limits has none of the limit fields: no limits.
        // The running totals come along (lifetimeSpentUsd, not the since-reset spentUsd).
        [k.id, k.key, k.name || null, k.machineId || null, k.isActive === false ? 0 : 1,
          toLimitHoldColumn(k.limitHold), k.createdAt || new Date().toISOString(),
          numberOrNull(k.budgetUsd) !== null && k.budgetUsd >= 0 ? k.budgetUsd : null,
          toAllowedModelsColumn(k.allowedModels),
          k.expiresAt && !Number.isNaN(new Date(k.expiresAt).getTime()) ? new Date(k.expiresAt).toISOString() : null,
          numberOrNull(k.spendOffsetUsd) ?? 0, k.spendResetAt || null,
          Math.max(0, numberOrNull(k.lifetimeSpentUsd) ?? 0), Math.max(0, Math.floor(numberOrNull(k.requestCount) ?? 0)), k.lastUsedAt || null,
          ownerOrNull(k.ownerManagementKeyId), actorOrNull(k.disabledBy), actorOrNull(k.expiresAtSetBy),
          // A backup from before the setting has none: the key shows everything, as it did.
          toHolderViewColumn(k.holderView)]
      );
    }
    // A restore onto another install has none of the keys' history, so the
    // exported totals stand; history this install does have can only raise them.
    reseedApiKeySpend(db);
    for (const c of payload.combos || []) {
      db.run(
        `INSERT OR REPLACE INTO combos(id, name, kind, models, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?)`,
        [c.id, c.name, c.kind || null, stringifyJson(c.models || []), c.createdAt || new Date().toISOString(), c.updatedAt || new Date().toISOString()]
      );
    }
    for (const [a, m] of Object.entries(payload.modelAliases || {})) {
      db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('modelAliases', ?, ?)`, [a, stringifyJson(m)]);
    }
    for (const m of payload.customModels || []) {
      const k = `${m.providerAlias}|${m.id}|${m.type || "llm"}`;
      db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('customModels', ?, ?)`, [k, stringifyJson(m)]);
    }
    for (const [provider, models] of Object.entries(payload.pricing || {})) {
      db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('pricing', ?, ?)`, [provider, stringifyJson(models || {})]);
    }
    bumpConfigGenerationSync(db);
  });

  // The restore writes the pricing kv scope directly, so the merged pricing
  // cache must be rebuilt before the next cost calculation.
  invalidatePricingCache();
  // Settings were replaced wholesale above, bypassing updateSettings.
  invalidateSettingsCache();
  bumpConnectionsVersion();
  bumpCombosVersion();

  // A restore can switch "Show full request details" off; drop any stored
  // full payloads so they don't outlive the setting.
  if (payload.settings?.showSensitiveRequestDetails !== true) {
    await clearFullDataAfterImport();
  }

  return await exportDb();
}

// Eager init helper (optional)
export async function initDb() {
  await getAdapter();
}
