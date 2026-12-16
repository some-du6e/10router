import { randomBytes } from "crypto";
import { CLAUDE_CONFIG } from "../constants/oauth.js";
import { CLAUDE_CLI_VERSION } from "open-sse/providers/shared.js";

const SUBSCRIPTION_TYPE_MAP = {
  claude_max: "max",
  claude_pro: "pro",
  claude_team: "team",
  claude_enterprise: "enterprise",
};

const PROFILE_TIMEOUT_MS = 5000;
const REVOKE_TIMEOUT_MS = 5000;

function parseScopes(scopeValue) {
  if (Array.isArray(scopeValue)) return scopeValue.filter((s) => typeof s === "string" && s.trim());
  if (typeof scopeValue === "string") return scopeValue.split(/\s+/).filter(Boolean);
  return [];
}

export async function fetchClaudeProfile(accessToken) {
  if (!accessToken || !CLAUDE_CONFIG.profileUrl) return null;
  try {
    const response = await fetch(CLAUDE_CONFIG.profileUrl, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "anthropic-beta": "oauth-2025-04-20",
        "User-Agent": `claude-cli/${CLAUDE_CLI_VERSION} (external, sdk-cli)`,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(PROFILE_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

export async function revokeClaudeToken(token, tokenTypeHint = "refresh_token") {
  if (!token || !CLAUDE_CONFIG.revokeUrl) return false;
  try {
    const response = await fetch(CLAUDE_CONFIG.revokeUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        token,
        token_type_hint: tokenTypeHint,
        client_id: CLAUDE_CONFIG.clientId,
      }),
      signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS),
    });
    return response.ok;
  } catch {
    return false;
  }
}

const claude = {
  config: CLAUDE_CONFIG,
  flowType: "authorization_code_pkce",
  buildAuthUrl: (config, redirectUri, state, codeChallenge, meta = {}) => {
    const params = new URLSearchParams({
      code: "true",
      client_id: config.clientId,
      response_type: "code",
      redirect_uri: redirectUri,
      scope: config.scopes.join(" "),
      code_challenge: codeChallenge,
      code_challenge_method: config.codeChallengeMethod,
      state: state,
    });
    if (meta?.orgUUID) params.set("orgUUID", String(meta.orgUUID));
    if (meta?.loginHint || meta?.login_hint) params.set("login_hint", String(meta.loginHint || meta.login_hint));
    if (meta?.loginMethod || meta?.login_method) params.set("login_method", String(meta.loginMethod || meta.login_method));
    return `${config.authorizeUrl}?${params.toString()}`;
  },
  exchangeToken: async (config, code, redirectUri, codeVerifier, state) => {
    // Parse code - may contain state after #
    let authCode = code;
    let codeState = "";
    if (authCode.includes("#")) {
      const parts = authCode.split("#");
      authCode = parts[0];
      codeState = parts[1] || "";
    }

    const response = await fetch(config.tokenUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        code: authCode,
        state: codeState || state,
        grant_type: "authorization_code",
        client_id: config.clientId,
        redirect_uri: redirectUri,
        code_verifier: codeVerifier,
      }),
    });

    if (!response.ok) {
      const error = await response.text();
      throw new Error(`Token exchange failed: ${error}`);
    }

    return await response.json();
  },
  postExchange: async (tokens) => {
    if (!tokens?.access_token) return null;
    return await fetchClaudeProfile(tokens.access_token);
  },
  mapTokens: (tokens, profile = null) => {
    const accountUuid = tokens?.account?.uuid || profile?.account?.uuid || null;
    const organizationUuid = tokens?.organization?.uuid || profile?.organization?.uuid || null;
    const email = tokens?.account?.email_address || profile?.account?.email || profile?.account?.email_address || null;
    const displayName = profile?.account?.display_name || profile?.account?.full_name || null;
    const rawOrgType = profile?.organization?.organization_type;
    const subscriptionType = (rawOrgType && SUBSCRIPTION_TYPE_MAP[rawOrgType]) || null;
    const rateLimitTier = profile?.organization?.rate_limit_tier || null;
    const hasExtraUsageEnabled = typeof profile?.organization?.has_extra_usage_enabled === "boolean"
      ? profile.organization.has_extra_usage_enabled
      : null;
    const refreshTokenExpiresAt = typeof tokens?.refresh_token_expires_in === "number" && tokens.refresh_token_expires_in > 0
      ? new Date(Date.now() + tokens.refresh_token_expires_in * 1000).toISOString()
      : null;
    const scopes = parseScopes(tokens?.scope);

    const providerSpecificData = {
      // Persistent 64-hex device_id matching Claude Code CLI — survives token refreshes.
      deviceId: randomBytes(32).toString("hex"),
      ...(accountUuid ? { accountUuid } : {}),
      ...(organizationUuid ? { organizationUuid } : {}),
      ...(subscriptionType ? { subscriptionType } : {}),
      ...(rateLimitTier ? { rateLimitTier } : {}),
      ...(hasExtraUsageEnabled !== null ? { hasExtraUsageEnabled } : {}),
      ...(refreshTokenExpiresAt ? { refreshTokenExpiresAt } : {}),
      ...(scopes.length ? { scopes } : {}),
    };

    return {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      expiresIn: tokens.expires_in,
      scope: tokens.scope,
      ...(email ? { email } : {}),
      ...(displayName ? { displayName } : {}),
      providerSpecificData,
    };
  },
};

export default claude;
