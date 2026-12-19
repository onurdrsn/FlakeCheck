import { describe, expect, it } from 'vitest';
import {
  aggregateTestsCatalog,
  filterFlakeItems,
  filterTestsCatalog,
  renderDoctorReport,
  renderFlakesReport,
  renderIngestReport,
  renderInspectReport,
  renderQuarantineActionReport,
  renderQuarantineListReport,
  renderRemoteAnalysisReport,
  renderStatusReport,
  renderTestsReport,
  resolveTestTargetFromCatalog,
} from '../src/remote-report.js';
import { createPalette, renderBar, renderError, renderSparkline, renderTable } from '../src/terminal.js';

describe('renderRemoteAnalysisReport', () => {
  it('renders rich summary, category, recent runs, deduplicated flakes table, and quarantine actions', () => {
    const output = renderRemoteAnalysisReport({
      repo: 'acme/storefront',
      gatewayUrl: 'https://flakecheck.onurd.com.tr',
      window: 30,
      analysis: {
        runId: 'run-abc123456789',
        windowSize: 30,
        runsAnalyzed: 6,
        attemptsAnalyzed: 120,
        classifiedCount: 20,
        flakesFound: 2,
        cleanCount: 18,
        breakdown: {
          PROVEN_FLAKE: 1,
          SUSPECTED_FLAKE: 1,
          INSUFFICIENT_DATA: 18,
        },
        latestRun: {
          id: 'run-abc123456789',
          branch: 'main',
          commitSha: '933bca6deadbeef',
          createdAt: '2026-12-20T00:00:00Z',
        },
      },
      summary: {
        healthScore: 98,
        wasteSeconds: 95,
        wasteUsd: 0.0127,
        totalRuns: 6,
        totalAttempts: 120,
        recentRuns: [
          {
            id: 'run-abc123456789',
            branch: 'main',
            commitSha: '933bca6deadbeef',
            totalAttempts: 20,
            passedAttempts: 18,
            failedAttempts: 2,
          },
        ],
      },
      flakes: [
        {
          testId: 'fc_dup_1',
          category: 'PROVEN_FLAKE',
          confidence: 100,
          filePath: 'e2e/checkout.spec.ts',
          suiteName: 'checkout',
          testName: 'applies coupon',
          evidence: {
            flakinessScore: 85,
            failCount: 2,
            sampleSize: 12,
            confidenceInterval: { low: 0.04, high: 0.42 },
            rootCause: 'timing_race',
            remediation: 'Replace fixed sleeps with deterministic waits.',
          },
        },
        // Duplicate older row for the same testId must be deduplicated.
        {
          testId: 'fc_dup_1',
          category: 'SUSPECTED_FLAKE',
          confidence: 50,
          filePath: 'e2e/checkout.spec.ts',
          suiteName: 'checkout',
          testName: 'applies coupon',
          evidence: { flakinessScore: 40, rootCause: 'unknown' },
        },
        {
          testId: 'fc_env_2',
          category: 'ENVIRONMENT_SENSITIVE',
          confidence: 90,
          filePath: 'tests/grid.spec.ts',
          suiteName: 'grid',
          testName: 'matches snapshot',
          evidence: {
            flakinessScore: 75,
            failCount: 3,
            sampleSize: 6,
            confidenceInterval: { low: 0.19, high: 0.81 },
            rootCause: 'environment_diff',
            remediation: 'Pin TZ=UTC and fonts across runners.',
          },
        },
      ],
    });

    expect(output).toContain('FlakeCheck Analysis');
    expect(output).toContain('acme/storefront (main)');
    expect(output).toContain('commit 933bca6');
    expect(output).toContain('Health Score');
    expect(output).toContain('98/100');
    expect(output).toContain('Active Flakes');
    expect(output).toContain('Runner Waste');
    expect(output).toContain('1m 35s across 6 runs');
    expect(output).toContain('Estimated Cost');
    expect(output).toContain('$0.01 across 6 runs');
    expect(output).toContain('Category Distribution');
    expect(output).toContain('Recent Runs');
    expect(output).toContain('run-abc1');
    expect(output).toContain('Detected Flaky Tests');
    expect(output).toContain('fc_dup_1');
    expect(output).toContain('WILSON 95% CI');
    expect(output).toContain('4%–42%');
    expect(output).toContain('timing_race');
    expect(output).toContain('environment_diff');
    expect(output).toContain('Recommended Quarantine Actions');
    expect(output).toContain('$ flakecheck quarantine fc_dup_1 --action add --reason "PROVEN_FLAKE: timing_race"');
    expect(output).toContain('$ flakecheck quarantine fc_env_2 --action add --reason "ENVIRONMENT_SENSITIVE: environment_diff"');
    // Verify deduplication: fc_dup_1 appears only once in quarantine actions.
    expect(output.match(/flakecheck quarantine fc_dup_1/g)?.length).toBe(1);
    expect(output).toContain('Dashboard: https://flakecheck.onurd.com.tr');
  });

  it('explains insufficient history when fewer than 3 runs exist (single-run INSUFFICIENT_DATA)', () => {
    const output = renderRemoteAnalysisReport({
      repo: 'onurdrsn/ATS-Analyzer',
      gatewayUrl: 'https://flakecheck.onurd.com.tr',
      window: 30,
      analysis: {
        runId: 'bdd14affdc49a7f012f89e73cd5b5770',
        windowSize: 30,
        runsAnalyzed: 1,
        attemptsAnalyzed: 521,
        classifiedCount: 521,
        flakesFound: 0,
        cleanCount: 521,
        breakdown: { INSUFFICIENT_DATA: 521 },
        latestRun: { id: 'bdd14affdc49a7f0', branch: 'master', commitSha: '933bca6' },
      },
      summary: {
        healthScore: 100,
        wasteSeconds: 0,
        wasteUsd: 0,
        totalRuns: 1,
        totalAttempts: 521,
        recentRuns: [
          { id: 'bdd14affdc49a7f0', branch: 'master', commitSha: '933bca6', totalAttempts: 521, passedAttempts: 521, failedAttempts: 0 },
        ],
      },
      flakes: [],
    });

    expect(output).toContain('1 run · 521 attempts');
    expect(output).toContain('Category Distribution');
    expect(output).toContain('INSUFFICIENT_DATA');
    expect(output).toContain('100%');
    expect(output).toContain('Insufficient history (1/3 runs)');
    expect(output).toContain('No flakes detected yet — ingest at least 3 distinct runs');
    expect(output).toContain('Recent Runs');
  });

  it('degrades gracefully when summary is null and flakes list is empty', () => {
    const output = renderRemoteAnalysisReport({
      repo: 'acme/api',
      gatewayUrl: 'https://flakecheck.onurd.com.tr',
      window: 10,
      analysis: {
        classifiedCount: 12,
        flakesFound: 0,
        runsAnalyzed: 5,
      },
      summary: null,
      flakes: [],
    });

    expect(output).toContain('Health Score');
    expect(output).toContain('100/100');
    expect(output).toContain('Runner Waste');
    expect(output).toContain('0ms across 5 runs');
    expect(output).toContain('$0.00 across 5 runs');
    expect(output).toContain('All evaluated tests in this window are deterministic and stable.');
  });
});

