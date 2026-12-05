import { NOTIFICATION_EVENTS } from "./constants.js";

export interface UsageQuota {
  remainingPercentage?: unknown;
  used?: unknown;
  total?: unknown;
  remaining?: unknown;
  unlimited?: boolean;
  resetAt?: string | null;
  displayName?: unknown;
}

export interface UsageReport {
  plan?: unknown;
  quotas?: Record<string, UsageQuota | null | undefined>;
}

export interface QuotaState {
  label?: string;
  exhausted: boolean;
  remainingPercentage: number;
  resetAt: string | null;
  // Set while an early refill waits out EARLY_RESET_CONFIRM_MS.
  availableSince?: string;
}

export interface QuotaNotificationState {
  quotas?: Record<string, QuotaState>;
  updatedAt?: string;
}

export interface QuotaTransitionEvent {
  type: string;
  quotaName: string;
  quotaLabel?: string;
  exhausted: boolean;
  remainingPercentage: number;
  resetAt: string | null;
}

function finiteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

export function getQuotaRemainingPercentage(quota: UsageQuota | null | undefined): number | null {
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

function notifiedQuotas(usage: UsageReport | null | undefined, provider?: string) {
  const quotas = Object.entries(usage?.quotas || {});
  if (provider !== "antigravity") return quotas;
  const pools = quotas.filter(([name]) => ANTIGRAVITY_POOL_KEYS.has(name));
  return pools.length > 0 ? pools : quotas;
}

// Same names as the Codex rows on the quota page (ProviderLimits/utils.js).
const CODEX_QUOTA_LABELS: Record<string, string> = {
  session: "5h",
  weekly: "Weekly",
  spark_session: "Spark (5h)",
  spark_weekly: "Spark (Weekly)",
  review_session: "Review (5h)",
  review_weekly: "Review (Weekly)",
};

export function quotaLabel(
  name: string,
  quota: UsageQuota | null | undefined,
  usage: UsageReport | null | undefined,
  provider?: string,
): string {
  if (typeof quota?.displayName === "string" && quota.displayName.trim()) return quota.displayName.trim();
  if (provider === "codex") {
    const plan = String(usage?.plan || "").toLowerCase();
    if (name === "session" && (plan === "free" || plan === "chatgpt_free")) return "Monthly";
    if (CODEX_QUOTA_LABELS[name]) return CODEX_QUOTA_LABELS[name];
  }
  const text = String(name).replace(/_/g, " ").trim();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function buildQuotaSnapshot(usage: UsageReport | null | undefined, provider?: string) {
  const snapshot: Record<string, QuotaState> = {};
  for (const [name, quota] of notifiedQuotas(usage, provider)) {
    const remainingPercentage = getQuotaRemainingPercentage(quota);
    if (remainingPercentage === null) continue;
    snapshot[name] = {
      label: quotaLabel(name, quota, usage, provider),
      // Exhausted when the quota page shows 0% (it rounds), so a quota that
      // reads 0% there notifies here too, e.g. Antigravity's 0.28%.
      exhausted: Math.round(remainingPercentage) <= 0,
      remainingPercentage,
      resetAt: quota?.resetAt || null,
    };
  }
  return snapshot;
}

// How long a quota must keep reading as available before its reset time
// before it counts as reset. Upstreams sometimes answer one poll with a fresh
// window (Antigravity: 100% and a reset a full week out) and then go back to
// the real numbers; the usage summary is cached for 3 minutes, so this outlasts it.
export const EARLY_RESET_CONFIRM_MS = 5 * 60_000;

function resetIsDue(previous: QuotaState, now: number): boolean {
  const resetAt = Date.parse(previous.resetAt || "");
  return !Number.isFinite(resetAt) || resetAt <= now + 60_000;
}

export function detectQuotaTransitions(
  previousState: QuotaNotificationState | null | undefined,
  usage: UsageReport | null | undefined,
  provider?: string,
  now: number = Date.now(),
) {
  const previousQuotas = previousState?.quotas || {};
  const quotas = buildQuotaSnapshot(usage, provider);
  const events: QuotaTransitionEvent[] = [];

  for (const [name, current] of Object.entries(quotas)) {
    const previous = previousQuotas[name];
    const { label, ...rest } = current;
    const event = { quotaName: name, quotaLabel: label, ...rest };
    if (previous && current.exhausted && previous.exhausted !== true) {
      events.push({ type: NOTIFICATION_EVENTS.QUOTA_EXHAUSTED, ...event });
    } else if (!current.exhausted && previous?.exhausted === true) {
      const since = Date.parse(previous.availableSince || "");
      const confirmed = resetIsDue(previous, now)
        || (Number.isFinite(since) && now - since >= EARLY_RESET_CONFIRM_MS);
      if (confirmed) {
        events.push({ type: NOTIFICATION_EVENTS.QUOTA_RESET, ...event });
      } else {
        quotas[name] = {
          ...previous,
          label,
          availableSince: Number.isFinite(since) ? previous.availableSince : new Date(now).toISOString(),
        };
      }
    }
  }

  // A poll that leaves a quota out (say Antigravity's summary request failed)
  // keeps its last state, so an exhausted quota still reports its reset later.
  for (const [name, previous] of Object.entries(previousQuotas)) {
    if (!(name in quotas)) quotas[name] = previous;
  }

  return {
    events,
    state: {
      quotas,
      updatedAt: new Date(now).toISOString(),
    },
  };
}
