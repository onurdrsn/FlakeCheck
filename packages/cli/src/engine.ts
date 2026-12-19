/**
 * Offline FlakeCheck analysis engine.
 *
 * A dependency-free port of the deterministic logic used by the hosted Analysis Service
 * (services/analysis-service: scoring.ts, root-cause.ts, classifier.ts, waste.ts) so that
 * `flakecheck demo` and `flakecheck analyze --local` produce the same kind of verdicts
 * without a Gateway, an account, or network access.
 */

export type AttemptStatus = 'PASSED' | 'FAILED' | 'SKIPPED';

export type ClassificationCategory =
  | 'PROVEN_FLAKE'
  | 'ENVIRONMENT_SENSITIVE'
  | 'INFRASTRUCTURE_FAILURE'
  | 'REGRESSION'
  | 'STABLE_FAILURE'
  | 'SUSPECTED_FLAKE'
  | 'INSUFFICIENT_DATA'
  | 'STABLE';

export type RootCauseCategory =
  | 'timing_race'
  | 'order_dependency'
  | 'network_external'
  | 'shared_state'
  | 'resource_concurrency'
  | 'environment_diff'
  | 'unknown';

export interface RunRecord {
  readonly id: string;
  readonly commitSha: string;
  readonly envFingerprint: string;
  readonly createdAt: Date;
  readonly setupDurationMs: number;
  readonly codeDiff?: boolean;
  /** Runner cost in USD per minute for this run's environment */
  readonly costPerMinuteUsd?: number;
}

export interface AttemptRecord {
  readonly runId: string;
  readonly testId: string;
  readonly status: AttemptStatus;
  readonly attemptNumber: number;
  readonly durationMs: number;
  readonly rawError?: string | null;
}

export interface ConfidenceInterval {
  readonly low: number;
  readonly high: number;
}

export interface FlakinessScore {
  readonly flakinessScore: number;
  readonly flipRate: number;
  readonly rerunFlakeRate: number;
  readonly passCount: number;
  readonly failCount: number;
  readonly sampleSize: number;
  readonly flipCount: number;
  readonly rerunFlakeCount: number;
  readonly instabilityEvents: number;
  readonly instabilityTrials: number;
  readonly confidenceInterval: ConfidenceInterval;
  readonly isFlaky: boolean;
}

export interface RootCauseResult {
  readonly rootCause: RootCauseCategory;
  readonly ruleId: string;
  readonly confidence: number;
  readonly evidence: readonly string[];
  readonly remediation: string;
}

export interface TestClassification {
  readonly testId: string;
  readonly category: ClassificationCategory;
  readonly confidence: number;
  readonly score: FlakinessScore;
  readonly rootCause: RootCauseResult;
  /** Envs where every attempt failed while another env passed on the same commit */
  readonly failingEnvironments: readonly string[];
}

export const FLAKY_CATEGORIES: ReadonlySet<ClassificationCategory> = new Set<ClassificationCategory>([
  'PROVEN_FLAKE',
  'ENVIRONMENT_SENSITIVE',
  'SUSPECTED_FLAKE',
]);

const Z_95 = 1.96;
const MIN_SAMPLE_SIZE = 5;
const FLAKY_SCORE_THRESHOLD = 35;

/** Wilson score interval for a binomial proportion (robust on small samples). */
export function wilsonInterval(successes: number, total: number, z = Z_95): ConfidenceInterval {
  if (total <= 0) return { low: 0, high: 0 };
  const p = Math.max(0, Math.min(1, successes / total));
  const z2 = z * z;
  const denom = 1 + z2 / total;
  const center = p + z2 / (2 * total);
  const half = z * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total);
  return {
    low: Math.max(0, Math.round(((center - half) / denom) * 10000) / 10000),
    high: Math.min(1, Math.round(((center + half) / denom) * 10000) / 10000),
  };
}

function groupBy<T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    const bucket = map.get(k);
    if (bucket) bucket.push(item);
    else map.set(k, [item]);
  }
  return map;
}

const sortRuns = (runs: readonly RunRecord[]) => [...runs].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());

