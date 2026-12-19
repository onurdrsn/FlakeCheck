/**
 * Local-only report analysis for `flakecheck analyze <file-or-glob> --local`.
 *
 * Parses test reports on disk (same formats and field mapping as services/ingestion-service
 * parsers) without any network access, then summarizes totals, retries/flaky indicators,
 * durations, slowest and failing tests, with rule-based root-cause hints.
 */
import { classifyFailureText, sanitizeSecrets, type AttemptStatus, type RootCauseCategory } from './engine.js';
import { createPalette, escapeMarkdownCell, formatDuration, renderBar, renderHeader, renderTable, truncate, type Palette, type TableCell } from './terminal.js';

export const LOCAL_FORMATS = ['junit', 'ctrf', 'jest', 'vitest', 'playwright', 'pytest', 'mocha', 'go'] as const;
export type LocalFormat = (typeof LOCAL_FORMATS)[number];
export const LOCAL_OUTPUTS = ['table', 'json', 'markdown'] as const;
export type LocalOutput = (typeof LOCAL_OUTPUTS)[number];

export interface LocalAttempt {
  readonly file: string;
  readonly suite: string;
  readonly name: string;
  readonly status: AttemptStatus;
  readonly durationMs: number;
  readonly error?: string;
}

export class ReportParseError extends Error {
  constructor(readonly format: string, readonly source: string, message: string) {
    super(`Could not parse ${source} as ${format}: ${message}`);
    this.name = 'ReportParseError';
  }
}

type JsonRecord = Record<string, unknown>;
const asRecord = (value: unknown): JsonRecord => (value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : {});
const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const asString = (value: unknown, fallback = ''): string => (typeof value === 'string' ? value : typeof value === 'number' ? String(value) : fallback);
const asNumber = (value: unknown): number => {
  const parsed = typeof value === 'number' ? value : Number(value ?? 0);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
};

function statusOf(value: unknown): AttemptStatus {
  const status = asString(value).toLowerCase();
  if (/skip|pending|todo|disabled|xfail/.test(status)) return 'SKIPPED';
  if (status === 'passed' || status === 'pass' || status === 'ok' || status === 'success' || status === 'expected' || status === 'xpassed') return 'PASSED';
  return 'FAILED';
}

/* ───────────────────────────── JUnit XML ───────────────────────────── */

function decodeXml(value: string): string {
  return value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&apos;', "'").replaceAll('&amp;', '&');
}

function xmlAttributes(source: string): Record<string, string> {
  const attributes: Record<string, string> = {};
  for (const match of source.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    const key = match[1];
    if (key) attributes[key.toLowerCase()] = decodeXml(match[2] ?? match[3] ?? '');
  }
  return attributes;
}

function xmlElements(body: string, tag: string): Array<{ attributes: Record<string, string>; text: string }> {
  const pattern = new RegExp(`<${tag}\\b([^>]*?)(?:\\/>|>([\\s\\S]*?)<\\/${tag}>)`, 'gi');
  return [...body.matchAll(pattern)].map((m) => ({ attributes: xmlAttributes(m[1] ?? ''), text: decodeXml(m[2] ?? '').trim() }));
}

