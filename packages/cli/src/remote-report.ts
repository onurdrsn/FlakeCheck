/**
 * Rich terminal renderer for remote `flakecheck analyze` results.
 * Brings connected CI analysis output up to parity with `flakecheck demo` using data
 * already returned by `/api/analyze`, `/api/summary`, and `/api/flakes`.
 */
import { classifyFailureText, sanitizeSecrets } from './engine.js';
import {
  createPalette,
  formatDuration,
  formatPercent,
  renderBar,
  renderHeader,
  renderSparkline,
  renderTable,
  truncate,
  type Color,
  type Palette,
  type TableCell,
} from './terminal.js';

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
  lines.push(renderHeader('🧪', 'FlakeCheck Analysis', `${repo} (${branch}) · ${runLabel}${attemptsPart}${commitPart}`, p));
  lines.push('');

  // ── Summary ──
  lines.push(p.paint('bold', '  Summary'));
  lines.push(`  ${label('Health Score')}${renderBar(healthScore, 100, 14, healthColor, p)}  ${p.paint(healthColor, p.paint('bold', `${healthScore}/100`))}`);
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
    lines.push(...renderFlakesTableSection(flakes, p));
    lines.push(...renderQuarantineActionsSection(flakes, p));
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

function renderFlakesTableSection(flakes: readonly ParsedFlake[], p: Palette): string[] {
  const flakeRows: TableCell[][] = flakes.map((flake) => {
    const failedText = flake.failCount !== undefined && flake.sampleSize !== undefined
      ? `${flake.failCount}/${flake.sampleSize}`
      : '-';
    const ciText = flake.confidenceLow !== undefined && flake.confidenceHigh !== undefined
      ? `${formatPercent(flake.confidenceLow)}–${formatPercent(flake.confidenceHigh)}`
      : '-';
    return [
      { text: flake.testId.slice(0, 12), color: 'cyan' },
      { text: truncate(flake.displayName, 36) },
      { text: truncate(flake.filePath, 24) },
      { text: flake.category, color: categoryColor(flake.category) },
      { text: flake.rootCause },
      { text: failedText },
      { text: ciText },
      { text: String(flake.flakinessScore), ...(flake.flakinessScore >= 35 ? { color: 'yellow' as const } : {}) },
    ];
  });
  return [
    p.paint('bold', '  Detected Flaky Tests'),
    renderTable([
      { header: 'ID' },
      { header: 'TEST' },
      { header: 'FILE' },
      { header: 'CLASSIFICATION' },
      { header: 'ROOT CAUSE' },
      { header: 'FAILED', align: 'right' },
      { header: 'WILSON 95% CI', align: 'right' },
      { header: 'SCORE', align: 'right' },
    ], flakeRows, p),
    p.paint('gray', '  FAILED = failed/total attempts · WILSON 95% CI = confidence interval on instability rate · SCORE = 0–100 flakiness'),
    '',
  ];
}

function renderQuarantineActionsSection(flakes: readonly ParsedFlake[], p: Palette): string[] {
  const lines: string[] = [p.paint('bold', '  Recommended Quarantine Actions')];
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
  return lines;
}

/* ───────────────────────────── Flakes ───────────────────────────── */

export interface FlakeFilterOptions {
  readonly category?: string | undefined;
  readonly rootCause?: string | undefined;
  readonly minScore?: number | undefined;
  readonly limit?: number | undefined;
}

export interface FlakeFilterResult {
  readonly items: RemoteFlakeItem[];
  readonly totalBeforeFilter: number;
  readonly filterSummary?: string | undefined;
}

/** Deduplicates by testId, sorts by severity, and applies optional CLI filters. */
export function filterFlakeItems(items: readonly RemoteFlakeItem[], filters: FlakeFilterOptions = {}): FlakeFilterResult {
  const seen = new Set<string>();
  const uniquePairs: Array<{ item: RemoteFlakeItem; parsed: ParsedFlake }> = [];
  for (const item of items) {
    const parsed = parseFlake(item);
    if (seen.has(parsed.testId)) continue;
    seen.add(parsed.testId);
    uniquePairs.push({ item, parsed });
  }
  uniquePairs.sort((a, b) =>
    categoryRank(a.parsed.category) - categoryRank(b.parsed.category)
    || b.parsed.flakinessScore - a.parsed.flakinessScore
    || a.parsed.filePath.localeCompare(b.parsed.filePath),
  );
  const totalBeforeFilter = uniquePairs.length;
  const activeFilters: string[] = [];
  let filtered = uniquePairs;

  if (filters.category) {
    const target = filters.category.trim().toUpperCase();
    filtered = filtered.filter((pair) => pair.parsed.category.toUpperCase() === target);
    activeFilters.push(`category=${target}`);
  }
  if (filters.rootCause) {
    const target = filters.rootCause.trim().toLowerCase();
    filtered = filtered.filter((pair) => pair.parsed.rootCause.toLowerCase() === target);
    activeFilters.push(`root-cause=${target}`);
  }
  if (filters.minScore !== undefined && Number.isFinite(filters.minScore)) {
    const min = filters.minScore;
    filtered = filtered.filter((pair) => pair.parsed.flakinessScore >= min);
    activeFilters.push(`min-score>=${min}`);
  }
  if (filters.limit !== undefined && Number.isFinite(filters.limit) && filters.limit > 0) {
    filtered = filtered.slice(0, filters.limit);
    activeFilters.push(`limit=${filters.limit}`);
  }

  return {
    items: filtered.map((pair) => pair.item),
    totalBeforeFilter,
    ...(activeFilters.length > 0 ? { filterSummary: activeFilters.join(', ') } : {}),
  };
}