export function computeFlakinessScore(attempts: readonly AttemptRecord[], runs: readonly RunRecord[]): FlakinessScore {
  const orderedRuns = sortRuns(runs);
  const nonSkipped = attempts.filter((a) => a.status !== 'SKIPPED');
  const passCount = nonSkipped.filter((a) => a.status === 'PASSED').length;
  const failCount = nonSkipped.filter((a) => a.status === 'FAILED').length;
  const sampleSize = nonSkipped.length;
  const byRun = groupBy(nonSkipped, (a) => a.runId);

  // 1. Rerun signal: same commit + environment saw both PASSED and FAILED.
  const byCommitEnv = new Map<string, AttemptRecord[]>();
  for (const run of orderedRuns) {
    const runAttempts = byRun.get(run.id) ?? [];
    if (runAttempts.length === 0) continue;
    const key = `${run.commitSha}:${run.envFingerprint}`;
    byCommitEnv.set(key, [...(byCommitEnv.get(key) ?? []), ...runAttempts]);
  }
  let rerunGroups = 0;
  let rerunFlakeCount = 0;
  for (const group of byCommitEnv.values()) {
    if (group.length < 2) continue;
    rerunGroups += 1;
    if (group.some((a) => a.status === 'PASSED') && group.some((a) => a.status === 'FAILED')) rerunFlakeCount += 1;
  }
  const rerunFlakeRate = rerunGroups > 0 ? rerunFlakeCount / rerunGroups : 0;

  // 2. History signal: outcome flips across consecutive runs without a code diff.
  const outcomes: Array<{ outcome: AttemptStatus; codeDiff: boolean }> = [];
  for (const run of orderedRuns) {
    const group = byRun.get(run.id) ?? [];
    if (group.length === 0) continue;
    outcomes.push({ outcome: group.some((a) => a.status === 'PASSED') ? 'PASSED' : 'FAILED', codeDiff: Boolean(run.codeDiff) });
  }
  let transitions = 0;
  let flipCount = 0;
  for (let i = 1; i < outcomes.length; i += 1) {
    const prev = outcomes[i - 1];
    const curr = outcomes[i];
    if (!prev || !curr) continue;
    transitions += 1;
    if (prev.outcome !== curr.outcome && !curr.codeDiff) flipCount += 1;
  }
  const flipRate = transitions > 0 ? flipCount / transitions : 0;

  // 3. Wilson 95% CI on the observed instability rate.
  const instabilityEvents = rerunFlakeCount + flipCount;
  const instabilityTrials = Math.max(1, rerunGroups + transitions);
  const confidenceInterval = sampleSize > 0 ? wilsonInterval(instabilityEvents, instabilityTrials) : { low: 0, high: 0 };

  // 4. Composite 0-100 score with sample-size damping.
  const meetsMinSampleSize = sampleSize >= MIN_SAMPLE_SIZE;
  const damping = rerunFlakeCount > 0 ? 1 : Math.min(1, sampleSize / MIN_SAMPLE_SIZE);
  const rerunSignal = rerunFlakeCount > 0 ? Math.min(1, 0.7 + rerunFlakeRate * 0.3) : 0;
  const historySignal = Math.min(1, flipRate * 2);
  let raw = 0;
  if (rerunSignal > 0 && historySignal > 0) raw = rerunSignal * 0.65 + historySignal * 0.35;
  else if (rerunSignal > 0) raw = Math.max(rerunSignal * 0.85, rerunSignal * 0.65 + 0.2);
  else if (historySignal > 0) raw = historySignal * 0.75 * damping;
  const flakinessScore = Math.max(0, Math.min(100, Math.round(raw * 100)));

  return {
    flakinessScore,
    flipRate: Math.round(flipRate * 10000) / 10000,
    rerunFlakeRate: Math.round(rerunFlakeRate * 10000) / 10000,
    passCount,
    failCount,
    sampleSize,
    flipCount,
    rerunFlakeCount,
    instabilityEvents,
    instabilityTrials,
    confidenceInterval,
    isFlaky: (meetsMinSampleSize || rerunFlakeCount > 0) && flakinessScore >= FLAKY_SCORE_THRESHOLD,
  };
}