describe('renderFlakesReport', () => {
  it('renders deduplicated active flakes table and quarantine commands', () => {
    const output = renderFlakesReport({
      repo: 'acme/storefront',
      gatewayUrl: 'https://flakecheck.onurd.com.tr',
      items: [
        {
          testId: 'fc_1',
          category: 'PROVEN_FLAKE',
          filePath: 'e2e/cart.spec.ts',
          suiteName: 'cart',
          testName: 'adds item',
          evidence: {
            flakinessScore: 85,
            failCount: 2,
            sampleSize: 10,
            confidenceInterval: { low: 0.06, high: 0.51 },
            rootCause: 'timing_race',
            remediation: 'Use deterministic waits.',
          },
        },
        {
          testId: 'fc_1',
          category: 'SUSPECTED_FLAKE',
          filePath: 'e2e/cart.spec.ts',
          suiteName: 'cart',
          testName: 'adds item',
          evidence: { flakinessScore: 40, rootCause: 'unknown' },
        },
      ],
    });

    expect(output).toContain('FlakeCheck Active Flakes');
    expect(output).toContain('1 active flake');
    expect(output).toContain('WILSON 95% CI');
    expect(output).toContain('6%–51%');
    expect(output).toContain('timing_race');
    expect(output).toContain('$ flakecheck quarantine fc_1 --action add --reason "PROVEN_FLAKE: timing_race"');
    expect(output.match(/flakecheck quarantine fc_1/g)?.length).toBe(1);
    expect(output).toContain('Dashboard: https://flakecheck.onurd.com.tr');
  });

  it('renders clean message when there are no active flakes', () => {
    const output = renderFlakesReport({
      repo: 'acme/clean',
      gatewayUrl: 'https://flakecheck.onurd.com.tr',
      items: [],
    });

    expect(output).toContain('0 active flakes');
    expect(output).toContain('No active flakes detected for acme/clean.');
    expect(output).toContain('Dashboard: https://flakecheck.onurd.com.tr');
  });
});

