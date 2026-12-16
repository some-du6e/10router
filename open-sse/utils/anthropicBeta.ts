// anthropic-beta handling for user-added Anthropic-compatible endpoints.
//
// The header is one comma-separated list of flags. Third-party gateways may
// accept some flags and 400 on the rest, naming them (seen 2026-10-19):
//   Unexpected value(s) `oauth-2025-04-20`, `redact-thinking-2026-02-12` for the
//   `anthropic-beta` header. Please consult our documentation ... or try again
//   without the header.
// Free probes can't see this (body validation runs first), so it's learned from
// the first real request: drop the named flags, retry once, remember them.

import {
  CLAUDE_BETA_BODY_FIELDS, CLAUDE_BETA_THINKING_DISPLAYS, CLAUDE_FIRST_PARTY_BETA_FIELDS, CLAUDE_GA_THINKING_DISPLAY_DEFAULT,
  CLAUDE_GA_THINKING_DISPLAYS, CLAUDE_TOOL_CHANGE_BETAS,
} from "../config/claudeMessageCompat.js";
import { ANTHROPIC_API_HOST } from "../providers/shared.js";
import { inlineToolChanges } from "../translator/concerns/toolChanges.js";

export const BETA_HEADER_KEYS = ["anthropic-beta", "Anthropic-Beta"];

// Never sent to non-Anthropic hosts: it marks the request as first-party Claude Code.
const ALWAYS_STRIPPED = ["claude-code-20250219"];

const TOOL_CHANGE_BETAS = [...new Set(Object.values(CLAUDE_TOOL_CHANGE_BETAS).flat())];
const FIRST_PARTY_BETAS = [...Object.keys(CLAUDE_FIRST_PARTY_BETA_FIELDS), ...TOOL_CHANGE_BETAS];
const isBetaHeader = (key: string) => key.toLowerCase() === BETA_HEADER_KEYS[0];

export const splitBetas = (value: unknown): string[] =>
  String(value || "").split(",").map((s) => s.trim()).filter(Boolean);

// True only for Anthropic's own API host; relays such as
// api.anthropic.com.example.net or example.net/api.anthropic.com are not.
// A trailing dot (fully qualified name) is the same host.
export function isAnthropicApiUrl(url: unknown): boolean {
  try {
    return new URL(String(url)).hostname.replace(/\.$/, "") === ANTHROPIC_API_HOST;
  } catch {
    return false;
  }
}

// Rewrite the beta header(s) in place: drop ALWAYS_STRIPPED + `dropped`, or
// everything when `stripAll`. Removes the header when nothing is left.
// `keepFirstParty` leaves ALWAYS_STRIPPED alone: Anthropic's own host wants the
// Claude Code marker, and a flag it never rejected must not disappear there.
export function filterBetaHeaders(
  headers: Record<string, unknown>,
  { dropped = [], stripAll = false, keepFirstParty = false }: { dropped?: readonly string[]; stripAll?: boolean; keepFirstParty?: boolean } = {},
): Record<string, unknown> {
  const drop = new Set<string>([...(keepFirstParty ? [] : ALWAYS_STRIPPED), ...dropped]);
  for (const key of BETA_HEADER_KEYS) {
    if (!(key in headers)) continue;
    const kept = stripAll ? [] : splitBetas(headers[key]).filter((f) => !drop.has(f));
    if (kept.length) headers[key] = kept.join(",");
    else delete headers[key];
  }
  return headers;
}

// Delete the body fields gated by a flag that won't be sent (`dropped`, or
// every flag when `stripAll`). Returns the body for chaining.
export function stripBetaBodyFields<T>(
  body: T,
  { dropped = [], stripAll = false }: { dropped?: readonly string[]; stripAll?: boolean } = {},
): T {
  if (!body || typeof body !== "object") return body;
  const record = body as Record<string, unknown>;
  for (const [flag, fields] of Object.entries(CLAUDE_BETA_BODY_FIELDS)) {
    if (!stripAll && !dropped.includes(flag)) continue;
    for (const field of fields) delete record[field];
  }
  return body;
}

// Every beta flag in the headers, whatever the header name's case.
export function sentBetas(headers: Record<string, unknown> | null | undefined): Set<string> {
  const flags = new Set<string>();
  for (const [key, value] of Object.entries(headers || {})) {
    if (isBetaHeader(key)) splitBetas(value).forEach((f) => flags.add(f));
  }
  return flags;
}