interface RootCauseRule {
  readonly id: string;
  readonly category: Exclude<RootCauseCategory, 'unknown' | 'environment_diff'>;
  readonly confidence: number;
  readonly patterns: readonly RegExp[];
  readonly remediation: string;
}

const ROOT_CAUSE_RULES: readonly RootCauseRule[] = [
  {
    id: 'RC_NETWORK_EXTERNAL',
    category: 'network_external',
    confidence: 92,
    patterns: [
      /\bECONNREFUSED\b/i, /\bECONNRESET\b/i, /\bETIMEDOUT\b/i, /\bENOTFOUND\b/i, /\bEAI_AGAIN\b/i,
      /socket hang up/i, /fetch failed/i, /\b(502|503|504)\s*(bad gateway|service unavailable|gateway timeout)?\b/i,
      /\b429\b.*too many requests/i, /rate\s*limit\s*exceeded/i, /ERR_CONNECTION_REFUSED|ERR_NAME_NOT_RESOLVED/i,
    ],
    remediation: 'Mock external HTTP dependencies (MSW, Nock, WireMock) or use an isolated local container instead of live third-party endpoints.',
  },
  {
    id: 'RC_RESOURCE_CONCURRENCY',
    category: 'resource_concurrency',
    confidence: 90,
    patterns: [
      /\bENOMEM\b/i, /heap out of memory/i, /\bSIGKILL\b|exit\s*(code\s*)?137/i, /\bEMFILE\b|too many open files/i,
      /disk\s*full|no\s*space\s*left\s*on\s*device|\bENOSPC\b/i, /worker\s*(pool|thread)?\s*(exhausted|terminated|crashed)/i,
      /connection\s*pool\s*(exhausted|timeout)/i,
    ],
    remediation: 'Reduce runner concurrency (--maxWorkers=2 / --workers=2 / -n 2), close handles and pools in teardown hooks, and raise runner memory.',
  },
  {
    id: 'RC_SHARED_STATE',
    category: 'shared_state',
    confidence: 88,
    patterns: [
      /duplicate key value violates unique constraint/i, /UNIQUE constraint failed/i, /deadlock detected/i,
      /SQLITE_BUSY|database is locked/i, /\bEADDRINUSE\b|address already in use/i, /file\s*(is\s*)?locked|\bEBUSY\b/i,
      /already exists.*fixture|dirty\s*state/i,
    ],
    remediation: 'Isolate per-test state: ephemeral ports (port 0), rolled-back transactions or per-worker schemas, and unique temp directories.',
  },
  {
    id: 'RC_TIMING_RACE',
    category: 'timing_race',
    confidence: 86,
    patterns: [
      /exceeded timeout of \d+|timed out after \d+|Timeout \d+ms exceeded/i, /async callback was not invoked within/i,
      /element is detached from the DOM|stale element reference/i, /waiting for (selector|locator|element|navigation|response)/i,
      /setTimeout|setInterval|race condition/i, /act\(\.\.\.\) warning|cannot log after tests are done/i,
      /context\.?\s*deadline exceeded|context canceled/i,
    ],
    remediation: 'Replace fixed sleeps with deterministic event waits or fake timers, and await all pending async work before teardown.',
  },
  {
    id: 'RC_ORDER_DEPENDENCY',
    category: 'order_dependency',
    confidence: 84,
    patterns: [
      /order[- ]dependent|depends on previous test/i, /beforeAll.*state|afterAll.*cleanup/i,
      /mock.*not reset|spy.*already called|unexpected call count/i, /global\s*(state|variable|singleton)\s*(mutated|polluted)/i,
      /expected .* to be 0.*received [1-9]/i,
    ],
    remediation: 'Reset mocks, spies, singletons and module state in beforeEach/afterEach, and verify isolation with randomized test order.',
  },
];

const ENV_DIFF_REMEDIATION = 'Pin runtime versions, timezone (TZ=UTC), locale, fonts and OS-specific path handling across local and CI runner images.';
const UNKNOWN_REMEDIATION = 'Capture verbose logs and rerun diagnostics to isolate timing, shared state, or external dependencies.';

