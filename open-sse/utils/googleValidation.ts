import { GOOGLE_VALIDATION_REASONS } from "../config/googleValidationConstants.js";

export interface GoogleValidationInfo {
  reason: string;
  message: string;
  validationUrl: string | null;
  validationLinkText: string | null;
  appealUrl: string | null;
  appealLinkText: string | null;
  learnMoreUrl: string | null;
}

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : null;
}

function asText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Only allow https:// URLs so upstream error payloads can never inject
 * javascript:, data:, or plain-http links into dashboard UI or error replies.
 */
export function safeHttpsUrl(value: unknown): string | null {
  const raw = asText(value);
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" ? parsed.href : null;
  } catch {
    return null;
  }
}

function isGoogleAccountsUrl(href: string): boolean {
  try {
    return new URL(href).hostname === "accounts.google.com";
  } catch {
    return false;
  }
}

function unwrapObject(value: unknown): JsonObject | null {
  if (Array.isArray(value)) {
    for (const item of value) {
      const obj = asObject(item);
      if (obj) return obj;
    }
    return null;
  }
  return asObject(value);
}

function parseJsonPayload(input: unknown): JsonObject | null {
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        const parsed = unwrapObject(JSON.parse(trimmed));
        if (parsed) return parsed;
      } catch {
        // Fall through to prefixed payloads like `[403]: {...}` or `[403]: [{...}]`.
      }
    }
    if (trimmed.endsWith("]")) {
      for (let i = trimmed.indexOf("["); i !== -1; i = trimmed.indexOf("[", i + 1)) {
        if (i === 0) continue;
        try {
          const parsed = unwrapObject(JSON.parse(trimmed.slice(i)));
          if (parsed) return parsed;
        } catch {
          // Keep scanning for the JSON array start.
        }
      }
    }
    const jsonStart = trimmed.indexOf("{");
    if (jsonStart === -1) return null;
    try {
      return asObject(JSON.parse(trimmed.slice(jsonStart)));
    } catch {
      return null;
    }
  }
  return unwrapObject(input);
}

/**
 * Parse Google Cloud Code Assist RPC 403 VALIDATION_REQUIRED / appeal details
 * from a response body string or parsed JSON object.
 */
export function extractGoogleValidation(input: unknown): GoogleValidationInfo | null {
  const payload = parseJsonPayload(input);
  if (!payload) return null;

  const errObj = asObject(payload.error) || payload;
  const details = Array.isArray(errObj.details) ? errObj.details : [];

  let reason = "";
  let message = asText(errObj.message);
  let validationUrl: string | null = null;
  let validationLinkText: string | null = null;
  let appealUrl: string | null = null;
  let appealLinkText: string | null = null;
  let learnMoreUrl: string | null = null;

  for (const item of details) {
    const entry = asObject(item);
    if (!entry) continue;

    const entryReason = asText(entry.reason);
    if (entryReason) reason = reason || entryReason;

    const meta = asObject(entry.metadata);
    if (meta) {
      validationUrl = validationUrl || safeHttpsUrl(meta.validation_url) || safeHttpsUrl(meta.validationUrl);
      validationLinkText =
        validationLinkText || asText(meta.validation_url_link_text) || asText(meta.validationUrlLinkText) || null;
      appealUrl = appealUrl || safeHttpsUrl(meta.appeal_url) || safeHttpsUrl(meta.appealUrl);
      appealLinkText =
        appealLinkText || asText(meta.appeal_url_link_text) || asText(meta.appealUrlLinkText) || null;
      learnMoreUrl =
        learnMoreUrl || safeHttpsUrl(meta.validation_learn_more_url) || safeHttpsUrl(meta.validationLearnMoreUrl);
      const metaMsg = asText(meta.validation_error_message) || asText(meta.validationErrorMessage) || asText(meta.uiMessage);
      if (metaMsg) message = metaMsg;
    }

    if (Array.isArray(entry.links)) {
      for (const rawLink of entry.links) {
        const link = asObject(rawLink);
        if (!link) continue;
        const href = safeHttpsUrl(link.url);
        if (!href) continue;
        const desc = asText(link.description);
        if (/learn\s*more/i.test(desc)) {
          learnMoreUrl = learnMoreUrl || href;
        } else if (/appeal/i.test(desc)) {
          appealUrl = appealUrl || href;
          appealLinkText = appealLinkText || desc || null;
        } else if (!validationUrl && (/verif/i.test(desc) || isGoogleAccountsUrl(href))) {
          validationUrl = href;
          validationLinkText = validationLinkText || desc || null;
        }
      }
    }
  }

  const isValidation = reason === GOOGLE_VALIDATION_REASONS.VALIDATION_REQUIRED;
  if (!isValidation && !validationUrl && !appealUrl) return null;

  return {
    reason: reason || (validationUrl ? GOOGLE_VALIDATION_REASONS.VALIDATION_REQUIRED : GOOGLE_VALIDATION_REASONS.APPEAL_REQUIRED),
    message: message || (validationUrl ? "Verify your account to continue." : "Account verification or appeal required."),
    validationUrl,
    validationLinkText: validationLinkText || (validationUrl ? "Verify your account" : null),
    appealUrl,
    appealLinkText: appealLinkText || (appealUrl ? "Submit appeal" : null),
    learnMoreUrl,
  };
}