describe('renderIngestReport', () => {
  it('renders multi-file ASCII summary table, git context, totals, and next step hint', () => {
    const output = renderIngestReport({
      repo: 'onurdrsn/ATS-Analyzer',
      format: 'junit',
      runId: 'bdd14affdc49a7f012f89e73cd5b5770',
      branch: 'master',
      commitSha: '933bca6deadbeef',
      totalAttempts: 342,
      files: [
        { file: 'test-result/ats-api.xml', runId: 'bdd14affdc49', attempts: 0 },
        { file: 'test-result/ats-job-fetcher.xml', runId: 'bdd14affdc49', attempts: 128 },
        { file: 'test-result/ats-web.xml', runId: 'bdd14affdc49', attempts: 54 },
        { file: 'test-result/contracts.xml', runId: 'bdd14affdc49', attempts: 160 },
      ],
    });

    expect(output).toContain('FlakeCheck Ingest Summary');
    expect(output).toContain('onurdrsn/ATS-Analyzer');
    expect(output).toContain('342');
    expect(output).toContain('branch=master commit=933bca6');
    expect(output).toContain('test-result/contracts.xml');
    expect(output).toContain('bdd14aff');
    expect(output).toContain('Next: flakecheck analyze --window 30');
  });
});

describe('renderQuarantine reports', () => {
  it('renders add and remove action blocks', () => {
    const added = renderQuarantineActionReport({
      repo: 'acme/storefront',
      testId: 'fc_42',
      action: 'add',
      reason: 'PROVEN_FLAKE: timing_race',
    });
    expect(added).toContain('QUARANTINED');
    expect(added).toContain('fc_42');
    expect(added).toContain('PROVEN_FLAKE: timing_race');
    expect(added).toContain('Inspect active flakes: flakecheck flakes');

    const removed = renderQuarantineActionReport({
      repo: 'acme/storefront',
      testId: 'fc_42',
      action: 'remove',
    });
    expect(removed).toContain('REMOVED FROM QUARANTINE');
    expect(removed).not.toContain('Reason');
  });

  it('renders list table and empty state', () => {
    const populated = renderQuarantineListReport({
      repo: 'acme/storefront',
      gatewayUrl: 'https://flakecheck.onurd.com.tr',
      testId: 'fc_42',
      items: [
        {
          testId: 'fc_42',
          category: 'PROVEN_FLAKE',
          filePath: 'e2e/auth.spec.ts',
          suiteName: 'auth',
          testName: 'logs in',
          evidence: { flakinessScore: 85, rootCause: 'timing_race', failCount: 2, sampleSize: 8 },
        },
      ],
    });
    expect(populated).toContain('Detected Flaky Tests');
    expect(populated).toContain('logs in');
    expect(populated).toContain('2/8');

    const empty = renderQuarantineListReport({
      repo: 'acme/storefront',
      gatewayUrl: 'https://flakecheck.onurd.com.tr',
      testId: 'fc_missing',
      items: [],
    });
    expect(empty).toContain('No active flake entries found for fc_missing.');
  });
});