function snippet(text: string, match: RegExpMatchArray): string {
  const index = match.index ?? 0;
  return text.slice(Math.max(0, index - 40), Math.min(text.length, index + match[0].length + 80)).replace(/\s+/g, ' ').trim();
}

/** Rule-based root cause for a set of failure messages (no run/environment context). */
export function classifyFailureText(messages: readonly string[]): RootCauseResult {
  for (const rule of ROOT_CAUSE_RULES) {
    const evidence: string[] = [];
    for (const message of messages) {
      if (!message.trim()) continue;
      const match = rule.patterns.map((pattern) => message.match(pattern)).find((m): m is RegExpMatchArray => m !== null);
      if (match) {
        const text = snippet(message, match);
        if (!evidence.includes(text)) evidence.push(text);
      }
      if (evidence.length >= 3) break;
    }
    if (evidence.length > 0) {
      return { rootCause: rule.category, ruleId: rule.id, confidence: rule.confidence, evidence, remediation: rule.remediation };
    }
  }
  return { rootCause: 'unknown', ruleId: 'RC_UNKNOWN', confidence: 0, evidence: [], remediation: UNKNOWN_REMEDIATION };
}

interface EnvSplit { readonly commitSha: string; readonly passingEnv: string; readonly failingEnvs: string[] }

function environmentSplit(attempts: readonly AttemptRecord[], runs: readonly RunRecord[]): EnvSplit | undefined {
  const byRun = groupBy(attempts.filter((a) => a.status !== 'SKIPPED'), (a) => a.runId);
  for (const [commitSha, commitRuns] of groupBy(runs, (r) => r.commitSha)) {
    const byEnv = new Map<string, AttemptRecord[]>();
    for (const run of commitRuns) byEnv.set(run.envFingerprint, [...(byEnv.get(run.envFingerprint) ?? []), ...(byRun.get(run.id) ?? [])]);
    const entries = [...byEnv.entries()].filter(([, group]) => group.length > 0);
    const passing = entries.find(([, group]) => group.every((a) => a.status === 'PASSED'));
    const failing = entries.filter(([, group]) => group.every((a) => a.status === 'FAILED')).map(([env]) => env);
    if (passing && failing.length > 0) return { commitSha, passingEnv: passing[0], failingEnvs: failing };
  }
  return undefined;
}

/** 6-class root cause (+ unknown): environment differential first, then log/stack-trace rules. */
export function classifyRootCause(attempts: readonly AttemptRecord[], runs: readonly RunRecord[]): RootCauseResult {
  const split = environmentSplit(attempts, runs);
  if (split) {
    return {
      rootCause: 'environment_diff',
      ruleId: 'RC_ENV_DIFF',
      confidence: 94,
      evidence: [`Commit ${split.commitSha.slice(0, 7)} passed on "${split.passingEnv}" and failed on "${split.failingEnvs.join(', ')}".`],
      remediation: ENV_DIFF_REMEDIATION,
    };
  }
  return classifyFailureText(attempts.filter((a) => a.status === 'FAILED').map((a) => a.rawError ?? ''));
}

const INFRASTRUCTURE = /ECONNREFUSED|ETIMEDOUT|ECONNRESET|SIGKILL|EXIT\s*(CODE\s*)?137|DISK\s*FULL|NO\s*SPACE/i;