export interface FlakesReportInput {
  readonly repo: string;
  readonly gatewayUrl: string;
  readonly items: readonly RemoteFlakeItem[];
  readonly filterSummary?: string | undefined;
  readonly totalBeforeFilter?: number | undefined;
}

export function renderFlakesReport(input: FlakesReportInput, palette: Palette = createPalette(false)): string {
  const p = palette;
  const flakes = dedupeAndSortFlakes(input.items);
  const countLabel = input.totalBeforeFilter !== undefined && input.totalBeforeFilter !== flakes.length
    ? `${flakes.length} of ${input.totalBeforeFilter} flakes`
    : flakes.length === 1 ? '1 active flake' : `${flakes.length} active flakes`;
  const filterSuffix = input.filterSummary ? ` (${input.filterSummary})` : '';
  const lines: string[] = [
    '',
    renderHeader('🧪', 'FlakeCheck Active Flakes', `${input.repo} · ${countLabel}${filterSuffix}`, p),
    '',
  ];
  if (flakes.length === 0) {
    if (input.filterSummary) {
      lines.push(`  ${p.paint('cyan', 'ℹ')} No flakes matched filter (${input.filterSummary}).`);
    } else {
      lines.push(`  ${p.paint('green', `✔ No active flakes detected for ${input.repo}.`)}`);
    }
    lines.push('');
  } else {
    lines.push(...renderFlakesTableSection(flakes, p));
    lines.push(...renderQuarantineActionsSection(flakes, p));
  }
  lines.push(`${p.paint('bold', 'Dashboard:')} ${p.paint('cyan', input.gatewayUrl)}`);
  lines.push('');
  return lines.join('\n');
}

/* ───────────────────────────── Ingest ───────────────────────────── */

export interface IngestFileResult {
  readonly file: string;
  readonly runId: string;
  readonly attempts: number;
}

export interface IngestReportInput {
  readonly repo: string;
  readonly format: string;
  readonly runId: string;
  readonly branch?: string | undefined;
  readonly commitSha?: string | undefined;
  readonly totalAttempts: number;
  readonly files: readonly IngestFileResult[];
}

export function renderIngestReport(input: IngestReportInput, palette: Palette = createPalette(false)): string {
  const p = palette;
  const label = (text: string) => p.paint('cyan', text.padEnd(16));
  const lines: string[] = [
    '',
    renderHeader('📥', 'FlakeCheck Ingest Summary', input.repo, p),
    '',
    `  ${label('Run ID')}${p.paint('bold', input.runId)}`,
    `  ${label('Format')}${input.format}`,
    `  ${label('Files')}${input.files.length}`,
    `  ${label('Total Attempts')}${p.paint(input.totalAttempts > 0 ? 'green' : 'gray', String(input.totalAttempts))}`,
  ];
  if (input.branch || input.commitSha) {
    const parts = [
      input.branch ? `branch=${input.branch}` : '',
      input.commitSha ? `commit=${input.commitSha.slice(0, 7)}` : '',
    ].filter(Boolean);
    lines.push(`  ${label('Git')}${parts.join(' ')}`);
  }
  lines.push('');
  if (input.files.length > 0) {
    const rows: TableCell[][] = input.files.map((entry) => [
      { text: truncate(entry.file, 52) },
      { text: String(entry.attempts), color: entry.attempts > 0 ? 'green' : 'gray' },
      { text: entry.runId.slice(0, 8), color: 'gray' },
    ]);
    lines.push(renderTable([
      { header: 'FILE' },
      { header: 'ATTEMPTS', align: 'right' },
      { header: 'RUN ID' },
    ], rows, p));
    lines.push('');
  }
  lines.push(`${p.paint('bold', 'Next:')} ${p.paint('cyan', 'flakecheck analyze --window 30')}`);
  lines.push('');
  return lines.join('\n');
}

