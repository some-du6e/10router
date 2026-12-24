/**
 * Claude banked limit resets: what Claude Code's `/limit-reset` spends.
 *
 * Read:   the `cedar_ember` block of GET /api/oauth/usage?cedar_ember=1 (null without the parameter)
 * Redeem: POST /api/organizations/{org}/reset_rate_limits {program, grant_id, request_id}
 */
import { proxyAwareFetch } from "../../utils/proxyFetch.js";
import { CLAUDE_USAGE_HEADERS } from "./claude.js";

const API_ORIGIN = "https://api.anthropic.com";
const PROGRAM = "cedar_ember";
const REDEEM_TIMEOUT_MS = 25_000;
const PROFILE_TIMEOUT_MS = 10_000;
const ORGANIZATION_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const GRANT_ID = /^[a-z0-9_-]{1,40}$/;

type Json = Record<string, unknown>;
type ProxyOptions = Record<string, unknown> | null;

export interface ClaudeResetCredits {
  availableCount: number;
  nextExpiresAt: string | null;
  /** The reset the next redemption would spend; null when none can be used right now. */
  nextGrant: { id: string; label: string; expiresAt: string | null } | null;
}

export interface ClaudeResetResult {
  /** Upstream's `result`, or auth_error / rate_limited / rejected / unconfirmed. */
  code: string;
  /** False only when the reset may have been spent without us learning so. */
  settled: boolean;
  reason: string | null;
  resetsLeft: number | null;
}

const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const time = (value: unknown) => (typeof value === "string" ? Date.parse(value) : NaN);

export const isClaudeGrantId = (value: unknown): value is string =>
  typeof value === "string" && GRANT_ID.test(value);

export function parseClaudeResetCredits(block: unknown, now = Date.now()): ClaudeResetCredits {
  const none: ClaudeResetCredits = { availableCount: 0, nextExpiresAt: null, nextGrant: null };
  if (!isRecord(block) || block.eligible !== true || !Array.isArray(block.grants)) return none;

  const held = block.grants.filter((grant): grant is Json =>
    isRecord(grant) && isClaudeGrantId(grant.id) && grant.paused !== true
    && Number.isInteger(grant.resets_left) && (grant.resets_left as number) > 0
    && !(time(grant.ends_at) <= now) && !(time(grant.starts_at) > now));
  const usable = held.filter((grant) =>
    grant.usable_now === true && (grant.use_requires_limit !== true || block.at_limit === true));
  // Anthropic refuses any grant but the one it names as next.
  const next = block.next_grant_id
    ? usable.find((grant) => grant.id === block.next_grant_id)
    : usable[0];
  const expiries = held.map((grant) => time(grant.ends_at)).filter(Number.isFinite);

  return {
    availableCount: held.reduce((sum, grant) => sum + (grant.resets_left as number), 0),
    nextExpiresAt: expiries.length ? new Date(Math.min(...expiries)).toISOString() : null,
    nextGrant: next ? {
      id: next.id as string,
      label: typeof next.label === "string" ? next.label : "Limit reset",
      expiresAt: Number.isFinite(time(next.ends_at)) ? new Date(time(next.ends_at)).toISOString() : null,
    } : null,
  };
}

const authHeaders = (accessToken: string) => ({ ...CLAUDE_USAGE_HEADERS, Authorization: `Bearer ${accessToken}` });

/** The organization a claim is filed against; accounts saved by older versions don't store it. */
export async function resolveClaudeOrganization(
  accessToken: string, stored: unknown, proxyOptions: ProxyOptions = null,
): Promise<string | null> {
  if (typeof stored === "string" && ORGANIZATION_ID.test(stored)) return stored;
  const response = await proxyAwareFetch(`${API_ORIGIN}/api/oauth/profile`, {
    method: "GET", headers: authHeaders(accessToken), redirect: "error",
    signal: AbortSignal.timeout(PROFILE_TIMEOUT_MS),
  }, proxyOptions as null);
  if (!response.ok) return null;
  const uuid = (await response.json())?.organization?.uuid;
  return typeof uuid === "string" && ORGANIZATION_ID.test(uuid) ? uuid : null;
}

/** Spends one banked reset. Irreversible. Repeating a `requestId` can't spend a second one. */
export async function redeemClaudeReset(
  { accessToken, organizationId, grantId, requestId }:
  { accessToken: string; organizationId: string; grantId: string; requestId: string },
  proxyOptions: ProxyOptions = null,
): Promise<ClaudeResetResult> {
  const refused = (code: string): ClaudeResetResult => ({ code, settled: true, reason: null, resetsLeft: null });
  const unconfirmed: ClaudeResetResult = { code: "unconfirmed", settled: false, reason: null, resetsLeft: null };
  try {
    const response = await proxyAwareFetch(`${API_ORIGIN}/api/organizations/${organizationId}/reset_rate_limits`, {
      method: "POST",
      headers: authHeaders(accessToken),
      body: JSON.stringify({ program: PROGRAM, grant_id: grantId, request_id: requestId }),
      redirect: "error",
      signal: AbortSignal.timeout(REDEEM_TIMEOUT_MS),
    }, proxyOptions as null);
    if (response.status === 401 || response.status === 403) return refused("auth_error");
    if (response.status === 429) return refused("rate_limited");
    if (response.status >= 400 && response.status < 500) return refused("rejected");
    if (!response.ok) return unconfirmed;
    const body = await response.json();
    if (typeof body?.result !== "string") return unconfirmed;
    return {
      code: body.result,
      settled: true,
      reason: typeof body.reason === "string" ? body.reason : null,
      resetsLeft: Number.isInteger(body.resets_left) ? body.resets_left : null,
    };
  } catch {
    // Timed out or cut off after sending: the reset may have gone through.
    return unconfirmed;
  }
}
