// OpenAI-compatible error types mapping (client-facing)
export const ERROR_TYPES = {
  400: { type: "invalid_request_error", code: "bad_request" },
  401: { type: "authentication_error", code: "invalid_api_key" },
  402: { type: "billing_error", code: "payment_required" },
  403: { type: "permission_error", code: "insufficient_quota" },
  404: { type: "invalid_request_error", code: "model_not_found" },
  406: { type: "invalid_request_error", code: "model_not_supported" },
  429: { type: "rate_limit_error", code: "rate_limit_exceeded" },
  500: { type: "server_error", code: "internal_server_error" },
  502: { type: "server_error", code: "bad_gateway" },
  503: { type: "server_error", code: "service_unavailable" },
  504: { type: "server_error", code: "gateway_timeout" }
};

// Default error messages per status code (client-facing)
export const DEFAULT_ERROR_MESSAGES = {
  400: "Bad request",
  401: "Invalid API key provided",
  402: "Payment required",
  403: "You exceeded your current quota",
  404: "Model not found",
  406: "Model not supported",
  429: "Rate limit exceeded",
  500: "Internal server error",
  502: "Bad gateway - upstream provider error",
  503: "Service temporarily unavailable",
  504: "Gateway timeout"
};

// Exponential backoff config for rate limits
export const BACKOFF_CONFIG = {
  base: 2000,
  max: 5 * 60 * 1000,
  maxLevel: 15
};

// Default cooldown for transient/unknown errors
export const TRANSIENT_COOLDOWN_MS = 30 * 1000;

// Hard cap for provider-reported rate limit cooldown (e.g. codex resets_at can be 5-6h)
export const MAX_RATE_LIMIT_COOLDOWN_MS = 30 * 60 * 1000;

// An API key whose auth keeps failing (a 401 or 403 that isn't a limit, billing
// block or refusal of one model or operation) is turned off instead of being
// retried every time its model lock expires. Each failure counts only if another
// key behind the same proxy served that model, and wasn't refused on it, since
// this key's previous failure on it (the first: within minWindowMs). Trips at
// minFailures with no success in between, when they were all 401s or (401s or
// 403s) span minModels models (a 403 on one model can be a plan limit), spread over
// minWindowMs if every failure had a peer on the same upstream (base URL, Azure
// endpoint, region, location, account, project), else over
// crossUpstreamWindowMs, since a key on its own server may be refused because
// that server is down. A gap longer than the streak's window starts it over. A
// streak with gaps over minWindowMs trips once the failures since the last such
// gap span the window on their own, or once it has 2 bursts (2+ counted
// failures with no such gap between them) and spans the window.
export const AUTH_DEAD_CONFIG = {
  minFailures: 5,
  minWindowMs: 10 * 60 * 1000,
  crossUpstreamWindowMs: 60 * 60 * 1000,
  minModels: 2,
};

// An API key refused with 403s on one model, which may be all it lacks, is
// demoted on that model instead: other keys are tried first. It counts the
// 403s AUTH_DEAD_CONFIG would count, and 403s refusing just that model, on that
// model alone: minFailures of them spanning minWindowMs (crossUpstreamWindowMs
// if any had only a peer on another upstream), a gap over crossUpstreamWindowMs
// starting the count over, and only a success on that model clearing it. A
// demoted key still gets one request probeMs[0] after demotion, and each refused
// probe waits for the next of probeMs (the last repeating); a probe left
// unanswered is retaken after probeLeaseMs. A success brings the key back.
// While a demotion is for 403s that refuse the key itself (not just that model)
// and the key has served nothing since its count began, the key also goes after
// the other keys on every other model (requests without a model aside). There
// it gets one try at once, then tries spaced the same way: probeMs, stepped by
// its tries and refusals there, its demotions' probe levels, and how long it
// has been tried there (tries that have gone on as long as all of probeMs but
// the last take the last step). That spread is kept per process, along with
// its tries' start on each model's record: one try per provider and model in
// flight at a time, held at most probeLeaseMs, and never instead of a usable
// pinned key. Any success on any model ends it.
export const AUTH_DEMOTE_CONFIG = {
  probeMs: [10, 20, 40, 90, 180].map(min => min * 60 * 1000),
  probeLeaseMs: 10 * 60 * 1000,
};