export function parseJunit(content: string, source: string): LocalAttempt[] {
  if (!/<testcase\b/i.test(content) && !/<testsuites?\b/i.test(content)) throw new ReportParseError('junit', source, 'no <testsuite> or <testcase> elements found');
  const attempts: LocalAttempt[] = [];
  const stripped = content.replace(/<!--[\s\S]*?-->/g, '');
  // Single-pass tokenizer: keeps a stack of (possibly nested) <testsuite> elements so each
  // testcase inherits the nearest suite name / file attribute.
  const suiteStack: Array<Record<string, string>> = [];
  const tokens = /<testsuite\b([^>]*?)(\/?)>|<\/testsuite\s*>|<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase\s*>)/gi;
  for (const match of stripped.matchAll(tokens)) {
    const token = match[0];
    if (/^<\/testsuite/i.test(token)) { suiteStack.pop(); continue; }
    if (/^<testsuite\b/i.test(token)) { if (match[2] !== '/') suiteStack.push(xmlAttributes(match[1] ?? '')); continue; }
    const enclosing = suiteStack.at(-1) ?? {};
    const attributes = xmlAttributes(match[3] ?? '');
    const inner = match[4] ?? '';
    const name = attributes.name || '<unnamed>';
    const suite = attributes.classname || enclosing.name || '';
    const file = (attributes.file || enclosing.file || source).replaceAll('\\', '/');
    const durationMs = Math.round(asNumber(attributes.time) * 1000);
    const failures = [...xmlElements(inner, 'failure'), ...xmlElements(inner, 'error')];
    // Maven Surefire / Gradle retry markers: <flakyFailure>/<flakyError> = failed then passed; <rerunFailure>/<rerunError> = failed again.
    const flakyRetries = [...xmlElements(inner, 'flakyFailure'), ...xmlElements(inner, 'flakyError')];
    const failedReruns = [...xmlElements(inner, 'rerunFailure'), ...xmlElements(inner, 'rerunError')];
    const errorText = (items: Array<{ attributes: Record<string, string>; text: string }>) =>
      items.map((item) => [item.attributes.message, item.text].filter(Boolean).join('\n')).join('\n') || undefined;
    const base = { file, suite, name, durationMs };
    if (/<skipped\b/i.test(inner)) { attempts.push({ ...base, status: 'SKIPPED' }); continue; }
    for (const retry of flakyRetries) attempts.push({ ...base, status: 'FAILED', ...withError(errorText([retry])) });
    if (failures.length > 0) {
      attempts.push({ ...base, status: 'FAILED', ...withError(errorText(failures)) });
      for (const rerun of failedReruns) attempts.push({ ...base, status: 'FAILED', ...withError(errorText([rerun])) });
    } else {
      attempts.push({ ...base, status: 'PASSED' });
    }
  }
  return attempts;
}

function withError(error: string | undefined): { error?: string } {
  return error ? { error } : {};
}

/* ───────────────────────────── JSON formats ───────────────────────────── */

function parseJson(content: string, format: LocalFormat, source: string): unknown {
  try {
    return JSON.parse(content) as unknown;
  } catch (error) {
    throw new ReportParseError(format, source, `invalid JSON (${error instanceof Error ? error.message : String(error)})`);
  }
}

/** Jest & Vitest `--json` output (nested assertionResults) plus FlakeCheck's flat testResults variant. */
export function parseJestLike(content: string, source: string, format: 'jest' | 'vitest' = 'jest'): LocalAttempt[] {
  const root = asRecord(parseJson(content, format, source));
  if (!Array.isArray(root.testResults)) throw new ReportParseError(format, source, 'missing "testResults" array');
  const attempts: LocalAttempt[] = [];
  for (const suiteValue of root.testResults) {
    const suiteResult = asRecord(suiteValue);
    const assertions = asArray(suiteResult.assertionResults);
    const suiteFile = asString(suiteResult.name ?? suiteResult.testFilePath, source);
    if (assertions.length === 0) {
      if ('title' in suiteResult || 'fullName' in suiteResult) {
        attempts.push(...jestAssertion(suiteResult, asString(suiteResult.testFilePath, suiteFile)));
      } else if (statusOf(suiteResult.status) === 'FAILED') {
        attempts.push({ file: suiteFile, suite: suiteFile, name: 'suite failed to run', status: 'FAILED', durationMs: 0, ...withError(asString(suiteResult.message) || undefined) });
      }
      continue;
    }
    for (const assertion of assertions) attempts.push(...jestAssertion(asRecord(assertion), suiteFile));
  }
  return attempts;
}

