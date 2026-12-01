/**
 * Google usage handlers (Gemini CLI + Antigravity)
 */

import { CLIENT_METADATA } from "../../config/appConstants.js";
import { ANTIGRAVITY_IDE_USER_AGENT, ANTIGRAVITY_OAUTH_CLIENT } from "../../providers/shared.js";
import { U, parseResetTime, normalizeCloudCodeProjectId, fetchWithTimeout } from "./shared.js";
import { fetchAntigravityQuotaSummary } from "./antigravityWeekly.js";

// Antigravity API config (from Quotio) — urls from registry, oauth client + dynamic UA kept here
const ANTIGRAVITY_CONFIG = {
  ...U("antigravity"),
  ...ANTIGRAVITY_OAUTH_CLIENT,
  userAgent: ANTIGRAVITY_IDE_USER_AGENT,
};

/**
 * Gemini CLI Usage — fetch per-model quota via Cloud Code Assist API.
 * Uses retrieveUserQuota (same endpoint as `gemini /stats`) returning
 * per-model buckets with remainingFraction + resetTime.
 */
export async function getGeminiUsage(accessToken, providerSpecificData, proxyOptions = null) {
  if (!accessToken) {
    return { plan: "Free", message: "Gemini CLI access token not available." };
  }

  try {
    // Resolve project id: prefer connection-stored id, else loadCodeAssist lookup.
    // #1271: OAuth save stores projectId on the connection, not providerSpecificData.
    let projectId = normalizeCloudCodeProjectId(providerSpecificData?.projectId);
    let plan = "Free";

    if (!projectId) {
      const subInfo = await getGeminiSubscriptionInfo(accessToken, proxyOptions);
      projectId = normalizeCloudCodeProjectId(subInfo?.cloudaicompanionProject);
      plan = subInfo?.currentTier?.name || plan;
    }

    if (!projectId) {
      return {
        plan,
        message: "Gemini CLI project ID not available. Reconnect Gemini CLI, or configure a Google Cloud project with Gemini Code Assist access before checking quota.",
      };
    }

    const response = await fetchWithTimeout(
      U("gemini-cli").quotaUrl,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ project: projectId }),
      },
      10000,
      proxyOptions
    );

    if (!response.ok) {
      return { plan, message: `Gemini CLI quota error (${response.status}).` };
    }

    const data = await response.json();
    const quotas = {};

    if (Array.isArray(data.buckets)) {
      for (const bucket of data.buckets) {
        if (!bucket.modelId || bucket.remainingFraction == null) continue;

        const remainingFraction = Number(bucket.remainingFraction) || 0;
        const total = 1000; // Normalized base, matches antigravity convention
        const remaining = Math.round(total * remainingFraction);
        const used = Math.max(0, total - remaining);

        quotas[bucket.modelId] = {
          used,
          total,
          resetAt: parseResetTime(bucket.resetTime),
          remainingPercentage: remainingFraction * 100,
          unlimited: false,
        };
      }
    }

    return { plan, quotas };
  } catch (error) {
    return { message: `Gemini CLI error: ${error.message}` };
  }
}

/**
 * Get Gemini CLI subscription info via loadCodeAssist
 */
async function getGeminiSubscriptionInfo(accessToken, proxyOptions = null) {
  try {
    const response = await fetchWithTimeout(
      U("gemini-cli").loadCodeAssistUrl,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ metadata: CLIENT_METADATA }),
      },
      10000,
      proxyOptions
    );
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

/**
 * Antigravity Usage - Fetch quota from Google Cloud Code API
 *
 * Mirrors agy 1.5.20 (codeassistclient.FetchAvailableModels): the CLI's per-model
 * quota source is FetchAvailableModels, a map of modelId -> ModelDetails whose
 * quotaInfo carries remainingFraction/resetTime. The legacy `models` array shape
 * from RetrieveUserQuota is still accepted as a fallback.
 */