// A chat call that got no response headers in time (utils/headersTimeout.js)
// fails as a 504 with this text. The key gets the usual TRANSIENT_COOLDOWN_MS
// lock on that model.
export const HEADERS_TIMEOUT = {
  text: "upstream sent no response headers",
  // Keys one request tries from its first header timeout on, that one included,
  // so one request too slow for the model can't lock every key.
  maxKeysPerRequest: 2,
  // Streaming header timeouts from this many distinct requests on this many
  // distinct keys of one provider/model, with no success on it between, mark the
  // model hung (a non-streaming call's headers wait on its whole reply, so its
  // timeouts don't count). New requests for it then fail at once with a 504 for
  // hungWindowMs[0]; after that one request at a time probes it, on keys that
  // haven't timed out during the hang if there are any. A probe whose stream
  // times out starts the next window (the last repeating); a success on the
  // model ends it.
  hungAfterRequests: 2,
  hungAfterKeys: 2,
  hungWindowMs: [2, 5, 10, 20, 30].map(min => min * 60 * 1000),
  // Header timeouts further apart than this don't add up, and a probe this long
  // after its window ended starts the windows over.
  resetAfterMs: 60 * 60 * 1000,
  // A probe that never reported back (the process lost it) frees the slot after
  // its headers budget plus probeLeaseMarginMs, and no sooner than probeLeaseMs.
  probeLeaseMs: 10 * 60 * 1000,
  probeLeaseMarginMs: 60 * 1000,
};

// Cooldown durations (ms)
const COOLDOWN = {
  long: 2 * 60 * 1000,
  short: 5 * 1000,
};

/**
 * Unified error classification rules.
 * Checked top-to-bottom: text rules first (by order), then status rules.
 * Each rule: { text?, status?, cooldownMs?, backoff? }
 *   - text: substring match (case-insensitive) on error message
 *   - status: HTTP status code match
 *   - cooldownMs: fixed cooldown duration
 *   - backoff: true = use exponential backoff (rate limit)
 */
export const ERROR_RULES = [
  // --- Text-based rules (checked first, order = priority) ---
  { text: "no credentials",           cooldownMs: COOLDOWN.long },
  { text: "request not allowed",      cooldownMs: COOLDOWN.short },
  { text: "improperly formed request", cooldownMs: COOLDOWN.long },
  { text: "rate limit",               backoff: true },
  { text: "too many requests",        backoff: true },
  { text: "quota exceeded",           backoff: true },
  { text: "capacity",                 backoff: true },
  { text: "overloaded",               backoff: true },

  // --- Status-based rules (fallback when text doesn't match) ---
  { status: 401, cooldownMs: COOLDOWN.long },
  { status: 402, cooldownMs: COOLDOWN.long },
  { status: 403, cooldownMs: COOLDOWN.long },
  { status: 404, cooldownMs: COOLDOWN.long },
  { status: 429, backoff: true },
];

// Backward compat: COOLDOWN_MS object (used by index.js re-export)
export const COOLDOWN_MS = {
  unauthorized: COOLDOWN.long,
  paymentRequired: COOLDOWN.long,
  notFound: COOLDOWN.long,
  transient: TRANSIENT_COOLDOWN_MS,
  requestNotAllowed: COOLDOWN.short,
};

// Failure buckets recorded on requestDetails rows (errorClass) so failures can be
// told apart from the DB without parsing provider error text.
export const ERROR_CLASS = {
  AUTH_ERROR: "auth_error",
  RATE_LIMITED: "rate_limited",
  UPSTREAM_5XX: "upstream_5xx",
  TIMEOUT: "timeout",
  NETWORK_ERROR: "network_error",
  CLIENT_ERROR: "client_error",
  ABORTED: "aborted",
  OTHER: "other",
};

