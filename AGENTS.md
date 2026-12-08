# AGENTS.md — instructions for coding agents

Tool-agnostic rules for any coding agent working in this repository. Read fully before changing
anything.

## What this project is

`chatwoot-max-gateway` is a standalone **Node.js/TypeScript** service bridging a **MAX**
messenger bot (max.ru Bot API) with **Chatwoot** through Chatwoot's **API channel**. It does
not fork or modify Chatwoot.

- Design decisions and their reasons: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). It is the
  contract. If your task conflicts with it, stop and report — do not silently deviate.
- Milestones and acceptance criteria: [docs/PLAN.md](docs/PLAN.md).
- Facts confirmed against live MAX/Chatwoot: [docs/VERIFIED.md](docs/VERIFIED.md).

Data flow:

- **Inbound** (MAX → Chatwoot): update arrives by webhook or long polling → normalized →
  contact/conversation resolved → `incoming` message created. Processed synchronously; the
  webhook is acknowledged only after Chatwoot accepted the message.
- **Outbound** (Chatwoot → MAX): `message_created` webhook → HMAC verified → queued per
  recipient → sent with retries → failure is made visible to the agent in Chatwoot.

## Commands

```bash
npm install
npm run dev          # tsx watch
npm run build
npm start
npm test             # vitest
npm run lint
npm run typecheck
npm run format
npm run format:check
npm run max:check    # live smoke check of the MAX client (needs MAX_TOKEN in .env)
npm run max:unsubscribe  # remove the bot's MAX webhook subscription(s); manual only (D4)
npm run probe:max    # live MAX probe, writes raw captures to .tmp/probe/ (personal data, never commit)
npm run probe:chatwoot  # live Chatwoot probe against a test inbox
```

## Definition of Done (every change)

1. `npm run format:check`, `npm run lint`, `npm run typecheck`, `npm test`, `npm run build` —
   all pass.
2. Behavior you changed is covered by a test. Delivery semantics (dedup, retries, ordering,
   failure marking) always get a test.
3. Docs updated when behavior or configuration changed (`README.md`, `docs/*`, `.env.example`).
4. The milestone's "Готово, когда" criteria in PLAN.md are met, or you state which are not.

## Conventions

- TypeScript strict, no `any`; `unknown` + narrowing (zod) at every external boundary.
- ESM only, `.js` extensions in relative imports.
- Dependency rule: `src/core` imports only `src/types.ts` and client interfaces. `src/max` and
  `src/chatwoot` never import each other or `src/core`.
- MAX ids (`user_id`, `chat_id`) are int64: keep them as **strings** end to end. Never
  `Number()`/`parseInt` them. MAX timestamps are milliseconds.
- MAX errors: branch on `code`, never on `message`. Some methods return HTTP 200 with
  `success:false` — the client must surface that as an error.
- Chatwoot auth header is `api-access-token` (hyphens), never `api_access_token`: reverse proxies drop underscored headers.
- Every `fetch` has a timeout.
- Log via `pino`. Never log tokens, secrets, request bodies, message text, or file URLs with
  their query string.
- New env var: add to `src/config.ts`, `.env.example`, and the table in ARCHITECTURE.md together.
- Payload shapes for MAX come from the OpenAPI schema (`max-messenger/api-schema`) and the real
  fixtures in `test/fixtures/max/`. Do not invent fields from memory.

## Do not

- Do not modify or fork Chatwoot.
- Do not add a database or a durable queue. State is Chatwoot plus an in-memory/Redis KV.
- Do not add the official MAX SDK or any bot framework (see D2).
- Do not set `NODE_EXTRA_CA_CERTS` or disable TLS verification (see D3).
- Do not delete a MAX webhook subscription automatically (see D4).
- Do not add other messengers, group chats, or backlog features unless the task says so.
- Do not commit secrets, `.env`, `dist/`, `node_modules/`.
- Do not add dependencies without stating why the platform or an existing one is not enough.

## Live services

Unit tests cannot confirm real MAX or Chatwoot behavior. Anything marked **[проверить]** in
ARCHITECTURE.md is unconfirmed: implement the stated fallback, and never claim a feature works
live unless it is recorded in `docs/VERIFIED.md`. The bot token lives only in a local `.env`.
