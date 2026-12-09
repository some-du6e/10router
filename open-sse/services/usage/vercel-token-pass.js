/**
 * Vercel Token Pass usage — GET https://ai-gateway.vercel.sh/v1/credits?teamId=…
 * Auth: the OAuth Bearer. Answers
 *   { balance, total_used, token_pass: { remaining, resets_at } }
 * in dollars. The pass is $150 of tokens per period; `remaining` counts down
 * from it, and `balance` is separate AI Gateway credit.
 */

import { proxyAwareFetch } from "../../utils/proxyFetch.js";
import { PROVIDERS } from "../../providers/index.js";
import { parseResetTime, toFiniteNumber } from "./shared.js";

export const TOKEN_PASS_ALLOWANCE_USD = 150;

const round2 = (n) => Math.round(n * 100) / 100;

export function formatTokenPassCredits(data) {
  const pass = data?.token_pass;
  const quotas = {};
  let limitReached = false;
  if (pass && typeof pass === "object") {
    const remaining = toFiniteNumber(pass.remaining, NaN);
    if (Number.isFinite(remaining)) {
      const left = Math.max(0, remaining);
      const total = Math.max(TOKEN_PASS_ALLOWANCE_USD, left);
      const used = round2(total - left);
      quotas["Token Pass ($)"] = {
        used,
        total,
        // Percent, not dollars: QuotaTable reads `remaining` as 0-100.
        remainingPercentage: round2((left / total) * 100),
        resetAt: parseResetTime(pass.resets_at ?? null),
        unlimited: false,
      };
      if (left <= 0) limitReached = true;
    }
  }
  const balance = toFiniteNumber(data?.balance, NaN);
  if (Number.isFinite(balance) && balance > 0) {
    quotas["Gateway credit ($)"] = {
      used: 0,
      total: round2(balance),
      remainingPercentage: 100,
      resetAt: null,
      unlimited: false,
    };
  }
  if (!pass) {
    return {
      plan: "No Token Pass",
      message: "This Vercel team has no Token Pass. Subscribe at https://vercel.com/get/token-pass.",
      quotas,
    };
  }
  return { plan: "Vercel Token Pass", limitReached, quotas };
}

export async function getVercelTokenPassUsage(accessToken, providerSpecificData, proxyOptions = null) {
  if (!accessToken) return { message: "Vercel Token Pass is not signed in." };
  const teamId = providerSpecificData?.teamId;
  if (!teamId) return { message: "No Vercel team saved for this account. Sign in again." };
  const base = PROVIDERS["vercel-token-pass"]?.usage?.url || "https://ai-gateway.vercel.sh/v1/credits";
  try {
    const res = await proxyAwareFetch(`${base}?teamId=${encodeURIComponent(teamId)}`, {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
    }, proxyOptions);
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      return { message: `Vercel credits returned ${res.status}${text ? `: ${text.slice(0, 200)}` : ""}` };
    }
    return formatTokenPassCredits(await res.json());
  } catch (error) {
    return { message: `Vercel Token Pass error: ${error.message}` };
  }
}