describe('renderDoctorReport', () => {
  it('renders healthy service table with masked token and edge metadata', () => {
    const output = renderDoctorReport({
      configFile: '.flakecheckrc.json',
      configLoaded: true,
      gatewayUrl: 'https://flakecheck.onurd.com.tr',
      repo: 'acme/storefront',
      token: 'fc_secret_token_1234',
      git: { branch: 'main', commitSha: '933bca6deadbeef' },
      hasRepoCredentials: true,
      repoAuthOk: true,
      repoAuthError: null,
      overallHealthy: true,
      healthError: null,
      edge: { colo: 'IST', protocol: 'HTTP/3' },
      checks: [
        { name: 'Ingestion Service Worker', component: 'ingestion', status: 'ok', durationMs: 12, detail: 'RPC ok' },
        { name: 'Neon Database', component: 'postgres', status: 'ok', durationMs: 28, probe: 'SELECT 1' },
      ],
    });

    expect(output).toContain('FlakeCheck Doctor');
    expect(output).toContain('fc_sec...1234');
    expect(output).not.toContain('fc_secret_token_1234');
    expect(output).toContain('Verified for acme/storefront');
    expect(output).toContain('Edge: IST · HTTP/3');
    expect(output).toContain('Ingestion Service Worker');
    expect(output).toContain('12ms');
    expect(output).toContain('All checked systems and services are operational.');
  });

  it('renders unreachable gateway and repo auth warning verdicts', () => {
    const unreachable = renderDoctorReport({
      configFile: '.flakecheckrc.json',
      configLoaded: false,
      gatewayUrl: 'https://down.example.com',
      repo: '',
      token: '',
      git: {},
      hasRepoCredentials: false,
      repoAuthOk: false,
      repoAuthError: null,
      overallHealthy: false,
      healthError: 'fetch failed',
      checks: [],
    });
    expect(unreachable).toContain('Gateway unreachable: fetch failed');
    expect(unreachable).toContain('Gateway health is degraded or unreachable.');

    const authWarn = renderDoctorReport({
      configFile: '.flakecheckrc.json',
      configLoaded: true,
      gatewayUrl: 'https://flakecheck.onurd.com.tr',
      repo: 'acme/storefront',
      token: 'fc_bad_token_9999',
      git: {},
      hasRepoCredentials: true,
      repoAuthOk: false,
      repoAuthError: '401 Unauthorized',
      overallHealthy: true,
      healthError: null,
      checks: [{ name: 'Analysis Service Worker', status: 'ok', durationMs: 15 }],
    });
    expect(authWarn).toContain('Warning: 401 Unauthorized');
    expect(authWarn).toContain('repository token verification requires attention.');
  });
});

