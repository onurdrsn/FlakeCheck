import { createHash } from 'node:crypto';
import {
  calculateWaste,
  classifyTest,
  FLAKY_CATEGORIES,
  type AttemptRecord,
  type AttemptStatus,
  type ClassificationCategory,
  type RootCauseCategory,
  type RunRecord,
  type TestClassification,
} from './engine.js';
import {
  DEMO_BRANCH,
  DEMO_COMMITS,
  DEMO_REPO,
  DEMO_RUNNERS,
  DEMO_START,
  DEMO_TESTS,
  type DemoFramework,
  type DemoTest,
} from './demo-dataset.js';
import { createPalette, formatDuration, formatPercent, renderBar, renderHeader, renderTable, truncate, type Color, type Palette, type TableCell } from './terminal.js';

export const LOCAL_CTA = 'npx @onurdrsn/flakecheck analyze ./path/to/junit.xml --local';
export const HOSTED_URL = 'https://flakecheck.onurd.com.tr';

/** Projection basis for the monthly estimate: 20 pipeline runs/day × 30 days. */
const PROJECTED_RUNS_PER_MONTH = 20 * 30;

export type DemoAction = 'QUARANTINE' | 'QUARANTINE_ENV' | 'FIX' | 'NONE';

export interface DemoTestResult {
  readonly testId: string;
  readonly framework: DemoFramework;
  readonly file: string;
  readonly suite: string;
  readonly name: string;
  readonly category: ClassificationCategory;
  readonly rootCause: RootCauseCategory;
  readonly remediation: string;
  readonly flakinessScore: number;
  readonly failedRuns: number;
  readonly totalRuns: number;
  readonly failureRate: number;
  readonly wilsonLow: number;
  readonly wilsonHigh: number;
  readonly failingEnvironments: readonly string[];
  readonly action: DemoAction;
}

export interface DemoResult {
  readonly repo: string;
  readonly branch: string;
  readonly runs: number;
  readonly commits: number;
  readonly runners: number;
  readonly frameworks: readonly DemoFramework[];
  readonly totalTests: number;
  readonly evaluatedTests: number;
  readonly skippedTests: number;
  readonly totalAttempts: number;
  readonly healthScore: number;
  readonly activeFlakes: number;
  readonly stableFailures: number;
  readonly wasteMs: number;
  readonly wasteUsd: number;
  readonly projectedMonthlyWasteMs: number;
  readonly projectedMonthlyWasteUsd: number;
  readonly tests: readonly DemoTestResult[];
}

function testIdFor(test: DemoTest): string {
  return `fc_${createHash('sha256').update(`${DEMO_REPO}:${test.file}::${test.suite}::${test.name}`).digest('hex').slice(0, 12)}`;
}

function buildRuns(): RunRecord[] {
  const runs: RunRecord[] = [];
  DEMO_COMMITS.forEach((commitSha, commitIndex) => {
    DEMO_RUNNERS.forEach((runner, runnerIndex) => {
      runs.push({
        id: `run-${commitIndex + 1}-${runnerIndex + 1}`,
        commitSha,
        envFingerprint: runner.env,
        createdAt: new Date(DEMO_START + commitIndex * 6 * 3_600_000 + runnerIndex * 60_000),
        setupDurationMs: runner.setupDurationMs,
        costPerMinuteUsd: runner.costPerMinuteUsd,
      });
    });
  });
  return runs;
}

function attemptsFor(test: DemoTest, testId: string, runs: readonly RunRecord[]): AttemptRecord[] {
  const attempts: AttemptRecord[] = [];
  runs.forEach((run, index) => {
    const symbol = test.history[index] ?? 'P';
    // Deterministic ±15% duration jitter so runs do not look copy-pasted.
    const jitter = 1 + (((index * 7 + test.name.length) % 7) - 3) * 0.05;
    const durationMs = Math.round(test.durationMs * jitter);
    const push = (status: AttemptStatus, attemptNumber: number) => attempts.push({
      runId: run.id, testId, status, attemptNumber, durationMs: status === 'SKIPPED' ? 0 : durationMs,
      rawError: status === 'FAILED' ? test.error ?? null : null,
    });
    if (symbol === 'R') { push('FAILED', 1); push('PASSED', 2); }
    else push(symbol === 'F' ? 'FAILED' : symbol === 'S' ? 'SKIPPED' : 'PASSED', 1);
  });
  return attempts;
}

function actionFor(classification: TestClassification): DemoAction {
  if (classification.category === 'ENVIRONMENT_SENSITIVE') return 'QUARANTINE_ENV';
  if (FLAKY_CATEGORIES.has(classification.category)) return 'QUARANTINE';
  if (['STABLE_FAILURE', 'REGRESSION', 'INFRASTRUCTURE_FAILURE'].includes(classification.category)) return 'FIX';
  return 'NONE';
}

