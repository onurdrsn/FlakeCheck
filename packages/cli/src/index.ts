#!/usr/bin/env node
import { appendFileSync, createReadStream, existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Readable } from 'node:stream';
import { cwd, exit, stdin, stdout, stderr } from 'node:process';
import { Command, InvalidArgumentError } from 'commander';
import { githubMarkdown } from './report.js';
import { renderDemoReport, runDemoAnalysis } from './demo.js';
import {
  detectFormat,
  LOCAL_FORMATS,
  LOCAL_OUTPUTS,
  parseLocalReport,
  renderLocalJson,
  renderLocalMarkdown,
  renderLocalTable,
  ReportParseError,
  summarizeLocal,
  type LocalAttempt,
  type LocalFormat,
  type LocalOutput,
} from './local-report.js';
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
  type DoctorServiceCheck,
  type IngestFileResult,
  type RemoteAnalysisResponse,
  type RemoteSummaryResponse,
  type RunAllResponse,
  type TestCatalogEntry,
  type TestStatusFilter,
  type TestTimelineEntry,
} from './remote-report.js';
import { createPalette, renderError, renderHeader, type Palette } from './terminal.js';

const DEFAULT_GATEWAY_URL = 'https://flakecheck.onurd.com.tr';
const CONFIG_FILENAME = '.flakecheckrc.json';

type Config = { gatewayUrl: string; repo: string; token: string };
type Flake = { testId?: string; runId?: string; category?: string; confidence?: number; evidence?: Record<string, unknown>; filePath?: string; suiteName?: string; testName?: string };
type FlakeResponse = { items: Flake[]; page?: number; pageSize?: number };
type Format = LocalFormat;
type AnalyzeOptions = { window: number; failOnFlake?: boolean; json?: boolean; local?: boolean; format?: Format; output: LocalOutput };
type IngestOptions = { format?: Format; commit?: string; branch?: string; runId?: string; analyze?: boolean; window: number; failOnFlake?: boolean };
type CheckOptions = { format?: Format; local?: boolean; remote?: boolean; window: number; failOnFlake?: boolean; output: LocalOutput; json?: boolean; commit?: string; branch?: string; runId?: string };

class CliError extends Error {
  constructor(
    public readonly code: number,
    message: string,
    public readonly hint?: string,
  ) {
    super(message);
  }
}

const posixPath = (value: string) => value.replaceAll('\\', '/');
const displayPath = (file: string) => {
  const rel = relative(cwd(), file);
  return posixPath(rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : file);
};
const validRepo = (value: string) => {
  if (!/^[^/\s]+\/[^/\s]+$/.test(value)) throw new InvalidArgumentError('repository must be in owner/name format');
  return value;
};
const validFormat = (value: string): Format => {
  const match = LOCAL_FORMATS.find((format) => format === value);
  if (!match) throw new InvalidArgumentError('format must be junit, ctrf, jest, vitest, playwright, pytest, mocha, or go');
  return match;
};
const validOutput = (value: string): LocalOutput => {
  const match = LOCAL_OUTPUTS.find((output) => output === value);
  if (!match) throw new InvalidArgumentError('output must be table, json, or markdown');
  return match;
};
const parsePositiveInt = (value: string): number => {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 1) throw new InvalidArgumentError('value must be a positive integer');
  return parsed;
};
const parseScoreInt = (value: string): number => {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) throw new InvalidArgumentError('score must be between 0 and 100');
  return parsed;
};
const validTestStatus = (value: string): TestStatusFilter => {
  if (value === 'all' || value === 'failed' || value === 'flaky') return value;
  throw new InvalidArgumentError('status must be all, failed, or flaky');
};

async function fetchTestCatalog(api: GatewayClient): Promise<TestCatalogEntry[]> {
  try {
    const res = await api.request<RunAllResponse>('/api/runs/all');
    return aggregateTestsCatalog(res.attempts ?? []);
  } catch {
    try {
      const flakes = await api.flakes();
      return aggregateTestsCatalog(flakes.items.map((item, idx) => ({
        id: `${item.testId ?? idx}`,
        runId: item.runId ?? 'unknown',
        testId: item.testId ?? `unknown-${idx}`,
        attemptNumber: 1,
        status: 'FAILED',
        durationMs: 0,
        ...(item.testName ? { testName: item.testName } : {}),
        ...(item.filePath ? { filePath: item.filePath } : {}),
        ...(item.suiteName ? { suiteName: item.suiteName } : {}),
        ...(item.category ? { classification: { category: item.category } } : {}),
      })));
    } catch {
      return [];
    }
  }
}

async function resolveTestTarget(api: GatewayClient, query: string): Promise<{ testId: string; entry?: TestCatalogEntry }> {
  const trimmed = query.trim();
  const catalog = await fetchTestCatalog(api);
  const resolved = resolveTestTargetFromCatalog(trimmed, catalog);
  if (resolved.kind === 'resolved') return { testId: resolved.testId, entry: resolved.entry };
  if (resolved.kind === 'ambiguous') {
    const preview = resolved.matches
      .slice(0, 8)
      .map((entry) => `${entry.testId.slice(0, 12)}  ${entry.displayName}  (${entry.filePath})`)
      .join('\n');
    const more = resolved.matches.length > 8 ? `\n...and ${resolved.matches.length - 8} more.` : '';
    throw new CliError(
      1,
      `Multiple tests matched "${trimmed}" (${resolved.matches.length} candidates)`,
      `Pass a longer ID prefix or exact test name:\n${preview}${more}`,
    );
  }
  if (!/\s/.test(trimmed)) return { testId: trimmed };
  throw new CliError(1, `No test matched "${trimmed}"`, 'Run "flakecheck tests" to list available tests and IDs.');
}

function getCliVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: string };
    if (!pkg.version) throw new Error('package.json does not define a version');
    return pkg.version;
  } catch (error) {
    throw new Error(`Failed to read CLI version from package.json: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const program = new Command()
  .name('flakecheck')
  .description('FlakeCheck — Detect flaky tests, quantify CI waste, and auto-quarantine unreliable suites')
  .version(getCliVersion())
  .option('-c, --config <path>', `path to ${CONFIG_FILENAME}`)
  .option('--no-color', 'disable ANSI colors in terminal output');

function activePalette(isTty: boolean | undefined): Palette {
  const opts = program.opts<{ color?: boolean }>();
  return createPalette(Boolean(isTty) && opts.color !== false);
}

/** Resolves explicit --config or walks upward from cwd() looking for .flakecheckrc.json. */
function findConfigPath(): { path: string; found: boolean } {
  const explicit = program.opts<{ config?: string }>().config;
  if (explicit) {
    const resolved = resolve(cwd(), explicit);
    return { path: resolved, found: existsSync(resolved) };
  }
  let dir = resolve(cwd());
  while (true) {
    const candidate = resolve(dir, CONFIG_FILENAME);
    if (existsSync(candidate)) return { path: candidate, found: true };
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return { path: resolve(cwd(), CONFIG_FILENAME), found: false };
}

function loadConfig(): Config {
  const { path: resolved, found } = findConfigPath();
  if (!found) {
    throw new CliError(
      1,
      `Missing ${basename(resolved)}; run "flakecheck init" first`,
      [
        'Connect to FlakeCheck: flakecheck init',
        'Try offline demo:      flakecheck demo',
        'Check a local report:  flakecheck check ./junit.xml',
      ].join('\n'),
    );
  }
  try {
    const config = JSON.parse(readFileSync(resolved, 'utf8')) as Partial<Config>;
    if (!config.gatewayUrl || !config.repo || !config.token) throw new Error('gatewayUrl, repo and token are required');
    return { gatewayUrl: config.gatewayUrl.replace(/\/+$/, ''), repo: validRepo(config.repo), token: config.token };
  } catch (error) {
    throw new CliError(
      1,
      `Invalid ${basename(resolved)}: ${error instanceof Error ? error.message : String(error)}`,
      `Regenerate it with "flakecheck init" or pass --config <path>.`,
    );
  }
}

class GatewayClient {
  constructor(private readonly config: Config) {}
  async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers);
    headers.set('X-FlakeCheck-Token', this.config.token);
    headers.set('X-FlakeCheck-Repo', this.config.repo);
    const url = new URL(path, `${this.config.gatewayUrl}/`);
    if (!url.searchParams.has('repo')) url.searchParams.set('repo', this.config.repo);
    const requestInit = { ...init, headers } as RequestInit & { duplex?: 'half' };
    if (init.body && typeof init.body !== 'string' && init.method !== 'GET' && init.method !== 'HEAD') requestInit.duplex = 'half';
    const response = await fetch(url, requestInit);
    const body = await response.text();
    let parsed: unknown = body;
    try { parsed = body ? JSON.parse(body) : undefined; } catch { /* text response */ }
    if (!response.ok) {
      const detail = typeof parsed === 'object' && parsed !== null && 'error' in parsed ? String((parsed as { error: unknown }).error) : body;
      const hint = response.status === 401 || response.status === 403
        ? 'Check your API token and repo in .flakecheckrc.json or run "flakecheck doctor".'
        : undefined;
      throw new CliError(1, `${response.status} ${response.statusText}: ${detail}`, hint);
    }
    return parsed as T;
  }
  flakes(format = 'json') {
    return this.request<FlakeResponse>('/api/flakes?page=1&pageSize=100', { headers: { Accept: format === 'json' ? 'application/json' : 'text/plain' } });
  }
}

function client() { return new GatewayClient(loadConfig()); }

function matches(pattern: string, value: string): boolean {
  const regexSource = pattern.replace(/\*\*\/|\*\*|\*|[.+?^${}()|[\]\\]/g, (token) => {
    if (token === '**/') return '(?:.*/)?';
    if (token === '**') return '.*';
    if (token === '*') return '[^/]*';
    return `\\${token}`;
  });
  return new RegExp(`^${regexSource}$`, 'i').test(posixPath(value));
}

function filesFor(input: string): string[] {
  const normalized = posixPath(input);
  if (!normalized.includes('*')) return [resolve(cwd(), input)];
  const prefix = normalized.slice(0, normalized.indexOf('*'));
  const lastSlash = prefix.lastIndexOf('/');
  const rootPart = lastSlash === -1 ? '.' : (prefix.slice(0, lastSlash) || '/');
  const root = resolve(cwd(), rootPart);
  if (!existsSync(root) || !isDirectory(root)) return [];
  const relativePattern = normalized.slice(lastSlash + 1);
  const found: string[] = [];
  const walk = (directory: string) => {
    for (const entry of requireDir(directory)) {
      const path = resolve(directory, entry);
      if (entry === 'node_modules' || entry === '.git') continue;
      if (isDirectory(path)) walk(path);
      else if (matches(relativePattern, posixPath(relative(root, path)))) found.push(path);
    }
  };
  walk(root);
  return found.sort();
}

function requireDir(path: string): string[] { return readdirSync(path); }
function isDirectory(path: string) { return statSync(path).isDirectory(); }
function asCsv(items: Flake[]) { return ['test_id,run_id,category,confidence,file_path,test_name', ...items.map((item) => [item.testId, item.runId, item.category, item.confidence, item.filePath, item.testName].map((value) => `"${String(value ?? '').replaceAll('"', '""')}"`).join(','))].join('\n'); }
function asMarkdown(items: Flake[]) { return ['| Test | Category | Confidence | File |', '|---|---|---:|---|', ...items.map((item) => `| ${item.testName ?? item.testId ?? '-'} | ${item.category ?? '-'} | ${item.confidence ?? 0}% | ${item.filePath ?? '-'} |`)].join('\n'); }
function formatTerminalLink(url: string): string {
  return activePalette(stdout.isTTY).enabled ? `\x1b]8;;${url}\x1b\\${url}\x1b]8;;\x1b\\` : url;
}

class Spinner {
  private timer?: NodeJS.Timeout;
  private frame = 0;
  private frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
  private colorEnabled: boolean;

  constructor(private message: string) {
    this.colorEnabled = activePalette(stdout.isTTY).enabled;
  }

  start() {
    if (!this.colorEnabled) {
      console.log(`... ${this.message}`);
      return this;
    }
    stdout.write(`\x1b[?25l\x1b[36m${this.frames[0]}\x1b[0m ${this.message}`);
    this.timer = setInterval(() => {
      this.frame = (this.frame + 1) % this.frames.length;
      stdout.write(`\r\x1b[36m${this.frames[this.frame]}\x1b[0m ${this.message}`);
    }, 80);
    return this;
  }

  stop(status: 'ok' | 'error' = 'ok', finishMessage?: string) {
    if (this.timer) clearInterval(this.timer);
    const msg = finishMessage ?? this.message;
    if (this.colorEnabled) {
      const symbol = status === 'ok' ? '\x1b[32m✔\x1b[0m' : '\x1b[31m✖\x1b[0m';
      stdout.write(`\r${symbol} ${msg}\x1b[K\n\x1b[?25h`);
    } else if (finishMessage) {
      console.log(`${status === 'ok' ? '✔' : '✖'} ${finishMessage}`);
    }
  }
}

function findGitDir(startDir = cwd()): string | undefined {
  try {
    let dir = resolve(startDir);
    while (true) {
      const candidate = resolve(dir, '.git');
      if (existsSync(candidate)) {
        if (isDirectory(candidate)) return candidate;
        const pointer = readFileSync(candidate, 'utf8').trim();
        if (pointer.startsWith('gitdir:')) {
          return resolve(dir, pointer.slice('gitdir:'.length).trim());
        }
        return undefined;
      }
      const parent = dirname(dir);
      if (parent === dir) return undefined;
      dir = parent;
    }
  } catch {
    return undefined;
  }
}

function readGitMetadataFromFs(startDir = cwd()): { commitSha?: string; branch?: string } {
  try {
    const gitDir = findGitDir(startDir);
    if (!gitDir) return {};
    const headPath = resolve(gitDir, 'HEAD');
    if (!existsSync(headPath)) return {};
    const head = readFileSync(headPath, 'utf8').trim();
    if (!head.startsWith('ref:')) {
      return /^[0-9a-f]{40}$/i.test(head) ? { commitSha: head } : {};
    }
    const ref = head.slice('ref:'.length).trim();
    const branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : undefined;
    const refFile = resolve(gitDir, ref);
    let commitSha: string | undefined;
    if (existsSync(refFile)) {
      commitSha = readFileSync(refFile, 'utf8').trim() || undefined;
    } else {
      const packedRefsPath = resolve(gitDir, 'packed-refs');
      if (existsSync(packedRefsPath)) {
        const line = readFileSync(packedRefsPath, 'utf8')
          .split('\n')
          .find((entry) => !entry.startsWith('#') && entry.trim().endsWith(` ${ref}`));
        if (line) commitSha = line.trim().split(/\s+/)[0];
      }
    }
    return { ...(commitSha ? { commitSha } : {}), ...(branch ? { branch } : {}) };
  } catch {
    return {};
  }
}

function parseRepoFromRemoteUrl(url: string): string | undefined {
  const cleaned = url.trim().replace(/\.git$/i, '');
  const sshMatch = cleaned.match(/^[^@]+@[^:]+:([^/\s]+\/[^/\s]+)$/);
  if (sshMatch?.[1]) return sshMatch[1];
  try {
    const parsed = new URL(cleaned);
    const parts = parsed.pathname.replace(/^\/+/, '').split('/').filter(Boolean);
    if (parts.length >= 2) return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
  } catch { /* ignore non-URL remotes */ }
  return undefined;
}

/** Reads .git/config without spawning git to prefill owner/name for `flakecheck init`. */
function detectGitRemoteRepo(startDir = cwd()): string | undefined {
  try {
    const gitDir = findGitDir(startDir);
    if (!gitDir) return undefined;
    const configFile = resolve(gitDir, 'config');
    if (!existsSync(configFile)) return undefined;
    const lines = readFileSync(configFile, 'utf8').split(/\r?\n/);
    let inOrigin = false;
    let fallbackUrl: string | undefined;
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (line.startsWith('[')) {
        inOrigin = /^\[remote\s+"origin"\]$/i.test(line);
        continue;
      }
      const match = line.match(/^url\s*=\s*(.+)$/i);
      if (match?.[1]) {
        if (inOrigin) return parseRepoFromRemoteUrl(match[1]);
        if (!fallbackUrl) fallbackUrl = match[1];
      }
    }
    return fallbackUrl ? parseRepoFromRemoteUrl(fallbackUrl) : undefined;
  } catch {
    return undefined;
  }
}

function detectGitContext(files?: string[]): { commitSha?: string; branch?: string } {
  if (files && files.length > 0 && files[0]) {
    const fromFileDir = readGitMetadataFromFs(dirname(resolve(cwd(), files[0])));
    if (fromFileDir.commitSha || fromFileDir.branch) return fromFileDir;
  }
  return readGitMetadataFromFs(cwd());
}

/** Offline local report analysis shared by `analyze --local` and `check`. */
function analyzeLocal(inputs: string[], options: { format?: Format | undefined; output: LocalOutput; json?: boolean | undefined; failOnFlake?: boolean | undefined }): void {
  if (inputs.length === 0) {
    throw new CliError(
      1,
      'Pass a report file or glob, e.g. "flakecheck check ./test-results/junit.xml"',
      'Supported formats: junit, ctrf, jest, vitest, playwright, pytest, mocha, go.',
    );
  }
  const files = [...new Set(inputs.flatMap((input) => filesFor(input)))];
  if (!files.length) {
    throw new CliError(1, `No files matched ${inputs.join(', ')}`, 'Check the path or quote glob patterns like "reports/**/*.xml".');
  }
  const attempts: LocalAttempt[] = [];
  const formats = new Set<LocalFormat>();
  for (const file of files) {
    if (!existsSync(file) || isDirectory(file)) throw new CliError(1, `Report does not exist: ${posixPath(file)}`);
    const content = readFileSync(file, 'utf8');
    try {
      const format = options.format ?? detectFormat(content, file);
      formats.add(format);
      attempts.push(...parseLocalReport(content, format, displayPath(file)));
    } catch (error) {
      if (error instanceof ReportParseError) {
        throw new CliError(1, error.message, 'Pass --format <junit|ctrf|jest|vitest|playwright|pytest|mocha|go> explicitly.');
      }
      throw error;
    }
  }
  const summary = summarizeLocal(attempts, files.map(displayPath), [...formats]);
  const output: LocalOutput = options.json ? 'json' : options.output;
  if (output === 'json') console.log(renderLocalJson(summary));
  else if (output === 'markdown') console.log(renderLocalMarkdown(summary));
  else console.log(renderLocalTable(summary, activePalette(stdout.isTTY)));
  if (options.failOnFlake && summary.flaky > 0) throw new CliError(2, `${summary.flaky} flaky test(s) found`);
}

async function runRemoteIngest(
  api: GatewayClient,
  config: Config,
  inputs: string[],
  options: { format?: Format | undefined; commit?: string | undefined; branch?: string | undefined; runId?: string | undefined },
): Promise<{ runId: string; totalAttempts: number; files: IngestFileResult[]; formats: string[] }> {
  const files = [...new Set(inputs.flatMap((input) => filesFor(input)))];
  if (!files.length) {
    throw new CliError(1, `No files matched ${inputs.join(', ')}`, 'Quote glob patterns like "test-results/*.xml".');
  }

  const git = detectGitContext(files);
  const commitSha = options.commit || git.commitSha;
  const branch = options.branch || git.branch || '';
  const sharedRunId = options.runId || commitSha || `batch-${Date.now()}`;

  let totalIngestedAttempts = 0;
  let groupedRunId = '';
  const ingestedFiles: IngestFileResult[] = [];
  const usedFormats = new Set<string>();

  for (const file of files) {
    if (!existsSync(file) || isDirectory(file)) throw new CliError(1, `Report does not exist: ${posixPath(file)}`);
    let fileFormat: Format;
    if (options.format) {
      fileFormat = options.format;
    } else {
      try {
        fileFormat = detectFormat(readFileSync(file, 'utf8'), file);
      } catch (error) {
        if (error instanceof ReportParseError) {
          throw new CliError(1, error.message, 'Pass --format <junit|ctrf|jest|vitest|playwright|pytest|mocha|go> explicitly.');
        }
        throw error;
      }
    }
    usedFormats.add(fileFormat);

    const spinner = new Spinner(`Streaming ${basename(file)} (${fileFormat}) to FlakeCheck Gateway...`).start();
    try {
      const headers: Record<string, string> = {
        'X-FlakeCheck-Format': fileFormat,
        'Content-Type': 'application/octet-stream',
        'X-FlakeCheck-Source-File-Path': posixPath(file),
        'X-FlakeCheck-Ci-Workflow-Name': 'flakecheck-cli',
        'X-FlakeCheck-Run-Id': sharedRunId,
      };
      if (branch) headers['X-FlakeCheck-Branch'] = branch;
      if (commitSha) headers['X-FlakeCheck-Commit-Sha'] = commitSha;

      const response = await api.request<{ runId: string; ingestedAttempts: number }>('/api/ingest', {
        method: 'POST',
        headers,
        body: Readable.toWeb(createReadStream(file)) as ReadableStream<Uint8Array>,
      });
      groupedRunId = response.runId;
      totalIngestedAttempts += response.ingestedAttempts;
      ingestedFiles.push({ file: displayPath(file), runId: response.runId, attempts: response.ingestedAttempts });
      spinner.stop('ok', `${posixPath(file)}: ${response.runId.slice(0, 8)}… (${response.ingestedAttempts} attempts ingested) [commit: ${commitSha ? commitSha.slice(0, 7) : 'n/a'}]`);
    } catch (err) {
      spinner.stop('error', `Failed to ingest ${posixPath(file)}`);
      throw err;
    }
  }

  const formats = [...usedFormats];
  if (groupedRunId) {
    console.log(renderIngestReport({
      repo: config.repo,
      format: formats.join(', '),
      runId: groupedRunId,
      branch: branch || undefined,
      commitSha,
      totalAttempts: totalIngestedAttempts,
      files: ingestedFiles,
    }, activePalette(stdout.isTTY)));
  }
  return { runId: groupedRunId, totalAttempts: totalIngestedAttempts, files: ingestedFiles, formats };
}

async function runRemoteAnalyze(
  api: GatewayClient,
  config: Config,
  options: { window: number; failOnFlake?: boolean | undefined; json?: boolean | undefined },
): Promise<void> {
  const spinner = new Spinner(`Analyzing repository window (${options.window} runs)...`).start();
  let result: RemoteAnalysisResponse;
  try {
    result = await api.request<RemoteAnalysisResponse>('/api/analyze', {
      method: 'POST',
      body: JSON.stringify({ repo: config.repo, runId: 'latest', windowSize: options.window }),
      headers: { 'Content-Type': 'application/json' },
    });
    spinner.stop('ok', 'Analysis complete.');
  } catch (err) {
    spinner.stop('error', 'Analysis failed.');
    throw err;
  }

  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    const [summarySettled, flakesSettled] = await Promise.allSettled([
      api.request<RemoteSummaryResponse>('/api/summary'),
      api.flakes(),
    ]);
    const summary = summarySettled.status === 'fulfilled' ? summarySettled.value : null;
    const flakes = flakesSettled.status === 'fulfilled' ? flakesSettled.value.items : [];
    console.log(renderRemoteAnalysisReport({
      repo: config.repo,
      gatewayUrl: config.gatewayUrl,
      window: options.window,
      analysis: result,
      summary,
      flakes,
    }, activePalette(stdout.isTTY)));
  }

  if (options.failOnFlake && result.flakesFound > 0) throw new CliError(2, `${result.flakesFound} flakes found`);
}