// Limit, billing and plan refusals isLimitError doesn't know ("Key limit
// exceeded (daily limit)", qoder's "Queue limit" or "Upgrade required" with a
// pricingUrl, "credits exhausted", "account balance is insufficient",
// AccountOverdueError), refusals of one model ("does not have access to model
// 'o3'") and of one operation by a restricted key ("Missing scopes: ...").
export const LIMIT_REFUSAL = [
  /\blimit|queue|upgrade|pricing|\bplans?\b|credit|quota|exhausted|usage cap|billing|budget|payment/,
  /\bbalance\b|\bfunds\b|overdue|arrears|unpaid|recharge|top[- ]?up/,
];
// A 429 or 5xx saying the provider itself is overloaded ("Codex is at
// capacity", Anthropic's overloaded_error), not that this account's usage ran
// out. It is still a wait-and-retry, but never an exhausted limit: the client is
// told to retry rather than to stop until a quota resets.
export const CAPACITY_ERROR = /turn_rate_limit_exceeded|at capacity|server_is_overloaded|overloaded|slow_down/i;
// An error naming the account's own usage running out is never capacity, even
// if its message also says "overloaded".
export const USAGE_LIMIT_ERROR = /usage_limit_reached|insufficient_quota|usage limit/i;
// A refusal that no retry, refresh or other model can fix: the account itself
// is shut out (Anthropic: an organization that no longer allows OAuth logins).
// Turns the account off at once, as long as the provider has another one.
export const ACCOUNT_DEAD_REFUSAL = /oauth_not_allowed_for_organization|oauth authentication is currently not allowed for this organization/i;
export const MODEL_REFUSAL = /does not have access to (?:the )?model|model_not_found|\bmodel\b.{0,60}?\bnot (?:available|allowed|enabled|permitted|supported)\b/i;
export const OPERATION_REFUSAL = /insufficient (?:permissions?|scopes?|privileges?)|missing (?:required )?(?:scopes?|permissions?)|permission denied for this operation|not (?:allowed|permitted|authorized) to perform this operation/;

// Account errors some upstreams send as 400: a bad key (Gemini: "API key not
// valid", API_KEY_INVALID; others "Incorrect API key") or no money left
// (Anthropic: "Your credit balance is too low"; Cursor usage limits).
export const BAD_KEY_TEXTS = ["api key not valid", "api_key_invalid", "invalid api key", "invalid_api_key", "invalid x-api-key", "incorrect api key"];
export const BILLING_TEXTS = [
  "credit balance", "insufficient_quota", "insufficient balance", "billing_hard_limit_reached",
  "billing account", "billing details", "usage limit reached", "usage limit exceeded",
];

// Error text (lowercased) meaning the upstream didn't answer in time. Whole words
// only: "stall" must not match "install", and a 400 about a bad `timeout`
// parameter is not a timeout. Covers undici cause codes, trae's "trae stream
// timeout" and AbortSignal.timeout's "The operation was aborted due to timeout".
export const TIMEOUT_PATTERN = /\b(timed out|etimedout|und_err_(connect|headers|body)_timeout|(connect|headers|read|request|stream) timeout|aborted due to timeout|stalled?)\b/;
// Error text (lowercased, cause code included) of a fetch that never reached the upstream.
export const NETWORK_PATTERN = /\b(enotfound|econnrefused|econnreset|econnaborted|ehostunreach|enetunreach|eai_again|epipe|und_err_socket|socket hang up|other side closed|fetch failed)\b/;
// Only this much of an error message is classified; bodies can be megabytes.
export const ERROR_CLASS_MAX_TEXT = 8 * 1024;
// A key's stored lastError keeps this much of the upstream error: enough for the
// whole message of a JSON error body, which the dashboard, the logs and an
// all-accounts-locked answer show.
export const LAST_ERROR_MAX_TEXT = 2000;

