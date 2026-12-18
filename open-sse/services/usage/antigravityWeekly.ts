/**
 * Antigravity quota summary — best-effort retrieval of Google's grouped 5h and
 * weekly buckets from v1internal:retrieveUserQuotaSummary.
 * Failure never breaks existing per-model quota reporting.
 */

import { createHash } from "node:crypto";
import { ANTIGRAVITY_IDE_USER_AGENT } from "../../providers/shared.js";
import { U, parseResetTime, fetchWithTimeout } from "./shared.js";

// Google's daily-cloudcode-pa v1internal:retrieveUserQuotaSummary omits the
// "Gemini Models" group (gemini-weekly + gemini-5h) when sent an
// `antigravity/ide/...` User-Agent, returning only 3p (Claude/GPT) buckets.
// The hub/cli client User-Agent returns both Gemini and 3p groups.
export const ANTIGRAVITY_QUOTA_SUMMARY_USER_AGENT = ANTIGRAVITY_IDE_USER_AGENT;

const WEEKLY_CACHE_TTL_MS = 180_000;
const MAX_CACHE_ENTRIES = 256;

export interface AntigravityQuotaEntry {
  used: number;
  total: number;
  resetAt: string | null;
  remainingPercentage: number;
  unlimited: boolean;
  displayName: string;
}

type CacheEntry =
  | { promise: Promise<Record<string, AntigravityQuotaEntry>>; result?: undefined; expiresAt?: undefined }
  | { result: Record<string, AntigravityQuotaEntry>; expiresAt: number; promise?: undefined };

const summaryCache = new Map<string, CacheEntry>();

function cacheKey(accessToken: string, projectId: string | null | undefined): string {
  const tokenHash = createHash("sha256").update(accessToken).digest("hex");
  return `${tokenHash}::${projectId || ""}`;
}

function cloneQuotas(
  quotas: Record<string, AntigravityQuotaEntry>,
): Record<string, AntigravityQuotaEntry> {
  const copy: Record<string, AntigravityQuotaEntry> = {};
  for (const [key, entry] of Object.entries(quotas)) {
    copy[key] = { ...entry };
  }
  return copy;
}

function pruneSummaryCache(now: number): void {
  for (const [k, entry] of summaryCache.entries()) {
    if (entry.expiresAt !== undefined && entry.expiresAt <= now) {
      summaryCache.delete(k);
    }
  }
  while (summaryCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = summaryCache.keys().next().value;
    if (oldestKey === undefined) break;
    summaryCache.delete(oldestKey);
  }
}

export function _clearAntigravitySummaryCache(): void {
  summaryCache.clear();
}

const GROUP_CONFIGS = [
  {
    pattern: /gemini/i,
    weekly: { key: "gemini_weekly", displayName: "Gemini (Weekly)" },
    session: { key: "gemini_session", displayName: "Gemini (5h)" },
  },
  {
    pattern: /claude|gpt|3p/i,
    weekly: { key: "claude_gpt_weekly", displayName: "Claude & GPT (Weekly)" },
    session: { key: "claude_gpt_session", displayName: "Claude & GPT (5h)" },
  },
] as const;

interface RawBucket {
  bucketId?: string;
  displayName?: string;
  window?: string;
  resetTime?: string;
  remainingFraction?: unknown;
  disabled?: boolean;
}

interface RawGroup {
  displayName?: string;
  buckets?: RawBucket[];
}

interface RawSummaryResponse {
  groups?: RawGroup[];
  quotaSummary?: { groups?: RawGroup[] };
}

function bucketWindow(bucket: RawBucket): "weekly" | "session" | null {
  const windowType = String(bucket.window || "").toLowerCase();
  const bucketText = `${bucket.bucketId || ""} ${bucket.displayName || ""}`.toLowerCase();
  if (windowType === "weekly" || bucketText.includes("weekly")) return "weekly";
  if (
    windowType === "5h" ||
    windowType === "daily" ||
    bucketText.includes("five hour") ||
    bucketText.includes("5h") ||
    bucketText.includes("daily")
  ) return "session";
  return null;
}

/**
 * Parse a retrieveUserQuotaSummary response into normalized 5h + weekly quotas.
 */