/* ───────────────────────────── Commands ───────────────────────────── */

program.command('server').description('print the hosted FlakeCheck web dashboard URL')
  .option('--url <url>', `dashboard URL (defaults to gatewayUrl in ${CONFIG_FILENAME})`)
  .option('--no-open', 'print the plain URL without terminal hyperlink formatting')
  .action((options: { url?: string; open: boolean }) => {
    let url = options.url?.trim();
    if (!url && findConfigPath().found) {
      try { url = loadConfig().gatewayUrl; } catch { /* ignore fallback error */ }
    }
    if (!url) {
      throw new CliError(
        1,
        'No dashboard URL configured',
        `Pass --url ${DEFAULT_GATEWAY_URL} or run "flakecheck init".`,
      );
    }
    let dashboardUrl: URL;
    try {
      dashboardUrl = new URL(url);
      if (!['http:', 'https:'].includes(dashboardUrl.protocol)) throw new Error('URL must use http or https');
    } catch (error) {
      throw new CliError(1, `Invalid dashboard URL: ${error instanceof Error ? error.message : String(error)}`);
    }
    const resolved = dashboardUrl.toString();
    console.log(`FlakeCheck dashboard: ${options.open ? formatTerminalLink(resolved) : resolved}`);
  });

program.command('init').description('connect this repository to FlakeCheck (interactive or flag-based)')
  .option('--gateway <url>', `Gateway URL (default: ${DEFAULT_GATEWAY_URL})`)
  .option('--repo <owner/name>', 'canonical repository (auto-detected from .git/config)', validRepo)
  .option('--token <token>', 'repository API token')
  .option('--no-verify', 'skip Gateway connectivity verification after writing config')
  .action(async (options: { gateway?: string; repo?: string; token?: string; verify: boolean }) => {
    const p = activePalette(stdout.isTTY);
    const detectedRepo = detectGitRemoteRepo();
    let gateway = options.gateway?.trim() || DEFAULT_GATEWAY_URL;
    let repo = options.repo?.trim() || detectedRepo || '';
    let token = options.token?.trim() || '';

    const needsPrompt = !repo || !token || (!options.gateway && !options.token);
    if (needsPrompt && stdin.isTTY && stdout.isTTY) {
      console.log('');
      console.log(renderHeader('⚙️', 'FlakeCheck Setup', 'create repository configuration', p));
      console.log('');
      const rl = createInterface({ input: stdin, output: stdout });
      try {
        if (!options.gateway) {
          const answer = (await rl.question(`  Gateway URL [${gateway}]: `)).trim();
          if (answer) gateway = answer;
        }
        if (!options.repo) {
          const prompt = detectedRepo ? `  Repository (owner/name) [${detectedRepo}]: ` : '  Repository (owner/name): ';
          const answer = (await rl.question(prompt)).trim();
          if (answer) repo = answer;
        }
        if (!token) {
          token = (await rl.question(`  API Token (from ${gateway}): `)).trim();
        }
      } finally {
        rl.close();
      }
      console.log('');
    }

    const missing: string[] = [];
    if (!repo) missing.push('--repo <owner/name>');
    if (!token) missing.push('--token <TOKEN>');
    if (missing.length > 0) {
      throw new CliError(
        1,
        `Missing required init options: ${missing.join(', ')}`,
        `Example: flakecheck init --repo ${detectedRepo ?? 'owner/name'} --token <TOKEN>`,
      );
    }

    const normalizedGateway = gateway.replace(/\/+$/, '');
    try {
      const parsed = new URL(normalizedGateway);
      if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('must use http or https');
    } catch (error) {
      throw new CliError(1, `Invalid gateway URL "${normalizedGateway}": ${error instanceof Error ? error.message : String(error)}`);
    }
    const validatedRepo = validRepo(repo);
    const targetPath = resolve(cwd(), program.opts<{ config?: string }>().config ?? CONFIG_FILENAME);
    writeFileSync(
      targetPath,
      `${JSON.stringify({ gatewayUrl: normalizedGateway, repo: validatedRepo, token }, null, 2)}\n`,
      { mode: 0o600 },
    );

    const label = (text: string) => p.paint('cyan', text.padEnd(14));
    console.log('');
    console.log(renderHeader('✔', 'FlakeCheck Configured', validatedRepo, p));
    console.log('');
    console.log(`  ${label('Config File')}${displayPath(targetPath)}`);
    console.log(`  ${label('Gateway')}${normalizedGateway}`);
    console.log(`  ${label('Repository')}${validatedRepo}`);

    if (options.verify) {
      const verifyClient = new GatewayClient({ gatewayUrl: normalizedGateway, repo: validatedRepo, token });
      try {
        await verifyClient.request<Record<string, unknown>>('/api/summary');
        console.log(`  ${label('Connection')}${p.paint('green', 'Verified (token accepted)')}`);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        console.log(`  ${label('Connection')}${p.paint('yellow', `Unverified (${msg})`)}`);
      }
    }

    console.log('');
    console.log(`${p.paint('bold', 'Next:')} ${p.paint('cyan', 'flakecheck check ./test-results/junit.xml')} ${p.paint('gray', '·')} ${p.paint('cyan', 'flakecheck doctor')}`);
    console.log('');
  });

