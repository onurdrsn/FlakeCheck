/**
 * Rich terminal renderer for remote `flakecheck analyze` results.
 * Brings connected CI analysis output up to parity with `flakecheck demo` using data
 * already returned by `/api/analyze`, `/api/summary`, and `/api/flakes`.
 */
import { createPalette, formatDuration, formatPercent, renderTable, truncate, type Color, type Palette, type TableCell } from './terminal.js';

export interface RemoteLatestRun {
  readonly id: string;
  readonly branch?: string;
  readonly commitSha?: string;
  readonly createdAt?: string;
}

export interface RemoteAnalysisResponse {
  readonly classifiedCount: number;
  readonly flakesFound: number;
  readonly cleanCount?: number;
  readonly runsAnalyzed?: number;
  readonly attemptsAnalyzed?: number;
  readonly windowSize?: number;
  readonly runId?: string;
  readonly breakdown?: Readonly<Record<string, number>>;
  readonly latestRun?: RemoteLatestRun | null;
}

export interface RemoteRecentRun {
  readonly id: string;
  readonly branch?: string;
  readonly commitSha?: string;
  readonly createdAt?: string;
  readonly totalAttempts: number;
  readonly passedAttempts: number;
  readonly failedAttempts: number;
}

export interface RemoteSummaryResponse {
  readonly healthScore?: number;
  readonly wasteSeconds?: number;
  readonly wasteUsd?: number;
  readonly activeFlakes?: number;
  readonly totalRuns?: number;
  readonly totalAttempts?: number;
  readonly classifiedTests?: number;
  readonly cleanTests?: number;
  readonly lastBranch?: string | null;
  readonly lastCommitSha?: string | null;
  readonly recentRuns?: readonly RemoteRecentRun[];
}

export interface RemoteFlakeItem {
  readonly testId?: string;
  readonly runId?: string;
  readonly category?: string;
  readonly confidence?: number;
  readonly filePath?: string;
  readonly suiteName?: string;
  readonly testName?: string;
  readonly evidence?: Readonly<Record<string, unknown>>;
}

export interface RemoteReportInput {
  readonly repo: string;
  readonly gatewayUrl: string;
  readonly window: number;
  readonly analysis: RemoteAnalysisResponse;
  readonly summary?: RemoteSummaryResponse | null;
  readonly flakes?: readonly RemoteFlakeItem[];
}

interface ParsedFlake {
  readonly testId: string;
  readonly filePath: string;
  readonly displayName: string;
  readonly category: string;
  readonly rootCause: string;
  readonly remediation: string | undefined;
  readonly failCount: number | undefined;
  readonly sampleSize: number | undefined;
  readonly confidenceLow: number | undefined;
  readonly confidenceHigh: number | undefined;
  readonly flakinessScore: number;
}

const FLAKY_CATEGORIES: ReadonlySet<string> = new Set([
  'PROVEN_FLAKE',
  'ENVIRONMENT_SENSITIVE',
  'SUSPECTED_FLAKE',
]);

const CATEGORY_RANK: Readonly<Record<string, number>> = {
  PROVEN_FLAKE: 0,
  ENVIRONMENT_SENSITIVE: 1,
  SUSPECTED_FLAKE: 2,
  INFRASTRUCTURE_FAILURE: 3,
  REGRESSION: 4,
  STABLE_FAILURE: 5,
  INSUFFICIENT_DATA: 6,
  STABLE: 7,
};

const categoryRank = (category: string): number => CATEGORY_RANK[category] ?? 99;

