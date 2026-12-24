// Ensure proxyFetch is loaded to patch globalThis.fetch
import "open-sse/index.js";

import { getProviderConnectionById } from "@/lib/localDb";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { toProxyOptions } from "@/lib/network/proxyRouting.js";
import { clearResetCooldowns } from "@/sse/services/clearResetCooldowns.js";
import { clearClaudeUsageCache } from "open-sse/services/usage/claude.js";
import {
  isClaudeGrantId, redeemClaudeReset, resolveClaudeOrganization,
} from "open-sse/services/usage/claudeLimitReset.js";
import { refreshAndUpdateCredentials } from "../route.js";

const MESSAGES: Record<string, string> = {
  already_used: "This reset was already used.",
  not_limited: "This reset can only be used once the account reaches a limit.",
  cooldown: "Anthropic isn't accepting another reset for this account yet. Try again later.",
  ineligible: "Anthropic says this account can't use this reset.",
  unavailable: "Anthropic couldn't reset the limits right now. Nothing was used; try again in a moment.",
  auth_error: "Anthropic refused this account's sign-in. Nothing was used.",
  rate_limited: "Anthropic is rate-limiting reset requests. Nothing was used; try again in a moment.",
  rejected: "Anthropic refused the reset request. Nothing was used.",
  unconfirmed: "Couldn't confirm the reset went through. Check the account's quota; if it wasn't refilled, try again. A retry can't use a second reset.",
};

// A claim whose outcome is unknown keeps its request id, so trying again repeats
// that claim instead of spending another reset. Two clicks at once share it too.
const requestIds: Map<string, string> =
  ((globalThis as Record<symbol, unknown>)[Symbol.for("10router.claudeResetRequestIds")] ||= new Map()) as Map<string, string>;

export async function POST(request: Request, { params }: { params: Promise<{ connectionId: string }> }) {
  try {
    const { connectionId } = await params;
    let connection = await getProviderConnectionById(connectionId);
    if (!connection) return Response.json({ error: "Connection not found" }, { status: 404 });
    if (connection.provider !== "claude" || connection.authType !== "oauth") {
      return Response.json({ error: "Limit resets are only available for Claude Code accounts." }, { status: 400 });
    }
    const grantId = (await request.json().catch(() => null))?.grantId;
    if (!isClaudeGrantId(grantId)) return Response.json({ error: "grantId is required" }, { status: 400 });

    const proxyOptions = toProxyOptions(
      await resolveConnectionProxyConfig(connection.providerSpecificData, connection.provider),
    );
    connection = (await refreshAndUpdateCredentials(connection, false, proxyOptions as null)).connection;

    const key = `${connectionId}:${grantId}`;
    const requestId = requestIds.get(key) || crypto.randomUUID();
    requestIds.set(key, requestId);
    const redeem = async () => {
      const organizationId = await resolveClaudeOrganization(
        connection.accessToken, connection.providerSpecificData?.organizationUuid, proxyOptions,
      );
      if (!organizationId) return { code: "auth_error", settled: true, reason: null, resetsLeft: null };
      return redeemClaudeReset({ accessToken: connection.accessToken, organizationId, grantId, requestId }, proxyOptions);
    };
    let result = await redeem();
    if (result.code === "auth_error" && connection.refreshToken) {
      connection = (await refreshAndUpdateCredentials(connection, true, proxyOptions as null)).connection;
      result = await redeem();
    }
    if (result.settled) requestIds.delete(key);
    clearClaudeUsageCache(connection.accessToken);
    console.info(`[Claude Limit Reset] ${connectionId}: ${result.code}${result.reason ? ` (${result.reason})` : ""}`);

    if (result.code !== "reset") {
      return Response.json({
        code: result.code,
        reason: result.reason,
        reset: false,
        message: MESSAGES[result.code] || `Anthropic answered "${result.code}" to the reset request.`,
      }, { status: result.settled ? 409 : 502 });
    }

    let warning: string | null = null;
    try {
      await clearResetCooldowns(connectionId);
    } catch (error) {
      // The reset is already spent, so this must not read as a failed redemption.
      warning = "Reset used, but local routing cooldowns could not be cleared. Refresh the account; do not use another reset.";
      console.error(`[Claude Limit Reset] ${connectionId}: local cleanup failed`, error);
    }
    return Response.json({ code: "reset", reset: true, resetsLeft: result.resetsLeft, ...(warning ? { warning } : {}) });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[Claude Limit Reset] ${message}`);
    return Response.json({ error: message }, { status: 500 });
  }
}