describe('renderStatusReport', () => {
  it('renders health bar, waste, recent runs, and top flakes summary', () => {
    const output = renderStatusReport({
      repo: 'acme/storefront',
      gatewayUrl: 'https://flakecheck.onurd.com.tr',
      summary: {
        healthScore: 82,
        wasteSeconds: 120,
        wasteUsd: 0.016,
        totalRuns: 10,
        totalAttempts: 400,
        classifiedTests: 40,
        lastBranch: 'main',
        lastCommitSha: 'abcdef123456',
        recentRuns: [
          { id: 'run-12345678', branch: 'main', commitSha: 'abcdef123456', passedAttempts: 38, failedAttempts: 2, totalAttempts: 40 },
        ],
      },
      flakes: [
        {
          testId: 'fc_1',
          category: 'PROVEN_FLAKE',
          filePath: 'e2e/cart.spec.ts',
          suiteName: 'cart',
          testName: 'adds item',
          evidence: { flakinessScore: 88, rootCause: 'timing_race', failCount: 2, sampleSize: 10 },
        },
      ],
    });

    expect(output).toContain('FlakeCheck Status');
    expect(output).toContain('acme/storefront (main)');
    expect(output).toContain('82/100');
    expect(output).toContain('█');
    expect(output).toContain('2m 0s');
    expect(output).toContain('10 run(s) · 400 attempt(s)');
    expect(output).toContain('Recent Runs');
    expect(output).toContain('Detected Flaky Tests');
    expect(output).toContain('Dashboard: https://flakecheck.onurd.com.tr');
  });
});

describe('renderInspectReport', () => {
  it('renders sparkline history, sanitized errors, inferred root cause, and quarantine hint', () => {
    const output = renderInspectReport({
      repo: 'acme/storefront',
      gatewayUrl: 'https://flakecheck.onurd.com.tr',
      testId: 'fc_inspect_1',
      limit: 10,
      flake: {
        testId: 'fc_inspect_1',
        category: 'PROVEN_FLAKE',
        filePath: 'e2e/pay.spec.ts',
        suiteName: 'checkout',
        testName: 'applies coupon',
        evidence: { flakinessScore: 85, rootCause: 'timing_race', remediation: 'Await locator visibility.' },
      },
      timeline: [
        {
          attempt: { id: 'a2', runId: 'r2', testId: 'fc_inspect_1', attemptNumber: 2, status: 'PASSED', durationMs: 900 },
          run: { id: 'r2-abcdef', branch: 'main', commitSha: '1111111aaaaaa' },
        },
        {
          attempt: {
            id: 'a1',
            runId: 'r1',
            testId: 'fc_inspect_1',
            attemptNumber: 1,
            status: 'FAILED',
            durationMs: 5000,
            rawError: 'Timeout 5000ms exceeded token=super-secret-value',
          },
          run: { id: 'r1-abcdef', branch: 'main', commitSha: '1111111aaaaaa' },
        },
      ],
    });

    expect(output).toContain('FlakeCheck Test Forensics');
    expect(output).toContain('checkout › applies coupon');
    expect(output).toContain('timing_race');
    expect(output).toContain('1 passed');
    expect(output).toContain('1 failed');
    // Reversed chronological sparkline: FAILED then PASSED => ✗ ✓
    expect(output).toContain('✗ ✓');
    expect(output).toContain('token=<REDACTED>');
    expect(output).not.toContain('super-secret-value');
    expect(output).toContain('Await locator visibility.');
    expect(output).toContain('flakecheck quarantine fc_inspect_1 --action add --reason "PROVEN_FLAKE: timing_race"');
  });

  it('handles empty execution timeline cleanly', () => {
    const output = renderInspectReport({
      repo: 'acme/api',
      gatewayUrl: 'https://flakecheck.onurd.com.tr',
      testId: 'fc_none',
      limit: 15,
      timeline: [],
    });
    expect(output).toContain('No execution attempts found for fc_none in acme/api.');
  });
});

