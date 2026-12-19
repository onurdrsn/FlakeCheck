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

| Feature | Just Adding Retries | Paid CI SaaS (Datadog / BuildPulse) | FlakeCheck (Open-Source) |
| :--- | :--- | :--- | :--- |
| **Cost** | Hidden CI runner compute bill | Paid per-seat / per-test subscription | Free & MIT-licensed (hosted or self-hosted) |
| **Data Privacy (Local/Self-Hosted)** | Stays local, zero visibility | Logs & reports uploaded to vendor cloud | Offline `--local` mode & self-hosted Workers |
| **Root-Cause Forensics** | None (hides failures) | Basic flakiness tags | 6-class deterministic root cause + Wilson 95% CI |
| **Auto-Quarantine** | Manual skip lists | Paid add-on / limited exports | Built-in lifecycle, graduation & skip-list exports |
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

## Drop-In GitHub Actions Example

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

Create a repository token in the [Live Dashboard](https://flakecheck.onurd.com.tr) and add it as the `FLAKECHECK_TOKEN` repository secret.

## Hosted vs. Self-Hosted

- **Hosted Cloud ([flakecheck.onurd.com.tr](https://flakecheck.onurd.com.tr)):** Zero infrastructure to manage—sign in with passwordless email OTP, Google, or GitHub, grab a repository token, and start streaming CI reports in minutes.
- **Self-Hosted:** Run the full stack locally with `make dev` or deploy all four Cloudflare Workers (Gateway, Ingestion, Analysis, Quarantine) against your own Neon PostgreSQL database. See [docs/SELF_HOSTING.md](docs/SELF_HOSTING.md) and [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

## Supported Frameworks & Core Features

- **Frameworks & Formats:** JUnit XML, CTRF, Jest, Vitest, Playwright, Pytest, Mocha, and Go (`go test -json`)
- **Statistical Detection:** Wilson 95% confidence interval scoring across sliding CI windows and same-commit retries
- **6-Class Root-Cause Forensics:** `timing_race`, `order_dependency`, `network_external`, `shared_state`, `resource_concurrency`, and `environment_diff`
- **CI Waste Analytics:** Tracks wasted runner minutes and estimated USD cost attributable to flaky tests
- **Auto-Quarantine & Exports:** Quarantine lifecycle with graduation rules and skip-list exports in CSV, JSON, and Markdown
- **Secret Sanitization:** Automatically masks bearer tokens, JWTs, API keys, and passwords before reporting or storage