// Upstream messages (case-insensitive) that describe the request itself, so
// every key of a custom endpoint would refuse it the same way
// (services/sameRequestError.ts): a prompt over the context window, a tool
// schema the upstream rejects, a thinking budget that doesn't fit. Only these,
// and a 413, count toward stopping the account walk; any other 4xx keeps
// trying the next key.
// The prompt is over the context window or the model's token limit. Only these
// name a limit, so only these can stop the walk across different upstreams.
export const SAME_REQUEST_ERROR_LIMIT_PATTERNS = [
  /maximum context length/i,
  /context (?:length|window|limit)s? (?:is |was |has been )?exceed/i,
  /\bexceed(?:s|ed)?\b.{0,40}\bcontext\b/i,
  /\b(?:model|context)\b.{0,30}\btoken limit\b|\btoken limit\b.{0,30}\b(?:model|context)\b/i,
  /input tokens? exceed/i,
  /\b(?:input|request|prompt|payload|body)\s+(?:is\s+)?too (?:long|large)\b/i,
];
// A tool schema the upstream rejects, a thinking budget that doesn't fit.
export const SAME_REQUEST_ERROR_SHAPE_PATTERNS = [
  /input_schema|json schema|invalid schema|function parameters|\btools?(?:\.\d+|\[\d+\])/i,
  /budget_tokens/i,
];
export const SAME_REQUEST_ERROR_PATTERNS = [...SAME_REQUEST_ERROR_LIMIT_PATTERNS, ...SAME_REQUEST_ERROR_SHAPE_PATTERNS];
// Wording of a limit on one key, account, organization or plan, which the
// patterns above can also match ("request too large ... on tokens per min", a
// hosted tool not enabled for this organization): such an error never counts,
// since another key may have room or the feature.
export const SAME_REQUEST_ERROR_KEY_LIMIT = /per (?:min(?:ute)?|hour|day|month)|\b(?:tpm|tpd|rpm|rpd)\b|daily|monthly|in organization|for this (?:key|account)|throttl|please wait|\btier\b|upgrade|your plan|tokens_limit_reached|(?:your|this|the) (?:organi[sz]ation|subscription)/i;
// Only this much of an error body is read when matching those, parse included.
export const SAME_REQUEST_ERROR_MAX_TEXT = 64 * 1024;

// The HTTP status an error event inside a 200 stream stands for, by its `code`,
// `type` or Gemini `status` (lowercased).
export const STREAM_ERROR_STATUS = {
  invalid_request_error: 400, invalid_argument: 400, context_length_exceeded: 400, invalid_prompt: 400,
  authentication_error: 401, invalid_api_key: 401, unauthenticated: 401,
  billing_error: 402, payment_required: 402,
  permission_error: 403, permission_denied: 403,
  not_found_error: 404, model_not_found: 404, not_found: 404,
  request_too_large: 413,
  rate_limit_error: 429, rate_limit_exceeded: 429, too_many_requests: 429, resource_exhausted: 429,
  insufficient_quota: 429, usage_limit_reached: 429, usage_not_included: 429,
  overloaded_error: 503, server_is_overloaded: 503, slow_down: 503, service_unavailable: 503, unavailable: 503,
  timeout_error: 504, deadline_exceeded: 504,
};
// Wording of a used-up allowance in such an error, whatever type it claims
// ("Daily IP request limit reached (10/day)" sent as invalid_request_error).
export const LIMIT_REFUSAL_TEXT = /too many requests|\b(?:requests?|daily|hourly|weekly|monthly|credits?)\b.{0,30}\blimit\b.{0,20}\b(?:reached|exceeded|hit)\b|\blimit (?:reached|exceeded)\b.{0,20}\bper (?:min(?:ute)?|hour|day|month)\b/i;
// Responses error codes about the request itself, which a Responses client
// handles in the stream (Codex compacts on context_length_exceeded).
export const RESPONSES_REQUEST_ERROR_CODES = new Set(["context_length_exceeded", "invalid_prompt", "cyber_policy", "bio_policy"]);

// A final error a client must not retry: header and value (Codex and the
// Anthropic/OpenAI SDKs honour it).
export const SHOULD_RETRY_HEADER = "x-should-retry";
export const SHOULD_RETRY_NO = "false";

// Error type for a retryable error written into a Claude stream after the
// headers went out: Claude Code retries an in-stream error whose text carries
// "type":"overloaded_error" (it treats it as a 529).
export const CLAUDE_RETRYABLE_STREAM_ERROR_TYPE = "overloaded_error";

// `response.failed` error codes for a Responses stream (codex-rs
// codex-api/src/sse/responses_error.rs parse_failed_response). Codex retries a
// code it doesn't know (`retryable`) and backs off on `rateLimited`.
// `invalid_prompt` is final and shows our message as is; `insufficient_quota`
// would show Codex's own fixed text, losing a reset countdown.
export const RESPONSES_STREAM_ERROR_CODES = {
  rateLimited: "rate_limit_exceeded",
  retryable: "server_error",
  final: "invalid_prompt",
};
