# @onurdrsn/flakecheck

[![npm version](https://img.shields.io/npm/v/@onurdrsn/flakecheck.svg?style=flat-square)](https://www.npmjs.com/package/@onurdrsn/flakecheck)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square)](https://opensource.org/licenses/MIT)

Official command-line interface (CLI) for **FlakeCheck** — the open-source CI test reliability platform that detects flaky tests, quantifies runner waste, and automates quarantine.

---

## 🚀 Quick Start (No Account Required)

### Instant Offline Demo

Run a deterministic multi-framework flake analysis on an embedded dataset (Playwright, Jest, pytest, Go) with zero configuration and no network calls:

```bash
npx @onurdrsn/flakecheck demo
```

### Analyze a Local Test Report

Inspect any local report file or glob directly on your machine without creating an account or uploading data:

```bash
npx @onurdrsn/flakecheck analyze ./test-results/junit.xml --local --format junit
```

Formats are auto-detected when `--format` is omitted (`junit`, `ctrf`, `jest`, `vitest`, `playwright`, `pytest`, `mocha`, `go`). Choose output with `--output table|json|markdown` or exit `2` on detected retries with `--fail-on-flake`.

### Installation

```bash
npm install -g @onurdrsn/flakecheck
```

---

## 🛠️ Connected CI Commands

### Initialize Repository Configuration

Connect your project to the FlakeCheck Gateway (hosted at `https://flakecheck.onurd.com.tr` or self-hosted). Create `.flakecheckrc.json` in your project root:

```bash
flakecheck init \
  --gateway https://flakecheck.onurd.com.tr \
  --repo owner/repo-name \
  --token <YOUR_PROJECT_TOKEN>
```

> **Note:** Generate your repository project token from the FlakeCheck Web Dashboard under **Account Settings**.

---

### Ingest Test Reports

Stream test execution output directly to FlakeCheck. Automatically detects current Git commit and branch:

```bash
# JUnit XML (Jest, Vitest, Pytest, Go, Maven, Gradle)
flakecheck ingest ./test-results/*.xml --format junit

# Jest / Vitest (JSON output)
flakecheck ingest ./jest-results.json --format jest

# Playwright Test
flakecheck ingest ./playwright-report.json --format playwright

# Go Test JSON
flakecheck ingest ./go-test.json --format go
```

You can also explicitly pass git metadata in non-standard environments:

```bash
flakecheck ingest ./results.xml --format junit --commit <GIT_SHA> --branch <BRANCH_NAME>
```

---

### Analyze Repository Window

Run deterministic classification across recent CI runs stored in FlakeCheck:

```bash
# Pretty terminal output with classification breakdown
flakecheck analyze

# Inspect a larger window
flakecheck analyze --window 50

# Output raw JSON for pipeline automation
flakecheck analyze --json

# Fail CI pipeline (exit 2) if flakes are detected
flakecheck analyze --fail-on-flake
```

---

### Generate CI & Pull Request Reports

Generate formatted Markdown reports with status badges and metrics:

```bash
flakecheck report --format github-pr --output "$GITHUB_STEP_SUMMARY" --dashboard https://flakecheck.onurd.com.tr
```

---

### Diagnostic Health Check

Verify local configuration, gateway reachability, and backend microservice health:

```bash
flakecheck doctor
```

---

### Manage Flakes & Quarantine

Inspect and quarantine active flaky tests:

```bash
# Table or JSON output
flakecheck flakes
flakecheck flakes --format json

# Quarantine / graduate a test
flakecheck quarantine <testId> --action add --reason "Under investigation"
flakecheck quarantine <testId> --action remove
```

---

## ⚙️ Configuration File (`.flakecheckrc.json`)

The `flakecheck init` command creates a local `.flakecheckrc.json` file in your repository (only needed for connected Gateway commands; `demo` and `analyze --local` do not require it):

```json
{
  "gatewayUrl": "https://flakecheck.onurd.com.tr",
  "repo": "owner/repository",
  "token": "fc_xxxxxxxxxxxxxxxxxxxxxxxx"
}
```

---

## 📄 License

MIT © [Onur Dursun](https://github.com/onurdrsn)
