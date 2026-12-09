// Vercel Token Pass: a prepaid AI Gateway credit for a fixed set of open
// models, signed in through Vercel's OAuth device flow the way the `fx` coding
// agent does (fx 0.0.19: client id, scope and endpoints read from the binary).
// The access token is a plain Bearer that lasts 8h; the refresh token rotates.
// Every gateway call names the Vercel team holding the pass in
// `x-vercel-ai-gateway-team`; without it the gateway answers 401.
export default {
  id: "vercel-token-pass",
  priority: 160,
  alias: "vtp",
  uiAlias: "vtp",
  display: {
    name: "Vercel Token Pass",
    icon: "change_history",
    color: "#000000",
    textIcon: "▲",
    website: "https://vercel.com/get/token-pass",
    notice: {
      signupUrl: "https://vercel.com/get/token-pass",
    },
  },
  category: "oauth",
  authType: "oauth",
  hasOAuth: true,
  transport: {
    baseUrl: "https://ai-gateway.vercel.sh/v1/chat/completions",
    format: "openai",
    headers: { "User-Agent": "fx/0.0.19" },
    auth: {
      combined: true,
      header: "Authorization",
      scheme: "bearer",
      hooks: ["vercelGatewayTeam"],
    },
    usage: { url: "https://ai-gateway.vercel.sh/v1/credits" },
  },
  // Offline fallback only: live discovery reads the account's catalog and keeps
  // the models it marks `token_pass`.
  models: [
    { id: "zai/glm-5.3", name: "GLM 5.3" },
    { id: "moonshotai/kimi-k3", name: "Kimi K3" },
    { id: "deepseek/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
  ],
  oauth: {
    clientId: "cl_zzh5hiOZbwJ9bfqEcYqPIJv3TaPaEYL0",
    deviceCodeUrl: "https://api.vercel.com/login/oauth/device-authorization",
    tokenUrl: "https://api.vercel.com/login/oauth/token",
    refreshUrl: "https://api.vercel.com/login/oauth/token",
    userInfoUrl: "https://api.vercel.com/login/oauth/userinfo",
    teamsUrl: "https://api.vercel.com/v2/teams",
    scope: "openid offline_access",
    refreshLeadMs: 10 * 60 * 1000,
    refresh: { encoding: "form" },
  },
  features: {
    usage: true,
  },
  discovery: { style: "custom", resolver: "vercel-token-pass" },
};
