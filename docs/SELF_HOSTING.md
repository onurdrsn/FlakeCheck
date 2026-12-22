# FlakeCheck Self-Hosting & Developer Guide

This guide covers architecture, local development, environment variables, secrets, authentication setup, deployment, and verification for running FlakeCheck locally or on your own Cloudflare Workers + Neon PostgreSQL infrastructure.

For staging/production rollout details and scheduled jobs via `cron-job.org`, also see [DEPLOYMENT.md](DEPLOYMENT.md).

---

## Architecture & Monorepo Layout

```text
CI reports
    │
    ▼
Gateway Worker ── Service Bindings ── Ingestion Worker ── Neon PostgreSQL
    │                                  Analysis Worker ────┘
    │                                  Quarantine Worker ──┘
    │
    ├── REST API
    ├── React dashboard (Static Assets)
    └── flakecheck CLI
```

The monorepo is organized as follows:

```text
packages/
  shared-kernel/       Drizzle schema, hashes, sanitization, signatures, RPC types
  cli/                 flakecheck executable (@onurdrsn/flakecheck)
services/
  ingestion-service/   Streaming JUnit/CTRF/Jest/Vitest/Playwright/pytest/Mocha/Go parsers and DB writer
  analysis-service/    Immutable sliding-window classification and waste calculations
  quarantine-service/  Quarantine lifecycle, graduation, skip-list artifacts, Cron
  gateway-service/     Authenticated REST API and React dashboard
```

The Workers intentionally use `drizzle-orm/neon-http`. Inserts are idempotent and chunked at 500 rows; a later chunk can fail after earlier chunks have committed, and the response reports that partial-batch failure.

---

## Requirements

- **Node.js** 22.19.0 or newer (Node 24 recommended, matching Cloudflare Workers Builds)
- **pnpm** 12.30.1 (pinned via `packageManager` in `package.json`)
- **Cloudflare Wrangler** 4 for local Workers dev and deployment
- **Neon PostgreSQL** database with the shared schema applied

---

## Local Development

```sh
pnpm install
pnpm run build
pnpm run typecheck
pnpm run test
```

The same workflows are available through the `Makefile`:

```sh
make install
make build
make test
make typecheck
make dev
```

`make dev` starts the Vite dashboard and all four local Workers in parallel, so Gateway service bindings are available during dashboard use:

| Process | Port | Wrangler Inspector Port |
|---|---:|---:|
| Vite dashboard | 5173 | — |
| Gateway Worker | 8787 | 9230 |
| Ingestion Worker | 8788 | 9231 |
| Analysis Worker | 8789 | 9232 |
| Quarantine Worker | 8790 | 9233 |

Use `make dev-pages` for only the Vite dashboard or `make dev-worker` for only the Gateway. If the Gateway is started alone, calls to `/api/analyze`, `/api/summary`, and other binding-backed routes fail because the local Analysis, Ingestion, and Quarantine Workers are not running.

Each local Worker uses a separate Wrangler inspector port (`9230`–`9233`) so concurrent `workerd` processes do not collide on the default `9229`.

Database commands (`make db-migrate`, `make db-push`, and `make db-seed`) read `DATABASE_URL` from the shell first, then the root `.env`, and finally `services/gateway-service/.dev.vars`. For a real database, prefer an explicit command such as `DATABASE_URL='postgresql://...' make db-migrate`; the committed local `.dev.vars` value is only a development placeholder.

### Local CLI Build & Linking

Build and invoke the local CLI binary without publishing:

```sh
pnpm --filter @onurdrsn/flakecheck run build
node packages/cli/dist/index.js --help
```

To point the local binary at your local Gateway:

```sh
node packages/cli/dist/index.js init \
  --gateway http://localhost:8787 \
  --repo owner/repo-name \
  --token "$FLAKECHECK_TOKEN"
node packages/cli/dist/index.js doctor
```

If `flakecheck` is linked globally, rebuild after changing the CLI:

```sh
pnpm --filter @onurdrsn/flakecheck run build
pnpm link --global ./packages/cli
flakecheck doctor
```

---

## Environment Variables, `.dev.vars`, and Cloudflare Secrets

Workers need a Neon connection string:

```text
DATABASE_URL=postgresql://user:password@ep-example.us-east-2.aws.neon.tech/flakecheck?sslmode=require
```

The Gateway requires `FLAKECHECK_PROJECT_TOKENS`, a JSON object mapping each canonical repository to the SHA-256 digest of its API token. Store digests, never plaintext tokens:

```json
{
  "acme/payments": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
}
```

Gateway authentication and notification secrets:

- `JWT_SECRET` — signs 30-day Secure, HttpOnly session cookies
- `RESEND_API_KEY` and `RESEND_FROM_EMAIL` — five-minute, single-use passwordless OTP delivery
- `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` — optional Google OAuth login
- `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` — optional GitHub OAuth login
- `PUBLIC_APP_URL` — deployed dashboard/Gateway origin used for OAuth callbacks
- `SLACK_WEBHOOK_URL` and `DISCORD_WEBHOOK_URL` — optional outbound alert webhooks

