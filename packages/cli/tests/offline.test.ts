import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { HOSTED_URL, LOCAL_CTA, renderDemoReport, runDemoAnalysis } from '../src/demo.js';
import {
  detectFormat,
  parseLocalReport,
  renderLocalJson,
  renderLocalMarkdown,
  renderLocalTable,
  summarizeLocal,
} from '../src/local-report.js';

const testDir = dirname(fileURLToPath(import.meta.url));
const cliDir = resolve(testDir, '..');
const repoRoot = resolve(cliDir, '../..');
const cliFixturesDir = resolve(testDir, 'fixtures');
const ingestionFixturesDir = resolve(repoRoot, 'services/ingestion-service/tests/fixtures');
const tsxCliPath = resolve(repoRoot, 'node_modules/tsx/dist/cli.mjs');
const indexTsPath = resolve(cliDir, 'src/index.ts');

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'flakecheck-cli-test-'));
  tempDirs.push(dir);
  return dir;
}

interface CliRunResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

function runCli(args: readonly string[], cwd: string): CliRunResult {
  try {
    const stdout = execFileSync(process.execPath, [tsxCliPath, indexTsPath, ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '' };
  } catch (error) {
    const err = error as { status?: number | null; stdout?: string; stderr?: string };
    return {
      status: typeof err.status === 'number' ? err.status : 1,
      stdout: typeof err.stdout === 'string' ? err.stdout : '',
      stderr: typeof err.stderr === 'string' ? err.stderr : '',
    };
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('offline demo analysis', () => {
  it('computes deterministic multi-framework results with all 6 root causes and Wilson 95% CIs', () => {
    const first = runDemoAnalysis();
    const second = runDemoAnalysis();
    expect(second).toEqual(first);

    expect(first.healthScore).toBeGreaterThanOrEqual(0);
    expect(first.healthScore).toBeLessThanOrEqual(100);
    expect(first.activeFlakes).toBeGreaterThan(0);
    expect(first.wasteMs).toBeGreaterThan(0);
    expect(first.wasteUsd).toBeGreaterThan(0);
    expect([...first.frameworks].sort()).toEqual(['go', 'jest', 'playwright', 'pytest']);

    for (const test of first.tests) {
      expect(test.wilsonLow).toBeGreaterThanOrEqual(0);
      expect(test.wilsonLow).toBeLessThanOrEqual(test.wilsonHigh);
      expect(test.wilsonHigh).toBeLessThanOrEqual(1);
    }

    const rootCauses = new Set(first.tests.map((test) => test.rootCause));
    for (const expected of [
      'timing_race',
      'order_dependency',
      'network_external',
      'shared_state',
      'resource_concurrency',
      'environment_diff',
    ]) {
      expect(rootCauses.has(expected as typeof first.tests[number]['rootCause'])).toBe(true);
    }
  });

  it('renders summary metrics, quarantine actions, and the exact 2-line footer CTA', () => {
    const output = renderDemoReport(runDemoAnalysis());
    expect(output).toContain('Health Score');
    expect(output).toContain('Active Flakes');
    expect(output).toContain('Runner Waste');
    expect(output).toContain('Estimated Cost');
    expect(output).toContain('Recommended Quarantine Actions');
    expect(output).toContain(`Try on your own repo: ${LOCAL_CTA}`);
    expect(output).toContain(`Hosted dashboard & CI history: ${HOSTED_URL}`);
  });
});

describe('local report parsing and summaries', () => {
  it('parses Surefire-style JUnit XML with nested suites, flakyFailure retries, and skips', () => {
    const path = resolve(cliFixturesDir, 'junit-flaky.xml');
    const content = readFileSync(path, 'utf8');
    expect(detectFormat(content, path)).toBe('junit');

    const attempts = parseLocalReport(content, 'junit', path);
    const summary = summarizeLocal(attempts, [path], ['junit']);
    expect(summary.totalTests).toBe(4);
    expect(summary.passed).toBe(2);
    expect(summary.failed).toBe(1);
    expect(summary.skipped).toBe(1);
    expect(summary.flaky).toBe(1);
    expect(summary.retries).toBe(1);
    expect(summary.flakyTests[0]?.name).toBe('applies coupon');
    expect(summary.flakyTests[0]?.rootCause).toBe('timing_race');
    expect(summary.failing[0]?.rootCause).toBe('network_external');
  });

  it('masks secrets from ingestion JUnit XML fixture', () => {
    const path = resolve(ingestionFixturesDir, 'junit.xml');
    const content = readFileSync(path, 'utf8');
    const summary = summarizeLocal(parseLocalReport(content, 'junit', path), [path], ['junit']);
    expect(summary.totalTests).toBe(2);
    expect(summary.passed).toBe(1);
    expect(summary.failed).toBe(1);
    expect(summary.failing[0]?.error).toBe('<SECRET_MASKED>');
    expect(renderLocalTable(summary)).not.toContain('abcdefghijklmnopqrstuvwxyz');
  });

  it('parses Playwright retries and marks retried tests flaky', () => {
    const path = resolve(cliFixturesDir, 'playwright-retry.json');
    const content = readFileSync(path, 'utf8');
    expect(detectFormat(content, path)).toBe('playwright');

    const summary = summarizeLocal(parseLocalReport(content, 'playwright', path), [path], ['playwright']);
    expect(summary.totalTests).toBe(2);
    expect(summary.passed).toBe(1);
    expect(summary.skipped).toBe(1);
    expect(summary.flaky).toBe(1);
    expect(summary.verdict).toBe('FLAKY');
  });

  it('parses nested and flat Jest reports with invocations retries and root-cause hints', () => {
    const nestedPath = resolve(cliFixturesDir, 'jest-nested.json');
    const nestedContent = readFileSync(nestedPath, 'utf8');
    expect(detectFormat(nestedContent, nestedPath)).toBe('jest');
    const nestedSummary = summarizeLocal(parseLocalReport(nestedContent, 'jest', nestedPath), [nestedPath], ['jest']);
    expect(nestedSummary.totalTests).toBe(3);
    expect(nestedSummary.passed).toBe(2);
    expect(nestedSummary.failed).toBe(1);
    expect(nestedSummary.flaky).toBe(1);
    expect(nestedSummary.retries).toBe(2);
    expect(nestedSummary.failing[0]?.rootCause).toBe('shared_state');

    const flatPath = resolve(ingestionFixturesDir, 'jest.json');
    const flatContent = readFileSync(flatPath, 'utf8');
    const flatSummary = summarizeLocal(parseLocalReport(flatContent, 'jest', flatPath), [flatPath], ['jest']);
    expect(flatSummary.totalTests).toBe(2);
    expect(flatSummary.failed).toBe(1);
  });

  it('parses pytest and go fixtures and auto-detects ctrf and mocha formats', () => {
    const pytestPath = resolve(ingestionFixturesDir, 'pytest.json');
    const pytestContent = readFileSync(pytestPath, 'utf8');
    expect(detectFormat(pytestContent, pytestPath)).toBe('pytest');
    const pytestSummary = summarizeLocal(parseLocalReport(pytestContent, 'pytest', pytestPath), [pytestPath], ['pytest']);
    expect(pytestSummary.totalTests).toBe(2);
    expect(pytestSummary.passed).toBe(1);
    expect(pytestSummary.failed).toBe(1);

    const goPath = resolve(ingestionFixturesDir, 'go.jsonl');
    const goContent = readFileSync(goPath, 'utf8');
    expect(detectFormat(goContent, goPath)).toBe('go');
    const goSummary = summarizeLocal(parseLocalReport(goContent, 'go', goPath), [goPath], ['go']);
    expect(goSummary.totalTests).toBe(2);
    expect(goSummary.passed).toBe(1);
    expect(goSummary.failed).toBe(1);

    expect(detectFormat('{"results":{"tool":{"name":"jest"},"tests":[]}}', 'ctrf.json')).toBe('ctrf');
    expect(detectFormat('{"stats":{},"tests":[],"passes":[],"pending":[],"failures":[]}', 'mocha.json')).toBe('mocha');

    const json = JSON.parse(renderLocalJson(goSummary)) as { mode: string; totalTests: number };
    expect(json.mode).toBe('local');
    expect(json.totalTests).toBe(2);
    expect(renderLocalMarkdown(goSummary)).toContain('<!-- flakecheck:local-report -->');
  });
});

describe('CLI subprocess execution without .flakecheckrc.json', () => {
  it('runs demo offline from an empty directory with exit code 0', () => {
    const emptyDir = createTempDir();
    const res = runCli(['demo'], emptyDir);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('Health Score');
    expect(res.stdout).toContain('Active Flakes');
    expect(res.stdout).toContain('Runner Waste');
    expect(res.stdout).toContain('Estimated Cost');
    expect(res.stdout).toContain('Recommended Quarantine Actions');
    expect(res.stdout).toContain('Try on your own repo: npx @onurdrsn/flakecheck analyze ./path/to/junit.xml --local');
    expect(res.stdout).toContain('Hosted dashboard & CI history: https://flakecheck.onurd.com.tr');
  });

  it('runs demo --json offline from an empty directory and prints valid JSON', () => {
    const emptyDir = createTempDir();
    const res = runCli(['demo', '--json'], emptyDir);
    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout) as { repo: string; activeFlakes: number; healthScore: number };
    expect(parsed.repo).toBe('acme/storefront');
    expect(parsed.activeFlakes).toBeGreaterThan(0);
    expect(parsed.healthScore).toBeGreaterThanOrEqual(0);
  });

  it('runs analyze <fixture> --local --format junit from an empty directory without config', () => {
    const emptyDir = createTempDir();
    const fixture = resolve(ingestionFixturesDir, 'junit.xml');
    const res = runCli(['analyze', fixture, '--local', '--format', 'junit'], emptyDir);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('Total tests');
    expect(res.stdout).toContain('Passed');
    expect(res.stdout).toContain('Failed');
    expect(res.stdout).toContain('Failing tests');
    expect(res.stdout).toContain('Slowest tests');
    expect(res.stdout).toContain('<SECRET_MASKED>');
    expect(res.stdout).not.toContain('abcdefghijklmnopqrstuvwxyz');
  });

  it('resolves dir/*.xml and dir/junit-*.xml globs for --local with json and markdown outputs', () => {
    const emptyDir = createTempDir();
    const reportsDir = join(emptyDir, 'reports');
    mkdirSync(reportsDir);
    copyFileSync(resolve(ingestionFixturesDir, 'junit.xml'), join(reportsDir, 'junit-unit.xml'));
    copyFileSync(resolve(cliFixturesDir, 'junit-flaky.xml'), join(reportsDir, 'other.xml'));

    const allRes = runCli(['analyze', 'reports/*.xml', '--local', '--output', 'json'], emptyDir);
    expect(allRes.status).toBe(0);
    const allParsed = JSON.parse(allRes.stdout) as { files: string[]; totalTests: number; flaky: number };
    expect(allParsed.files).toEqual(['reports/junit-unit.xml', 'reports/other.xml']);
    expect(allParsed.totalTests).toBe(6);
    expect(allParsed.flaky).toBe(1);

    const prefixedRes = runCli(['analyze', 'reports/junit-*.xml', '--local', '--output', 'markdown'], emptyDir);
    expect(prefixedRes.status).toBe(0);
    expect(prefixedRes.stdout).toContain('FlakeCheck Local Report');
    expect(prefixedRes.stdout).toContain('1 report file(s)');
    expect(prefixedRes.stdout).not.toContain('applies coupon');
  });

  it('exits with code 2 when --local --fail-on-flake detects flaky tests', () => {
    const emptyDir = createTempDir();
    const fixture = resolve(cliFixturesDir, 'junit-flaky.xml');
    const res = runCli(['analyze', fixture, '--local', '--fail-on-flake'], emptyDir);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain('1 flaky test(s) found');
  });

  it('preserves remote behavior requiring .flakecheckrc.json when --local is omitted', () => {
    const emptyDir = createTempDir();
    const res = runCli(['analyze'], emptyDir);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('Missing .flakecheckrc.json');
  });
});

describe('v0.3.0 CLI ergonomics', () => {
  it('auto-falls back to local analysis with `check` when no config exists', () => {
    const emptyDir = createTempDir();
    const fixture = resolve(ingestionFixturesDir, 'junit.xml');
    const res = runCli(['check', fixture], emptyDir);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('running offline local check');
    expect(res.stdout).toContain('FlakeCheck Local Report');
    expect(res.stdout).toContain('<SECRET_MASKED>');
  });

  it('exits with code 2 on `check --fail-on-flake` for flaky reports', () => {
    const emptyDir = createTempDir();
    const fixture = resolve(cliFixturesDir, 'junit-flaky.xml');
    const res = runCli(['check', fixture, '--fail-on-flake'], emptyDir);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain('1 flaky test(s) found');
  });

  it('strips ANSI sequences when --no-color is passed', () => {
    const emptyDir = createTempDir();
    const res = runCli(['--no-color', 'demo'], emptyDir);
    expect(res.status).toBe(0);
    expect(res.stdout).not.toContain('\x1b[');
    expect(res.stdout).toContain('FlakeCheck Demo');
  });

  it('lists new flagship commands in --help', () => {
    const emptyDir = createTempDir();
    const res = runCli(['--help'], emptyDir);
    expect(res.status).toBe(0);
    for (const cmd of ['check', 'status', 'tests', 'inspect', 'demo', 'analyze', 'flakes', 'init']) {
      expect(res.stdout).toContain(cmd);
    }
  });

  it('reports version 0.3.1', () => {
    const emptyDir = createTempDir();
    const res = runCli(['--version'], emptyDir);
    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toBe('0.3.1');
  });

  it('discovers .flakecheckrc.json in parent directories', () => {
    const rootDir = createTempDir();
    const nestedDir = join(rootDir, 'packages', 'web');
    mkdirSync(nestedDir, { recursive: true });
    writeFileSync(
      join(rootDir, '.flakecheckrc.json'),
      JSON.stringify({ gatewayUrl: 'https://flakecheck.example', repo: 'acme/web', token: 'tok_123' }),
    );
    const res = runCli(['server', '--no-open'], nestedDir);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('https://flakecheck.example');
  });
});