program.command('check <files...>').description('one-command check: local offline if unconfigured, or ingest + analyze when connected')
  .option('--format <type>', 'report format (auto-detected when omitted)', validFormat)
  .option('--local', 'force offline local analysis even if .flakecheckrc.json exists')
  .option('--remote', 'force upload + remote analysis (requires .flakecheckrc.json)')
  .option('--window <runs>', 'window size for remote analysis', parsePositiveInt, 30)
  .option('--fail-on-flake', 'exit 2 when flakes are found')
  .option('--output <type>', 'output for local mode: table, json, or markdown', validOutput, 'table')
  .option('--json', 'output raw JSON')
  .option('--commit <sha>', 'Git commit SHA (remote mode)')
  .option('--branch <name>', 'Git branch name (remote mode)')
  .option('--run-id <id>', 'shared run identifier (remote mode)')
  .action(async (inputs: string[], options: CheckOptions) => {
    if (options.local && options.remote) {
      throw new CliError(1, 'Cannot use --local and --remote together');
    }
    const { found: hasConfig } = findConfigPath();
    const useLocal = Boolean(options.local) || (!options.remote && !hasConfig);
    if (useLocal) {
      if (!options.local && !options.json && options.output === 'table') {
        const p = activePalette(stdout.isTTY);
        console.log(p.paint('gray', `ℹ No ${CONFIG_FILENAME} found — running offline local check (run "flakecheck init" to track CI history).`));
      }
      analyzeLocal(inputs, { format: options.format, output: options.output, json: options.json, failOnFlake: options.failOnFlake });
      return;
    }
    const config = loadConfig();
    const api = new GatewayClient(config);
    await runRemoteIngest(api, config, inputs, {
      format: options.format,
      commit: options.commit,
      branch: options.branch,
      runId: options.runId,
    });
    await runRemoteAnalyze(api, config, { window: options.window, failOnFlake: options.failOnFlake, json: options.json });
  });

