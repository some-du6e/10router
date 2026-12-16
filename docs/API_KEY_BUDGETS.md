# API key budgets, model limits and expiry

The client API keys 10router issues (Endpoint page → API Keys) can each carry
three optional limits:

| Limit | Field | What happens when it's hit |
|---|---|---|
| Spend budget, in USD, over the key's lifetime or since its last reset | `budgetUsd` | `402`, before any upstream call |
| Model allowlist | `allowedModels` | `403` for a model not on the list |
| Expiry date | `expiresAt` | `401` once the date has passed |

A key with none of them set works exactly as keys did before limits existed.

## Setting limits

In the dashboard, set them when you create the key (Create Key asks which
models it can use, and won't create it until you pick some or choose "Every
model"), or later with the tune icon on a key's row. A key with no model
limit shows an amber "Every model" badge on its row. Or call the keys API
(dashboard login required):

```bash
curl -X PUT http://localhost:20128/api/keys/<id> \
  -H 'Content-Type: application/json' \
  -d '{"budgetUsd": 2000, "allowedModels": ["claude-opus-5-5"], "expiresAt": "2027-01-01T00:00:00Z"}'
```

- `budgetUsd`: a number of dollars, 0 or more. `null` removes the budget. A
  budget of 0 refuses everything.
- `allowedModels`: an array of model ids, aliases or combo names. `null` or `[]`
  allows every model.
- `expiresAt`: any date `Date` can parse, stored as ISO 8601. `null` removes it.
- `resetSpend: true`: starts the key back at $0 against its budget.
- `holderView`: what the key's holder may see; see [What the key holder
  sees](#what-the-key-holder-sees).

`POST /api/keys` takes the same fields (all but `resetSpend`) with `name`, so a
key can be created with its limits.
Invalid values get a `400` with the reason, and nothing is saved.

**Top up** a key by raising its budget. **Reset spend** records the key's
current lifetime spend as a baseline (`spendOffsetUsd`, `spendResetAt`) and
counts against the budget only what it spends after that. Usage history is
never deleted, so the spend view and the usage page still show everything the
key ever spent.

## How spend is counted

Spend is the `cost` 10router already records for each request in
`usageHistory`, from the pricing table (Dashboard → Pricing), the same number
the usage page shows. Each key keeps a running total (`apiKeys.spentUsd`,
`requestCount`, `lastUsedAt`) that is updated in the same transaction as the
usage row, so the request path reads one row and never sums history. Migration
005 seeds the totals from existing history, and a restore from backup rebuilds
them. A backup carries the totals, so a key restored onto another install
(without its history) keeps what it spent.

`spent = spentUsd - spendOffsetUsd`. A request is refused when
`spent >= budgetUsd`.

### Caveats

- **Overshoot.** The check runs before a request starts; its cost is known
  only when it ends. Requests already in flight when the key reaches its budget
  finish and are charged, so a key can end up over its budget by what those
  requests cost. There is no reservation of budget for in-flight requests.
  For example: a $2,000 key has spent $1,999. Claude Code starts 8 subagents at
  once, each a long Opus request that ends up costing about $5. All 8 pass the
  check (spent $1,999 < $2,000), so the key finishes at about $2,039, and only
  the next request gets the 402. The overshoot is bounded by how many requests
  run at once times what each costs.
- **Streams cut short: a time floor.** When a stream ends before the
  provider's final usage (the client hangs up or presses Esc, the upstream
  stalls or drops), the upstream is dropped about half a second later and the
  request is charged an estimate whose output is the largest of: the output
  the provider reported so far (not Anthropic's `output_tokens: 1`
  placeholder), what visibly streamed, and **150 output tokens per second**
  the stream ran: from the upstream's first byte (so the wait before the first
  byte, prefill, isn't billed; executors that read ahead, like Codex's, start
  when their response arrived) to the cut. When the stall watchdog ends a
  stream, the floor stops at the last byte the upstream sent, so the silent
  window isn't billed as generation. The floor
  exists because thinking can be hidden (`display: "omitted"`), and a model
  thinking for 30 seconds streams nothing visible: without it, an early Esc
  would make a long generation nearly free. The floor never goes above the
  output cap sent upstream (`max_tokens`, `max_output_tokens`,
  `max_completion_tokens`, Gemini's `maxOutputTokens`), which a translator may
  set higher than the client asked (Claude raises it for tools or a thinking
  budget), and never below what the provider reported or visibly streamed.
  Completed streams are charged exactly what the provider reports, however
  long they ran. A stream cut before its first byte pays for its input only.
  Set `STREAM_ABORT_FLOOR_TPS` to change the rate (`0` turns the floor off).
  This applies to every key, so the usage page counts cut-short requests the
  same way.
- **Non-streaming requests cut short.** A client that hangs up on a
  non-streaming request while it is upstream is charged the same kind of
  estimate: its input, plus the time floor from when that attempt was sent
  (a JSON upstream generates its whole answer before it replies), or, when the
  upstream was answering as a stream (a provider set to always stream), from
  its first byte. Only an attempt still in flight counts: a hang-up while
  10router backs off before retrying a 5xx, prepares the request (Codex
  downloading images; Vertex, Zed or MiMo fetching a token; Qoder exchanging
  its access token; Zed or Qoder fetching a model catalog), or refreshes a
  token costs nothing, and after a token refresh the floor starts at the
  retry. GitHub Copilot's own requests to `/responses` and `/v1/messages`
  count as the attempt. Once the reply is being read, work an executor does
  inside it (Kiro's repair retry) doesn't change that. Executors that buffer
  the whole answer and report a hang-up as an error (Cursor, Trae) are
  charged from when their attempt was sent, streaming or not, and those that
  wrap the reply (Windsurf, Qoder, Devin CLI) pass the hang-up on rather than
  ending it as a short answer. A reply that just ends when the client leaves,
  leaving nothing to answer with, is charged the same way, once.
- **Opt-in: drain to the real usage.** With `STREAM_DRAIN_MAX_MS` set (it is
  `0`, off, by default), a key with a budget whose client hangs up keeps the
  upstream running: 10router closes the client's stream at once but reads the
  upstream (discarding it) until the final usage arrives, then charges exactly
  that. It ends at `STREAM_DRAIN_MAX_MS` or the stall timeout, and then charges
  the floor estimate above. It is off by default because every Esc would then
  run the whole generation upstream (the owner's quota and rate limits, and up
  to that long of an open connection), which costs too much under load.
- **The estimate, when there is no real usage.** Input is what the provider
  reported (Anthropic sends it at the start), else an estimate from the request
  body: about 4 characters per token for ASCII, one token per non-ASCII
  character (CJK, emoji), and a flat 1,600 tokens per base64 image or file
  rather than its text; other inline files (PDF, audio, text) are estimated
  from their decoded size. Output is described above: what the provider
  reported, what streamed (text, thinking and tool-call arguments, weighed the
  same way), and the time floor. A stream cut off before anything came back
  still pays for its input. A cut-short request is recorded as an error, not a
  success. Context from an earlier turn that the provider keeps
  (`previous_response_id`) isn't in the request body, so it can't be estimated
  when an upstream sends no usage. The usage 10router shows the client when an
  upstream reports none (the estimated `completion_tokens` in the final chunk)
  weighs text the same way, so CJK and emoji now count about one token per
  character there too.
- **Upstreams that send no usage.** A non-streaming request that 10router
  fetches as a stream (a provider or endpoint set to always stream) and whose
  stream reports no usage is charged the same estimate, instead of nothing. On
  the official OpenAI provider, streams ask for the usage chunk
  (`stream_options.include_usage`), so they report it.
- **Fast mode and priority tiers are dropped.** The budget counts standard
  prices, and fast mode (`speed: "fast"`) or a priority/flex tier
  (`service_tier`) bill a multiple the pricing table doesn't have, so a key
  with a budget sends its requests without those two fields.
- **Only priced requests cost anything.** A request whose model has no price
  in the pricing table, and endpoints that don't record usage (images, speech,
  transcription, web search and fetch, video), cost $0 against the budget. They
  are still refused once the budget is used up, and still bound by the
  allowlist and expiry.
- **Require API key.** With "Require API key" off, a client can send no key at
  all and skip every limit. Turn it on for keys you hand out. A key that is
  sent is always checked, in any of the places clients put it:
  `Authorization: Bearer`, `x-api-key`, `x-goog-api-key` or `?key=`.
- **Claude's built-in web search.** When a Claude client uses the built-in
  `web_search` tool on a provider without native search, 10router answers it
  with a side call to `/v1/search` using the same key. With an allowlist, add
  the search provider (for example `tavily`) to the list, or that side call is
  refused and the search goes to the model's provider instead.
- **Rate-limit hold.** A request held open while its provider's limit resets
  is checked again before each retry, so a key that runs out of budget or
  expires during the wait gets its error instead of the retry. With "Require
  API key" on, a key that is disabled or deleted during the wait ends the hold
  with a 401.

## Model allowlist matching

A requested model is allowed when:

- it is a plain model id on the list (case and a trailing context window like
  `[1m]` are ignored);
- a bare id on the list (`claude-opus-5-5`) matches that model from any
  provider (`cc/claude-opus-5-5`). A provider-prefixed entry (`cc/claude-opus-5-5`)
  matches only that provider, and not the bare id, which can route to any
  provider;
- it is a model alias named on the list exactly as it is spelled, or one whose
  target is allowed;
- it is a combo named on the list exactly as it is spelled, or one whose every
  member is allowed (for a fusion combo, its judge too).

Combos and aliases are routed by their exact name, so their case matters:
with `team-a` on the list, a separate combo or alias named `Team-A` is not
named by it, and its members or target are checked instead. A combo nested
more than 4 deep (the requested one counts as 1) is never routed, so it
neither needs nor gives permission.

Provider aliases count as the provider (`cc/x` and `claude/x` are the same
entry). A bare id matches one level only: `claude-opus-5-5` allows
`cc/claude-opus-5-5`, but `cc/x` on the list does not allow `openrouter/cc/x`.
The capacity adapter (Settings → Capacity adapter) never routes an allowlisted
key to a model outside its list. An auto combo for an allowed bare id keeps
every provider whose own name for the model is that id (case, dots and a
provider path aside: `kr/claude-opus-5.5`, `or/anthropic/claude-opus-5-5`),
but a provider matched only through a leading `openai-` (`ctso/openai-gpt-x`
for `gpt-x`) stays in only when the list allows its full id or has a bare
`openai-gpt-x`. When none is left, the bare id routes as if no auto combo had
formed (on the Codex ingress, a 403 `model_not_allowed`).

The dashboard's models field adds bare ids only, so a key keeps every
provider serving each model, and its auto combos stay whole. A
provider-prefixed entry (typed by hand, or added by the older picker) limits
the key to that provider and shrinks the auto combo to it.

On the Codex ingress (`/backend-api/codex`), a `cx/<id>` entry also lets the
client send the bare `<id>`: the ingress routes a bare id that such a key may
not use straight to Codex as `cx/<id>`, and that is what the list checks. On
`/v1` the bare id stays refused, since it can route to any provider.

`GET /v1/models`, `GET /v1/models/{kind}`, the Codex catalog
(`/backend-api/codex/models`) and the Gemini list (`/v1beta/models`), called
with an allowlisted key, list only the models it may use, and
`GET /v1/models/{id}` answers 404 for the rest. Video jobs sent as multipart
have no readable model, so an allowlisted key can't create them. Polling an
existing video job checks only expiry.

A model allowed by a bare id is listed under that id only, never under the
provider ids behind it. For Codex this matters: with `model_catalog_url` set,
Codex matches its configured `model` (a provider id like `cx/gpt-5.5`) against
the catalog exactly, and wouldn't find it. So the dashboard's Codex setup
writes `model_catalog_url` only when the key's catalog lists the configured
models under the ids it writes (and the installed Codex is 0.166 or newer). It
checks the key picked in the dashboard, so that's only right when Codex logs in
with that same router key. An alias isn't listed under its own name, so a
model set to an alias gets no line either. For
a key allowed a model by its bare id it leaves the line out (unless the
configured ids are the bare names themselves), and Codex keeps
its own model list, as before the catalog: GPT models keep Codex's own
settings, but other models (Claude, for one) don't get the `apply_patch` tool
with such a key yet.

The line is written when Codex settings are applied, so after changing a key's
allowlist, apply them again on the CLI Tools page (or delete the
`model_catalog_url` line from `~/.codex/config.toml`). A line written for the
old allowlist stays otherwise, and Codex runs a model it can no longer find
there on generic settings.

## Error bodies

On `/v1/messages` (Anthropic format):

```json
{"type":"error","error":{"type":"billing_error","message":"This API key's budget is used up: it has spent $2000.13 of its $2000.00 budget. Ask its owner to raise the budget or reset its spend."}}
```

Everywhere else (OpenAI format):

```json
{"error":{"message":"This API key's budget is used up: …","type":"insufficient_quota","code":"key_budget_exceeded"}}
```

| Limit | Status | OpenAI `type` / `code` | Anthropic `type` |
|---|---|---|---|
| Budget | 402 | `insufficient_quota` / `key_budget_exceeded` | `billing_error` |
| Model | 403 | `permission_error` / `model_not_allowed` | `permission_error` |
| Expiry | 401 | `authentication_error` / `key_expired` | `authentication_error` |

402 rather than 429: a used-up budget doesn't clear by waiting, and the OpenAI
and Anthropic SDKs retry 429s on their own. OpenRouter answers 402 for spent
credit, and Anthropic's API uses 402 for `billing_error`.

## Checking your own key: `GET /v1/key`

The person holding a key can see its own limits and spend, like OpenRouter's
`GET /api/v1/key`. It answers only about the key on the request.

```bash
curl http://localhost:20128/v1/key -H "Authorization: Bearer $KEY"
```

```json
{
  "data": {
    "name": "Opus key",
    "label": "sk-abc12***",
    "is_active": true,
    "limit": 2000,
    "usage": 412.37,
    "limit_remaining": 1587.63,
    "budget_exhausted": false,
    "lifetime_usage": 412.37,
    "usage_reset_at": null,
    "requests": 1840,
    "last_used_at": "2026-11-07T10:12:03.000Z",
    "allowed_models": ["claude-opus-5-5"],
    "expires_at": "2027-01-01T00:00:00.000Z",
    "expired": false,
    "created_at": "2026-11-01T09:00:00.000Z"
  }
}
```

`limit`, `limit_remaining` are `null` for a key with no budget. `x-api-key`
works in place of `Authorization: Bearer`. Every answer carries
`holder_view`, and leaves out what the key's owner hid (next section).

## The key holder page: `/key`

Someone you gave a key to can open `/key` on your router, paste the key and see
its budget as one big bar, whether it's running low or used up, and
copy-paste setup for Claude Code, Codex and other OpenAI-compatible apps,
limited to the models the key may use. The page needs no dashboard login: the
key is the credential, checked through `GET /v1/key` and `GET /v1/models`.

The key stays in the tab's memory only: nothing is stored, and a reload asks
for it again. A link can carry it in the fragment, `/key#key=sk-…`, which
browsers never send to the server; the page reads it once and wipes it from
the address bar.

## What the key holder sees

Each key has a `holderView`, set in the Limits dialog ("What the key holder
sees") or through the keys API:

```json
{ "budget": "percent", "hide": ["name", "requests"] }
```

- `budget`: `dollars` (everything, as before), `percent` (the share left, never
  a dollar amount), `status` (one word: `ok`, `low`, `exhausted`, `uncapped`)
  or `hidden` (nothing but whether it's used up, since a refused request says
  that anyway).
- `hide`: parts to leave out. `name`, `requests` and `last_used` drop
  `name`, `requests` and `last_used_at`; `expiry` drops `expires_at`;
  `low_warning` and `models` only change the page. `allowed_models` is always
  sent, because `GET /v1/models` lists the same models and setup needs them.

The server applies it, not the page: `GET /v1/key` drops the hidden fields,
and with the budget not in dollars it drops `limit`, `usage`,
`limit_remaining` and `lifetime_usage`, adding `budget_status` (and, for
`percent`, `limit_used_fraction`), so an OpenRouter-style client doesn't read
a missing `limit` as "no budget". Refusals follow it too: the `402` names the
dollar amounts only with `dollars`, and an expired key's `401` leaves out the
date when `expiry` is hidden.

Keys created in the dashboard start with dollars, the name, the expiry and
the Models tile, and hide the low warning, request count and last use. Keys
made before the setting existed, by a management key, or with
`"holderView": null` have none and show everything, so nothing already
reading their `GET /v1/key` loses a field.

## Dashboard

Each key row shows spent / budget / remaining with a progress bar (amber from
80%, red when used up), its request count, when it was last used, and badges
for a model allowlist or expiry. The spend icon opens spend per day for the
last 30 days, spend by model, and the latest requests.

The dashboard's own test calls through `/v1` (model tests, endpoint tests) use
an active key without limits when there is one, so they don't spend someone's
budget or get refused by their allowlist.
