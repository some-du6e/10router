# Antigravity TODO

Source review: 2026-11-30. This records the static audit, implemented fixes, and remaining work. No authenticated provider test was performed.

## Account safety takes priority

Google's [Antigravity terms, section 6](https://antigravity.google/terms) explicitly prohibit third-party software accessing the service, including Antigravity OAuth, and state that this can result in suspension or termination. The [official FAQ](https://antigravity.google/docs/faq) also says wrapping `agy` inside third-party applications and automated account rotation are unsupported under consumer plans. Matching the official client's OAuth settings or headers does not remove that risk. The compatibility tasks below are research findings, not a recommendation that copying CLIProxyAPI makes consumer OAuth safe.

- [ ] Preserve Antigravity-client inference through 10router with multiple accounts, as Karim clarified. Do not disable inference or turn this into a usage-only provider. Compatibility fixes do not establish Google approval of pooling or guarantee against account restrictions.

### Official CLI artifact check

Downloaded the official Linux x64 CLI 1.5.20 on 2026-11-30, using the manifest host linked directly by `https://antigravity.google/cli/install.sh`. Archive SHA-512 matched the manifest:

```text
18f3e9fde2aa605762b1b0950915fa6675ec19c2fbc207119ef20b1e8ff02ff6a85e5c7b90e3db44004127dc32bd0b5da717284624d339b7c559a143a30f2f4c
```

Static inspection only; no login, credential access or authenticated provider calls. The binary contains the same Antigravity OAuth client ID used here and in CLIProxyAPI, the `aicode` scope URL, and both production and daily Cloud Code hosts. It also contains protobuf definitions naming both `tier_id` and its JSON name `tierId`, plus `ide_type` and `ideType`. Consequently, spelling differences alone do not prove our payload is invalid. Embedded strings do not establish which scopes, host, metadata or PKCE settings a particular login actually sends. Do not claim a complete wire-level match from this inspection.

Download: `https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.20-6722198040346624/linux-x64/cli_linux_x64.tar.gz`.

### Authentication flow follow-up