program.command('ingest <files...>').description('stream one or more test reports to the Gateway under a single run')
  .option('--format <type>', 'report format (auto-detected when omitted)', validFormat)
  .option('--commit <sha>', 'Git commit SHA')
  .option('--branch <name>', 'Git branch name')
  .option('--run-id <id>', 'shared run identifier to group multiple test report files')
  .option('--analyze', 'run remote flake analysis immediately after ingest')
  .option('--window <runs>', 'window size when --analyze is set', parsePositiveInt, 30)
  .option('--fail-on-flake', 'exit 2 when flakes are found (with --analyze)')
  .action(async (inputs: string[], options: IngestOptions) => {
    const config = loadConfig();
    const api = new GatewayClient(config);
    await runRemoteIngest(api, config, inputs, {
      format: options.format,
      commit: options.commit,
      branch: options.branch,
      runId: options.runId,
    });
    if (options.analyze) {
      await runRemoteAnalyze(api, config, { window: options.window, failOnFlake: options.failOnFlake });
    }
  });

program.command('analyze [files...]').description('classify the current repository window via the Gateway, or analyze local report files offline with --local')
  .option('--window <runs>', 'window size', parsePositiveInt, 30)
  .option('--fail-on-flake', 'exit 2 when flakes are found')
  .option('--json', 'output raw JSON')
  .option('--local', 'analyze local report file(s) on this machine: no config, no account, no network')
  .option('--format <type>', 'report format for --local (auto-detected when omitted)', validFormat)
  .option('--output <type>', 'output for --local: table, json, or markdown', validOutput, 'table')
  .action(async (inputs: string[], options: AnalyzeOptions) => {
    if (options.local) { analyzeLocal(inputs, options); return; }
    if (inputs.length > 0) {
      throw new CliError(
        1,
        `Report paths require --local (e.g. "flakecheck analyze ${inputs[0]} --local")`,
        `Or run "flakecheck check ${inputs[0]}" to auto-detect local vs. remote mode.`,
      );
    }
    const config = loadConfig();
    await runRemoteAnalyze(new GatewayClient(config), config, {
      window: options.window,
      failOnFlake: options.failOnFlake,
      json: options.json,
    });
  });