/** Deterministic classification with the same precedence as the hosted Analysis Service. */
export function classifyTest(testId: string, attempts: readonly AttemptRecord[], allRuns: readonly RunRecord[]): TestClassification {
  const runIds = new Set(attempts.map((a) => a.runId));
  const runs = sortRuns(allRuns.filter((run) => runIds.has(run.id)));
  const score = computeFlakinessScore(attempts, runs);
  const rootCause = classifyRootCause(attempts, runs);
  const split = environmentSplit(attempts, runs);
  const result = (category: ClassificationCategory, confidence: number): TestClassification => ({
    testId, category, confidence, score, rootCause, failingEnvironments: split?.failingEnvs ?? [],
  });
  const byRun = groupBy(attempts.filter((a) => a.status !== 'SKIPPED'), (a) => a.runId);
  const failed = (a: AttemptRecord) => a.status === 'FAILED';

  if (!attempts.some(failed)) return result('STABLE', 100);
  if (score.rerunFlakeCount > 0) return result('PROVEN_FLAKE', 100);
  if (split) return result('ENVIRONMENT_SENSITIVE', 90);

  const latest = runs.at(-1);
  const latestAttempts = latest ? byRun.get(latest.id) ?? [] : [];
  if (latestAttempts.some((a) => failed(a) && INFRASTRUCTURE.test(a.rawError ?? ''))) return result('INFRASTRUCTURE_FAILURE', 80);

  const earlier = runs.slice(0, -1);
  const earlierPassed = earlier.length >= 5 && earlier.slice(-5).every((run) => (byRun.get(run.id) ?? []).some((a) => a.status === 'PASSED'));
  if (earlierPassed && latest?.codeDiff && latestAttempts.length > 0 && latestAttempts.every(failed)) return result('REGRESSION', 85);

  const lastThree = runs.slice(-3);
  if (lastThree.length >= 3 && new Set(lastThree.map((run) => run.commitSha)).size >= 2
    && lastThree.every((run) => (byRun.get(run.id) ?? []).length > 0 && (byRun.get(run.id) ?? []).every(failed))) {
    return result('STABLE_FAILURE', 90);
  }
  if (score.flipRate >= 0.15 || score.isFlaky) return result('SUSPECTED_FLAKE', Math.min(100, score.flipCount * 25));
  if (runs.length < 3) return result('INSUFFICIENT_DATA', 0);
  return result('SUSPECTED_FLAKE', Math.min(100, Math.max(25, score.flipCount * 25)));
}

export interface WasteResult {
  readonly wasteMs: number;
  readonly wasteUsd: number;
}

/**
 * CI waste attributable to flaky tests: every failed attempt of a flaky test is wasted compute,
 * plus runner spin-up (setup) for every run that had to retry or re-run because of it.
 */
export function calculateWaste(
  flakyTestIds: ReadonlySet<string>,
  attempts: readonly AttemptRecord[],
  runs: readonly RunRecord[],
  defaultCostPerMinuteUsd = 0.008,
): WasteResult {
  const runById = new Map(runs.map((run) => [run.id, run]));
  const rate = (runId: string) => runById.get(runId)?.costPerMinuteUsd ?? defaultCostPerMinuteUsd;
  const wasted = attempts.filter((a) => flakyTestIds.has(a.testId) && a.status === 'FAILED');
  let wasteMs = 0;
  let wasteUsd = 0;
  for (const attempt of wasted) {
    wasteMs += attempt.durationMs;
    wasteUsd += (attempt.durationMs / 60000) * rate(attempt.runId);
  }
  for (const runId of new Set(wasted.map((a) => a.runId))) {
    const setup = runById.get(runId)?.setupDurationMs ?? 0;
    wasteMs += setup;
    wasteUsd += (setup / 60000) * rate(runId);
  }
  return { wasteMs, wasteUsd };
}

const BEARER_OR_API_KEY = /bearer\s+[a-zA-Z0-9_.-]{20,}|(?:ghp|gho|glpat|AKIA)[a-zA-Z0-9]{16,}/gi;
const JWT = /ey[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.?[A-Za-z0-9_.+/=-]*/g;
const KEY_VALUE_CREDENTIAL = /((?:password|secret|token|api_?key))\s*[:=]\s*["']?([^"' \s]+)/gi;

/** Same masking rules as @flakecheck/shared-kernel sanitizeSecrets (kept local so the CLI stays dependency-free). */
export function sanitizeSecrets(input: string): string {
  return input
    .replace(BEARER_OR_API_KEY, '<SECRET_MASKED>')
    .replace(JWT, '<JWT_MASKED>')
    .replace(KEY_VALUE_CREDENTIAL, (_match, key: string) => `${key}=<REDACTED>`);
}
