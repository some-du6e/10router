import { VERCEL_TOKEN_PASS_CONFIG } from "../constants/oauth.js";

type Config = typeof VERCEL_TOKEN_PASS_CONFIG;

interface Team {
  id: string;
  slug?: string;
  name?: string;
}

interface Tokens {
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  expires_in?: number;
}

interface TeamPick {
  team: Team | null;
  hasTokenPass: boolean;
}

interface Extra extends TeamPick {
  userInfo: { sub?: string };
}

const FORM = { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" };
const CREDITS_URL = "https://ai-gateway.vercel.sh/v1/credits";
export const LOOKUP_TIMEOUT_MS = 10_000;

async function getJson(url: string, accessToken: string, what: string): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
      signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`Couldn't read your Vercel ${what}: ${(err as Error).message}`);
  }
  if (!res.ok) throw new Error(`Couldn't read your Vercel ${what} (HTTP ${res.status}). Try signing in again.`);
  return (await res.json()) as Record<string, unknown>;
}

// The pass belongs to one Vercel team, and the gateway needs that team named
// on every call. Pick the first team whose credits show a Token Pass. Only when
// every team answered without one does it fall back to the first team, so a
// login without a pass still saves and says why it fails; a lookup that fails
// fails the sign-in rather than saving a guess.
export async function pickTokenPassTeam(accessToken: string, config: Config = VERCEL_TOKEN_PASS_CONFIG): Promise<TeamPick> {
  // Vercel pages teams newest first; `pagination.next` is the `until` cursor
  // for the following page and is null on the last one.
  const teams: Team[] = [];
  let until: string | null = null;
  do {
    const cursor: string = until ? `&until=${encodeURIComponent(until)}` : "";
    const page = await getJson(`${config.teamsUrl}?limit=100${cursor}`, accessToken, "teams");
    const pageTeams = (Array.isArray(page.teams) ? page.teams : []) as Team[];
    teams.push(...pageTeams);
    const next = (page.pagination as { next?: number | string | null } | undefined)?.next;
    until = pageTeams.length && next != null ? String(next) : null;
  } while (until);
  if (!teams.length) throw new Error("Your Vercel account has no team to hold a Token Pass.");
  for (const team of teams) {
    const credits = await getJson(`${CREDITS_URL}?teamId=${encodeURIComponent(team.id)}`, accessToken, `credits for team ${team.slug || team.id}`);
    if (credits.token_pass) return { team, hasTokenPass: true };
  }
  return { team: teams[0], hasTokenPass: false };
}

const vercelTokenPass = {
  config: VERCEL_TOKEN_PASS_CONFIG,
  flowType: "device_code",
  requestDeviceCode: async (config: Config) => {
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
  pollToken: async (config: Config, deviceCode: string) => {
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
  postExchange: async (tokens: Tokens): Promise<Extra> => {
    const config = VERCEL_TOKEN_PASS_CONFIG;
    const [teamPick, userInfo] = await Promise.all([
      pickTokenPassTeam(tokens.access_token, config),
      // userinfo only adds the account's `sub`; the sign-in works without it.
      getJson(config.userInfoUrl, tokens.access_token, "user info").catch(() => ({})),
    ]);
    return { ...teamPick, userInfo: userInfo as { sub?: string } };
  },
  mapTokens: (tokens: Tokens, extra: Extra | null) => {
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
