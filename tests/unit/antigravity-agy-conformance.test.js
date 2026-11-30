import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import antigravity from "../../src/lib/oauth/providers/antigravity.ts";

const baseline = JSON.parse(
  readFileSync(join(import.meta.dirname, "..", "__baseline__", "agy-conformance.json"), "utf8")
);

const config = antigravity.config;
const registry = config.registry || {};

function authorizeParams() {
  const url = new URL(antigravity.buildAuthUrl(config, "http://localhost:20128/callback", "state-1", "challenge-1"));
  return { url, params: url.searchParams };
}

describe("antigravity <-> agy conformance", () => {
  it("targets the same Google endpoints as agy", () => {
    expect(registry.authorizeUrl || config.authorizeUrl).toBe(baseline.authorizeUrl);
    expect(config.tokenUrl || registry.tokenUrl).toBe(baseline.tokenUrl);
    expect(registry.userInfoUrl || config.userInfoUrl).toBe(baseline.userInfoUrl);
    expect(registry.loadCodeAssistEndpoint || config.loadCodeAssistEndpoint).toBe(baseline.loadCodeAssistUrl);
    expect(registry.onboardUserEndpoint || config.onboardUserEndpoint).toBe(baseline.onboardUserUrl);
  });

  it("uses agy's OAuth client id", () => {
    expect(config.clientId).toBe(baseline.clientId);
  });

  it("requests exactly agy's scope set", () => {
    const { params } = authorizeParams();
    const scopes = new Set(params.get("scope").split(/\s+/).filter(Boolean));
    expect([...scopes].sort()).toEqual([...baseline.scopes].sort());
  });

  it("sends agy's authorize parameters and PKCE S256", () => {
    const { params } = authorizeParams();
    for (const [key, value] of Object.entries(baseline.authorizeParams)) {
      expect(params.get(key)).toBe(value);
    }
    expect(params.get("client_id")).toBe(baseline.clientId);
    expect(params.get("redirect_uri")).toBe("http://localhost:20128/callback");
    expect(params.get("response_type")).toBe("code");
    expect(params.get("state")).toBe("state-1");
    expect(params.get("code_challenge")).toBe("challenge-1");
  });

  it("exchanges the code with client_secret_post and a PKCE verifier", async () => {
    const calls = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
      calls.push({ url: String(url), options });
      return new Response(JSON.stringify({ access_token: "a", refresh_token: "r", expires_in: 3600 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    try {
      await antigravity.exchangeToken(config, "code-1", "http://localhost:20128/callback", "verifier-1", "state-1");
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(baseline.tokenUrl);
    const body = new URLSearchParams(calls[0].options.body);
    expect(body.get("grant_type")).toBe("authorization_code");
    expect(body.get("client_id")).toBe(baseline.clientId);
    expect(body.get("client_secret")).toBeTruthy();
    expect(calls[0].options.headers.Authorization).toBeUndefined();
    expect(body.get("code")).toBe("code-1");
    expect(body.get("redirect_uri")).toBe("http://localhost:20128/callback");
    expect(body.get("code_verifier")).toBe("verifier-1");
  });
});
