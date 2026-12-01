import { afterEach, describe, expect, it, vi } from "vitest";
import {
  extractGoogleValidation,
  extractIneligibleTierValidation,
  formatGoogleValidationError,
  isGoogleValidationRequired,
  safeHttpsUrl,
} from "../../open-sse/utils/googleValidation.js";
import { completeAntigravitySetup } from "../../src/lib/oauth/antigravitySetup.js";
import { extractProviderMessage, summarizeAccountFailures } from "../../src/sse/services/accountFailureSummary.js";
import { connectionConfigChanged } from "../../src/lib/db/helpers/configGeneration.js";

const VALIDATION_URL =
  "https://accounts.google.com/v3/signin/continue?plt=TEST_TOKEN&continue=https://developers.google.com/gemini-code-assist/auth/auth_success_gemini&sarp=1&scc=1&flowName=GlifWebSignIn&authuser";
const LEARN_MORE_URL = "https://support.google.com/accounts?p=al_alert";
const APPEAL_URL = "https://support.google.com/codeassist/contact/appeal";

const REAL_403_PAYLOAD = {
  error: {
    code: 403,
    message: "Verify your account to continue.",
    status: "PERMISSION_DENIED",
    details: [
      {
        "@type": "type.googleapis.com/google.rpc.ErrorInfo",
        reason: "VALIDATION_REQUIRED",
        domain: "cloudcode-pa.googleapis.com",
        metadata: {
          validation_error_message: "Verify your account to continue.",
          validation_url_link_text: "Verify your account",
          validation_url: VALIDATION_URL,
          validation_learn_more_link_text: "Learn more",
          validation_learn_more_url: LEARN_MORE_URL,
        },
      },
      {
        "@type": "type.googleapis.com/google.rpc.Help",
        links: [
          { description: "Verify your account", url: VALIDATION_URL },
          { description: "Learn more", url: LEARN_MORE_URL },
        ],
      },
    ],
  },
};

const setupConfig = {
  userInfoUrl: "https://accounts.example/userinfo",
  loadCodeAssistEndpoint: "https://code.example/v1internal:loadCodeAssist",
  onboardUserEndpoint: "https://code.example/v1internal:onboardUser",
  loadCodeAssistUserAgent: "test-client",
};