/**
 * Parse loadCodeAssist's `ineligibleTiers` array for account verification or appeal URLs.
 */
export function extractIneligibleTierValidation(loadCodeAssistPayload: unknown): GoogleValidationInfo | null {
  const data = parseJsonPayload(loadCodeAssistPayload);
  if (!data) return null;

  const tiers = Array.isArray(data.ineligibleTiers)
    ? data.ineligibleTiers
    : Array.isArray(data.ineligible_tiers)
      ? data.ineligible_tiers
      : [];

  for (const rawTier of tiers) {
    const tier = asObject(rawTier);
    if (!tier) continue;

    const reason = asText(tier.reasonCode) || asText(tier.reason_code);
    const validationUrl = safeHttpsUrl(tier.validationUrl) || safeHttpsUrl(tier.validation_url);
    const appealUrl = safeHttpsUrl(tier.appealUrl) || safeHttpsUrl(tier.appeal_url);
    if (reason !== GOOGLE_VALIDATION_REASONS.VALIDATION_REQUIRED && !validationUrl && !appealUrl) continue;

    const message =
      asText(tier.validationErrorMessage) ||
      asText(tier.validation_error_message) ||
      asText(tier.reasonMessage) ||
      asText(tier.reason_message) ||
      "Verify your account to continue.";

    return {
      reason: reason || (validationUrl ? GOOGLE_VALIDATION_REASONS.VALIDATION_REQUIRED : GOOGLE_VALIDATION_REASONS.APPEAL_REQUIRED),
      message,
      validationUrl,
      validationLinkText:
        asText(tier.validationUrlLinkText) ||
        asText(tier.validation_url_link_text) ||
        (validationUrl ? "Verify your account" : null),
      appealUrl,
      appealLinkText:
        asText(tier.appealUrlLinkText) ||
        asText(tier.appeal_url_link_text) ||
        (appealUrl ? "Submit appeal" : null),
      learnMoreUrl:
        safeHttpsUrl(tier.validationLearnMoreUrl) ||
        safeHttpsUrl(tier.validation_learn_more_url),
    };
  }

  return null;
}

export function isGoogleValidationRequired(input: unknown): boolean {
  const info = extractGoogleValidation(input);
  return info !== null && (info.reason === GOOGLE_VALIDATION_REASONS.VALIDATION_REQUIRED || info.validationUrl !== null);
}

/**
 * Format a validation error with its clickable URL for API errors and logs.
 */
export function formatGoogleValidationError(info: GoogleValidationInfo): string {
  const parts = [info.message || "Verify your account to continue."];
  if (info.validationUrl) {
    parts.push(`${info.validationLinkText || "Verify"}: ${info.validationUrl}`);
  } else if (info.appealUrl) {
    parts.push(`${info.appealLinkText || "Appeal"}: ${info.appealUrl}`);
  }
  return parts.join(" — ");
}