The [official authentication guide](https://antigravity.google/docs/install?tab=cli) documents a unified session across App, CLI, IDE extensions and SDK. Locally, `agy` first checks the native OS keyring for a saved token profile, then starts browser sign-in if needed. Over SSH it prints an authorization URL and accepts the authorization code shown by the browser. `/logout` clears the shared saved authentication profiles. Personal Google OAuth and business/Cloud authentication are distinct options.

Our dashboard instead generates state, opens a browser login, validates relayed callbacks against that state in `oauthCallbackBinding.ts`, exchanges the code on the server, and saves credentials in 10router's SQLite database. The original Antigravity handler generated PKCE material without sending it. The patched handler now uses S256 PKCE. Direct disassembly of the official auth URL builder confirms an actual call to `S256ChallengeFromVerifier`; this conclusion no longer rests on strings alone.

The official CLI's `--help` ran successfully; no login was initiated. Runtime route selection remains unverified; the direct static trace below resolves the implemented consumer scopes and S256 challenge generation.

Correction to the proxy research item below: `src/lib/oauth/providers/index.js` imports `open-sse/index.js` specifically to install environment-proxy support. Plain `fetch` in the provider is therefore not proof that environment proxies are bypassed. Check per-connection routing and cancellation separately.

## Remove the legacy Gemini CLI provider

- [ ] Remove `gemini-cli` from provider selection, OAuth connect flows, model listings, usage polling and request routing. Keep Gemini API-key and Vertex providers.
- [ ] Inventory existing connections, combo entries, aliases and saved defaults that reference `gemini-cli`. Show an actionable reconnect/remap message; do not silently delete credentials or relabel Gemini CLI refresh tokens as Antigravity tokens. They use different OAuth clients.
- [ ] Remove unused Gemini CLI executors, OAuth services, constants and translators after checking which helpers Antigravity still uses. Regenerate the registry index and update affected snapshots, docs and tests.
- [ ] Independently verify the README's Gemini CLI shutdown date before repeating it as fact. Removal is requested regardless; product consolidation does not prove OAuth grants are interchangeable.

## Fix Antigravity OAuth and onboarding

- [x] Check and align requested scopes. The official CLI consumer scope builder appends `aicode` and `openid` to the five shared scopes. Added both here. Existing grants need a fresh sign-in to obtain newly requested scopes.
- [ ] Align project discovery and onboarding endpoints with the current protocol. CLIProxyAPI uses `daily-cloudcode-pa.googleapis.com` for both; this repo's OAuth registry uses `cloudcode-pa.googleapis.com`, while inference uses daily.
- [ ] Validate endpoint-specific metadata and payloads against current upstream behavior. CLIProxyAPI sends `{ metadata: { ideType: "ANTIGRAVITY" } }` for discovery, and `tier_id` with `ide_type`, `ide_version`, `ide_name` for onboarding. Here both calls use numeric client metadata and onboarding sends `tierId`. Do not assume these spellings are equivalent.
- [x] Finish project discovery/onboarding before reporting a usable connection. The old `postExchange` swallowed discovery failures and started onboarding only when a project already existed, without awaiting it or saving the final onboarding project. Setup now awaits discovery, starts onboarding only when needed, polls its operation with GET and persists the final project. Discovery/onboarding failures reject setup. CLIProxyAPI onboards when discovery returns no project and requires a nonempty final project ID. Surface failures, keep retry possible, and preserve existing credentials during failed reauth.
- [ ] Accept and trim supported project response shapes. CLIProxyAPI handles `cloudaicompanionProject`, `projectId`, and `project`, as strings or objects with `id`. Match tier selection deliberately: default allowed tier, then current tier, then a validated fallback; this repo currently falls back to `legacy-tier`, upstream to `free-tier`.
- [ ] Route token exchange, user info, discovery and onboarding through the intended proxy configuration, with deadlines, cancellation and bounded response bodies. The provider module currently uses plain `fetch`; CLIProxyAPI uses a configured HTTP client and bounds auth responses.
- [ ] Consolidate or retire the duplicate `src/lib/oauth/services/antigravity.js` implementation after checking callers. Its `connect()` previously generated state without checking the callback. Added state validation and S256 PKCE to this legacy path too. Audit the active dashboard flow separately, preserving its existing callback-binding guarantees.
- [ ] Add focused regression coverage for scopes, discovery without a project, onboarding completion and errors, final project persistence, proxy routing, cancellation and failed reauth. Run required suites and typecheck in GitHub Actions.

## Improve request handling

- [ ] Replace model-list-only allowance reporting with the current quota-summary data model after validating the live contract. Official CLI 1.5.20 contains `RetrieveUserQuotaSummary`, `fetchRetrieveUserQuotaSummary`, `FetchQuotaStatusFromAICode`, and `shadowModeAICodeFetchQuotaStatus`, as well as `/v1internal:retrieveUserQuotaSummary`. Response types include groups, buckets, model availability and banked resets; bucket fields include window, reset time, remaining amount/fraction and disabled status. This verifies implemented support, not which backend a given account currently selects.
- [ ] Stop treating synthetic `total: 1000` as an actual request/token entitlement. `getAntigravityUsage` invents this base from a fraction. Preserve percentage-only reporting where no absolute allowance is provided, and distinguish missing remaining quota from an explicit zero.
- [ ] Remove the hardcoded usage model allowlist or derive it from the current catalog. New models and shared allowance groups must not disappear merely because they are absent from `importantModels`.
- [ ] Verify inference route selection against the current official client rather than assuming daily Cloud Code is its only backend. CLI 1.5.20 contains `GenerateStream`, `openStreamGenerateContentWithOptions`, `GenerateContentFromAICode`, `GenerateContentFromBusinessAICode`, and `GenerateContentFromGateway`, plus `aicode.googleapis.com`. Our executor only builds Cloud Code `generateContent` / `streamGenerateContent` URLs. Exact routing conditions and wire requests are not established by function names alone.
- [ ] Preserve actual upstream thinking signatures and reasoning/tool history across translated turns. Replace reliance on the hardcoded fallback signature with replay scoped to account, model and conversation. Handle token refresh, parallel agents and conversation forks without mixing state.
- [ ] Coordinate retries with account selection. The registry permits six 429 retries inside the executor before the outer loop checks quota and rotates accounts. CLIProxyAPI leaves credential retry rounds to its central coordinator. Avoid repeatedly retrying an exhausted account.
- [ ] Audit errors inside HTTP 200 bodies and SSE events, interrupted streams and completion detection against CLIProxyAPI. Commit replay state only after a valid completed response; preserve usage and error reporting.
- [ ] Keep existing quota filtering, reset-time handling and strike-breaker behavior covered while changing retries. Update the changelog for implemented user-facing changes.

## Upstream evidence

CLIProxyAPI `main` inspected during this review. The repository head observed at the start of the comparison was `dbe641f286a489ecb39e3c041c554371e6add864`; links below follow `main` and may change.

- [OAuth client, scopes and endpoints](https://github.com/router-for-me/CLIProxyAPI/blob/main/internal/auth/antigravity/constants.go)
- [Token exchange, project discovery and onboarding](https://github.com/router-for-me/CLIProxyAPI/blob/main/internal/auth/antigravity/auth.go)
- [Login callback state validation and completion requirements](https://github.com/router-for-me/CLIProxyAPI/blob/main/sdk/auth/antigravity.go)
- [Credential refresh and signature grant handling](https://github.com/router-for-me/CLIProxyAPI/blob/main/internal/runtime/executor/antigravity_executor_auth.go)
- [Execution and stream handling](https://github.com/router-for-me/CLIProxyAPI/blob/main/internal/runtime/executor/antigravity_executor_execute.go)
- [Reasoning replay](https://github.com/router-for-me/CLIProxyAPI/blob/main/internal/runtime/executor/antigravity_reasoning_replay.go)

Both projects use Antigravity's same OAuth client ID and standard authorization-code exchange. The inspected CLIProxyAPI authorization URL and exchange do not use PKCE. Its Antigravity login remains a distinct implementation; it does not establish that Gemini CLI refresh tokens can be reused.

## Direct disassembly evidence

Recovered the Go 1.20+ pclntab at file offset `0x18cd7d0` and the relocated module text base `0x763c080` from the official ELF. Mapped call targets to function names, rather than inferring behavior from embedded strings. Addresses below are image-relative virtual addresses for the SHA-512-verified CLI 1.5.20 artifact above.

- `authclient.buildAuthCodeURL` at `0x9ab8b60` calls `oauth2.S256ChallengeFromVerifier` at instruction `0x9ab8ba9`, then `Config.AuthCodeURL` at `0x9ab8da7`.
- CLI `auth.getOauthParams` at `0x9ad40a0` explicitly selects the existing Antigravity client ID for `consumer`, with a separate GCP client. `auth.getScopesByAuthMethod` at `0x9ad4260` walks the five base scopes and appends `aicode` and `openid` when absent for the consumer path.
- `CodeAssistClient.GenerateStream` at `0x9a1e800` calls `ccpa.BuildRequest` then `openStreamGenerateContentWithOptions`. That function calls `useAICodePredictionFlow`; the latter at `0x9a21400` reads `USE_AICODE`, parses a nonempty value as a boolean, otherwise checks the prediction-flow flag and missing-scope cooldown. Do not infer that all sessions use AICode merely because the implementation exists.
- `CodeAssistClient.fetchRetrieveUserQuotaSummary` at `0x9a55b80` obtains the project, constructs a request, and calls `doRequestAndUnmarshal` with the exact method string `retrieveUserQuotaSummary` at `0x9a55cd0`. After success it conditionally starts `fetchRetrieveUserQuotaSummary.gowrap1`, which calls `runAICodeQuotaSummaryShadowEval`. Thus the inspected path fetches Cloud Code summary first; AICode evaluation here is a conditional background comparison.
- `CodeAssistClient.OnboardUser` at `0x9a52480` starts onboarding, then uses `constructResourceURL` and `doGetAndUnmarshal` to poll the returned operation. The old 10router path instead posted onboarding repeatedly.

Confirmed fixes in this branch: S256 PKCE, consumer scopes, awaited operation polling and final project persistence, stale connection-probe metadata, usage project normalization/fallback, and legacy callback-state validation. The focused local setup suite passes 9 tests. GitHub Actions runs the broader regression, snapshot and type checks.

Still open: implementing and displaying full quota-summary groups/windows/credits, complete native Antigravity request fidelity across account switches, and scope-safe reasoning replay. The audit does not certify complete protocol parity or ban protection. In particular, the earlier proposal to treat an absent quota fraction as unknown needs protobuf-presence verification: proto3 JSON may omit a legitimate zero.
