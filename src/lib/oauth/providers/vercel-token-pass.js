import { VERCEL_TOKEN_PASS_CONFIG } from "../constants/oauth.js";

const FORM = { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" };
const CREDITS_URL = "https://ai-gateway.vercel.sh/v1/credits";

async function getJson(url, accessToken) {
  try {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" } });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

// The pass belongs to one Vercel team, and the gateway needs that team named
// on every call. Pick the first team whose credits show a Token Pass, else the
// first team, so a login without a pass still saves and says why it fails.
export async function pickTokenPassTeam(accessToken, config = VERCEL_TOKEN_PASS_CONFIG) {
  const list = await getJson(`${config.teamsUrl}?limit=100`, accessToken);
  const teams = Array.isArray(list?.teams) ? list.teams : [];
  for (const team of teams) {
    const credits = await getJson(`${CREDITS_URL}?teamId=${encodeURIComponent(team.id)}`, accessToken);
    if (credits?.token_pass) return { team, hasTokenPass: true };
  }
  return { team: teams[0] || null, hasTokenPass: false };
}

const vercelTokenPass = {
  config: VERCEL_TOKEN_PASS_CONFIG,
  flowType: "device_code",
  requestDeviceCode: async (config) => {
    const response = await fetch(config.deviceCodeUrl, {
      method: "POST",
      headers: FORM,
      body: new URLSearchParams({ client_id: config.clientId, scope: config.scope }),
    });
    if (!response.ok) {
      throw new Error(`Device code request failed: ${await response.text()}`);
    }
    const data = await response.json();
    return {
      device_code: data.device_code,
      user_code: data.user_code,
      verification_uri: data.verification_uri,
      verification_uri_complete: data.verification_uri_complete || data.verification_uri,
      expires_in: data.expires_in,
      interval: data.interval || 5,
    };
  },
  pollToken: async (config, deviceCode) => {
    const response = await fetch(config.tokenUrl, {
      method: "POST",
      headers: FORM,
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        client_id: config.clientId,
        device_code: deviceCode,
      }),
    });
    let data;
    try {
      data = await response.json();
    } catch {
      data = { error: "invalid_response", error_description: `HTTP ${response.status}` };
    }
    return { ok: response.ok || data.error === "authorization_pending" || data.error === "slow_down", data };
  },
  postExchange: async (tokens) => {
    const config = VERCEL_TOKEN_PASS_CONFIG;
    const [teamPick, userInfo] = await Promise.all([
      pickTokenPassTeam(tokens.access_token, config),
      getJson(config.userInfoUrl, tokens.access_token),
    ]);
    return { ...teamPick, userInfo: userInfo || {} };
  },
  mapTokens: (tokens, extra) => {
    const team = extra?.team || null;
    const sub = extra?.userInfo?.sub || null;
    return {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      idToken: tokens.id_token,
      expiresIn: tokens.expires_in,
      // Vercel's userinfo gives only `sub`; the team is what tells accounts apart.
      email: team?.slug || sub,
      displayName: team?.name || team?.slug || null,
      providerSpecificData: {
        authMethod: "device_code",
        ...(sub ? { userId: sub } : {}),
        ...(team ? { teamId: team.id, teamSlug: team.slug, username: team.id } : {}),
        hasTokenPass: extra?.hasTokenPass === true,
      },
    };
  },
};

export default vercelTokenPass;