function jestAssertion(item: JsonRecord, file: string): LocalAttempt[] {
  const status = statusOf(item.status);
  const error = asArray(item.failureMessages).map((m) => asString(m)).join('\n') || undefined;
  const base = {
    file: file.replaceAll('\\', '/'),
    suite: asArray(item.ancestorTitles).map((t) => asString(t)).join(' › '),
    name: asString(item.title ?? item.fullName ?? item.name, '<unnamed>'),
    durationMs: asNumber(item.duration),
  };
  // jest.retryTimes() reports `invocations`; >1 with a final pass means it failed first.
  const invocations = Math.max(1, Math.floor(asNumber(item.invocations)));
  const priorFailures = status === 'PASSED' ? invocations - 1 : 0;
  const retries: LocalAttempt[] = Array.from({ length: priorFailures }, () => ({ ...base, status: 'FAILED' as const, ...withError(error ?? 'Failed before passing on retry') }));
  return [...retries, { ...base, status, ...(status === 'FAILED' ? withError(error) : {}) }];
}

export function parsePlaywright(content: string, source: string): LocalAttempt[] {
  const root = asRecord(parseJson(content, 'playwright', source));
  if (!Array.isArray(root.suites)) throw new ReportParseError('playwright', source, 'missing "suites" array');
  const attempts: LocalAttempt[] = [];
  const visit = (value: unknown, parents: string[]) => {
    const suite = asRecord(value);
    const title = asString(suite.title);
    const isFileSuite = title !== '' && title === asString(suite.file);
    const path = title && !isFileSuite ? [...parents, title] : parents;
    for (const specValue of asArray(suite.specs)) {
      const spec = asRecord(specValue);
      for (const testValue of asArray(spec.tests)) {
        const test = asRecord(testValue);
        const project = asString(test.projectName);
        for (const resultValue of asArray(test.results)) {
          const result = asRecord(resultValue);
          const status = statusOf(result.status ?? test.status);
          const messages = [asRecord(result.error), ...asArray(result.errors).map(asRecord)]
            .map((e) => asString(e.message ?? e.stack)).filter(Boolean);
          attempts.push({
            file: asString(spec.file ?? asRecord(test.location).file ?? suite.file, source),
            suite: [...(project ? [project] : []), ...path].join(' › '),
            name: asString(spec.title ?? test.title, '<unnamed>'),
            status,
            durationMs: asNumber(result.duration),
            ...(status === 'FAILED' ? withError([...new Set(messages)].join('\n') || undefined) : {}),
          });
        }
      }
    }
    for (const child of asArray(suite.suites)) visit(child, path);
  };
  for (const suite of root.suites) visit(suite, []);
  return attempts;
}

/** pytest-json-report (durations are in seconds). `rerun` outcomes come from pytest-rerunfailures. */
export function parsePytest(content: string, source: string): LocalAttempt[] {
  const root = asRecord(parseJson(content, 'pytest', source));
  if (!Array.isArray(root.tests)) throw new ReportParseError('pytest', source, 'missing "tests" array');
  return root.tests.map((value): LocalAttempt => {
    const item = asRecord(value);
    const call = asRecord(item.call);
    const outcome = asString(item.outcome ?? call.outcome);
    const nodeid = asString(item.nodeid);
    const status = outcome.toLowerCase() === 'rerun' ? 'FAILED' : statusOf(outcome);
    const longrepr = call.longrepr ?? asRecord(item.setup).longrepr;
    const crash = asString(asRecord(call.crash).message);
    const error = typeof longrepr === 'string' ? longrepr : longrepr !== undefined ? JSON.stringify(longrepr) : crash;
    const durationSeconds = ['setup', 'call', 'teardown'].reduce((sum, phase) => sum + asNumber(asRecord(item[phase]).duration), 0) || asNumber(item.duration);
    return {
      file: asString(item.file, nodeid.split('::')[0] || source),
      suite: nodeid.split('::').slice(1, -1).join('::'),
      name: asString(item.name, nodeid.split('::').pop() || '<unnamed>'),
      status,
      durationMs: Math.round(durationSeconds * 1000),
      ...(status === 'FAILED' ? withError(error || undefined) : {}),
    };
  });
}