function stubReplies(...values) {
  const fetchMock = vi.fn();
  for (const value of values) {
    fetchMock.mockResolvedValueOnce(value instanceof Response ? value : Response.json(value));
  }
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("googleValidation parser", () => {
  it("extracts validation_url, link text, and learn_more_url from prefixed 403 payloads", () => {
    const raw = `[403]: ${JSON.stringify(REAL_403_PAYLOAD, null, 2)}`;
    const info = extractGoogleValidation(raw);
    expect(info).toEqual({
      reason: "VALIDATION_REQUIRED",
      message: "Verify your account to continue.",
      validationUrl: VALIDATION_URL,
      validationLinkText: "Verify your account",
      appealUrl: null,
      appealLinkText: null,
      learnMoreUrl: LEARN_MORE_URL,
    });
    expect(isGoogleValidationRequired(raw)).toBe(true);
    expect(formatGoogleValidationError(info)).toContain(VALIDATION_URL);
  });

  it("extracts appeal_url when Google returns an appeal link", () => {
    const info = extractGoogleValidation({
      error: {
        code: 403,
        message: "Account access restricted.",
        details: [
          {
            reason: "ACCOUNT_SUSPENDED",
            metadata: {
              appeal_url: APPEAL_URL,
              appeal_url_link_text: "Appeal decision",
            },
          },
        ],
      },
    });
    expect(info).toMatchObject({
      reason: "ACCOUNT_SUSPENDED",
      appealUrl: APPEAL_URL,
      appealLinkText: "Appeal decision",
      validationUrl: null,
    });
    expect(formatGoogleValidationError(info)).toContain(APPEAL_URL);
  });

  it("rejects non-HTTPS URLs to prevent javascript:/http: link injection", () => {
    expect(safeHttpsUrl("javascript:alert(1)")).toBeNull();
    expect(safeHttpsUrl("http://accounts.google.com/verify")).toBeNull();
    expect(safeHttpsUrl("data:text/html,hi")).toBeNull();
    expect(safeHttpsUrl("https://accounts.google.com/verify")).toBe("https://accounts.google.com/verify");

    const info = extractGoogleValidation({
      error: {
        message: "Verify your account",
        details: [{ reason: "VALIDATION_REQUIRED", metadata: { validation_url: "javascript:alert(1)" } }],
      },
    });
    expect(info?.validationUrl).toBeNull();
  });

  it("returns null for ordinary 403 errors", () => {
    expect(extractGoogleValidation('[403]: {"error":{"code":403,"message":"Forbidden"}}')).toBeNull();
    expect(isGoogleValidationRequired("plain 403 error")).toBe(false);
  });

  it("parses loadCodeAssist ineligibleTiers in both camelCase and snake_case", () => {
    const camel = extractIneligibleTierValidation({
      ineligibleTiers: [
        {
          reasonCode: "VALIDATION_REQUIRED",
          reasonMessage: "Verify your account to continue.",
          validationUrl: VALIDATION_URL,
          validationUrlLinkText: "Verify now",
        },
      ],
    });
    expect(camel).toMatchObject({
      reason: "VALIDATION_REQUIRED",
      message: "Verify your account to continue.",
      validationUrl: VALIDATION_URL,
      validationLinkText: "Verify now",
    });

    const snake = extractIneligibleTierValidation({
      ineligible_tiers: [
        {
          reason_code: "RESTRICTED",
          reason_message: "Appeal required.",
          appeal_url: APPEAL_URL,
        },
      ],
    });
    expect(snake).toMatchObject({
      reason: "RESTRICTED",
      message: "Appeal required.",
      appealUrl: APPEAL_URL,
    });
  });
});

describe("Antigravity setup VALIDATION_REQUIRED handling", () => {
  it("attaches validationUrl when loadCodeAssist returns 403 VALIDATION_REQUIRED", async () => {
    stubReplies(
      { email: "user@example.com" },
      new Response(JSON.stringify(REAL_403_PAYLOAD), { status: 403 }),
    );
    await expect(completeAntigravitySetup(setupConfig, "tok", { ideType: 9 })).rejects.toMatchObject({
      message: expect.stringContaining(VALIDATION_URL),
      validationUrl: VALIDATION_URL,
      validationLinkText: "Verify your account",
    });
  });

  it("surfaces ineligibleTiers validationUrl when loadCodeAssist has no project or allowedTiers", async () => {
    stubReplies(
      { email: "user@example.com" },
      {
        ineligibleTiers: [
          {
            reasonCode: "VALIDATION_REQUIRED",
            reasonMessage: "Verify your account to continue.",
            validationUrl: VALIDATION_URL,
          },
        ],
      },
    );
    await expect(completeAntigravitySetup(setupConfig, "tok", { ideType: 9 })).rejects.toMatchObject({
      message: expect.stringContaining(VALIDATION_URL),
      validationUrl: VALIDATION_URL,
    });
  });

  it("preserves unrelated onboarding 503 errors when allowedTiers is nonempty alongside ineligibleTiers", async () => {
    stubReplies(
      { email: "user@example.com" },
      {
        allowedTiers: [{ id: "free-tier", isDefault: true }],
        ineligibleTiers: [{ reasonCode: "VALIDATION_REQUIRED", validationUrl: VALIDATION_URL }],
      },
      new Response("Service Unavailable", { status: 503 }),
    );
    await expect(completeAntigravitySetup(setupConfig, "tok", { ideType: 9 })).rejects.toThrow(
      /Antigravity onboarding failed \(503\)/,
    );
  });
});

describe("accountFailureSummary preserves Google validation URLs", () => {
  it("includes validation_url instead of stripping it down to error.message", () => {
    const raw = `[403]: ${JSON.stringify(REAL_403_PAYLOAD)}`;
    const extracted = extractProviderMessage(raw);
    expect(extracted).toContain("Verify your account to continue.");
    expect(extracted).toContain(VALIDATION_URL);

    const summary = summarizeAccountFailures("antigravity", "gemini-4-neon", [
      { account: "k06888636@gmail.com", status: 403, error: raw },
    ]);
    expect(summary).toContain("k06888636@gmail.com (HTTP 403)");
    expect(summary).toContain(VALIDATION_URL);
  });
});

describe("googleValidation edge cases and runtime fields", () => {
  it("parses array-wrapped Google RPC error payloads", () => {
    const rawArray = JSON.stringify([REAL_403_PAYLOAD]);
    expect(extractGoogleValidation(rawArray)).toMatchObject({
      reason: "VALIDATION_REQUIRED",
      validationUrl: VALIDATION_URL,
    });

    const prefixedArray = `[403]: ${rawArray}`;
    expect(extractGoogleValidation(prefixedArray)).toMatchObject({
      reason: "VALIDATION_REQUIRED",
      validationUrl: VALIDATION_URL,
    });
  });

  it("matches accounts.google.com by URL hostname, not substring", () => {
    const spoofed = {
      error: {
        code: 403,
        message: "Forbidden",
        details: [
          {
            links: [
              { description: "Continue", url: "https://evil.example/?next=accounts.google.com" },
            ],
          },
        ],
      },
    };
    expect(extractGoogleValidation(spoofed)).toBeNull();
  });

  it("treats validation and appeal fields as runtime state in connectionConfigChanged", () => {
    const before = { id: "c1", provider: "antigravity", isActive: true };
    const after = {
      ...before,
      validationUrl: VALIDATION_URL,
      validationLinkText: "Verify your account",
      appealUrl: APPEAL_URL,
      appealLinkText: "Submit appeal",
    };
    expect(connectionConfigChanged(before, after)).toBe(false);
  });
});
