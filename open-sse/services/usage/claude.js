/**
 * Claude usage handler
 */

import { proxyAwareFetch } from "../../utils/proxyFetch.js";
import { ANTHROPIC_API_VERSION, CLAUDE_CLI_VERSION } from "../../providers/shared.js";
import { U, parseResetTime } from "./shared.js";
import { parseClaudeResetCredits } from "./claudeLimitReset.js";

// Claude API config (urls from registry, apiVersion is header logic kept here)
const CLAUDE_CONFIG = {
  oauthUsageUrl: U("claude").oauthUrl,
  usageUrl: U("claude").orgUrl,
  settingsUrl: U("claude").settingsUrl,
  apiVersion: ANTHROPIC_API_VERSION,
};

// The OAuth usage endpoint rate-limits (429) per token. A fixed 3-minute
// cooldown kept the bucket empty forever, so back off exponentially to an hour.
// Only the quota endpoint is affected — chat with the same token still works.
const OAUTH_429_BASE_COOLDOWN_MS = 300000;
const OAUTH_429_MAX_COOLDOWN_MS = 3600000;
const oauthCooldown = new Map(); // token -> { until, ms }

export function oauthCooldownAfter429(previousMs) {
  return Math.min(OAUTH_429_MAX_COOLDOWN_MS, previousMs ? previousMs * 2 : OAUTH_429_BASE_COOLDOWN_MS);
}

// Shared with the usage hub so every caller of /api/oauth/usage honors one cooldown.
export function isClaudeUsageCoolingDown(accessToken) {
  const cooldown = oauthCooldown.get(accessToken);
  return Boolean(cooldown && Date.now() < cooldown.until);
}

export function recordClaudeUsageStatus(accessToken, status) {
  if (!accessToken) return;
  if (status === 429) {
    const ms = oauthCooldownAfter429(oauthCooldown.get(accessToken)?.ms);
    oauthCooldown.set(accessToken, { until: Date.now() + ms, ms });
  } else if (status >= 200 && status < 300) {
    oauthCooldown.delete(accessToken);
  }
}

// Dedup + short TTL cache per access token. Many tabs / many accounts / auto-refresh
// all funnel through here; without this each call hits Anthropic and triggers 429.
const USAGE_CACHE_TTL_MS = 300000;
const USAGE_STATUS_CACHE_TTL_MS = 30000;
// On globalThis: Next bundles each route separately, and a limit reset must clear
// the copy that routing reads.
const usageCache = globalThis[Symbol.for("10router.claudeUsageCache")] ||= new Map(); // token -> { promise } | { result, expiresAt }

export function clearClaudeUsageCache(accessToken) {
  usageCache.delete(accessToken);
}

const CLAUDE_USAGE_STATUS = {
  SUBSCRIPTION_INACTIVE: "subscription_inactive",
  UNAVAILABLE: "unavailable",
};

function usageUnavailable(message, status = CLAUDE_USAGE_STATUS.UNAVAILABLE) {
  return { status, message };
}

// Headers the interactive `claude` CLI sends on its own GET /api/oauth/usage
// (captured from 2.1.352). It sends no anthropic-version on this call.
export const CLAUDE_USAGE_USER_AGENT = `claude-cli/${CLAUDE_CLI_VERSION} (external, cli)`;
export const CLAUDE_USAGE_HEADERS = {
  Accept: "application/json, text/plain, */*",
  "Content-Type": "application/json",
  "User-Agent": CLAUDE_USAGE_USER_AGENT,
  "anthropic-beta": "oauth-2025-04-20",
};

export async function getClaudeUsage(accessToken, proxyOptions = null, options = {}) {
  const force = options?.force === true;

  // Serve in-flight or fresh cached result (skip on manual force)
  if (!force && accessToken) {
    const hit = usageCache.get(accessToken);
    if (hit?.promise) return hit.promise;
    if (hit && hit.expiresAt > Date.now()) return hit.result;
  }

  const stale = (!force && accessToken && usageCache.get(accessToken)?.result) || null;

  const promise = (async () => {
    const result = await fetchClaudeUsageRaw(accessToken, proxyOptions);
    // Only cache real quota data, not soft-failure {message: ...} payloads
    if (accessToken && result?.quotas) {
      usageCache.set(accessToken, {
        result,
        expiresAt: Date.now() + USAGE_CACHE_TTL_MS,
      });
      return result;
    }

    // Never let stale quota data hide an explicit inactive status. Cache status
    // responses briefly so polling cannot leave a resolved promise in the map.
    if (accessToken && result?.status) {
      usageCache.set(accessToken, {
        result,
        expiresAt: Date.now() + USAGE_STATUS_CACHE_TTL_MS,
      });
      return result;
    }

    // Soft failure (429/error): prefer the last good read for this poll only.
    // The next poll should retry instead of retaining a resolved promise.
    if (stale) {
      usageCache.delete(accessToken);
      return stale;
    }
    if (accessToken) usageCache.delete(accessToken);
    return result;
  })();

  if (accessToken) usageCache.set(accessToken, { promise });
  return promise;
}

