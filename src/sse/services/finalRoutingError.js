import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import { SHOULD_RETRY_HEADER, SHOULD_RETRY_NO } from "open-sse/config/errorConfig.js";
import { formatAccountLimitMessage } from "./accountFailureSummary.js";

// Only final, confirmed limit exhaustion is terminal. Keep upstream statuses
// through account/model fallback and leave transport/server failures retryable.
//
// The refusal is the one ChatGPT itself sends when a Codex account is spent: a
// 429 whose error type is usage_limit_reached, with resets_at, plus the
// x-codex-primary-* headers Codex reads its rate limits from. Codex
// (codex-rs api_bridge.rs) turns that into UsageLimitReached, which it never
// retries, shows "Try again at <reset>", and reports to app-server clients as
// the account's rate limits, so a client like T3 Code resumes at the reset of
// the account that was serving the model rather than the one Codex is signed in to.
export function finalizeRoutingError(response, { clientTool = null, routingFailures = [] } = {}) {
  if (clientTool !== "codex" || response.ok || !routingFailures.length ||
      !routingFailures.every(failure => failure.limited === true)) return response;

  const resets = routingFailures.map(failure => failure.resetAtMs);
  const resetAtMs = resets.every(time => Number.isFinite(time) && time > Date.now())
    ? Math.min(...resets) : null;
  const headers = new Headers(response.headers);
  const retryAfter = headers.get("retry-after");
  headers.delete("retry-after");
  headers.delete("content-length");
  headers.delete("content-encoding");
  headers.set("content-type", "application/json");
  headers.set(SHOULD_RETRY_HEADER, SHOULD_RETRY_NO);
  headers.set("x-10router-upstream-status", String(response.status));
  if (retryAfter) headers.set("x-10router-retry-after", retryAfter);
  const error = { type: "usage_limit_reached", message: formatAccountLimitMessage(resetAtMs) };
  if (resetAtMs !== null) {
    // Rounded up, so Codex never shows a resume time before the real reset.
    const resetsAt = Math.ceil(resetAtMs / 1000);
    error.resets_at = resetsAt;
    error.resets_in_seconds = Math.max(resetsAt - Math.floor(Date.now() / 1000), 1);
    headers.set("x-codex-primary-used-percent", "100");
    headers.set("x-codex-primary-reset-at", String(resetsAt));
  }
  response.body?.cancel().catch(() => {});
  return new Response(JSON.stringify({ error }), { status: HTTP_STATUS.RATE_LIMITED, headers });
}