/** `go test -json` (test2json) stream. Output lines are collected per test for failure context. */
export function parseGo(content: string, source: string): LocalAttempt[] {
  const attempts: LocalAttempt[] = [];
  const output = new Map<string, string[]>();
  let parsedLines = 0;
  for (const line of content.split(/\r?\n/)) {
    if (!line.trim().startsWith('{')) continue;
    let event: JsonRecord;
    try { event = asRecord(JSON.parse(line) as unknown); } catch { continue; }
    parsedLines += 1;
    const test = asString(event.Test);
    if (!test) continue;
    const pkg = asString(event.Package);
    const key = `${pkg}::${test}`;
    const action = asString(event.Action);
    if (action === 'output') { output.set(key, [...(output.get(key) ?? []), asString(event.Output)]); continue; }
    if (!['pass', 'fail', 'skip'].includes(action)) continue;
    const status: AttemptStatus = action === 'pass' ? 'PASSED' : action === 'skip' ? 'SKIPPED' : 'FAILED';
    const text = [...(output.get(key) ?? []), asString(event.Output)].join('').trim();
    output.delete(key);
    attempts.push({ file: pkg || source, suite: pkg, name: test, status, durationMs: Math.round(asNumber(event.Elapsed) * 1000), ...(status === 'FAILED' ? withError(text || undefined) : {}) });
  }
  if (parsedLines === 0) throw new ReportParseError('go', source, 'no `go test -json` events found');
  return attempts;
}

/** Common Test Report Format (https://ctrf.io). */
export function parseCtrf(content: string, source: string): LocalAttempt[] {
  const results = asRecord(asRecord(parseJson(content, 'ctrf', source)).results);
  if (!Array.isArray(results.tests)) throw new ReportParseError('ctrf', source, 'missing "results.tests" array');
  const tool = asString(asRecord(results.tool).name, 'ctrf');
  const attempts: LocalAttempt[] = [];
  for (const value of results.tests) {
    const entry = asRecord(value);
    const status = statusOf(entry.status);
    const retries = Math.floor(asNumber(entry.retries));
    const error = [asString(entry.message), asString(entry.trace)].filter(Boolean).join('\n') || undefined;
    const base = { file: asString(entry.filePath, source), suite: asString(entry.suite, tool), name: asString(entry.name, '<unnamed>').trim() || '<unnamed>' };
    const priorFailures = status === 'PASSED' ? (retries > 0 ? retries : entry.flaky === true ? 1 : 0) : 0;
    const share = asNumber(entry.duration) / (priorFailures + 1);
    for (let i = 0; i < priorFailures; i += 1) attempts.push({ ...base, status: 'FAILED', durationMs: share, ...withError(error ?? 'Failed before passing on retry') });
    attempts.push({ ...base, status, durationMs: priorFailures ? share : asNumber(entry.duration), ...(status === 'FAILED' ? withError(error) : {}) });
  }
  return attempts;
}

/** Mocha `--reporter json`. */
export function parseMocha(content: string, source: string): LocalAttempt[] {
  const root = asRecord(parseJson(content, 'mocha', source));
  if (!Array.isArray(root.tests)) throw new ReportParseError('mocha', source, 'missing "tests" array');
  const keyOf = (value: unknown) => { const t = asRecord(value); return asString(t.fullTitle ?? t.title); };
  const failures = new Set(asArray(root.failures).map(keyOf));
  const pending = new Set(asArray(root.pending).map(keyOf));
  const attempts: LocalAttempt[] = [];
  for (const value of root.tests) {
    const test = asRecord(value);
    const fullTitle = keyOf(test).trim() || '<unnamed>';
    const name = asString(test.title, fullTitle).trim();
    const err = asRecord(test.err);
    const error = [asString(err.message), asString(err.stack)].filter(Boolean).join('\n') || undefined;
    const status: AttemptStatus = error || failures.has(fullTitle) ? 'FAILED' : pending.has(fullTitle) ? 'SKIPPED' : 'PASSED';
    const base = {
      file: asString(test.file, source),
      suite: fullTitle.endsWith(name) && fullTitle.length > name.length ? fullTitle.slice(0, fullTitle.length - name.length).trim() : '',
      name,
      durationMs: asNumber(test.duration),
    };
    const retries = status === 'PASSED' ? Math.floor(asNumber(test.currentRetry)) : 0;
    for (let i = 0; i < retries; i += 1) attempts.push({ ...base, status: 'FAILED', error: 'Failed before passing on retry' });
    attempts.push({ ...base, status, ...(status === 'FAILED' ? withError(error) : {}) });
  }
  return attempts;
}