export async function getAntigravityUsage(accessToken, providerSpecificData, proxyOptions = null) {
  try {
    // Fetch subscription info once — reuse for both projectId and plan
    const subscriptionInfo = await getAntigravitySubscriptionInfo(accessToken, proxyOptions);
    const projectId = normalizeCloudCodeProjectId(subscriptionInfo?.cloudaicompanionProject)
      || normalizeCloudCodeProjectId(providerSpecificData?.projectId);

    const response = await fetchWithTimeout(ANTIGRAVITY_CONFIG.quotaApiUrl, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${accessToken}`,
        "User-Agent": ANTIGRAVITY_CONFIG.userAgent,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        ...(projectId ? { project: projectId } : {})
      }),
    }, 10000, proxyOptions);

    if (response.status === 403) {
      return {
        message: "Antigravity quota API access forbidden. Chat may still work.",
        quotas: {}
      };
    }

    if (response.status === 401) {
      return {
        message: "Antigravity quota API authentication expired. Chat may still work.",
        quotas: {}
      };
    }

    if (!response.ok) {
      throw new Error(`Antigravity API error: ${response.status}`);
    }

    const data = await response.json();
    const quotas = {};

    // Preferred shape (agy): models[key] = { quotaInfo, displayName, isInternal, ... }.
    // Legacy shape: { models: [ { modelId, remainingFraction, resetTime } ] }.
    const entries = Array.isArray(data.models)
      ? data.models
          .filter(model => model && model.modelId && (model.quotaInfo || model.remainingFraction != null))
          .map(model => [model.modelId, model])
      : Object.entries(data.models && typeof data.models === "object" ? data.models : {});

    for (const [modelKey, info] of entries) {
      if (/^tab_/i.test(String(modelKey))) continue;
      const quotaInfo = (info && typeof info === "object" && info.quotaInfo) || info;
      if (!quotaInfo || typeof quotaInfo !== "object") continue;
      const rawFraction = quotaInfo.remainingFraction;
      if (rawFraction === null || rawFraction === undefined || rawFraction === "") continue;
      const fraction = Number(rawFraction);
      if (!Number.isFinite(fraction)) continue;
      if (info.isInternal || info.disabled) continue;

      const remainingPercentage = Math.min(100, Math.max(0, fraction * 100));
      const total = 1000; // Normalized base for UI compatibility
      const remaining = Math.round(total * remainingPercentage / 100);
      const used = total - remaining;

      quotas[modelKey] = {
        used,
        total,
        resetAt: parseResetTime(quotaInfo.resetTime),
        remainingPercentage,
        unlimited: false,
        displayName: info.displayName || modelKey,
      };
    }

    // Best-effort grouped 5h + weekly summary (retrieveUserQuotaSummary).
    // Never fails usage reporting if unavailable.
    const summaryQuotas = await fetchAntigravityQuotaSummary(accessToken, projectId, proxyOptions);
    if (summaryQuotas && Object.keys(summaryQuotas).length > 0) {
      const mergedSummary = { ...summaryQuotas };
      const modelEntries = Object.entries(quotas);
      const geminiModels = modelEntries.filter(([k]) => k.startsWith("gemini-") && !k.includes("image"));
      const claudeGptModels = modelEntries.filter(([k]) => k.startsWith("claude-") || k.startsWith("gpt-"));

      if (mergedSummary.gemini_session && geminiModels.length > 0) {
        const allGeminiExhausted = geminiModels.every(([, q]) => (q.remainingPercentage ?? 0) === 0);
        if (allGeminiExhausted && mergedSummary.gemini_session.remainingPercentage > 0) {
          const maxResetAt = geminiModels.reduce((max, [, q]) =>
            !max || (q.resetAt && new Date(q.resetAt) > new Date(max)) ? q.resetAt : max, null
          );
          mergedSummary.gemini_session = {
            ...mergedSummary.gemini_session,
            used: mergedSummary.gemini_session.total,
            remainingPercentage: 0,
            ...(maxResetAt ? { resetAt: maxResetAt } : {}),
          };
        }
      }

      if (mergedSummary.claude_gpt_session && claudeGptModels.length > 0) {
        const allClaudeExhausted = claudeGptModels.every(([, q]) => (q.remainingPercentage ?? 0) === 0);
        if (allClaudeExhausted && mergedSummary.claude_gpt_session.remainingPercentage > 0) {
          const maxResetAt = claudeGptModels.reduce((max, [, q]) =>
            !max || (q.resetAt && new Date(q.resetAt) > new Date(max)) ? q.resetAt : max, null
          );
          mergedSummary.claude_gpt_session = {
            ...mergedSummary.claude_gpt_session,
            used: mergedSummary.claude_gpt_session.total,
            remainingPercentage: 0,
            ...(maxResetAt ? { resetAt: maxResetAt } : {}),
          };
        }
      }

      Object.assign(quotas, mergedSummary);
    }

    return {
      plan: subscriptionInfo?.currentTier?.name || "Unknown",
      quotas,
      subscriptionInfo,
    };
  } catch (error) {
    console.error("[Antigravity Usage] Error:", error.message, error.cause);
    return { message: `Antigravity error: ${error.message}` };
  }
}

/**
 * Get Antigravity subscription info
 */
async function getAntigravitySubscriptionInfo(accessToken, proxyOptions = null) {
  try {
    const response = await fetchWithTimeout(ANTIGRAVITY_CONFIG.loadProjectApiUrl, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${accessToken}`,
        "User-Agent": ANTIGRAVITY_CONFIG.userAgent,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ metadata: CLIENT_METADATA }),
    }, 10000, proxyOptions);

    if (!response.ok) return null;
    return await response.json();
  } catch (error) {
    console.error("[Antigravity Subscription] Error:", error.message);
    return null;
  }
}
