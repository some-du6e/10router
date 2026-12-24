import { getClaudeUsage } from "open-sse/services/usage/claude.js";
import { getCodexUsage } from "open-sse/services/usage/codex.js";
import { getAntigravityUsage } from "open-sse/services/usage/google.js";
import { getGrokCliUsage } from "open-sse/services/usage/grok-cli.js";
import { getModelUpstreamId } from "open-sse/config/providerModels.js";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";

const FETCHERS = {
  claude: (connection, proxy) => getClaudeUsage(connection.accessToken, proxy),
  codex: (connection, proxy) => getCodexUsage(connection.accessToken, proxy),
  antigravity: (connection, proxy) => getAntigravityUsage(connection.accessToken, connection.providerSpecificData, proxy),
  "grok-cli": (connection, proxy) => getGrokCliUsage(connection.accessToken, connection.providerSpecificData, proxy),
};

export const SOONEST_RESET_PROVIDERS = Object.keys(FETCHERS);
const REFRESH_MS = 60_000;
const MAX_AGE_MS = 300_000;
const TIMEOUT_MS = 15_000;
// On globalThis: the reset routes are bundled apart from the request path.
const cache = globalThis[Symbol.for("10router.routingQuotas")] ||= new Map();

export function invalidateRoutingQuotas(connectionId) {
  for (const provider of SOONEST_RESET_PROVIDERS) cache.delete(`${provider}:${connectionId}`);
}

// Requests use the last snapshot, including on a cold start. Quota endpoints
// must never hold up account selection or its per-provider mutex.
export function getRoutingQuotas(provider, connections) {
  const fetchUsage = FETCHERS[provider];
  const snapshots = new Map();
  if (!fetchUsage) return snapshots;
  const now = Date.now();
  for (const [id, entry] of cache) {
    if (!entry.pending && now - entry.at > MAX_AGE_MS) cache.delete(id);
  }
  for (const connection of connections) {
    if (!connection.accessToken) continue;
    const key = `${provider}:${connection.id}`;
    let entry = cache.get(key);
    if (!entry) {
      entry = { at: 0, fetchedAt: 0, quotas: null, pending: false };
      cache.set(key, entry);
    }
    if (entry.quotas && now - entry.fetchedAt < MAX_AGE_MS) {
      snapshots.set(connection.id, entry.quotas);
    }
    if (entry.pending || (entry.at && now - entry.at < REFRESH_MS)) continue;
    entry.pending = true;
    entry.at = now;
    let timer;
    const fetch = async () => {
      const proxy = await resolveConnectionProxyConfig(connection.providerSpecificData || {}, connection.provider);
      return fetchUsage(connection, proxy);
    };
    Promise.race([
      fetch(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Quota refresh timed out")), TIMEOUT_MS);
        timer.unref?.();
      }),
    ]).then((usage) => {
      if (usage?.quotas && !usage.message) {
        entry.quotas = usage.quotas;
        entry.fetchedAt = Date.now();
      }
    }).catch(() => {
      // Missing usage is unknown, never evidence that an account is exhausted.
    }).finally(() => {
      clearTimeout(timer);
      entry.pending = false;
    });
  }
  return snapshots;
}

export function getResetState(provider, quotas, model, now = Date.now()) {
  let weekly;
  let session;
  let modelWeekly;
  let hasAlternateBalance = false;
  const isExhausted = (quota) => Boolean(quota && (quota.remaining === 0 || quota.remainingPercentage === 0 ||
    (Number.isFinite(quota.used) && Number.isFinite(quota.total) && quota.total > 0 && quota.used >= quota.total)));
  if (provider === "codex") {
    const prefix = model?.toLowerCase().includes("spark") ? "spark_" : "";
    weekly = quotas?.[`${prefix}weekly`];
    session = quotas?.[`${prefix}session`];
  } else if (provider === "claude") {
    weekly = quotas?.["weekly (7d)"];
    session = quotas?.["session (5h)"];
    const family = model?.toLowerCase().match(/(?:^|[-/])(opus|sonnet|haiku)(?:-|$)/)?.[1];
    modelWeekly = family ? quotas?.[`weekly ${family} (7d)`] : null;
  } else if (provider === "antigravity" && model) {
    const id = `${model} ${getModelUpstreamId("antigravity", model) || ""}`.toLowerCase();
    const group = id.includes("gemini") ? "gemini" : /claude|gpt/.test(id) ? "claude_gpt" : null;
    weekly = group ? quotas?.[`${group}_weekly`] : null;
    session = group ? quotas?.[`${group}_session`] : null;
  } else if (provider === "grok-cli") {
    weekly = quotas?.["Weekly SuperGrok"] || quotas?.["Monthly included"] || quotas?.["On-demand"] || quotas?.Credits;
    hasAlternateBalance = [quotas?.["On-demand"], quotas?.Prepaid, quotas?.Credits]
      .some((quota) => quota && quota !== weekly && !isExhausted(quota));
  }
  const futureReset = (quota) => {
    const reset = quota?.resetAt ? new Date(quota.resetAt).getTime() : NaN;
    return Number.isFinite(reset) && reset > now && !quota.unlimited ? reset : Infinity;
  };
  const windows = [weekly, session, modelWeekly];
  const blockedUntil = hasAlternateBalance ? 0 : windows.reduce((until, quota) => {
    const reset = futureReset(quota);
    return isExhausted(quota) && reset !== Infinity ? Math.max(until, reset) : until;
  }, 0);
  return {
    blockedUntil,
    weeklyReset: Math.min(futureReset(weekly), futureReset(modelWeekly)),
    sessionReset: futureReset(session),
  };
}

export function pickSoonestReset(connections, states) {
  return [...connections].sort((a, b) => {
    const left = states.get(a.id);
    const right = states.get(b.id);
    return (left.weeklyReset - right.weeklyReset || left.sessionReset - right.sessionReset || 0);
  })[0];
}
