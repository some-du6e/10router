<div align="center">
  <img src="https://raw.githubusercontent.com/some-du6e/10router/master/images/10router.png?3" alt="10router Dashboard" width="800"/>
</div>

# 10router

an ai router forked from 9router that puts all your inference under one /v1 endpoint

[![npm](https://img.shields.io/npm/v/10router.svg)](https://www.npmjs.com/package/10router)
[![License](https://img.shields.io/npm/l/10router.svg)](https://github.com/some-du6e/10router/blob/master/LICENSE)

## what it does

- one endpoint
    - point anything at your router's `/v1` and it will try its hardest to figure it out
- format translation
    - it translates that to those other formats and stuff
    - it transforms `/v1/completions (openai) => /v1/messages (anthropic)` for example
- sub multi account
    - burn through multiple accounts at once!
- sub usage tracking
    - see how much you are burning
    - it also exposes a cliproxyapi endpoint so stuff like t3 code see ur usage

## what changed from 9router

a lot of stuff has changed from 9router, including some big changes like removing useless providers that can be just an openai endpoint

the full list is in [10router-vs-9router.md](https://github.com/some-du6e/10router/blob/master/10router-vs-9router.md).



## running

```bash
docker run -p 20128:20128 ghcr.io/some-du6e/10router:latest
```

that makes the dashboard show up at `http://localhost:20128/dashboard` and the api at `http://localhost:20128/v1`.

### from source

```bash
cp .env.example .env
npm install
PORT=20128 NEXT_PUBLIC_BASE_URL=http://localhost:20128 npm run dev
```

for client setup and stuff, see [CLIENT-CONFIGURATION.md](https://github.com/some-du6e/10router/blob/master/CLIENT-CONFIGURATION.md).


## api

just call it as a normal endpoint, no matter the client. theres just a bit more things tho
### your key's budget and spend

```bash
GET http://localhost:20128/v1/key
Authorization: Bearer your-api-key
```

that returns the key's budget, spend, whats left, allowed models and expiry. for more info see [docs/API_KEY_BUDGETS.md](https://github.com/some-du6e/10router/blob/master/docs/API_KEY_BUDGETS.md) 

### managment api

```bash
GET  http://localhost:20128/api/management/v1/me
GET  http://localhost:20128/api/management/v1/client-keys
POST http://localhost:20128/api/management/v1/client-keys     {"name", "allowedModels", "budgetUsd", "expiresAt"}
POST http://localhost:20128/api/management/v1/provider-keys   {"provider", "apiKey", "name", "baseUrl"}
Authorization: Bearer 10r-mgmt-...
```

create your key at the bottom of the api key page, theres more info at [docs/MANAGEMENT_KEYS.md](https://github.com/some-du6e/10router/blob/master/docs/MANAGEMENT_KEYS.md).


## Acknowledgments

- [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) — what inspired 9router
- [9router](https://github.com/decolua/9router) - forked it