describe('filterFlakeItems & filtered renderFlakesReport', () => {
  it('filters by category, root cause, minScore, and limit', () => {
    const items = [
      { testId: 't1', category: 'PROVEN_FLAKE', evidence: { flakinessScore: 90, rootCause: 'timing_race' } },
      { testId: 't2', category: 'PROVEN_FLAKE', evidence: { flakinessScore: 50, rootCause: 'network_external' } },
      { testId: 't3', category: 'SUSPECTED_FLAKE', evidence: { flakinessScore: 40, rootCause: 'timing_race' } },
    ];
    const filtered = filterFlakeItems(items, { category: 'PROVEN_FLAKE', rootCause: 'timing_race', minScore: 80, limit: 1 });
    expect(filtered.totalBeforeFilter).toBe(3);
    expect(filtered.items.map((item) => item.testId)).toEqual(['t1']);
    expect(filtered.filterSummary).toContain('category=PROVEN_FLAKE');

    const rendered = renderFlakesReport({
      repo: 'acme/storefront',
      gatewayUrl: 'https://flakecheck.onurd.com.tr',
      items: filtered.items,
      filterSummary: filtered.filterSummary,
      totalBeforeFilter: filtered.totalBeforeFilter,
    });
    expect(rendered).toContain('1 of 3 flakes');
    expect(rendered).toContain('category=PROVEN_FLAKE');
  });
});

describe('terminal visual helpers', () => {
  it('renders Unicode box tables, bars, sparklines, and error hints', () => {
    const plain = createPalette(false);
    const table = renderTable([{ header: 'A' }, { header: 'B', align: 'right' }], [[{ text: 'x' }, { text: '1' }]], plain);
    expect(table).toContain('┌');
    expect(table).toContain('└');
    expect(table).toContain('│');

    expect(renderBar(50, 100, 10, 'green', plain)).toBe('█████░░░░░');
    expect(renderSparkline(['PASSED', 'FAILED', 'SKIPPED'], plain)).toBe('✓ ✗ ○');
    expect(renderError('Boom', 'Try again', plain)).toBe('✖ Error: Boom\n  Hint: Try again');
  });
});

