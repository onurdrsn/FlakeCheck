/**
 * Embedded synthetic dataset for `flakecheck demo`.
 *
 * Models a realistic monorepo CI matrix: 6 recent commits on `main`, each run on two
 * runners (ubuntu-22.04 + macos-14) = 12 pipeline runs, with Playwright, Jest, pytest
 * and Go suites. Everything is static so the demo is fully offline and deterministic.
 *
 * History notation (one char per run, oldest → newest, order: c1-ubuntu, c1-macos, c2-ubuntu, ...):
 *   P = passed   F = failed   R = failed, then passed on automatic retry   S = skipped
 */

export type DemoFramework = 'playwright' | 'jest' | 'pytest' | 'go';

export interface DemoRunner {
  readonly env: string;
  readonly setupDurationMs: number;
  readonly costPerMinuteUsd: number;
}

export interface DemoTest {
  readonly framework: DemoFramework;
  readonly file: string;
  readonly suite: string;
  readonly name: string;
  readonly durationMs: number;
  readonly history: string;
  readonly error?: string;
}

export const DEMO_REPO = 'acme/storefront';
export const DEMO_BRANCH = 'main';

export const DEMO_COMMITS: readonly string[] = [
  '3f9a1c2e7b4d6a8f0c1e2d3b4a5f6e7d8c9b0a1f',
  '8b2e4d6f1a3c5e7092b4d6f8a1c3e5f7092b4d6f',
  'c41d7e9a2b5f8c1d4e7a0b3c6d9e2f5a8b1c4d7e',
  '5e8a1d4c7f0b3e6a9d2c5f8b1e4a7d0c3f6b9e2a',
  'a7c0e3f6b9d2a5c8e1f4b7d0a3c6e9f2b5d8a1c4',
  'e2f5a8c1d4b7e0a3f6c9d2b5e8a1f4c7d0b3e6a9',
];

/** GitHub-hosted runner list prices: Linux $0.008/min, macOS $0.08/min */
export const DEMO_RUNNERS: readonly DemoRunner[] = [
  { env: 'ubuntu-22.04 · node20 · py3.12 · go1.22', setupDurationMs: 74_000, costPerMinuteUsd: 0.008 },
  { env: 'macos-14 · node20 · py3.12 · go1.22', setupDurationMs: 118_000, costPerMinuteUsd: 0.08 },
];

/** Fixed timeline anchor so the dataset never depends on the wall clock. */
export const DEMO_START = Date.UTC(2026, 11, 14, 9, 0, 0);

export const DEMO_TESTS: readonly DemoTest[] = [
  // ── Playwright ─────────────────────────────────────────────────────────────
  {
    framework: 'playwright', file: 'e2e/checkout.spec.ts', suite: 'checkout', name: 'applies discount code at payment step',
    durationMs: 21_400, history: 'PPRPPPRPPPPR',
    error: "TimeoutError: locator.click: Timeout 5000ms exceeded.\n  waiting for locator('[data-test=apply-coupon]') to be visible",
  },
  {
    framework: 'playwright', file: 'e2e/search.spec.ts', suite: 'search', name: 'renders product grid snapshot',
    durationMs: 14_800, history: 'PFPFPFPFPFPF',
    error: 'Error: Screenshot comparison failed: 1423 pixels (ratio 0.02) are different. Font hinting differs from baseline.',
  },
  { framework: 'playwright', file: 'e2e/auth.spec.ts', suite: 'auth', name: 'redirects to dashboard after OAuth login', durationMs: 9_600, history: 'PPPPPPPPPPPP' },
  { framework: 'playwright', file: 'e2e/cart.spec.ts', suite: 'cart', name: 'persists items across reloads', durationMs: 7_900, history: 'PPPPPPPPPPPP' },

  // ── Jest ───────────────────────────────────────────────────────────────────
  {
    framework: 'jest', file: 'src/api/payments.test.ts', suite: 'PaymentsClient', name: 'retries webhook delivery on 5xx',
    durationMs: 3_200, history: 'PPRPPPPRPPPP',
    error: 'FetchError: request to https://sandbox.payments.test/v1/webhooks failed, reason: socket hang up (ECONNRESET)',
  },
  {
    framework: 'jest', file: 'src/cache/session.test.ts', suite: 'SessionStore', name: 'evicts expired sessions',
    durationMs: 1_150, history: 'PPPPFFPPFFPP',
    error: 'expect(received).toBe(expected)\n  Expected: 0\n  Received: 2\n  jest.spyOn(clock, "now") mock not reset between tests',
  },
  { framework: 'jest', file: 'src/utils/currency.test.ts', suite: 'formatCurrency', name: 'formats negative values', durationMs: 40, history: 'PPPPPPPPPPPP' },
  { framework: 'jest', file: 'src/utils/slug.test.ts', suite: 'slugify', name: 'strips diacritics', durationMs: 25, history: 'PPPPPPPPPPPP' },

  // ── pytest ─────────────────────────────────────────────────────────────────
  {
    framework: 'pytest', file: 'tests/test_orders.py', suite: 'TestOrders', name: 'test_concurrent_checkout_reserves_stock',
    durationMs: 6_300, history: 'PPPRPPPPRPPP',
    error: 'psycopg.errors.DeadlockDetected: deadlock detected\nDETAIL: Process 4182 waits for ShareLock on transaction 99812',
  },
  {
    framework: 'pytest', file: 'tests/test_reports.py', suite: 'TestReports', name: 'test_generate_monthly_pdf',
    durationMs: 18_700, history: 'PPPPPRPPPPPR',
    error: "[gw2] node down: Not properly terminated\nworker 'gw2' crashed while running test_generate_monthly_pdf (exit code 137, SIGKILL)",
  },
  {
    framework: 'pytest', file: 'tests/test_legacy_import.py', suite: 'TestLegacyImport', name: 'test_import_csv_v1_schema',
    durationMs: 2_100, history: 'PPPPPPPPFFFF',
    error: 'AssertionError: expected 12 columns, got 11 (column "vat_rate" missing)',
  },
  { framework: 'pytest', file: 'tests/test_users.py', suite: 'TestUsers', name: 'test_create_user_hashes_password', durationMs: 310, history: 'PPPPPPPPPPPP' },
  { framework: 'pytest', file: 'tests/test_storage.py', suite: 'TestStorage', name: 'test_s3_multipart_upload', durationMs: 0, history: 'SSSSSSSSSSSS' },

  // ── Go ─────────────────────────────────────────────────────────────────────
  {
    framework: 'go', file: 'internal/queue/worker_test.go', suite: 'github.com/acme/storefront/internal/queue', name: 'TestWorkerPool_DrainOnShutdown',
    durationMs: 4_800, history: 'PPRPPPPPRPPP',
    error: 'panic: test timed out after 30s\n  running tests: TestWorkerPool_DrainOnShutdown (30s)',
  },
  { framework: 'go', file: 'internal/api/health_test.go', suite: 'github.com/acme/storefront/internal/api', name: 'TestHealthHandler', durationMs: 12, history: 'PPPPPPPPPPPP' },
  { framework: 'go', file: 'internal/pricing/tax_test.go', suite: 'github.com/acme/storefront/internal/pricing', name: 'TestVATRounding', durationMs: 8, history: 'PPPPPPPPPPPP' },
];