/* ───────────────────────────── Quarantine ───────────────────────────── */

export interface QuarantineActionInput {
  readonly repo: string;
  readonly testId: string;
  readonly action: 'add' | 'remove';
  readonly reason?: string | undefined;
}

export function renderQuarantineActionReport(input: QuarantineActionInput, palette: Palette = createPalette(false)): string {
  const p = palette;
  const label = (text: string) => p.paint('cyan', text.padEnd(14));
  const actionBadge = input.action === 'add'
    ? p.paint('yellow', p.paint('bold', 'QUARANTINED'))
    : p.paint('green', p.paint('bold', 'REMOVED FROM QUARANTINE'));
  const lines: string[] = [
    '',
    renderHeader('🛡️', 'FlakeCheck Quarantine', input.repo, p),
    '',
    `  ${label('Action')}${actionBadge}`,
    `  ${label('Test ID')}${input.testId}`,
    `  ${label('Repository')}${input.repo}`,
  ];
  if (input.reason) {
    lines.push(`  ${label('Reason')}${input.reason}`);
  }
  lines.push('');
  lines.push(`${p.paint('bold', 'Inspect active flakes:')} ${p.paint('cyan', 'flakecheck flakes')}`);
  lines.push('');
  return lines.join('\n');
}

export interface QuarantineListInput {
  readonly repo: string;
  readonly gatewayUrl: string;
  readonly testId: string;
  readonly items: readonly RemoteFlakeItem[];
}

export function renderQuarantineListReport(input: QuarantineListInput, palette: Palette = createPalette(false)): string {
  const p = palette;
  const flakes = dedupeAndSortFlakes(input.items);
  const lines: string[] = [
    '',
    renderHeader('🛡️', 'FlakeCheck Quarantine', input.testId, p),
    '',
  ];
  if (flakes.length === 0) {
    lines.push(`  ${p.paint('cyan', 'ℹ')} No active flake entries found for ${input.testId}.`);
    lines.push('');
  } else {
    lines.push(...renderFlakesTableSection(flakes, p));
  }
  lines.push(`${p.paint('bold', 'Dashboard:')} ${p.paint('cyan', input.gatewayUrl)}`);
  lines.push('');
  return lines.join('\n');
}

/* ───────────────────────────── Doctor ───────────────────────────── */

export interface DoctorServiceCheck {
  readonly id?: string;
  readonly name: string;
  readonly component?: string;
  readonly type?: string;
  readonly probe?: string;
  readonly capability?: string;
  readonly state?: 'fulfilled' | 'rejected';
  readonly status: 'ok' | 'error';
  readonly healthy?: boolean;
  readonly httpStatus?: number;
  readonly durationMs?: number;
  readonly checkedAt?: string;
  readonly detail?: string;
  readonly error?: string;
}

export interface DoctorReportInput {
  readonly configFile: string;
  readonly configLoaded: boolean;
  readonly gatewayUrl: string;
  readonly repo: string;
  readonly token: string;
  readonly git: { readonly commitSha?: string; readonly branch?: string };
  readonly hasRepoCredentials: boolean;
  readonly repoAuthOk: boolean;
  readonly repoAuthError: string | null;
  readonly overallHealthy: boolean;
  readonly healthError: string | null;
  readonly edge?: { readonly colo?: string; readonly protocol?: string } | null;
  readonly checks: readonly DoctorServiceCheck[];
}