async function fetchClaudeUsageRaw(accessToken, proxyOptions = null) {
  try {
    // Skip OAuth usage call while this token is cooling down from a recent 429
    if (isClaudeUsageCoolingDown(accessToken)) {
      return usageUnavailable("Claude usage is rate-limited by Anthropic; retrying later.");
    }

    // Primary: OAuth usage endpoint (Claude Code consumer OAuth tokens).
    // cedar_ember=1 adds the banked limit resets; without it they come back null.
    const oauthResponse = await proxyAwareFetch(`${CLAUDE_CONFIG.oauthUsageUrl}?cedar_ember=1`, {
      method: "GET",
      headers: { ...CLAUDE_USAGE_HEADERS, Authorization: `Bearer ${accessToken}` },
    }, proxyOptions);

    recordClaudeUsageStatus(accessToken, oauthResponse.status);
    if (oauthResponse.ok) {
      const data = await oauthResponse.json();
      const quotas = {};

      // utilization = % USED (e.g. 87 means 87% used, 13% remaining)
      const hasUtilization = (window) =>
        window && typeof window === "object" && typeof window.utilization === "number";

      const createQuotaObject = (window) => {
        const used = window.utilization;
        const remaining = Math.max(0, 100 - used);
        return {
          used,
          total: 100,
          remaining,
          remainingPercentage: remaining,
          resetAt: parseResetTime(window.resets_at),
          unlimited: false,
        };
      };

      if (hasUtilization(data.five_hour)) {
        quotas["session (5h)"] = createQuotaObject(data.five_hour);
      }

      if (hasUtilization(data.seven_day)) {
        quotas["weekly (7d)"] = createQuotaObject(data.seven_day);
      }

      // Parse model-specific weekly windows (e.g. seven_day_sonnet, seven_day_opus)
      for (const [key, value] of Object.entries(data)) {
        if (key.startsWith("seven_day_") && key !== "seven_day" && hasUtilization(value)) {
          const modelName = key.replace("seven_day_", "");
          quotas[`weekly ${modelName} (7d)`] = createQuotaObject(value);
        }
      }

      return {
        plan: "Claude Code",
        extraUsage: data.extra_usage ?? null,
        resetCredits: parseClaudeResetCredits(data.cedar_ember),
        quotas,
      };
    }

    // Cool down OAuth usage polling after a 429 (quota endpoint only)
    if (oauthResponse.status === 429) {
      return usageUnavailable("Claude usage is rate-limited by Anthropic; retrying later.");
    }

    // A rejected OAuth usage request is the strongest signal available that
    // the subscription no longer grants Claude Code quota access. Do not
    // downgrade this into the misleading "connected" fallback message.
    if (oauthResponse.status === 401 || oauthResponse.status === 403) {
      return usageUnavailable(
        "Claude subscription is inactive or this token no longer has Claude Code usage access.",
        CLAUDE_USAGE_STATUS.SUBSCRIPTION_INACTIVE,
      );
    }

    // Fallback: legacy settings + org usage endpoint
    console.warn(`[Claude Usage] OAuth endpoint returned ${oauthResponse.status}, falling back to legacy`);
    return await getClaudeUsageLegacy(accessToken, proxyOptions);
  } catch (error) {
    return usageUnavailable(`Claude usage unavailable: ${error.message}`);
  }
}

/**
 * Legacy Claude usage for API key / org admin users
 */
async function getClaudeUsageLegacy(accessToken, proxyOptions = null) {
  try {
    const settingsResponse = await proxyAwareFetch(CLAUDE_CONFIG.settingsUrl, {
      method: "GET",
      headers: {
        "Authorization": `Bearer ${accessToken}`,
        "anthropic-version": CLAUDE_CONFIG.apiVersion,
      },
    }, proxyOptions);

    if (settingsResponse.ok) {
      const settings = await settingsResponse.json();

      if (settings.organization_id) {
        const usageResponse = await proxyAwareFetch(
          CLAUDE_CONFIG.usageUrl.replace("{org_id}", settings.organization_id),
          {
            method: "GET",
            headers: {
              "Authorization": `Bearer ${accessToken}`,
              "anthropic-version": CLAUDE_CONFIG.apiVersion,
            },
          },
          proxyOptions
        );

        if (usageResponse.ok) {
          const usage = await usageResponse.json();
          return {
            plan: settings.plan || "Unknown",
            organization: settings.organization_name,
            quotas: usage,
          };
        }
      }

      return {
        plan: settings.plan || "Unknown",
        organization: settings.organization_name,
        ...usageUnavailable("Claude usage details require organization admin access."),
      };
    }

    if (settingsResponse.status === 401 || settingsResponse.status === 403) {
      return usageUnavailable(
        "Claude usage is unavailable. The account may be inactive or this token may lack the required permissions.",
      );
    }

    return usageUnavailable(`Claude usage request failed (${settingsResponse.status}).`);
  } catch (error) {
    return usageUnavailable(`Claude usage unavailable: ${error.message}`);
  }
}
