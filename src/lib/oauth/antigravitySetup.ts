import {
  extractGoogleValidation,
  extractIneligibleTierValidation,
  formatGoogleValidationError,
  type GoogleValidationInfo,
} from "open-sse/utils/googleValidation.js";

interface SetupConfig {
  userInfoUrl: string;
  loadCodeAssistEndpoint: string;
  onboardUserEndpoint: string;
  loadCodeAssistUserAgent: string;
}

type JsonObject = Record<string, unknown>;

export interface AntigravityValidationError extends Error {
  validationUrl?: string | null;
  validationLinkText?: string | null;
  appealUrl?: string | null;
  appealLinkText?: string | null;
  learnMoreUrl?: string | null;
}

function validationError(info: GoogleValidationInfo): AntigravityValidationError {
  const err = new Error(formatGoogleValidationError(info)) as AntigravityValidationError;
  err.validationUrl = info.validationUrl;
  err.validationLinkText = info.validationLinkText;
  err.appealUrl = info.appealUrl;
  err.appealLinkText = info.appealLinkText;
  err.learnMoreUrl = info.learnMoreUrl;
  return err;
}

function object(value: unknown): JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as JsonObject : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function projectFrom(value: unknown): string {
  const data = object(value);
  for (const key of ["cloudaicompanionProject", "projectId", "project"]) {
    const project = text(data[key]) || text(object(data[key]).id);
    if (project) return project;
  }
  return "";
}

export async function completeAntigravitySetup(
  config: SetupConfig,
  accessToken: string,
  metadata: Record<string, unknown>,
) {
  const signal = AbortSignal.timeout(60_000);
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
    "User-Agent": config.loadCodeAssistUserAgent,
  };
  const request = async (url: string, options: RequestInit, label: string): Promise<JsonObject> => {
    const response = await fetch(url, { ...options, signal });
    if (!response.ok) {
      const bodyText = await response.text().catch(() => "");
      const validation = extractGoogleValidation(bodyText);
      if (validation) throw validationError(validation);
      throw new Error(`${label} failed (${response.status}). Reconnect Antigravity to retry.`);
    }
    return object(await response.json());
  };

  const userInfo = await request(`${config.userInfoUrl}?alt=json`, {
    headers: { Authorization: headers.Authorization },
  }, "Google account lookup");
  if (!text(userInfo.email)) throw new Error("Google account lookup returned no email.");

  const loaded = await request(config.loadCodeAssistEndpoint, {
    method: "POST", headers, body: JSON.stringify({ metadata }),
  }, "Antigravity project discovery");
  const existingProject = projectFrom(loaded);
  if (existingProject) return { userInfo, projectId: existingProject };

  const tiers = Array.isArray(loaded.allowedTiers) ? loaded.allowedTiers.map(object) : [];
  const ineligibleValidation = extractIneligibleTierValidation(loaded);
  if (ineligibleValidation && tiers.length === 0) {
    throw validationError(ineligibleValidation);
  }

  const tierId = text(tiers.find(tier => tier.isDefault === true && text(tier.id))?.id)
    || text(object(loaded.currentTier).id) || "legacy-tier";
  let operation: JsonObject;
  try {
    operation = await request(config.onboardUserEndpoint, {
      method: "POST", headers, body: JSON.stringify({ tierId, metadata }),
    }, "Antigravity onboarding");
  } catch (err) {
    if (ineligibleValidation && !(err as AntigravityValidationError)?.validationUrl && !(err as AntigravityValidationError)?.appealUrl) {
      throw validationError(ineligibleValidation);
    }
    throw err;
  }

  const settle = () => {
    if (operation.error) {
      const opValidation = extractGoogleValidation(operation.error) || ineligibleValidation;
      if (opValidation) throw validationError(opValidation);
      throw new Error("Antigravity onboarding was refused. Check your account eligibility and reconnect.");
    }
    if (operation.done !== true) return undefined;
    const projectId = projectFrom(operation.response);
    if (!projectId) {
      if (ineligibleValidation) throw validationError(ineligibleValidation);
      throw new Error("Antigravity onboarding completed without a project ID.");
    }
    return { userInfo, projectId };
  };

  for (let attempt = 0; attempt < 10; attempt++) {
    const finished = settle();
    if (finished) return finished;

    // Poll the returned operation rather than starting a new onboarding each time.
    const name = text(operation.name);
    if (!name || !/^(?:[A-Za-z0-9_-]+\/)*operations\/[A-Za-z0-9_-]+$/.test(name)) {
      throw new Error("Antigravity onboarding returned no valid operation name.");
    }
    const endpoint = new URL(config.onboardUserEndpoint);
    const url = new URL(`${endpoint.pathname.split(":")[0]}/${name}`, endpoint.origin);
    await new Promise<void>((resolve, reject) => {
      signal.throwIfAborted();
      const abort = () => { clearTimeout(timer); reject(signal.reason); };
      const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, 5000);
      signal.addEventListener("abort", abort, { once: true });
    });
    operation = await request(url.href, { headers }, "Antigravity onboarding status");
    // A finished operation is returned before the next wait, so a long onboarding never
    // spends a five-second sleep it does not need.
    const polled = settle();
    if (polled) return polled;
  }
  const last = settle();
  if (last) return last;
  throw new Error("Antigravity onboarding timed out. Reconnect to retry.");
}
