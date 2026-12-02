import { NOTIFICATION_EVENTS } from "./constants.js";

function finiteNumber(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

export function getQuotaRemainingPercentage(quota) {
  if (!quota || quota.unlimited === true) return null;
  const remainingPercentage = finiteNumber(quota.remainingPercentage);
  if (remainingPercentage !== null) return Math.max(0, remainingPercentage);

  const used = finiteNumber(quota.used);
  const total = finiteNumber(quota.total);
  if (used !== null && total !== null && total > 0) {
    return Math.max(0, ((total - used) / total) * 100);
  }

  const remaining = finiteNumber(quota.remaining);
  if (remaining !== null && total !== null && total > 0) {
    return Math.max(0, (remaining / total) * 100);
  }
  return null;
}

// Antigravity reports a row per model on top of its shared pools. The quota
// page shows only the pools when they're present, so notify on those alone,
// or one exhausted pool would send a message per model.
const ANTIGRAVITY_POOL_KEYS = new Set(["gemini_session", "gemini_weekly", "claude_gpt_session", "claude_gpt_weekly"]);

function notifiedQuotas(usage, provider) {
  const quotas = Object.entries(usage?.quotas || {});
  if (provider !== "antigravity") return quotas;
  const pools = quotas.filter(([name]) => ANTIGRAVITY_POOL_KEYS.has(name));
  return pools.length > 0 ? pools : quotas;
}

export function buildQuotaSnapshot(usage, provider) {
  const snapshot = {};
  for (const [name, quota] of notifiedQuotas(usage, provider)) {
    const remainingPercentage = getQuotaRemainingPercentage(quota);
    if (remainingPercentage === null) continue;
    snapshot[name] = {
      // Exhausted when the quota page shows 0% (it rounds), so a quota that
      // reads 0% there notifies here too, e.g. Antigravity's 0.28%.
      exhausted: Math.round(remainingPercentage) <= 0,
      remainingPercentage,
      resetAt: quota?.resetAt || null,
    };
  }
  return snapshot;
}

export function detectQuotaTransitions(previousState, usage, provider) {
  const previousQuotas = previousState?.quotas || {};
  const quotas = buildQuotaSnapshot(usage, provider);
  const events = [];

  for (const [name, current] of Object.entries(quotas)) {
    const previous = previousQuotas[name];
    if (previous && current.exhausted && previous.exhausted !== true) {
      events.push({
        type: NOTIFICATION_EVENTS.QUOTA_EXHAUSTED,
        quotaName: name,
        ...current,
      });
    } else if (!current.exhausted && previous?.exhausted === true) {
      events.push({
        type: NOTIFICATION_EVENTS.QUOTA_RESET,
        quotaName: name,
        ...current,
      });
    }
  }

  return {
    events,
    state: {
      quotas,
      updatedAt: new Date().toISOString(),
    },
  };
}