export function renderDoctorReport(input: DoctorReportInput, palette: Palette = createPalette(false)): string {
  const p = palette;
  const label = (text: string) => p.paint('cyan', text.padEnd(16));
  const lines: string[] = [
    '',
    renderHeader('🩺', 'FlakeCheck Doctor', input.gatewayUrl, p),
    '',
    p.paint('bold', '  Configuration'),
    `  ${label('Config File')}${input.configLoaded ? `${p.paint('green', input.configFile)} (loaded)` : p.paint('gray', `${input.configFile} not found (using CLI flags)`)}`,
    `  ${label('Gateway URL')}${input.gatewayUrl}`,
  ];
  if (input.repo) lines.push(`  ${label('Repository')}${input.repo}`);
  if (input.token) lines.push(`  ${label('API Token')}${input.token.slice(0, 6)}...${input.token.slice(-4)}`);
  if (input.git.commitSha || input.git.branch) {
    lines.push(`  ${label('Git Context')}branch=${input.git.branch ?? 'detached'} commit=${input.git.commitSha ? input.git.commitSha.slice(0, 7) : 'n/a'}`);
  }
  const authStatus = !input.hasRepoCredentials
    ? p.paint('gray', 'Skipped (pass --repo & --token or run "flakecheck init")')
    : input.repoAuthOk
      ? p.paint('green', `Verified for ${input.repo}`)
      : p.paint('yellow', `Warning: ${input.repoAuthError ?? 'unable to verify token'}`);
  lines.push(`  ${label('Repo Auth')}${authStatus}`);
  lines.push('');

  lines.push(p.paint('bold', '  Gateway & Backend Services'));
  if (input.healthError) {
    lines.push(`  ${p.paint('red', '✖')} Gateway unreachable: ${input.healthError}`);
  } else {
    const edgeDetail = input.edge?.colo
      ? `Edge: ${input.edge.colo} · ${input.edge.protocol ?? 'HTTP/2'}`
      : 'HTTP /api/health';
    const serviceRows: TableCell[][] = [
      [
        { text: 'Gateway Service' },
        { text: 'gateway', color: 'gray' },
        { text: 'OK', color: 'green' },
        { text: '-' },
        { text: truncate(edgeDetail, 44), color: 'gray' },
      ],
      ...input.checks.map((check): TableCell[] => {
        const isOk = check.status === 'ok';
        const detailText = isOk ? (check.detail ?? check.probe ?? '-') : (check.error ?? check.detail ?? '-');
        return [
          { text: truncate(check.name, 28) },
          { text: truncate(check.component ?? '-', 18), color: 'gray' },
          { text: isOk ? 'OK' : 'ERROR', color: isOk ? 'green' : 'red' },
          { text: check.durationMs !== undefined ? `${check.durationMs}ms` : '-' },
          { text: truncate(detailText, 44), color: isOk ? 'gray' : 'red' },
        ];
      }),
    ];
    lines.push(renderTable([
      { header: 'SERVICE' },
      { header: 'COMPONENT' },
      { header: 'STATUS' },
      { header: 'LATENCY', align: 'right' },
      { header: 'DETAIL' },
    ], serviceRows, p));
  }
  lines.push('');

  lines.push(p.paint('bold', '  Verdict'));
  if (input.overallHealthy && (input.repoAuthOk || !input.hasRepoCredentials)) {
    lines.push(`  ${p.paint('green', '✔ All checked systems and services are operational.')}`);
  } else if (input.overallHealthy) {
    lines.push(`  ${p.paint('yellow', '! Services are healthy, but repository token verification requires attention.')}`);
  } else {
    lines.push(`  ${p.paint('red', '✖ Gateway health is degraded or unreachable.')}`);
  }
  lines.push('');
  return lines.join('\n');
}

/* ───────────────────────────── Status ───────────────────────────── */

export interface StatusReportInput {
  readonly repo: string;
  readonly gatewayUrl: string;
  readonly summary: RemoteSummaryResponse;
  readonly flakes: readonly RemoteFlakeItem[];
}