/** Instability contribution (0..1) of a test to the Health Score. */
function instabilityOf(result: DemoTestResult): number {
  if (FLAKY_CATEGORIES.has(result.category)) return result.flakinessScore / 100;
  if (result.action === 'FIX') return 1;
  return 0;
}

export function runDemoAnalysis(): DemoResult {
  const runs = buildRuns();
  const allAttempts: AttemptRecord[] = [];
  const tests: DemoTestResult[] = [];

  for (const test of DEMO_TESTS) {
    const testId = testIdFor(test);
    const attempts = attemptsFor(test, testId, runs);
    allAttempts.push(...attempts);
    if (attempts.every((a) => a.status === 'SKIPPED')) continue;
    const classification = classifyTest(testId, attempts, runs);
    const byRun = new Map<string, AttemptRecord[]>();
    for (const attempt of attempts) byRun.set(attempt.runId, [...(byRun.get(attempt.runId) ?? []), attempt]);
    const totalRuns = [...byRun.values()].filter((group) => group.some((a) => a.status !== 'SKIPPED')).length;
    const failedRuns = [...byRun.values()].filter((group) => group.some((a) => a.status === 'FAILED')).length;
    tests.push({
      testId,
      framework: test.framework,
      file: test.file,
      suite: test.suite,
      name: test.name,
      category: classification.category,
      rootCause: classification.rootCause.rootCause,
      remediation: classification.rootCause.remediation,
      flakinessScore: classification.score.flakinessScore,
      failedRuns,
      totalRuns,
      failureRate: totalRuns > 0 ? failedRuns / totalRuns : 0,
      wilsonLow: classification.score.confidenceInterval.low,
      wilsonHigh: classification.score.confidenceInterval.high,
      failingEnvironments: classification.failingEnvironments,
      action: actionFor(classification),
    });
  }

  const flaky = tests.filter((t) => FLAKY_CATEGORIES.has(t.category));
  const waste = calculateWaste(new Set(flaky.map((t) => t.testId)), allAttempts, runs);
  const instability = tests.reduce((sum, t) => sum + instabilityOf(t), 0);
  const factor = PROJECTED_RUNS_PER_MONTH / runs.length;

  return {
    repo: DEMO_REPO,
    branch: DEMO_BRANCH,
    runs: runs.length,
    commits: DEMO_COMMITS.length,
    runners: DEMO_RUNNERS.length,
    frameworks: [...new Set(DEMO_TESTS.map((t) => t.framework))],
    totalTests: DEMO_TESTS.length,
    evaluatedTests: tests.length,
    skippedTests: DEMO_TESTS.length - tests.length,
    totalAttempts: allAttempts.length,
    healthScore: tests.length ? Math.max(0, Math.round(100 * (1 - instability / tests.length))) : 100,
    activeFlakes: flaky.length,
    stableFailures: tests.filter((t) => t.action === 'FIX').length,
    wasteMs: waste.wasteMs,
    wasteUsd: waste.wasteUsd,
    projectedMonthlyWasteMs: waste.wasteMs * factor,
    projectedMonthlyWasteUsd: waste.wasteUsd * factor,
    tests: [...tests].sort((a, b) => rank(a) - rank(b) || b.flakinessScore - a.flakinessScore || a.file.localeCompare(b.file)),
  };
}

const CATEGORY_RANK: Readonly<Record<ClassificationCategory, number>> = {
  PROVEN_FLAKE: 0, ENVIRONMENT_SENSITIVE: 1, SUSPECTED_FLAKE: 2, INFRASTRUCTURE_FAILURE: 3,
  REGRESSION: 4, STABLE_FAILURE: 5, INSUFFICIENT_DATA: 6, STABLE: 7,
};
const rank = (t: DemoTestResult) => CATEGORY_RANK[t.category];

const FRAMEWORK_LABEL: Readonly<Record<DemoFramework, string>> = { playwright: 'Playwright', jest: 'Jest', pytest: 'pytest', go: 'Go' };

function categoryColor(category: ClassificationCategory): Color {
  if (category === 'STABLE') return 'green';
  if (FLAKY_CATEGORIES.has(category)) return 'yellow';
  return category === 'INSUFFICIENT_DATA' ? 'gray' : 'red';
}

function money(usd: number): string {
  return `$${usd.toFixed(usd < 10 ? 2 : 0)}`;
}

function shortName(test: DemoTestResult): string {
  return test.framework === 'go' ? test.name : `${test.suite} › ${test.name}`;
}