program.command('status').description('show a repository reliability snapshot without re-running analysis')
  .option('--json', 'output raw JSON')
  .action(async (options: { json?: boolean }) => {
    const config = loadConfig();
    const api = new GatewayClient(config);
    const [summary, flakeResponse] = await Promise.all([
      api.request<RemoteSummaryResponse>('/api/summary'),
      api.flakes(),
    ]);
    if (options.json) {
      console.log(JSON.stringify({ repo: config.repo, summary, flakes: flakeResponse.items }, null, 2));
      return;
    }
    console.log(renderStatusReport({
      repo: config.repo,
      gatewayUrl: config.gatewayUrl,
      summary,
      flakes: flakeResponse.items,
    }, activePalette(stdout.isTTY)));
  });

program.command('tests').description('list and search all ingested tests with their IDs')
  .option('-s, --search <query>', 'filter by test ID, name, suite, or file path')
  .option('--status <status>', 'filter by status: all, failed, or flaky', validTestStatus, 'all')
  .option('--limit <count>', 'maximum rows to display', parsePositiveInt, 30)
  .option('--full-id', 'display full test IDs instead of 12-character prefixes')
  .option('--json', 'output raw JSON')
  .action(async (options: { search?: string; status: TestStatusFilter; limit: number; fullId?: boolean; json?: boolean }) => {
    const config = loadConfig();
    const api = new GatewayClient(config);
    const catalog = await fetchTestCatalog(api);
    const filtered = filterTestsCatalog(catalog, {
      search: options.search,
      status: options.status,
      limit: options.limit,
    });
    if (options.json) {
      console.log(JSON.stringify(filtered.items, null, 2));
      return;
    }
    console.log(renderTestsReport({
      repo: config.repo,
      gatewayUrl: config.gatewayUrl,
      items: filtered.items,
      totalBeforeFilter: filtered.totalBeforeFilter,
      filterSummary: filtered.filterSummary,
      fullId: options.fullId,
    }, activePalette(stdout.isTTY)));
  });

program.command('inspect <test>').description('inspect attempt timeline, sparkline history, and forensics (accepts ID, prefix, or name)')
  .option('--limit <count>', 'maximum attempts to display', parsePositiveInt, 15)
  .option('--json', 'output raw JSON')
  .action(async (query: string, options: { limit: number; json?: boolean }) => {
    const config = loadConfig();
    const api = new GatewayClient(config);
    const target = await resolveTestTarget(api, query);
    const [timelineRes, flakesSettled] = await Promise.all([
      api.request<{ testId: string; timeline: TestTimelineEntry[] }>(`/api/tests/${encodeURIComponent(target.testId)}`),
      api.flakes().catch(() => null),
    ]);
    if (options.json) {
      console.log(JSON.stringify(timelineRes, null, 2));
      return;
    }
    const matchingFlake = flakesSettled?.items.find((item) => item.testId === target.testId) ?? null;
    console.log(renderInspectReport({
      repo: config.repo,
      gatewayUrl: config.gatewayUrl,
      testId: target.testId,
      timeline: timelineRes.timeline,
      flake: matchingFlake,
      testMeta: target.entry ? { displayName: target.entry.displayName, filePath: target.entry.filePath } : undefined,
      limit: options.limit,
    }, activePalette(stdout.isTTY)));
  });