describe('tests catalog, filtering, and smart target resolution', () => {
  const sampleAttempts = [
    {
      id: 'a1',
      runId: 'r1',
      testId: 'aaaa1111222233334444',
      attemptNumber: 1,
      status: 'FAILED',
      durationMs: 1200,
      testName: 'applies coupon',
      suiteName: 'checkout',
      filePath: 'e2e/checkout.spec.ts',
      classification: { category: 'PROVEN_FLAKE', confidence: 100 },
    },
    {
      id: 'a2',
      runId: 'r1',
      testId: 'aaaa1111222233334444',
      attemptNumber: 2,
      status: 'PASSED',
      durationMs: 800,
      testName: 'applies coupon',
      suiteName: 'checkout',
      filePath: 'e2e/checkout.spec.ts',
    },
    {
      id: 'a3',
      runId: 'r1',
      testId: 'bbbb1111222233334444',
      attemptNumber: 1,
      status: 'FAILED',
      durationMs: 500,
      testName: 'rejects expired token',
      suiteName: 'auth',
      filePath: 'src/auth.test.ts',
    },
    {
      id: 'a4',
      runId: 'r1',
      testId: 'cccc1111222233334444',
      attemptNumber: 1,
      status: 'PASSED',
      durationMs: 25,
      testName: 'formats currency',
      suiteName: 'utils',
      filePath: 'src/currency.test.ts',
    },
  ];

  it('aggregates, filters, and renders tests table with IDs (short and full)', () => {
    const catalog = aggregateTestsCatalog(sampleAttempts);
    expect(catalog).toHaveLength(3);
    // Flaky first, then failed, then stable.
    expect(catalog.map((c) => c.testId)).toEqual([
      'aaaa1111222233334444',
      'bbbb1111222233334444',
      'cccc1111222233334444',
    ]);
    expect(catalog[0]?.avgDurationMs).toBe(1000);
    expect(catalog[0]?.isFlaky).toBe(true);

    const flakyOnly = filterTestsCatalog(catalog, { status: 'flaky' });
    expect(flakyOnly.items).toHaveLength(1);
    expect(flakyOnly.filterSummary).toBe('status=flaky');

    const failedOnly = filterTestsCatalog(catalog, { status: 'failed' });
    expect(failedOnly.items).toHaveLength(2);

    const searched = filterTestsCatalog(catalog, { search: 'currency' });
    expect(searched.items.map((i) => i.testId)).toEqual(['cccc1111222233334444']);

    const tableShort = renderTestsReport({
      repo: 'onurdrsn/ATS-Analyzer',
      gatewayUrl: 'https://flakecheck.onurd.com.tr',
      items: catalog,
      totalBeforeFilter: catalog.length,
    });
    expect(tableShort).toContain('FlakeCheck Tests');
    expect(tableShort).toContain('aaaa11112222');
    expect(tableShort).not.toContain('aaaa1111222233334444');
    expect(tableShort).toContain('flakecheck inspect <id-or-name>');

    const tableFull = renderTestsReport({
      repo: 'onurdrsn/ATS-Analyzer',
      gatewayUrl: 'https://flakecheck.onurd.com.tr',
      items: catalog,
      totalBeforeFilter: catalog.length,
      fullId: true,
    });
    expect(tableFull).toContain('aaaa1111222233334444');

    const empty = renderTestsReport({
      repo: 'onurdrsn/ATS-Analyzer',
      gatewayUrl: 'https://flakecheck.onurd.com.tr',
      items: [],
      totalBeforeFilter: 3,
      filterSummary: 'search="nope"',
    });
    expect(empty).toContain('No tests matched (search="nope").');
  });

  it('resolves exact ID, unique prefix, ambiguous prefix, unique name, ambiguous name, and not found', () => {
    const catalog = aggregateTestsCatalog(sampleAttempts);

    expect(resolveTestTargetFromCatalog('aaaa1111222233334444', catalog)).toMatchObject({
      kind: 'resolved',
      testId: 'aaaa1111222233334444',
    });
    expect(resolveTestTargetFromCatalog('bbbb1111', catalog)).toMatchObject({
      kind: 'resolved',
      testId: 'bbbb1111222233334444',
    });
    expect(resolveTestTargetFromCatalog('applies coupon', catalog)).toMatchObject({
      kind: 'resolved',
      testId: 'aaaa1111222233334444',
    });
    // Both auth and currency live under src/
    expect(resolveTestTargetFromCatalog('src/', catalog)).toMatchObject({ kind: 'ambiguous' });
    // Shared test name suffix/substring prefix test
    const dupPrefixCatalog = aggregateTestsCatalog([
      ...sampleAttempts,
      { id: 'a5', runId: 'r1', testId: 'aaaa99990000', attemptNumber: 1, status: 'PASSED', durationMs: 10, testName: 'dup', filePath: 'a.ts' },
    ]);
    expect(resolveTestTargetFromCatalog('aaaa', dupPrefixCatalog)).toMatchObject({ kind: 'ambiguous' });
    expect(resolveTestTargetFromCatalog('nonexistent', catalog)).toEqual({ kind: 'not_found' });
  });

  it('renders testMeta in inspect report for non-flake tests', () => {
    const output = renderInspectReport({
      repo: 'onurdrsn/ATS-Analyzer',
      gatewayUrl: 'https://flakecheck.onurd.com.tr',
      testId: 'cccc1111222233334444',
      testMeta: { displayName: 'utils › formats currency', filePath: 'src/currency.test.ts' },
      limit: 15,
      timeline: [
        {
          attempt: { id: 'a4', runId: 'r1', testId: 'cccc1111222233334444', attemptNumber: 1, status: 'PASSED', durationMs: 25 },
          run: { id: 'r1-12345', branch: 'master', commitSha: '933bca6' },
        },
      ],
    });
    expect(output).toContain('utils › formats currency');
    expect(output).toContain('src/currency.test.ts');
    expect(output).toContain('STABLE');
  });
});