// The beta flags in the headers, in a fixed order: all that the beta-gated
// body edits read from the headers (an executor's finalizeBodyInputs).
export function betaFlagsKey(headers: Record<string, unknown> | null | undefined): string {
  return [...sentBetas(headers)].sort().join(",");
}

// For a third-party host: remove the first-party flags from the beta header(s)
// in place. A header with none of them is left exactly as it was.
export function dropFirstPartyBetas(headers: Record<string, unknown>): Record<string, unknown> {
  for (const key of Object.keys(headers)) {
    if (!isBetaHeader(key)) continue;
    const flags = splitBetas(headers[key]);
    const kept = flags.filter((f) => !FIRST_PARTY_BETAS.includes(f));
    if (kept.length === flags.length) continue;
    if (kept.length) headers[key] = kept.join(",");
    else delete headers[key];
  }
  return headers;
}

// A copy of body without the first-party fields whose flag isn't in `headers`
// (none known: every one goes); the same body when nothing goes. Other
// beta-gated fields (context_management) are left as they are.
export function dropFirstPartyFieldsWithoutBeta<T>(body: T, headers: Record<string, unknown> | null | undefined): T {
  const sent = sentBetas(headers);
  const fields = Object.entries(CLAUDE_FIRST_PARTY_BETA_FIELDS)
    .filter(([flag]) => !sent.has(flag))
    .flatMap(([, f]) => f);
  return withoutFields(body, fields);
}

// A copy of body with each tool_addition / tool_removal block that no beta in
// `headers` lets through (none known: every one) folded into tools[]; the same
// body when every block can go as it is.
export function inlineToolChangesWithoutBeta<T>(body: T, headers: Record<string, unknown> | null | undefined): T {
  const sent = sentBetas(headers);
  const gating = (type: unknown): readonly string[] =>
    typeof type === "string" && Object.prototype.hasOwnProperty.call(CLAUDE_TOOL_CHANGE_BETAS, type)
      ? CLAUDE_TOOL_CHANGE_BETAS[type as keyof typeof CLAUDE_TOOL_CHANGE_BETAS]
      : TOOL_CHANGE_BETAS;
  return inlineToolChanges(body, (block: { tool?: { type?: unknown } }) => gating(block?.tool?.type).some((f) => sent.has(f)));
}

// A copy of body whose thinking.display is one the API accepts with the beta
// flags in `headers`: a beta-only value ("updates") without its flag, or an
// unknown value, becomes the GA default. The same body when nothing changes.
export function gaThinkingDisplayWithoutBeta<T>(body: T, headers: Record<string, unknown> | null | undefined): T {
  if (!body || typeof body !== "object") return body;
  const thinking = (body as { thinking?: unknown }).thinking as Record<string, unknown> | undefined;
  if (!thinking || typeof thinking !== "object" || !("display" in thinking)) return body;
  const display = thinking.display;
  if (typeof display === "string" && CLAUDE_GA_THINKING_DISPLAYS.has(display)) return body;
  const flag = typeof display === "string" && Object.prototype.hasOwnProperty.call(CLAUDE_BETA_THINKING_DISPLAYS, display)
    ? CLAUDE_BETA_THINKING_DISPLAYS[display as keyof typeof CLAUDE_BETA_THINKING_DISPLAYS]
    : null;
  if (flag && sentBetas(headers).has(flag)) return body;
  return { ...(body as object), thinking: { ...thinking, display: CLAUDE_GA_THINKING_DISPLAY_DEFAULT } } as T;
}

// A copy of body without `fields`; the same body when none of them is present.
function withoutFields<T>(body: T, fields: readonly string[]): T {
  if (!body || typeof body !== "object" || !fields.some((f) => f in (body as object))) return body;
  const copy = { ...(body as Record<string, unknown>) };
  for (const f of fields) delete copy[f];
  return copy as T;
}

const REJECTED_RE = /Unexpected value\(s\)\s+(.+?)\s+for the\s+`?anthropic-beta`?\s+header/i;

// Flags a 400 body says it rejected, or [] when the body isn't that error.
// Only flags the error names in backticks; never guesses.
export function parseRejectedBetas(bodyText: unknown): string[] {
  const m = REJECTED_RE.exec(String(bodyText || ""));
  if (!m) return [];
  return [...m[1].matchAll(/`([^`]+)`/g)].map((x) => x[1].trim()).filter(Boolean);
}