program.command('flakes').description('list and filter active flaky tests')
  .option('--format <format>', 'table or json', 'table')
  .option('--json', 'output raw JSON (alias for --format json)')
  .option('--category <category>', 'filter by category (e.g. PROVEN_FLAKE, ENVIRONMENT_SENSITIVE, SUSPECTED_FLAKE)')
  .option('--root-cause <cause>', 'filter by root cause (e.g. timing_race, network_external, shared_state)')
  .option('--min-score <score>', 'minimum flakiness score (0-100)', parseScoreInt)
  .option('--limit <count>', 'maximum rows to display', parsePositiveInt)
  .action(async (options: { format: string; json?: boolean; category?: string; rootCause?: string; minScore?: number; limit?: number }) => {
    const effectiveFormat = options.json ? 'json' : options.format;
    if (!['table', 'json'].includes(effectiveFormat)) throw new CliError(1, '--format must be table or json');
    const config = loadConfig();
    const result = await new GatewayClient(config).flakes();
    const filtered = filterFlakeItems(result.items, {
      category: options.category,
      rootCause: options.rootCause,
      minScore: options.minScore,
      limit: options.limit,
    });
    if (effectiveFormat === 'json') {
      console.log(JSON.stringify(filtered.items, null, 2));
    } else {
      console.log(renderFlakesReport({
        repo: config.repo,
        gatewayUrl: config.gatewayUrl,
        items: filtered.items,
        filterSummary: filtered.filterSummary,
        totalBeforeFilter: filtered.totalBeforeFilter,
      }, activePalette(stdout.isTTY)));
    }
  });

program.command('quarantine <test>').description('add, remove, or list quarantine state (accepts ID, prefix, or name)')
  .option('--action <action>', 'add, remove, or list', 'add')
  .option('--reason <reason>', 'audit reason')
  .option('--json', 'output raw JSON')
  .action(async (query: string, options: { action: string; reason?: string; json?: boolean }) => {
    const config = loadConfig();
    const api = new GatewayClient(config);
    const target = await resolveTestTarget(api, query);
    const testId = target.testId;
    if (options.action === 'list') {
      const result = await api.flakes();
      const matching = result.items.filter((item) => item.testId === testId);
      if (options.json) {
        console.log(JSON.stringify(matching, null, 2));
      } else {
        console.log(renderQuarantineListReport({
          repo: config.repo,
          gatewayUrl: config.gatewayUrl,
          testId,
          items: matching,
        }, activePalette(stdout.isTTY)));
      }
      return;
    }
    if (!['add', 'remove'].includes(options.action)) throw new CliError(1, '--action must be add, remove, or list');
    const action = options.action as 'add' | 'remove';
    await api.request('/api/quarantine', { method: 'POST', body: JSON.stringify({ testId, state: action === 'add', reason: options.reason }), headers: { 'Content-Type': 'application/json' } });
    if (options.json) {
      console.log(JSON.stringify({ ok: true, testId, action, ...(options.reason ? { reason: options.reason } : {}) }, null, 2));
    } else {
      console.log(renderQuarantineActionReport({
        repo: config.repo,
        testId,
        action,
        reason: options.reason,
      }, activePalette(stdout.isTTY)));
    }
  });

program.command('export').description('export active flakes')
  .requiredOption('--target <target>', 'csv, json, or markdown')
  .option('--output <file>', 'write to a file instead of stdout')
  .action(async (options: { target: string; output?: string }) => {
    const result = await client().flakes();
    const content = options.target === 'csv' ? asCsv(result.items) : options.target === 'markdown' ? asMarkdown(result.items) : options.target === 'json' ? JSON.stringify(result.items, null, 2) : (() => { throw new CliError(1, '--target must be csv, json, or markdown'); })();
    if (options.output) writeFileSync(resolve(cwd(), options.output), `${content}\n`); else console.log(content);
  });

type HealthService = DoctorServiceCheck;
type HealthCheckResponse = {
  status: string;
  gateway?: string;
  timestamp?: string;
  environment?: string;
  edge?: { service?: string; colo?: string; country?: string; protocol?: string; rateLimiterDurableObject?: boolean };
  summary?: { totalChecks: number; fulfilled: number; rejected: number; totalDurationMs: number };
  services?: HealthService[];
  checks?: Array<HealthService | string>;
};

