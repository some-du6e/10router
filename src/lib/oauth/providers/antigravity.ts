import { ANTIGRAVITY_CONFIG, getOAuthClientMetadata } from "../constants/oauth.js";
import { completeAntigravitySetup } from "../antigravitySetup.js";

interface Tokens {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
}

const antigravity = {
  config: ANTIGRAVITY_CONFIG,
  flowType: "authorization_code_pkce",
  buildAuthUrl: (config: typeof ANTIGRAVITY_CONFIG, redirectUri: string, state: string, codeChallenge: string) => {
    const params = new URLSearchParams({
      client_id: config.clientId,
      response_type: "code",
      redirect_uri: redirectUri,
      scope: config.scopes.join(" "),
      state: state,
      access_type: "offline",
      prompt: "consent",
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
    });
    return `${config.authorizeUrl}?${params.toString()}`;
  },
  exchangeToken: async (config: typeof ANTIGRAVITY_CONFIG, code: string, redirectUri: string, codeVerifier: string, _state?: string): Promise<Tokens> => {
    if (!codeVerifier) throw new Error("Missing Antigravity PKCE verifier. Restart sign-in.");
    const response = await fetch(config.tokenUrl, {
      method: "POST",
      signal: AbortSignal.timeout(15000),
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: config.clientId,
        client_secret: config.clientSecret,
        code: code,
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
  postExchange: async (tokens: Tokens) => completeAntigravitySetup(
    ANTIGRAVITY_CONFIG, tokens.access_token, getOAuthClientMetadata()
  ),
  mapTokens: (tokens: Tokens, extra?: Awaited<ReturnType<typeof completeAntigravitySetup>>) => ({
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    expiresIn: tokens.expires_in,
    scope: tokens.scope,
    email: extra?.userInfo?.email,
    projectId: extra?.projectId,
  }),
};

export default antigravity;