export function parseAntigravityQuotaSummary(data: unknown): Record<string, AntigravityQuotaEntry> {
  if (!data || typeof data !== "object") return {};

  const payload = data as RawSummaryResponse;
  const groups = Array.isArray(payload.groups)
    ? payload.groups
    : Array.isArray(payload.quotaSummary?.groups)
      ? payload.quotaSummary.groups
      : null;

  if (!groups) return {};

  const result: Record<string, AntigravityQuotaEntry> = {};

  for (const group of groups) {
    if (!group || typeof group !== "object") continue;
    const displayName = String(group.displayName || "");
    const buckets = Array.isArray(group.buckets) ? group.buckets : [];
    // Google disables a group's 5h bucket when the weekly limit is hit ("the
    // 5-hour limit does not currently apply"). Its servers disagree poll to
    // poll: some send that, others an enabled 5h bucket and a sliver of weekly
    // (0.17%). So a disabled 5h marks the weekly exhausted and keeps its own
    // fraction, and a weekly sliver that rounds to 0% counts as exhausted too.
    // Both answers then read the same, and routing skips the account on both.
    const disabled = (kind: "weekly" | "session") =>
      buckets.some((bucket) => bucket?.disabled === true && bucketWindow(bucket) === kind);
    const weeklyCapped = disabled("session");
    const groupClosed = disabled("weekly");
    // With no weekly bucket to carry the cap, the disabled 5h has to.
    const hasWeekly = buckets.some((bucket) => bucket?.disabled !== true && bucketWindow(bucket) === "weekly");

    for (const bucket of buckets) {
      if (!bucket || typeof bucket !== "object") continue;

      const windowKind = bucketWindow(bucket);
      if (!windowKind) continue;
      const isWeekly = windowKind === "weekly";

      // A disabled weekly bucket means the group is unavailable altogether.
      if (bucket.disabled === true && isWeekly) continue;

      const zeroed = (isWeekly && weeklyCapped) || (!isWeekly && (groupClosed || (bucket.disabled === true && !hasWeekly)));
      let rawFraction = zeroed ? 0 : bucket.remainingFraction;
      if (!isWeekly && bucket.disabled === true && !Number.isFinite(Number(rawFraction ?? NaN))) rawFraction = 0;
      if (rawFraction === null || rawFraction === undefined || rawFraction === "") continue;
      const fraction = Number(rawFraction);
      if (!Number.isFinite(fraction)) continue;

      let remainingPercentage = Math.min(100, Math.max(0, fraction * 100));
      if (isWeekly && Math.round(remainingPercentage) <= 0) remainingPercentage = 0;
      const total = 1000;
      const remaining = Math.round((total * remainingPercentage) / 100);
      const used = Math.max(0, total - remaining);

      const groupLabel = `${displayName} ${bucket.bucketId || ""}`;
      for (const config of GROUP_CONFIGS) {
        if (config.pattern.test(groupLabel)) {
          const target = isWeekly ? config.weekly : config.session;
          if (result[target.key]) break;

          result[target.key] = {
            used,
            total,
            resetAt: parseResetTime(bucket.resetTime),
            remainingPercentage,
            unlimited: false,
            displayName: target.displayName,
          };
          break;
        }
      }
    }
  }

  return result;
}

/**
 * Fetch Antigravity 5h/weekly quota summary — cached, deduped, never throws.
 */
export async function fetchAntigravityQuotaSummary(
  accessToken: string,
  projectId: string | null | undefined,
  proxyOptions: unknown = null,
): Promise<Record<string, AntigravityQuotaEntry>> {
  const now = Date.now();
  pruneSummaryCache(now);
  const key = cacheKey(accessToken, projectId);

  const hit = summaryCache.get(key);
  if (hit?.promise) return cloneQuotas(await hit.promise);
  if (hit && hit.expiresAt > now) return cloneQuotas(hit.result);

  const promise = (async () => {
    try {
      const url = U("antigravity")?.quotaSummaryApiUrl;
      if (!url) return {};

      const response = await fetchWithTimeout(
        url,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "User-Agent": ANTIGRAVITY_QUOTA_SUMMARY_USER_AGENT,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            ...(projectId ? { project: projectId } : {}),
          }),
        },
        10000,
        proxyOptions as null | undefined,
      );

      if (!response.ok) return {};

      const data = await response.json();
      return parseAntigravityQuotaSummary(data);
    } catch {
      return {};
    }
  })();

  summaryCache.set(key, { promise });

  try {
    const result = await promise;
    if (result && Object.keys(result).length > 0) {
      summaryCache.set(key, { result: cloneQuotas(result), expiresAt: Date.now() + WEEKLY_CACHE_TTL_MS });
      pruneSummaryCache(Date.now());
    } else {
      summaryCache.delete(key);
    }
    return cloneQuotas(result);
  } catch {
    summaryCache.delete(key);
    return {};
  }
}