program.command('doctor')
  .description('check local configuration, Gateway, and backend service health')
  .option('--api-url <url>', 'Gateway URL to check (alias for --gateway)')
  .option('--gateway <url>', 'Gateway URL to check')
  .option('--repo <owner/name>', 'canonical repository', validRepo)
  .option('--token <token>', 'repository API token')
  .option('--json', 'output diagnostics as raw JSON')
  .action(async (options: { apiUrl?: string; gateway?: string; repo?: string; token?: string; json?: boolean }) => {
    let fileConfig: Config | null = null;
    let configError: string | null = null;
    const discovered = findConfigPath();
    try {
      fileConfig = loadConfig();
    } catch (error) {
      configError = error instanceof Error ? error.message : String(error);
    }

    const cliGatewayUrl = (options.apiUrl ?? options.gateway)?.trim().replace(/\/+$/, '');
    const gatewayUrl = cliGatewayUrl || fileConfig?.gatewayUrl || '';
    const repo = options.repo ?? fileConfig?.repo ?? '';
    const token = options.token ?? fileConfig?.token ?? '';
    const hasRepoCredentials = Boolean(repo && token);
    const git = detectGitContext();

    if (!gatewayUrl) {
      if (options.json) {
        console.log(JSON.stringify({ status: 'error', error: configError ?? 'Missing gatewayUrl' }, null, 2));
      } else {
        console.error(renderError(
          configError ?? 'No Gateway URL configured',
          `Pass --gateway ${DEFAULT_GATEWAY_URL} or run "flakecheck init".`,
          activePalette(stderr.isTTY),
        ));
      }
      throw new CliError(1, 'Doctor check failed: missing or invalid configuration');
    }

    const effectiveConfig: Config = {
      gatewayUrl,
      repo: repo || 'standalone/health-check',
      token: token || '',
    };
    const api = new GatewayClient(effectiveConfig);

    let health: HealthCheckResponse | null = null;
    let healthError: string | null = null;
    try {
      const res = await api.request<HealthCheckResponse>('/api/health', { headers: { Accept: 'application/json' } });
      if (typeof res === 'object' && res !== null && 'status' in res) {
        health = res;
      } else {
        healthError = 'Gateway returned non-JSON response on /api/health (ensure latest gateway worker is deployed with run_worker_first)';
      }
    } catch (error) {
      healthError = error instanceof Error ? error.message : String(error);
    }

    let repoAuthOk = false;
    let repoAuthError: string | null = null;
    if (hasRepoCredentials) {
      try {
        const summaryRes = await api.request<Record<string, unknown>>('/api/summary', { headers: { Accept: 'application/json' } });
        if (typeof summaryRes === 'object' && summaryRes !== null) {
          repoAuthOk = true;
        } else {
          repoAuthError = 'Gateway returned non-JSON response on /api/summary';
        }
      } catch (error) {
        repoAuthError = error instanceof Error ? error.message : String(error);
      }
    }

    const defaultServiceNames = [
      'Ingestion Service Worker',
      'Analysis Service Worker',
      'Quarantine Service Worker',
      'Neon Database (PostgreSQL)',
    ];

    const checks: HealthService[] =
      health?.checks && health.checks.length > 0
        ? health.checks.map((chk, i) =>
            typeof chk === 'object' && chk !== null
              ? chk
              : {
                  name: defaultServiceNames[i] ?? `Service ${i + 1}`,
                  state: chk === 'fulfilled' ? 'fulfilled' : 'rejected',
                  status: chk === 'fulfilled' ? 'ok' : 'error',
                },
          )
        : (health?.services ?? []);

    const overallHealthy = Boolean(health && health.status === 'ok');

    if (options.json) {
      console.log(JSON.stringify({
        status: overallHealthy ? 'ok' : 'degraded',
        config: {
          path: fileConfig ? discovered.path : null,
          repo: repo || null,
          gatewayUrl,
          tokenConfigured: Boolean(token),
          git: git.commitSha || git.branch ? git : null,
        },
        repositoryAuth: hasRepoCredentials
          ? { status: repoAuthOk ? 'ok' : 'error', error: repoAuthError }
          : { status: 'skipped', reason: 'No repository token configured (standalone gateway check)' },
        gateway: health?.gateway ?? (health ? 'ok' : 'unreachable'),
        edge: health?.edge ?? null,
        summary: health?.summary ?? null,
        services: health?.services ?? checks,
        checks,
        ...(healthError ? { gatewayError: healthError } : {}),
      }, null, 2));
    } else {
      console.log(renderDoctorReport({
        configFile: basename(discovered.path),
        configLoaded: Boolean(fileConfig),
        gatewayUrl,
        repo,
        token,
        git,
        hasRepoCredentials,
        repoAuthOk,
        repoAuthError,
        overallHealthy,
        healthError,
        edge: health?.edge ?? null,
        checks,
      }, activePalette(stdout.isTTY)));
    }

    if (!overallHealthy) throw new CliError(1, 'Gateway health is degraded');
  });

program.command('report').description('write a Markdown or JSON CI/PR report')
  .option('--format <format>', 'github-pr, markdown, or json', 'github-pr')
  .option('--json', 'output machine-readable JSON')
  .option('--dashboard <url>', 'dashboard review URL')
  .option('--output <file>', 'append Markdown report to a file')
  .action(async (options: { format: string; json?: boolean; dashboard?: string; output?: string }) => {
    const effectiveFormat = options.json ? 'json' : options.format;
    if (!['github-pr', 'markdown', 'json'].includes(effectiveFormat)) throw new CliError(1, '--format must be github-pr, markdown, or json');
    const api = client();
    const [summary, flakeResponse] = await Promise.all([
      api.request<{ wasteSeconds: number; wasteUsd: number; activeFlakes: number }>('/api/summary'),
      api.flakes(),
    ]);
    if (effectiveFormat === 'json') {
      const payload = JSON.stringify({ summary, flakes: flakeResponse.items }, null, 2);
      if (options.output) appendFileSync(resolve(cwd(), options.output), `${payload}\n`);
      console.log(payload);
      return;
    }
    const markdown = githubMarkdown(summary, flakeResponse.items, options.dashboard);
    if (options.output) appendFileSync(resolve(cwd(), options.output), `${markdown}\n`);
    console.log(markdown);
  });

program.command('demo').description('run an offline demo analysis on an embedded multi-framework dataset (no config, no account, no network)')
  .option('--json', 'output the demo analysis as JSON')
  .action((options: { json?: boolean }) => {
    const result = runDemoAnalysis();
    console.log(options.json ? JSON.stringify(result, null, 2) : renderDemoReport(result, activePalette(stdout.isTTY)));
  });

program.addHelpText('after', [
  '',
  'Quick Start (no account required):',
  '  flakecheck demo                                       run offline demo on synthetic CI data',
  '  flakecheck check ./test-results/junit.xml             auto-detect format & analyze locally',
  '',
  'Connected Workflow:',
  '  flakecheck init                                       interactive setup (auto-detects git repo)',
  '  flakecheck check "test-results/*.xml"                 ingest + analyze in one command',
  '  flakecheck ingest "test-results/*.xml" --analyze      same explicit CI pipeline command',
  '',
  'Triage & Forensics:',
  '  flakecheck status                                     health snapshot without re-analyzing',
  '  flakecheck tests --search <query>                     list & search all tests with IDs',
  '  flakecheck flakes --category PROVEN_FLAKE             filter active flaky tests',
  '  flakecheck inspect <id-or-name>                       attempt timeline, sparkline & remediation',
  '  flakecheck quarantine <id-or-name> --action add       quarantine a flaky test',
  '',
  `Configuration: ${CONFIG_FILENAME} (discovered upward from current directory; override with --config)`,
  '',
].join('\n'));

try {
  await program.parseAsync();
} catch (error) {
  const cliError = error instanceof CliError ? error : new CliError(1, error instanceof Error ? error.message : String(error));
  console.error(renderError(cliError.message, cliError.hint, activePalette(stderr.isTTY)));
  exit(cliError.code);
}