function categoryColor(category: string): Color {
  if (category === 'STABLE') return 'green';
  if (FLAKY_CATEGORIES.has(category)) return 'yellow';
  if (category === 'INSUFFICIENT_DATA') return 'gray';
  return 'red';
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function parseFlake(item: RemoteFlakeItem): ParsedFlake {
  const evidence = item.evidence;
  const rawCi = evidence?.confidenceInterval;
  const ciRecord = rawCi !== null && typeof rawCi === 'object' && !Array.isArray(rawCi)
    ? rawCi as Readonly<Record<string, unknown>>
    : undefined;
  const confidenceLow = asFiniteNumber(ciRecord?.low);
  const confidenceHigh = asFiniteNumber(ciRecord?.high);
  const category = asNonEmptyString(item.category) ?? 'UNKNOWN';
  const suiteName = asNonEmptyString(item.suiteName);
  const testName = asNonEmptyString(item.testName) ?? asNonEmptyString(item.testId) ?? '<unnamed>';
  const displayName = suiteName ? `${suiteName} › ${testName}` : testName;
  const score = asFiniteNumber(evidence?.flakinessScore) ?? asFiniteNumber(item.confidence) ?? 0;

  return {
    testId: asNonEmptyString(item.testId) ?? displayName,
    filePath: asNonEmptyString(item.filePath) ?? '-',
    displayName,
    category,
    rootCause: asNonEmptyString(evidence?.rootCause) ?? 'unknown',
    remediation: asNonEmptyString(evidence?.remediation),
    failCount: asFiniteNumber(evidence?.failCount),
    sampleSize: asFiniteNumber(evidence?.sampleSize),
    confidenceLow,
    confidenceHigh,
    flakinessScore: Math.round(score),
  };
}

function dedupeAndSortFlakes(items: readonly RemoteFlakeItem[]): ParsedFlake[] {
  const seen = new Set<string>();
  const deduped: ParsedFlake[] = [];
  for (const item of items) {
    const parsed = parseFlake(item);
    if (seen.has(parsed.testId)) continue;
    seen.add(parsed.testId);
    deduped.push(parsed);
  }
  return deduped.sort((a, b) =>
    categoryRank(a.category) - categoryRank(b.category)
    || b.flakinessScore - a.flakinessScore
    || a.filePath.localeCompare(b.filePath),
  );
}

function formatMoney(usd: number): string {
  if (usd <= 0) return '$0.00';
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(usd < 10 ? 2 : 0)}`;
}

export function renderRemoteAnalysisReport(input: RemoteReportInput, palette: Palette = createPalette(false)): string {
  const p = palette;
  const { analysis, summary, repo, gatewayUrl, window: windowSize } = input;
  const runsAnalyzed = analysis.runsAnalyzed ?? summary?.totalRuns ?? analysis.windowSize ?? windowSize;
  const attemptsAnalyzed = analysis.attemptsAnalyzed ?? summary?.totalAttempts;
  const cleanCount = analysis.cleanCount ?? Math.max(0, analysis.classifiedCount - analysis.flakesFound);
  const healthScore = summary?.healthScore ?? Math.max(0, 100 - analysis.flakesFound);
  const healthColor: Color = healthScore >= 80 ? 'green' : healthScore >= 60 ? 'yellow' : 'red';
  const wasteSeconds = summary?.wasteSeconds ?? 0;
  const wasteUsd = summary?.wasteUsd ?? 0;
  const branch = asNonEmptyString(analysis.latestRun?.branch) ?? asNonEmptyString(summary?.lastBranch) ?? '-';
  const commitSha = asNonEmptyString(analysis.latestRun?.commitSha) ?? asNonEmptyString(summary?.lastCommitSha);
  const commitPart = commitSha ? ` · commit ${commitSha.slice(0, 7)}` : '';
  const attemptsPart = attemptsAnalyzed !== undefined ? ` · ${attemptsAnalyzed} attempts` : '';
  const label = (text: string) => p.paint('cyan', text.padEnd(16));
  const runLabel = runsAnalyzed === 1 ? '1 run' : `${runsAnalyzed} runs`;
  const lines: string[] = [];

  // ── Header ──
  lines.push('');
  lines.push(`${p.paint('bold', '🧪 FlakeCheck Analysis')} ${p.paint('gray', `· ${repo} (${branch}) · ${runLabel}${attemptsPart}${commitPart}`)}`);
  lines.push('');

  // ── Summary ──
  lines.push(p.paint('bold', '  Summary'));
  lines.push(`  ${label('Health Score')}${p.paint(healthColor, p.paint('bold', `${healthScore}/100`))}`);
  lines.push(`  ${label('Active Flakes')}${p.paint(analysis.flakesFound > 0 ? 'yellow' : 'green', String(analysis.flakesFound))} of ${analysis.classifiedCount} evaluated tests · ${p.paint('green', String(cleanCount))} clean`);
  lines.push(`  ${label('Runner Waste')}${p.paint('bold', formatDuration(wasteSeconds * 1000))} across ${runLabel}`);
  lines.push(`  ${label('Estimated Cost')}${p.paint('bold', formatMoney(wasteUsd))} across ${runLabel}`);
  lines.push(`  ${label('Run ID')}${p.paint('gray', analysis.runId ?? 'latest')}`);
  lines.push('');

  // ── Category Distribution ──
  const breakdownEntries = analysis.breakdown ? Object.entries(analysis.breakdown) : [];
  if (breakdownEntries.length > 0) {
    breakdownEntries.sort(([a], [b]) => categoryRank(a) - categoryRank(b) || a.localeCompare(b));
    const total = breakdownEntries.reduce((sum, [, count]) => sum + count, 0) || 1;
    const catRows: TableCell[][] = breakdownEntries.map(([category, count]) => [
      { text: category, color: categoryColor(category) },
      { text: String(count) },
      { text: formatPercent(count / total) },
    ]);
    lines.push(p.paint('bold', '  Category Distribution'));
    lines.push(renderTable([
      { header: 'CATEGORY' },
      { header: 'COUNT', align: 'right' },
      { header: 'SHARE', align: 'right' },
    ], catRows, p));
    const insufficientCount = analysis.breakdown?.INSUFFICIENT_DATA ?? 0;
    if (insufficientCount > 0 && runsAnalyzed < 3) {
      lines.push(p.paint('gray', `  ℹ Insufficient history (${runsAnalyzed}/3 runs): FlakeCheck needs ≥3 distinct CI runs (or same-commit retries) before flagging flaky tests.`));
    }
    lines.push('');
  }

  // ── Recent Runs ──
  const recentRuns = summary?.recentRuns ?? [];
  if (recentRuns.length > 0) {
    const runRows: TableCell[][] = recentRuns.slice(0, 5).map((run) => [
      { text: run.id.slice(0, 8) },
      { text: truncate(asNonEmptyString(run.branch) ?? '-', 18) },
      { text: asNonEmptyString(run.commitSha)?.slice(0, 7) ?? '-' },
      { text: String(run.passedAttempts), color: run.passedAttempts > 0 ? 'green' : 'gray' },
      { text: String(run.failedAttempts), ...(run.failedAttempts > 0 ? { color: 'red' as const } : { color: 'gray' as const }) },
      { text: String(run.totalAttempts) },
    ]);
    lines.push(p.paint('bold', '  Recent Runs'));
    lines.push(renderTable([
      { header: 'RUN' },
      { header: 'BRANCH' },
      { header: 'COMMIT' },
      { header: 'PASSED', align: 'right' },
      { header: 'FAILED', align: 'right' },
      { header: 'TOTAL', align: 'right' },
    ], runRows, p));
    lines.push('');
  }

  // ── Detected Flaky Tests ──
  const flakes = dedupeAndSortFlakes(input.flakes ?? []);
  if (flakes.length > 0) {
    const flakeRows: TableCell[][] = flakes.map((flake) => {
      const failedText = flake.failCount !== undefined && flake.sampleSize !== undefined
        ? `${flake.failCount}/${flake.sampleSize}`
        : '-';
      const ciText = flake.confidenceLow !== undefined && flake.confidenceHigh !== undefined
        ? `${formatPercent(flake.confidenceLow)}–${formatPercent(flake.confidenceHigh)}`
        : '-';
      return [
        { text: truncate(flake.displayName, 40) },
        { text: truncate(flake.filePath, 28) },
        { text: flake.category, color: categoryColor(flake.category) },
        { text: flake.rootCause },
        { text: failedText },
        { text: ciText },
        { text: String(flake.flakinessScore), ...(flake.flakinessScore >= 35 ? { color: 'yellow' as const } : {}) },
      ];
    });
    lines.push(p.paint('bold', '  Detected Flaky Tests'));
    lines.push(renderTable([
      { header: 'TEST' },
      { header: 'FILE' },
      { header: 'CLASSIFICATION' },
      { header: 'ROOT CAUSE' },
      { header: 'FAILED', align: 'right' },
      { header: 'WILSON 95% CI', align: 'right' },
      { header: 'SCORE', align: 'right' },
    ], flakeRows, p));
    lines.push(p.paint('gray', '  FAILED = failed/total attempts · WILSON 95% CI = confidence interval on instability rate · SCORE = 0–100 flakiness'));
    lines.push('');

    // ── Recommended Quarantine Actions ──
    lines.push(p.paint('bold', '  Recommended Quarantine Actions'));
    flakes.forEach((flake, index) => {
      const n = `${index + 1}.`.padStart(3);
      const where = flake.filePath !== '-' ? `${flake.filePath} › ${flake.displayName}` : flake.displayName;
      lines.push(`  ${n} ${p.paint('yellow', 'QUARANTINE')} ${where}`);
      const detail = flake.remediation
        ? `${flake.category} · ${flake.rootCause} — ${flake.remediation}`
        : `${flake.category} · ${flake.rootCause}`;
      lines.push(`       ${p.paint('gray', detail)}`);
      lines.push(`       ${p.paint('cyan', `$ flakecheck quarantine ${flake.testId} --action add --reason "${flake.category}: ${flake.rootCause}"`)}`);
    });
    lines.push('');
  } else {
    // ── Verdict ──
    const onlyInsufficient = analysis.classifiedCount > 0
      && (analysis.breakdown?.INSUFFICIENT_DATA ?? 0) === analysis.classifiedCount;
    lines.push(p.paint('bold', '  Verdict'));
    if (analysis.flakesFound === 0 && onlyInsufficient) {
      lines.push(`  ${p.paint('cyan', 'ℹ')} No flakes detected yet — ingest at least 3 distinct runs to unlock full cross-run flake detection.`);
    } else if (analysis.flakesFound === 0) {
      lines.push(`  ${p.paint('green', '✔ All evaluated tests in this window are deterministic and stable.')}`);
    } else {
      lines.push(`  ${p.paint('red', `✖ ${analysis.flakesFound} flaky test(s) detected. Run "flakecheck flakes" to inspect details.`)}`);
    }
    lines.push('');
  }

  lines.push(`${p.paint('bold', 'Dashboard:')} ${p.paint('cyan', gatewayUrl)}`);
  lines.push('');
  return lines.join('\n');
}