These values are Cloudflare secrets, not source configuration.

### Split-Domain Deployments

If the dashboard and Gateway use different domains:

- `VITE_GATEWAY_URL` — Pages build variable set to the Gateway origin (e.g. `https://api.example.com`). Embedded at build time, so changing it requires a new deployment.
- `CORS_ORIGINS` — Gateway variable set to the dashboard origin (e.g. `https://app.example.com`); comma-separated for multiple origins.
- `SESSION_COOKIE_DOMAIN` — shared parent domain for sibling subdomains (e.g. `.example.com`) so login cookies reach the API.
- `PUBLIC_APP_URL` — dashboard origin so OAuth redirects back to the dashboard.

### Local `.dev.vars` Files

For local Wrangler development, each Worker has its own ignored `.dev.vars` file next to its `wrangler.jsonc`:

```text
services/gateway-service/.dev.vars
services/ingestion-service/.dev.vars
services/analysis-service/.dev.vars
services/quarantine-service/.dev.vars
```

The Gateway file contains `DATABASE_URL`, `FLAKECHECK_PROJECT_TOKENS`, `JWT_SECRET`, Resend/OAuth settings, `PUBLIC_APP_URL`, and Slack/Discord webhook keys. The other three files contain `DATABASE_URL` and `SERVICE_NAME`. Replace all local placeholders before connecting to real services, and keep `.dev.vars` files out of version control.

Copy `.env.example` for local tooling. Do not commit a populated `.env`; production values belong in Cloudflare Secrets.

### Setting Cloudflare Secrets

```sh
printf '%s' 'postgresql://...' | pnpm exec wrangler secret put DATABASE_URL --config services/ingestion-service/wrangler.jsonc
printf '%s' 'postgresql://...' | pnpm exec wrangler secret put DATABASE_URL --config services/analysis-service/wrangler.jsonc
printf '%s' 'postgresql://...' | pnpm exec wrangler secret put DATABASE_URL --config services/quarantine-service/wrangler.jsonc
printf '%s' 'postgresql://...' | pnpm exec wrangler secret put DATABASE_URL --config services/gateway-service/wrangler.jsonc
printf '%s' '{"acme/payments":"<sha256-token-digest>"}' | pnpm exec wrangler secret put FLAKECHECK_PROJECT_TOKENS --config services/gateway-service/wrangler.jsonc
```

For authenticated CLI commands, create `.flakecheckrc.json` with `flakecheck init`; it is repository-scoped and should not be committed. The CLI token is sent only to the Gateway as `X-FlakeCheck-Token`.

---

## Passwordless OTP (Resend) & Google/GitHub OAuth Setup

1. Create a Resend API key and verify the sender domain.
2. Set `RESEND_API_KEY`, `RESEND_FROM_EMAIL`, `JWT_SECRET`, and `PUBLIC_APP_URL` as Gateway Worker secrets.
3. Register Google and/or GitHub OAuth applications with callbacks:
   - `https://<gateway-host>/api/auth/google/callback`
   - `https://<gateway-host>/api/auth/github/callback`
4. Set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GITHUB_CLIENT_ID`, and `GITHUB_CLIENT_SECRET` as Gateway Worker secrets, then deploy the Gateway.
5. Clients request an OTP via `POST /api/auth/otp/request`; the code expires after 300 seconds and is invalidated after one successful use. Verification at `POST /api/auth/otp/verify` requires Terms and Privacy acceptance and returns only a Secure, HttpOnly session cookie.

Auth and account routes:

- `POST /api/auth/otp/request` and `POST /api/auth/otp/verify`
- `GET /api/auth/google` and `GET /api/auth/github`
- `DELETE /api/account/delete`
- `/terms` and `/privacy`

Sessions are never written to `localStorage` or `sessionStorage`.

---

## Deployment

Build all packages and Workers before deployment:

```sh
make build
make deploy
```

`make deploy` deploys all four Workers in dependency order (Ingestion, Analysis, Quarantine, Gateway). Validate configuration without uploading with:

```sh
make dry-run
```

Database lifecycle commands:

```sh
make db-generate   # or pnpm db:generate
make db-migrate    # or pnpm db:migrate
make db-push       # or pnpm db:push (development only)
make db-seed       # or pnpm db:seed (requires DATABASE_URL; optional FLAKECHECK_SEED_REPO)
```

The Gateway Worker serves the compiled React SPA from `services/gateway-service/public`. Its Service Bindings target the ingestion, analysis, and quarantine Worker names defined in `services/gateway-service/wrangler.jsonc`.

For staging/production environments and `cron-job.org` scheduled jobs, see [DEPLOYMENT.md](DEPLOYMENT.md).

---

## Verification Commands

Run the full production readiness check suite:

```sh
pnpm install
pnpm run build
pnpm run typecheck
pnpm run test
make dry-run
```

The test suite covers streaming parsers, sanitization, signature normalization, identity hashing, deterministic classifier precedence, waste formulas, chunk writers, quarantine graduation, repository-scoped auth, Gateway routes, and CLI contracts (including offline `demo` and `analyze --local`).
