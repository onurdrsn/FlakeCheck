# FlakeCheck — Open-Source Flaky Test Detector & Auto-Quarantine Platform

[![FlakeCheck Health](https://flakecheck.onurd.com.tr/api/v1/badge/onurdrsn/FlakeCheck.svg)](https://flakecheck.onurd.com.tr/?utm_source=github&utm_medium=badge&utm_campaign=readme)

Open-source, edge-native alternative to Datadog CI Visibility and BuildPulse for detecting flaky tests, quantifying CI runner waste, and auto-quarantining unreliable tests—available hosted or self-hosted.

[Live Dashboard](https://flakecheck.onurd.com.tr) · [Flaky Test Guides](https://flakecheck.onurd.com.tr/guides) · [OpenAPI 3.1 Docs](https://flakecheck.onurd.com.tr/docs/api) · [Self-Hosting Guide](docs/SELF_HOSTING.md) · [System Status](https://flakecheck.onurd.com.tr/status)

## Product Showcase

### 1. Sectioned CI Reliability Dashboard & Runner Waste Analytics
![FlakeCheck Dashboard & Diagnostic Overview](docs/screenshots/flakecheck-product-1-dashboard.png)

### 2. Multi-Framework Matrix Run Merging, Forensic Evidence & Quarantine
![FlakeCheck Multi-File Matrix Merging & Forensic Timeline](docs/screenshots/flakecheck-product-2-forensics.png)

### 3. Drop-In GitHub Actions CLI Gate & Real-Time Edge Telemetry
![FlakeCheck CLI Release Gate & Edge Microservices Status](docs/screenshots/flakecheck-product-3-cli-status.png)

## Why FlakeCheck?

A flaky test passes and fails on the same code. Teams usually paper over it with retries, which hides the root cause and keeps burning CI minutes. FlakeCheck ingests your existing test reports, scores how flaky each test is, explains *why* it is flaky, and quarantines the worst offenders so pull requests stay green while the tests get fixed.

| Feature | Just Adding Retries | Paid CI SaaS (Datadog / BuildPulse) | FlakeCheck (Open-Source) |
| :--- | :--- | :--- | :--- |
| **Cost** | Hidden CI runner compute bill | Paid per-seat / per-test subscription | Free & MIT-licensed (hosted or self-hosted) |
| **Data Privacy (Local/Self-Hosted)** | Stays local, zero visibility | Logs & reports uploaded to vendor cloud | Offline `--local` mode & self-hosted Workers |
| **Root-Cause Forensics** | None (hides failures) | Basic flakiness tags | 6-class deterministic root cause + Wilson 95% CI |
| **Auto-Quarantine** | Manual skip lists | Paid add-on / limited exports | Built-in lifecycle, graduation & flake exports |
| **Setup Time** | 1 config line | Account, billing & agent setup | 30 seconds (`npx` demo / `--local` check) |

## Quick Start (30 Seconds)

Try the instant offline demo with an embedded multi-framework CI dataset (no account, no config, no network):

```sh
npx @onurdrsn/flakecheck demo
```

Analyze your own local test report without uploading anything:

```sh
npx @onurdrsn/flakecheck analyze ./test-results/junit.xml --local --format junit
```

Formats are auto-detected when `--format` is omitted (`junit`, `ctrf`, `jest`, `vitest`, `playwright`, `pytest`, `mocha`, `go`). Pass `--output table|json|markdown` to choose the output format, or `--fail-on-flake` to exit with code `2` when retries/flakes are detected.

## Supported Frameworks & Core Features

- **Frameworks & Formats:** JUnit XML, CTRF, Jest, Vitest, Playwright, Pytest, Mocha, and Go (`go test -json`)
- **Statistical Detection:** Wilson 95% confidence interval scoring across sliding CI windows and same-commit retries
- **6-Class Root-Cause Forensics:** `timing_race`, `order_dependency`, `network_external`, `shared_state`, `resource_concurrency`, and `environment_diff`
- **CI Waste Analytics:** Tracks wasted runner minutes and estimated USD cost attributable to flaky tests
- **Auto-Quarantine:** Quarantine lifecycle with audit reasons, configurable quarantine policies, and auto-graduation of tests that become stable again
- **Flake Exports:** Export active flakes as CSV, JSON, or Markdown (`flakecheck export --target csv|json|markdown`)
- **CI/PR Reports:** GitHub PR / Markdown / JSON reports, a repository health badge (`/api/v1/badge/:owner/:repo.svg`), and optional GitHub commit status + PR comments for CI webhooks
- **Secret Sanitization:** Automatically masks bearer tokens, JWTs, API keys, and passwords before reporting or storage
- **Dashboard & Accounts:** React dashboard with passwordless email OTP, optional Google/GitHub OAuth, repository tokens, organizations, and audit logs
- **Notifications:** Optional Slack and Discord webhooks plus email digests

## Architecture

FlakeCheck is a pnpm monorepo of four Cloudflare Workers (Hono) that share one Neon PostgreSQL database through Drizzle ORM. Only the Gateway is public-facing; it talks to the other Workers through [service bindings](services/gateway-service/wrangler.jsonc) using typed RPC contracts from `@flakecheck/shared-kernel`.

| Package | Role |
| :--- | :--- |
| [`packages/cli`](packages/cli) | `@onurdrsn/flakecheck` CLI: offline `--local` analysis, report upload, status, quarantine, exports |
| [`packages/shared-kernel`](packages/shared-kernel) | Drizzle schema, RPC interfaces, auth helpers, hashing, sanitization, logging |
| [`services/gateway-service`](services/gateway-service) | Public API (`/api/*`, `/api/v1/*`), auth, rate limiting (Durable Object), React/Vite dashboard and SEO pages served as Worker assets, cron endpoints |
| [`services/ingestion-service`](services/ingestion-service) | Streams and parses test reports, writes runs, tests and attempts |
| [`services/analysis-service`](services/analysis-service) | Flakiness scoring, root-cause classification, CI waste, repository summaries |
| [`services/quarantine-service`](services/quarantine-service) | Quarantine state, policy evaluation, auto-graduation, Slack/Discord notifications |

How a test result flows through the system:

```mermaid
flowchart LR
  CLI["flakecheck CLI / CI job"] -->|"POST /api/ingest + repo token"| GW["gateway-service"]
  UI["Dashboard (React)"] --> GW
  GW -->|"RPC ingestStream()"| ING["ingestion-service"]
  GW -->|"RPC analyzeRun() / calculateSummary()"| ANA["analysis-service"]
  GW -->|"RPC setQuarantine()"| QUA["quarantine-service"]
  ING --> DB[("Neon PostgreSQL")]
  ANA --> DB
  QUA --> DB
  GW --> DB
```

1. The CLI (or a CI webhook) uploads a report to the Gateway, which authenticates the repository token.
2. The Gateway streams the payload to the Ingestion Worker, which parses it and stores the run and its test attempts.
3. The Gateway asks the Analysis Worker to classify the run window and compute flakiness scores, root causes and CI waste.
4. Quarantine decisions are applied through the Quarantine Worker; the CLI and dashboard read the results back through the Gateway.

## Tech Stack & Prerequisites

- **Runtime:** Cloudflare Workers (`nodejs_compat`), Hono, Durable Objects for distributed rate limiting
- **Data:** Neon PostgreSQL via `@neondatabase/serverless` + Drizzle ORM / Drizzle Kit (migrations in [`drizzle/`](drizzle))
- **Frontend:** React + Vite + Tailwind CSS (in `services/gateway-service/web`)
- **Tooling:** TypeScript, Vitest, Wrangler

You need:

- **Node.js** `>= 22.19.0` (Node 24 recommended — it matches Cloudflare Workers Builds and CI)
- **pnpm** `12.30.1` — pinned in `package.json` (`packageManager`); pnpm 12 reads its settings from `pnpm-workspace.yaml`
- A **Neon** PostgreSQL database (connection string with `sslmode=require`)
- A **Cloudflare** account for deployment (`pnpm exec wrangler login`)

## Local Setup

```sh
git clone https://github.com/onurdrsn/FlakeCheck.git
cd FlakeCheck
pnpm install
pnpm build
```

Configure environment variables:

1. Copy `.env.example` to `.env` for local tooling (Drizzle Kit, seed script) and set `DATABASE_URL`.
2. Each Worker reads its local secrets from an untracked `.dev.vars` file next to its `wrangler.jsonc` (`services/<name>-service/.dev.vars`). Use the same keys as in the table below. See [docs/SELF_HOSTING.md](docs/SELF_HOSTING.md#local-devvars-files).

Apply the database schema and start everything:

```sh
make db-migrate   # drizzle-kit migrate (reads DATABASE_URL from the shell, .env, or services/gateway-service/.dev.vars)
make db-seed      # optional: insert one synthetic run (repo: FLAKECHECK_SEED_REPO, default demo/flakecheck)
make dev          # Vite dashboard + all four Workers
```

| Process | Port | Inspector |
| :--- | :--- | :--- |
| Vite dashboard | 5173 (Vite default) | — |
| Gateway Worker | 8787 | 9230 |
| Ingestion Worker | 8788 | 9231 |
| Analysis Worker | 8789 | 9232 |
| Quarantine Worker | 8790 | 9233 |

The Vite dev server proxies `/api` to `FLAKECHECK_GATEWAY_URL` (default `http://127.0.0.1:8787`).

### Environment Variables

Values below are placeholders. In production, set secrets with `wrangler secret put` — never in `wrangler.jsonc`.

| Name | Used by | Required | Purpose |
| :--- | :--- | :--- | :--- |
| `DATABASE_URL` | all four Workers, Drizzle Kit, seed script | Yes | Neon connection string, e.g. `postgresql://<user>:<password>@<host>/<db>?sslmode=require` |
| `JWT_SECRET` | gateway | Yes | Signs session JWTs (`<256-bit-random-secret>`) |
| `FLAKECHECK_PROJECT_TOKENS` | gateway | Yes | JSON map of `owner/name` → SHA-256 digest of the repository token (store digests, not tokens) |
| `PUBLIC_APP_URL` | gateway | For OAuth / links | Public dashboard origin, used for OAuth callbacks, CORS fallback and report links |
| `RESEND_API_KEY` | gateway | For email OTP login | Resend API key for passwordless OTP and digests |
| `RESEND_FROM_EMAIL` | gateway | No | Sender address for OTP and alert emails |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | gateway | No | Google OAuth login |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | gateway | No | GitHub OAuth login |
| `GITHUB_TOKEN` | gateway | No | Posts commit statuses and PR comments for `POST /api/v1/webhooks/ci` |
| `CI_WEBHOOK_SECRET` | gateway | No | When set, CI webhooks must carry a valid HMAC signature + timestamp |
| `CRON_SECRET` / `CRON_SECRET_PREVIOUS` | gateway | For cron jobs | Bearer secret for `/api/v1/internal/cron/*` (previous value allows rotation) |
| `CORS_ORIGINS` | gateway | No | Comma-separated allowed origins (defaults to `PUBLIC_APP_URL`) |
| `SESSION_COOKIE_DOMAIN` | gateway | No | Parent domain for session cookies in split-domain setups |
| `AUTH_TIMING_DEBUG` | gateway | No | `true` logs OTP latency diagnostics; keep off in production |
| `SLACK_WEBHOOK_URL` / `DISCORD_WEBHOOK_URL` | gateway, quarantine | No | Outbound flake and graduation notifications |
| `CRON_API_KEY` | quarantine | For graduation cron | Key for `/cron/graduate` (Bearer, `X-API-Key` or `?key=`) |
| `SERVICE_NAME`, `ENVIRONMENT`, `RATE_LIMIT_*` | all / gateway | Preset | Plain vars already defined in each `wrangler.jsonc` |
| `VITE_GATEWAY_URL` | dashboard build | No | Gateway origin when the dashboard is served from another domain (build-time) |
| `FLAKECHECK_GATEWAY_URL` | `make dev-pages` | No | Vite dev proxy target (default `http://127.0.0.1:8787`) |
| `FLAKECHECK_BASE_URL`, `CRONJOB_API_KEY`, `FLAKECHECK_ENV`, `CRON_TIMEZONE`, `RETENTION_DRY_RUN` | `scripts/cronjob-sync.ts` | For that script | Syncs digest/retention jobs to cron-job.org (`--dry-run` to preview) |

## CLI Usage

Install globally (`npm install -g @onurdrsn/flakecheck`) or run with `npx @onurdrsn/flakecheck <command>`. Full reference: [packages/cli/README.md](packages/cli/README.md) and [HOW-TO-USE.md](HOW-TO-USE.md).

| Command | What it does |
| :--- | :--- |
| `demo [--json]` | Offline demo on an embedded dataset |
| `check <files...>` | Local analysis if unconfigured, ingest + analyze when connected (`--local`, `--remote`, `--fail-on-flake`) |
| `analyze [files...]` | Remote window analysis (`--window <runs>`), or offline with `--local [--format] [--output table\|json\|markdown]` |
| `init` | Write `.flakecheckrc.json` (`--gateway`, `--repo`, `--token`, `--no-verify`) |
| `ingest <files...>` | Upload reports as one run (`--format`, `--commit`, `--branch`, `--run-id`, `--analyze`) |
| `status`, `tests`, `flakes`, `inspect <test>` | Reliability snapshot, test catalog, flake list (filters: `--category`, `--root-cause`, `--min-score`), attempt timeline |
| `quarantine <test>` | `--action add\|remove\|list` with `--reason` |
| `export` | `--target csv\|json\|markdown` with optional `--output <file>` |
| `report` | `--format github-pr\|markdown\|json`, `--output <file>`, `--dashboard <url>` |
| `doctor` | Checks local config, Gateway and backend service health |
| `server` | Prints the dashboard URL |

Global options: `-c, --config <path>` and `--no-color`. Run `flakecheck <command> --help` for every option.

### Drop-In GitHub Actions Example

Copy this step into any GitHub Actions workflow to track flaky tests across CI runs and publish a summary directly to `$GITHUB_STEP_SUMMARY`:

```yaml
- name: Run FlakeCheck
  if: always()
  env:
    FLAKECHECK_TOKEN: ${{ secrets.FLAKECHECK_TOKEN }}
  run: |
    npx --yes @onurdrsn/flakecheck@latest init \
      --gateway https://flakecheck.onurd.com.tr \
      --repo "${{ github.repository }}" \
      --token "$FLAKECHECK_TOKEN"
    npx --yes @onurdrsn/flakecheck@latest ingest ./test-results/junit.xml --format junit
    npx --yes @onurdrsn/flakecheck@latest analyze --window 30 --fail-on-flake
    npx --yes @onurdrsn/flakecheck@latest report \
      --format github-pr \
      --output "$GITHUB_STEP_SUMMARY" \
      --dashboard "https://flakecheck.onurd.com.tr"
```

Create a repository token in the [Live Dashboard](https://flakecheck.onurd.com.tr) and add it as the `FLAKECHECK_TOKEN` repository secret. Self-hosters point `--gateway` at their own Gateway. Ready-made templates for a GitHub composite action, GitLab CI and CircleCI are in [`ci-templates/`](ci-templates).

## Hosted vs. Self-Hosted

- **Hosted Cloud ([flakecheck.onurd.com.tr](https://flakecheck.onurd.com.tr)):** Zero infrastructure to manage—sign in with passwordless email OTP, Google, or GitHub, grab a repository token, and start streaming CI reports in minutes.
- **Self-Hosted:** Run the full stack locally with `make dev` or deploy all four Cloudflare Workers (Gateway, Ingestion, Analysis, Quarantine) against your own Neon PostgreSQL database. See [docs/SELF_HOSTING.md](docs/SELF_HOSTING.md) and [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

## Scripts & Make Targets

Root `package.json` scripts:

| Script | Description |
| :--- | :--- |
| `pnpm build` | Build every package and Worker (Gateway also builds the dashboard and pre-renders SEO pages) |
| `pnpm typecheck` | Build `shared-kernel`, then type-check every workspace |
| `pnpm test` | Build `shared-kernel`, then run Vitest in every workspace |
| `pnpm db:generate` / `db:migrate` / `db:push` | Drizzle Kit generate, migrate, push (`drizzle.config.ts`) |
| `pnpm db:seed` | Insert a synthetic run (`scripts/seed.ts`) |

Run `make help` for all Makefile targets. The main ones:

| Target | Description |
| :--- | :--- |
| `make install` / `build` / `typecheck` / `test` | Same as the pnpm scripts |
| `make dev`, `dev-pages`, `dev-worker`, `dev-ingestion`, `dev-analysis`, `dev-quarantine` | Local development servers |
| `make dry-run` | `wrangler deploy --dry-run` for all four Workers |
| `make deploy` | Build, then deploy ingestion → analysis → quarantine → gateway |
| `make db-generate`, `db-migrate`, `db-push`, `db-seed` | Database commands |
| `make doctor` | Build the CLI and run `flakecheck doctor` |
| `make clean` | Remove `dist/` folders and built dashboard assets |
| `make flakecheck-build`, `flakecheck-update`, `flakecheck-commit`, `flakecheck-push`, `flakecheck-publish` | CLI release helpers |

## Testing

```sh
pnpm test                                            # all workspaces
pnpm --filter @flakecheck/analysis-service test      # a single workspace
pnpm typecheck
```

Tests use Vitest and live in each workspace's `tests/` folder. Gateway and Ingestion tests that use Node APIs are type-checked with their own `tests/tsconfig.json`, so Worker source code stays free of Node types. CI (`.github/workflows/ci.yml`) runs install, typecheck, test, build and offline CLI smoke tests on Node 24.

## Deployment (Cloudflare Workers)

1. **Migrate the database** (against a Neon branch first):
   ```sh
   DATABASE_URL='postgresql://<user>:<password>@<host>/<db>?sslmode=require' make db-migrate
   ```
2. **Set secrets** for each Worker (see the table above), for example:
   ```sh
   printf '%s' '<value>' | pnpm exec wrangler secret put DATABASE_URL --config services/ingestion-service/wrangler.jsonc
   printf '%s' '<value>' | pnpm exec wrangler secret put JWT_SECRET --config services/gateway-service/wrangler.jsonc
   ```
3. **Validate**, then **deploy** leaf Workers before the Gateway, because the Gateway's service bindings must point at existing Workers:
   ```sh
   make dry-run
   make deploy   # ingestion → analysis → quarantine → gateway
   ```

The committed `wrangler.jsonc` files contain the hosted instance's routes (`*.onurd.com.tr`); self-hosters must change them to their own domains. The Gateway also defines `staging` and `production` environments (`--env`). Scheduled jobs run through external HTTP calls, not Cloudflare Cron Triggers—see [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) for cron-job.org setup, rollbacks and post-deploy checks.

## Troubleshooting

- **`Multiple versions of pnpm specified` in GitHub Actions:** don't pass `version` to `pnpm/action-setup`; the version comes from `packageManager` in `package.json`.
- **pnpm settings are ignored:** pnpm 12 does not read the `"pnpm"` field in `package.json`. Overrides, `allowBuilds` and release-age settings belong in `pnpm-workspace.yaml`.
- **`DATABASE_URL points to the local placeholder` / `DATABASE_URL is required`:** Drizzle commands need a reachable Neon URL in the shell, `.env`, or `services/gateway-service/.dev.vars`.
- **`/api/analyze`, `/api/summary` fail locally:** the Gateway was started alone (`make dev-worker`). Use `make dev` so the Ingestion, Analysis and Quarantine Workers are running.
- **`CRON_API_KEY is not configured on the server`:** set `CRON_API_KEY` on the Quarantine Worker before calling `/cron/graduate`.
- **Unexpected Node version errors:** the repo requires Node `>= 22.19.0` (`engines.node`).

## Project Structure

```text
.
├── packages/
│   ├── cli/                 # @onurdrsn/flakecheck CLI
│   └── shared-kernel/       # schema, RPC contracts, auth, sanitization
├── services/
│   ├── gateway-service/     # public API + dashboard (web/) + SEO pages
│   ├── ingestion-service/
│   ├── analysis-service/
│   └── quarantine-service/
├── drizzle/                 # SQL migrations
├── scripts/                 # seed, cron-job.org sync, deploy/SEO checks
├── ci-templates/            # GitHub Action, GitLab CI, CircleCI templates
├── docs/                    # self-hosting, deployment and other guides
├── drizzle.config.ts
├── Makefile
└── pnpm-workspace.yaml
```

## Contributing

Issues and pull requests are welcome. Before opening a PR, make sure these pass locally:

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build
```

## License

[MIT](LICENSE)