export function renderDemoReport(result: DemoResult, palette: Palette = createPalette(false)): string {
  const p = palette;
  const healthColor: Color = result.healthScore >= 80 ? 'green' : result.healthScore >= 60 ? 'yellow' : 'red';
  const label = (text: string) => p.paint('cyan', text.padEnd(16));
  const lines: string[] = [];

  lines.push('');
  lines.push(renderHeader('🧪', 'FlakeCheck Demo', 'offline analysis of an embedded synthetic CI dataset (no account, no network)', p));
  lines.push('');
  lines.push(`  ${label('Repository')}${result.repo} (${result.branch}) · ${result.commits} commits · ${result.runs} CI runs · ${result.runners} runners`);
  lines.push(`  ${label('Frameworks')}${result.frameworks.map((f) => FRAMEWORK_LABEL[f]).join(', ')} · ${result.totalTests} tests · ${result.totalAttempts} attempts`);
  lines.push('');
  lines.push(p.paint('bold', '  Summary'));
  lines.push(`  ${label('Health Score')}${renderBar(result.healthScore, 100, 14, healthColor, p)}  ${p.paint(healthColor, p.paint('bold', `${result.healthScore}/100`))}`);
  lines.push(`  ${label('Active Flakes')}${p.paint(result.activeFlakes ? 'yellow' : 'green', String(result.activeFlakes))} of ${result.evaluatedTests} evaluated tests` +
    `${result.stableFailures ? ` · ${p.paint('red', String(result.stableFailures))} deterministic failure(s)` : ''}` +
    `${result.skippedTests ? ` · ${result.skippedTests} skipped` : ''}`);
  lines.push(`  ${label('Runner Waste')}${p.paint('bold', formatDuration(result.wasteMs))} across ${result.runs} runs ${p.paint('gray', `(≈ ${formatDuration(result.projectedMonthlyWasteMs)}/month at 20 runs/day)`)}`);
  lines.push(`  ${label('Estimated Cost')}${p.paint('bold', money(result.wasteUsd))} across ${result.runs} runs ${p.paint('gray', `(≈ ${money(result.projectedMonthlyWasteUsd)}/month · GitHub-hosted runner rates)`)}`);
  lines.push('');

  const rows: TableCell[][] = result.tests.map((test) => [
    { text: truncate(shortName(test), 40) },
    { text: FRAMEWORK_LABEL[test.framework] },
    { text: test.category, color: categoryColor(test.category) },
    { text: test.category === 'STABLE' ? '-' : test.rootCause, ...(test.category === 'STABLE' ? { color: 'gray' as const } : {}) },
    { text: `${test.failedRuns}/${test.totalRuns}` },
    { text: test.category === 'STABLE' ? '-' : `${formatPercent(test.wilsonLow)}–${formatPercent(test.wilsonHigh)}` },
    { text: String(test.flakinessScore), ...(test.flakinessScore >= 35 ? { color: 'yellow' as const } : {}) },
  ]);
  lines.push(renderTable([
    { header: 'TEST' },
    { header: 'FRAMEWORK' },
    { header: 'CLASSIFICATION' },
    { header: 'ROOT CAUSE' },
    { header: 'FAILED', align: 'right' },
    { header: 'WILSON 95% CI', align: 'right' },
    { header: 'SCORE', align: 'right' },
  ], rows, p));
  lines.push(p.paint('gray', '  FAILED = runs with ≥1 failed attempt · WILSON 95% CI = confidence interval on the instability rate · SCORE = 0–100 flakiness'));
  lines.push('');

  const actionable = result.tests.filter((t) => t.action !== 'NONE');
  lines.push(p.paint('bold', '  Recommended Quarantine Actions'));
  if (actionable.length === 0) lines.push(`  ${p.paint('green', '✔ Nothing to quarantine.')}`);
  actionable.forEach((test, index) => {
    const where = `${test.file} › ${shortName(test)}`;
    const n = `${index + 1}.`.padStart(3);
    if (test.action === 'FIX') {
      lines.push(`  ${n} ${p.paint('red', 'FIX       ')} ${where}`);
      lines.push(`       ${p.paint('gray', `${test.category}: fails deterministically — do not quarantine, fix the test or the code.`)}`);
      return;
    }
    const scope = test.action === 'QUARANTINE_ENV' ? ` on ${test.failingEnvironments.map((env) => env.split(' · ')[0]).join(', ')}` : '';
    lines.push(`  ${n} ${p.paint('yellow', 'QUARANTINE')} ${where}${scope}`);
    lines.push(`       ${p.paint('gray', `${test.category} · ${test.rootCause} — ${test.remediation}`)}`);
    lines.push(`       ${p.paint('cyan', `$ flakecheck quarantine ${test.testId} --action add --reason "${test.category}: ${test.rootCause}"`)}`);
  });
  lines.push('');
  lines.push(`${p.paint('bold', 'Try on your own repo:')} ${p.paint('cyan', LOCAL_CTA)}`);
  lines.push(`${p.paint('bold', 'Hosted dashboard & CI history:')} ${p.paint('cyan', HOSTED_URL)}`);
  lines.push('');
  return lines.join('\n');
}