export function renderStatusReport(input: StatusReportInput, palette: Palette = createPalette(false)): string {
  const p = palette;
  const { repo, gatewayUrl, summary } = input;
  const uniqueFlakes = dedupeAndSortFlakes(input.flakes);
  const activeFlakes = summary.activeFlakes ?? uniqueFlakes.length;
  const healthScore = summary.healthScore ?? Math.max(0, 100 - activeFlakes);
  const healthColor: Color = healthScore >= 80 ? 'green' : healthScore >= 60 ? 'yellow' : 'red';
  const wasteSeconds = summary.wasteSeconds ?? 0;
  const wasteUsd = summary.wasteUsd ?? 0;
  const totalRuns = summary.totalRuns ?? summary.recentRuns?.length ?? 0;
  const totalAttempts = summary.totalAttempts ?? 0;
  const branch = asNonEmptyString(summary.lastBranch) ?? '-';
  const commitSha = asNonEmptyString(summary.lastCommitSha);
  const subtitle = `${repo} (${branch})${commitSha ? ` · commit ${commitSha.slice(0, 7)}` : ''}`;
  const label = (text: string) => p.paint('cyan', text.padEnd(16));
  const lines: string[] = [
    '',
    renderHeader('📊', 'FlakeCheck Status', subtitle, p),
    '',
    p.paint('bold', '  Repository Health'),
    `  ${label('Health Score')}${renderBar(healthScore, 100, 14, healthColor, p)}  ${p.paint(healthColor, p.paint('bold', `${healthScore}/100`))}`,
    `  ${label('Active Flakes')}${p.paint(activeFlakes > 0 ? 'yellow' : 'green', String(activeFlakes))}${summary.classifiedTests !== undefined ? ` of ${summary.classifiedTests} classified tests` : ''}`,
    `  ${label('Runner Waste')}${p.paint('bold', formatDuration(wasteSeconds * 1000))}`,
    `  ${label('Estimated Cost')}${p.paint('bold', formatMoney(wasteUsd))}`,
    `  ${label('History')}${totalRuns} run(s) · ${totalAttempts} attempt(s)`,
    '',
  ];

  const recentRuns = summary.recentRuns ?? [];
  if (recentRuns.length > 0) {
    const runRows: TableCell[][] = recentRuns.slice(0, 5).map((run) => [
      { text: run.id.slice(0, 8) },
      { text: truncate(asNonEmptyString(run.branch) ?? '-', 18) },
      { text: asNonEmptyString(run.commitSha)?.slice(0, 7) ?? '-' },
      { text: String(run.passedAttempts), color: run.passedAttempts > 0 ? 'green' : 'gray' },
      { text: String(run.failedAttempts), color: run.failedAttempts > 0 ? 'red' : 'gray' },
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

  if (uniqueFlakes.length > 0) {
    const top = uniqueFlakes.slice(0, 5);
    lines.push(...renderFlakesTableSection(top, p));
    if (uniqueFlakes.length > top.length) {
      lines.push(p.paint('gray', `  Showing top ${top.length} of ${uniqueFlakes.length} active flakes. Run "flakecheck flakes" to see all.`));
      lines.push('');
    }
  } else if (totalRuns < 3) {
    lines.push(`  ${p.paint('cyan', 'ℹ')} History has ${totalRuns}/3 runs — ingest more CI runs to unlock cross-run flake detection.`);
    lines.push('');
  } else {
    lines.push(`  ${p.paint('green', '✔ No active flakes reported for this repository.')}`);
    lines.push('');
  }

  lines.push(`${p.paint('bold', 'Next:')} ${p.paint('cyan', 'flakecheck analyze --window 30')} ${p.paint('gray', '·')} ${p.paint('cyan', 'flakecheck flakes')}`);
  lines.push(`${p.paint('bold', 'Dashboard:')} ${p.paint('cyan', gatewayUrl)}`);
  lines.push('');
  return lines.join('\n');
}

/* ───────────────────────────── Inspect ───────────────────────────── */

export interface TestTimelineEntry {
  readonly attempt: {
    readonly id: string;
    readonly runId: string;
    readonly testId: string;
    readonly attemptNumber: number;
    readonly status: string;
    readonly durationMs: number;
    readonly failureSignature?: string | null;
    readonly rawError?: string | null;
    readonly createdAt?: string;
  };
  readonly run: {
    readonly id: string;
    readonly branch?: string;
    readonly commitSha?: string;
    readonly ciWorkflow?: string;
    readonly envFingerprint?: string;
    readonly createdAt?: string;
  };
}

export interface InspectReportInput {
  readonly repo: string;
  readonly gatewayUrl: string;
  readonly testId: string;
  readonly timeline: readonly TestTimelineEntry[];
  readonly flake?: RemoteFlakeItem | null;
  readonly testMeta?: { readonly displayName: string; readonly filePath: string } | undefined;
  readonly limit: number;
}

function normalizeStatus(raw: string): 'PASSED' | 'FAILED' | 'SKIPPED' {
  const upper = raw.toUpperCase();
  if (upper === 'PASSED' || upper === 'PASS') return 'PASSED';
  if (upper === 'SKIPPED' || upper === 'SKIP') return 'SKIPPED';
  return 'FAILED';
}

export function renderInspectReport(input: InspectReportInput, palette: Palette = createPalette(false)): string {
  const p = palette;
  const { repo, gatewayUrl, testId, limit } = input;
  const lines: string[] = [
    '',
    renderHeader('🔍', 'FlakeCheck Test Forensics', `${repo} · ${testId}`, p),
    '',
  ];

  if (input.timeline.length === 0) {
    lines.push(`  ${p.paint('cyan', 'ℹ')} No execution attempts found for ${testId} in ${repo}.`);
    lines.push('');
    lines.push(`${p.paint('bold', 'Dashboard:')} ${p.paint('cyan', gatewayUrl)}`);
    lines.push('');
    return lines.join('\n');
  }

  const parsedFlake = input.flake ? parseFlake(input.flake) : undefined;
  const shown = input.timeline.slice(0, Math.max(1, limit));
  const statuses = shown.map((entry) => normalizeStatus(entry.attempt.status));
  const passedCount = statuses.filter((s) => s === 'PASSED').length;
  const failedCount = statuses.filter((s) => s === 'FAILED').length;
  const skippedCount = statuses.filter((s) => s === 'SKIPPED').length;
  const avgDurationMs = Math.round(shown.reduce((sum, entry) => sum + Math.max(0, entry.attempt.durationMs), 0) / shown.length);

  const errorTexts = shown
    .filter((entry) => normalizeStatus(entry.attempt.status) === 'FAILED')
    .map((entry) => entry.attempt.rawError ?? entry.attempt.failureSignature ?? '')
    .filter((text) => text.trim().length > 0);
  const inferredRc = errorTexts.length > 0 ? classifyFailureText(errorTexts) : undefined;
  const rootCause = parsedFlake && parsedFlake.rootCause !== 'unknown'
    ? parsedFlake.rootCause
    : (inferredRc?.rootCause ?? 'unknown');
  const remediation = parsedFlake?.remediation ?? (inferredRc && inferredRc.rootCause !== 'unknown' ? inferredRc.remediation : undefined);
  const category = parsedFlake?.category ?? (failedCount > 0 && passedCount > 0 ? 'SUSPECTED_FLAKE' : failedCount > 0 ? 'STABLE_FAILURE' : 'STABLE');

  const label = (text: string) => p.paint('cyan', text.padEnd(16));
  lines.push(p.paint('bold', '  Summary'));
  const displayName = parsedFlake?.displayName ?? input.testMeta?.displayName;
  const filePath = parsedFlake?.filePath ?? input.testMeta?.filePath;
  if (displayName) lines.push(`  ${label('Test')}${displayName}`);
  if (filePath) lines.push(`  ${label('File')}${filePath}`);
  lines.push(`  ${label('Classification')}${p.paint(categoryColor(category), category)} · root cause: ${rootCause}`);
  lines.push(`  ${label('Attempts')}${p.paint('green', `${passedCount} passed`)} · ${p.paint(failedCount > 0 ? 'red' : 'gray', `${failedCount} failed`)} · ${p.paint('gray', `${skippedCount} skipped`)} (avg ${formatDuration(avgDurationMs)})`);
  // Chronological sparkline: timeline API returns newest→oldest, so reverse for oldest→newest.
  lines.push(`  ${label('History')}${renderSparkline([...statuses].reverse(), p)}  ${p.paint('gray', '(oldest → newest)')}`);
  lines.push('');

  const timelineRows: TableCell[][] = shown.map((entry) => {
    const status = normalizeStatus(entry.attempt.status);
    const statusColor: Color = status === 'PASSED' ? 'green' : status === 'FAILED' ? 'red' : 'gray';
    const rawErr = entry.attempt.rawError ?? entry.attempt.failureSignature ?? '';
    const sanitizedErr = status === 'FAILED' && rawErr.trim()
      ? truncate(sanitizeSecrets(rawErr).replace(/\s+/g, ' ').trim(), 44)
      : '-';
    return [
      { text: entry.run.id.slice(0, 8) },
      { text: truncate(asNonEmptyString(entry.run.branch) ?? '-', 14) },
      { text: asNonEmptyString(entry.run.commitSha)?.slice(0, 7) ?? '-' },
      { text: `#${entry.attempt.attemptNumber}` },
      { text: status, color: statusColor },
      { text: formatDuration(entry.attempt.durationMs) },
      { text: sanitizedErr, color: status === 'FAILED' ? 'gray' : 'gray' },
    ];
  });
  lines.push(p.paint('bold', `  Execution Timeline (${shown.length} of ${input.timeline.length})`));
  lines.push(renderTable([
    { header: 'RUN' },
    { header: 'BRANCH' },
    { header: 'COMMIT' },
    { header: 'TRY', align: 'right' },
    { header: 'STATUS' },
    { header: 'DURATION', align: 'right' },
    { header: 'ERROR' },
  ], timelineRows, p));
  lines.push('');

  if (remediation) {
    lines.push(p.paint('bold', '  Remediation'));
    lines.push(`  ${p.paint('gray', remediation)}`);
    lines.push('');
  }
  if (FLAKY_CATEGORIES.has(category)) {
    lines.push(`${p.paint('bold', 'Quarantine:')} ${p.paint('cyan', `flakecheck quarantine ${testId} --action add --reason "${category}: ${rootCause}"`)}`);
  }
  lines.push(`${p.paint('bold', 'Dashboard:')} ${p.paint('cyan', gatewayUrl)}`);
  lines.push('');
  return lines.join('\n');
}

/* ───────────────────────────── Tests Catalog ───────────────────────────── */

export interface RunAllAttempt {
  readonly id: string;
  readonly runId: string;
  readonly testId: string;
  readonly attemptNumber: number;
  readonly status: string;
  readonly durationMs: number;
  readonly testName?: string;
  readonly filePath?: string;
  readonly suiteName?: string;
  readonly classification?: { readonly category?: string; readonly confidence?: number } | null;
}

export interface RunAllResponse {
  readonly attempts?: readonly RunAllAttempt[];
}

export interface TestCatalogEntry {
  readonly testId: string;
  readonly filePath: string;
  readonly suiteName: string;
  readonly testName: string;
  readonly displayName: string;
  readonly category: string;
  readonly passedCount: number;
  readonly failedCount: number;
  readonly skippedCount: number;
  readonly totalAttempts: number;
  readonly avgDurationMs: number;
  readonly isFlaky: boolean;
}

export type TestStatusFilter = 'all' | 'failed' | 'flaky';

export interface TestCatalogFilterOptions {
  readonly search?: string | undefined;
  readonly status?: TestStatusFilter | undefined;
  readonly limit?: number | undefined;
}

export interface TestCatalogFilterResult {
  readonly items: TestCatalogEntry[];
  readonly totalBeforeFilter: number;
  readonly filterSummary?: string | undefined;
}

export function aggregateTestsCatalog(attempts: readonly RunAllAttempt[]): TestCatalogEntry[] {
  const grouped = new Map<string, RunAllAttempt[]>();
  for (const attempt of attempts) {
    const existing = grouped.get(attempt.testId);
    if (existing) existing.push(attempt);
    else grouped.set(attempt.testId, [attempt]);
  }

  const entries: TestCatalogEntry[] = [];
  for (const [testId, group] of grouped) {
    const first = group[0];
    if (!first) continue;
    const suiteName = asNonEmptyString(first.suiteName) ?? '';
    const testName = asNonEmptyString(first.testName) ?? testId;
    const filePath = asNonEmptyString(first.filePath) ?? '-';
    const displayName = suiteName ? `${suiteName} › ${testName}` : testName;
    let passedCount = 0;
    let failedCount = 0;
    let skippedCount = 0;
    let durationSum = 0;
    let classifiedCategory: string | undefined;
    for (const attempt of group) {
      const status = normalizeStatus(attempt.status);
      if (status === 'PASSED') passedCount += 1;
      else if (status === 'FAILED') failedCount += 1;
      else skippedCount += 1;
      durationSum += Math.max(0, attempt.durationMs);
      if (!classifiedCategory && attempt.classification?.category) {
        classifiedCategory = attempt.classification.category;
      }
    }
    const category = classifiedCategory ?? (passedCount > 0 && failedCount > 0 ? 'SUSPECTED_FLAKE' : failedCount > 0 ? 'STABLE_FAILURE' : 'STABLE');
    const isFlaky = FLAKY_CATEGORIES.has(category) || (passedCount > 0 && failedCount > 0);
    entries.push({
      testId,
      filePath,
      suiteName,
      testName,
      displayName,
      category,
      passedCount,
      failedCount,
      skippedCount,
      totalAttempts: group.length,
      avgDurationMs: Math.round(durationSum / group.length),
      isFlaky,
    });
  }

  return entries.sort((a, b) =>
    Number(b.isFlaky) - Number(a.isFlaky)
    || Number(b.failedCount > 0) - Number(a.failedCount > 0)
    || a.filePath.localeCompare(b.filePath)
    || a.displayName.localeCompare(b.displayName),
  );
}

export function filterTestsCatalog(entries: readonly TestCatalogEntry[], filters: TestCatalogFilterOptions = {}): TestCatalogFilterResult {
  const totalBeforeFilter = entries.length;
  const active: string[] = [];
  let filtered = [...entries];

  if (filters.status === 'flaky') {
    filtered = filtered.filter((entry) => entry.isFlaky);
    active.push('status=flaky');
  } else if (filters.status === 'failed') {
    filtered = filtered.filter((entry) => entry.failedCount > 0);
    active.push('status=failed');
  }

  const query = filters.search?.trim().toLowerCase();
  if (query) {
    filtered = filtered.filter((entry) =>
      entry.testId.toLowerCase().includes(query)
      || entry.displayName.toLowerCase().includes(query)
      || entry.filePath.toLowerCase().includes(query)
      || entry.suiteName.toLowerCase().includes(query)
      || entry.testName.toLowerCase().includes(query),
    );
    active.push(`search="${filters.search?.trim()}"`);
  }

  if (filters.limit !== undefined && Number.isFinite(filters.limit) && filters.limit > 0) {
    filtered = filtered.slice(0, filters.limit);
  }

  return {
    items: filtered,
    totalBeforeFilter,
    ...(active.length > 0 ? { filterSummary: active.join(', ') } : {}),
  };
}

export type ResolveTargetResult =
  | { readonly kind: 'resolved'; readonly testId: string; readonly entry: TestCatalogEntry }
  | { readonly kind: 'ambiguous'; readonly matches: readonly TestCatalogEntry[] }
  | { readonly kind: 'not_found' };

/** Resolves a full testId, unique ID prefix, or unique name/file substring against the catalog. */
export function resolveTestTargetFromCatalog(query: string, entries: readonly TestCatalogEntry[]): ResolveTargetResult {
  const trimmed = query.trim();
  const lower = trimmed.toLowerCase();
  if (!trimmed) return { kind: 'not_found' };

  const exact = entries.find((entry) => entry.testId === trimmed);
  if (exact) return { kind: 'resolved', testId: exact.testId, entry: exact };

  const prefixMatches = entries.filter((entry) => entry.testId.toLowerCase().startsWith(lower));
  if (prefixMatches.length === 1 && prefixMatches[0]) {
    return { kind: 'resolved', testId: prefixMatches[0].testId, entry: prefixMatches[0] };
  }
  if (prefixMatches.length > 1) return { kind: 'ambiguous', matches: prefixMatches };

  const nameMatches = entries.filter((entry) =>
    entry.displayName.toLowerCase().includes(lower)
    || entry.testName.toLowerCase().includes(lower)
    || entry.filePath.toLowerCase().includes(lower),
  );
  if (nameMatches.length === 1 && nameMatches[0]) {
    return { kind: 'resolved', testId: nameMatches[0].testId, entry: nameMatches[0] };
  }
  if (nameMatches.length > 1) return { kind: 'ambiguous', matches: nameMatches };

  return { kind: 'not_found' };
}

export interface TestsReportInput {
  readonly repo: string;
  readonly gatewayUrl: string;
  readonly items: readonly TestCatalogEntry[];
  readonly totalBeforeFilter: number;
  readonly filterSummary?: string | undefined;
  readonly fullId?: boolean | undefined;
}

export function renderTestsReport(input: TestsReportInput, palette: Palette = createPalette(false)): string {
  const p = palette;
  const countText = input.items.length === input.totalBeforeFilter
    ? `${input.items.length} test(s)`
    : `${input.items.length} of ${input.totalBeforeFilter} test(s)`;
  const filterSuffix = input.filterSummary ? ` (${input.filterSummary})` : '';
  const lines: string[] = [
    '',
    renderHeader('📋', 'FlakeCheck Tests', `${input.repo} · ${countText}${filterSuffix}`, p),
    '',
  ];

  if (input.items.length === 0) {
    if (input.filterSummary) {
      lines.push(`  ${p.paint('cyan', 'ℹ')} No tests matched (${input.filterSummary}).`);
    } else {
      lines.push(`  ${p.paint('cyan', 'ℹ')} No tests ingested yet for ${input.repo}.`);
    }
    lines.push('');
    lines.push(`${p.paint('bold', 'Dashboard:')} ${p.paint('cyan', input.gatewayUrl)}`);
    lines.push('');
    return lines.join('\n');
  }

  const rows: TableCell[][] = input.items.map((entry) => [
    { text: input.fullId ? entry.testId : entry.testId.slice(0, 12), color: 'cyan' },
    { text: truncate(entry.displayName, 38) },
    { text: truncate(entry.filePath, 26) },
    { text: entry.category, color: categoryColor(entry.category) },
    { text: `${entry.passedCount}/${entry.failedCount}`, color: entry.failedCount > 0 ? 'yellow' : 'green' },
    { text: formatDuration(entry.avgDurationMs) },
  ]);

  lines.push(renderTable([
    { header: 'ID' },
    { header: 'TEST' },
    { header: 'FILE' },
    { header: 'CATEGORY' },
    { header: 'PASS/FAIL', align: 'right' },
    { header: 'AVG', align: 'right' },
  ], rows, p));
  lines.push('');
  if (input.totalBeforeFilter > input.items.length && !input.filterSummary) {
    lines.push(p.paint('gray', `  Showing ${input.items.length} of ${input.totalBeforeFilter} tests. Use --search <query> or --limit <n> to narrow down.`));
    lines.push('');
  }
  lines.push(`${p.paint('bold', 'Inspect a test:')}  ${p.paint('cyan', 'flakecheck inspect <id-or-name>')}`);
  lines.push(`${p.paint('bold', 'Quarantine:')}      ${p.paint('cyan', 'flakecheck quarantine <id-or-name> --action add')}`);
  lines.push(`${p.paint('bold', 'Dashboard:')}       ${p.paint('cyan', input.gatewayUrl)}`);
  lines.push('');
  return lines.join('\n');
}