/* ───────────────────────────── Detection & dispatch ───────────────────────────── */

export function detectFormat(content: string, path: string): LocalFormat {
  const lower = path.toLowerCase();
  const trimmed = content.trimStart();
  if (lower.endsWith('.xml') || trimmed.startsWith('<')) return 'junit';
  if (lower.endsWith('.jsonl') || lower.endsWith('.ndjson')) return 'go';
  let root: JsonRecord;
  try {
    root = asRecord(JSON.parse(content) as unknown);
  } catch {
    if (/^\{.*"Action"\s*:/m.test(trimmed)) return 'go';
    throw new ReportParseError('auto-detected', path, 'unrecognized report; pass --format junit|ctrf|jest|vitest|playwright|pytest|mocha|go');
  }
  if ('Action' in root && 'Test' in root) return 'go';
  if (Array.isArray(asRecord(root.results).tests)) return 'ctrf';
  if (Array.isArray(root.suites)) return 'playwright';
  if (Array.isArray(root.tests) && ('passes' in root || 'pending' in root || ('stats' in root && !('summary' in root)))) return 'mocha';
  if (Array.isArray(root.tests)) return 'pytest';
  if (Array.isArray(root.testResults)) return 'jest';
  throw new ReportParseError('auto-detected', path, 'unrecognized report; pass --format junit|ctrf|jest|vitest|playwright|pytest|mocha|go');
}

export function parseLocalReport(content: string, format: LocalFormat, source: string): LocalAttempt[] {
  switch (format) {
    case 'junit': return parseJunit(content, source);
    case 'jest': return parseJestLike(content, source, 'jest');
    case 'vitest': return parseJestLike(content, source, 'vitest');
    case 'playwright': return parsePlaywright(content, source);
    case 'pytest': return parsePytest(content, source);
    case 'go': return parseGo(content, source);
    case 'ctrf': return parseCtrf(content, source);
    case 'mocha': return parseMocha(content, source);
  }
}

/* ───────────────────────────── Summary ───────────────────────────── */

export interface LocalTestSummary {
  readonly file: string;
  readonly suite: string;
  readonly name: string;
  readonly finalStatus: AttemptStatus;
  readonly attempts: number;
  readonly failedAttempts: number;
  readonly flaky: boolean;
  readonly durationMs: number;
  readonly rootCause?: RootCauseCategory;
  readonly error?: string;
}

export interface LocalSummary {
  readonly files: readonly string[];
  readonly formats: readonly LocalFormat[];
  readonly totalTests: number;
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
  readonly flaky: number;
  readonly retries: number;
  readonly totalAttempts: number;
  readonly durationMs: number;
  readonly passRate: number;
  readonly verdict: 'PASSED' | 'FLAKY' | 'FAILED';
  readonly slowest: readonly LocalTestSummary[];
  readonly failing: readonly LocalTestSummary[];
  readonly flakyTests: readonly LocalTestSummary[];
}

const firstLine = (text: string | undefined) => (text ? sanitizeSecrets(text).split(/\r?\n/).map((l) => l.trim()).find(Boolean) : undefined);

export function summarizeLocal(attempts: readonly LocalAttempt[], files: readonly string[], formats: readonly LocalFormat[], top = 5): LocalSummary {
  const byTest = new Map<string, LocalAttempt[]>();
  for (const attempt of attempts) {
    const key = `${attempt.file}::${attempt.suite}::${attempt.name}`;
    const bucket = byTest.get(key);
    if (bucket) bucket.push(attempt);
    else byTest.set(key, [attempt]);
  }
  const tests: LocalTestSummary[] = [...byTest.values()].map((group) => {
    const first = group[0] as LocalAttempt;
    const ran = group.filter((a) => a.status !== 'SKIPPED');
    const failedAttempts = ran.filter((a) => a.status === 'FAILED');
    const passed = ran.some((a) => a.status === 'PASSED');
    const finalStatus: AttemptStatus = ran.length === 0 ? 'SKIPPED' : passed ? 'PASSED' : 'FAILED';
    const errors = failedAttempts.map((a) => a.error ?? '').filter(Boolean);
    const error = firstLine(errors[0]);
    const rootCause = failedAttempts.length > 0 ? classifyFailureText(errors).rootCause : undefined;
    return {
      file: first.file,
      suite: first.suite,
      name: first.name,
      finalStatus,
      attempts: group.length,
      failedAttempts: failedAttempts.length,
      flaky: passed && failedAttempts.length > 0,
      durationMs: Math.round(group.reduce((sum, a) => sum + a.durationMs, 0)),
      ...(rootCause ? { rootCause } : {}),
      ...(error ? { error } : {}),
    };
  });
  const count = (status: AttemptStatus) => tests.filter((t) => t.finalStatus === status).length;
  const passed = count('PASSED');
  const failed = count('FAILED');
  const flakyTests = tests.filter((t) => t.flaky);
  const executed = passed + failed;
  return {
    files,
    formats,
    totalTests: tests.length,
    passed,
    failed,
    skipped: count('SKIPPED'),
    flaky: flakyTests.length,
    retries: attempts.length - tests.length,
    totalAttempts: attempts.length,
    durationMs: Math.round(attempts.reduce((sum, a) => sum + a.durationMs, 0)),
    passRate: executed > 0 ? passed / executed : 1,
    verdict: failed > 0 ? 'FAILED' : flakyTests.length > 0 ? 'FLAKY' : 'PASSED',
    slowest: [...tests].filter((t) => t.finalStatus !== 'SKIPPED').sort((a, b) => b.durationMs - a.durationMs).slice(0, top),
    failing: tests.filter((t) => t.finalStatus === 'FAILED').slice(0, Math.max(top, 10)),
    flakyTests: flakyTests.slice(0, Math.max(top, 10)),
  };
}

/* ───────────────────────────── Renderers ───────────────────────────── */

const displayName = (t: LocalTestSummary) => (t.suite ? `${t.suite} › ${t.name}` : t.name);

export function renderLocalJson(summary: LocalSummary): string {
  return JSON.stringify({ mode: 'local', ...summary }, null, 2);
}

export function renderLocalMarkdown(summary: LocalSummary): string {
  const icon = summary.verdict === 'PASSED' ? '🟢' : summary.verdict === 'FLAKY' ? '🟡' : '🔴';
  const row = (t: LocalTestSummary, extra: string) => `| \`${escapeMarkdownCell(displayName(t))}\` | \`${escapeMarkdownCell(t.file)}\` | ${extra} |`;
  const lines = [
    '## 🧪 FlakeCheck Local Report',
    '',
    `**Verdict:** ${icon} \`${summary.verdict}\` · ${summary.files.length} report file(s) · format: ${summary.formats.join(', ')}`,
    '',
    '| Metric | Value |',
    '|:---|---:|',
    `| Total tests | ${summary.totalTests} |`,
    `| Passed | ${summary.passed} |`,
    `| Failed | ${summary.failed} |`,
    `| Skipped | ${summary.skipped} |`,
    `| Flaky (passed on retry) | ${summary.flaky} |`,
    `| Retried attempts | ${summary.retries} |`,
    `| Pass rate | ${(summary.passRate * 100).toFixed(1)}% |`,
    `| Total duration | ${formatDuration(summary.durationMs)} |`,
    '',
  ];
  if (summary.flakyTests.length) {
    lines.push('### 🟡 Flaky tests (failed, then passed on retry)', '', '| Test | File | Attempts |', '|:---|:---|---:|');
    lines.push(...summary.flakyTests.map((t) => row(t, `${t.failedAttempts} failed / ${t.attempts}`)), '');
  }
  if (summary.failing.length) {
    lines.push('### 🔴 Failing tests', '', '| Test | File | Root cause · Error |', '|:---|:---|:---|');
    lines.push(...summary.failing.map((t) => row(t, escapeMarkdownCell(`${t.rootCause ?? 'unknown'} · ${truncate(t.error ?? '-', 120)}`))), '');
  }
  if (summary.slowest.length) {
    lines.push('### 🐢 Slowest tests', '', '| Test | File | Duration |', '|:---|:---|---:|');
    lines.push(...summary.slowest.map((t) => row(t, formatDuration(t.durationMs))), '');
  }
  lines.push('<!-- flakecheck:local-report -->');
  return lines.join('\n');
}

export function renderLocalTable(summary: LocalSummary, palette: Palette = createPalette(false)): string {
  const p = palette;
  const label = (text: string) => p.paint('cyan', text.padEnd(18));
  const verdictColor = summary.verdict === 'PASSED' ? 'green' : summary.verdict === 'FLAKY' ? 'yellow' : 'red';
  const passPct = Math.round(summary.passRate * 100);
  const passBarColor = passPct >= 95 ? 'green' : passPct >= 75 ? 'yellow' : 'red';
  const lines: string[] = [
    '',
    renderHeader('🧪', 'FlakeCheck Local Report', 'analyzed on this machine, nothing was uploaded', p),
    '',
    `  ${label('Reports')}${summary.files.length} file(s) · format: ${summary.formats.join(', ')}`,
    `  ${label('Total tests')}${p.paint('bold', String(summary.totalTests))} (${summary.totalAttempts} attempts)`,
    `  ${label('Passed')}${p.paint('green', String(summary.passed))}`,
    `  ${label('Failed')}${summary.failed ? p.paint('red', String(summary.failed)) : '0'}`,
    `  ${label('Skipped')}${summary.skipped ? p.paint('gray', String(summary.skipped)) : '0'}`,
    `  ${label('Flaky (retried)')}${summary.flaky ? p.paint('yellow', String(summary.flaky)) : '0'} test(s) · ${summary.retries} extra attempt(s)`,
    `  ${label('Pass rate')}${renderBar(passPct, 100, 14, passBarColor, p)}  ${(summary.passRate * 100).toFixed(1)}%`,
    `  ${label('Duration')}${formatDuration(summary.durationMs)}`,
    `  ${label('Verdict')}${p.paint(verdictColor, p.paint('bold', summary.verdict))}`,
    '',
  ];

  const section = (title: string, rows: TableCell[][], headers: string[], rightAlignLast = false) => {
    lines.push(p.paint('bold', `  ${title}`));
    lines.push(renderTable(headers.map((header, index) => ({ header, ...(rightAlignLast && index === headers.length - 1 ? { align: 'right' as const } : {}) })), rows, p));
    lines.push('');
  };
  if (summary.flakyTests.length) {
    section('Flaky tests (failed, then passed on retry)', summary.flakyTests.map((t) => [
      { text: truncate(displayName(t), 52) }, { text: truncate(t.file, 40) }, { text: t.rootCause ?? 'unknown' }, { text: `${t.failedAttempts}/${t.attempts}`, color: 'yellow' },
    ]), ['TEST', 'FILE', 'ROOT CAUSE', 'FAILED'], true);
  }
  if (summary.failing.length) {
    section('Failing tests', summary.failing.map((t) => [
      { text: truncate(displayName(t), 44) }, { text: truncate(t.file, 32) }, { text: t.rootCause ?? 'unknown', color: 'red' }, { text: truncate(t.error ?? '-', 60), color: 'gray' },
    ]), ['TEST', 'FILE', 'ROOT CAUSE', 'ERROR']);
  }
  if (summary.slowest.length) {
    section('Slowest tests', summary.slowest.map((t) => [
      { text: truncate(displayName(t), 52) }, { text: truncate(t.file, 40) }, { text: formatDuration(t.durationMs) },
    ]), ['TEST', 'FILE', 'DURATION'], true);
  }
  lines.push(p.paint('gray', 'Single-report view. Track flakiness across CI runs (Wilson 95% scoring, auto-quarantine):'));
  lines.push(p.paint('gray', '  flakecheck init --gateway https://flakecheck.onurd.com.tr --repo owner/name --token <TOKEN>'));
  lines.push('');
  return lines.join('\n');
}
