import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const testsDir = join(root, 'tests');
const timingCachePath = join(root, 'node_modules', '.cache', 'context-loom-test-timings.json');
const maxCapturedOutput = 8 * 1024;

export type SliceSpec = {
  index: number;
  total: number;
};

type CliOptions = {
  verbose: boolean;
  coverage: boolean;
  concurrency: number;
  timeoutMs: number;
  slice: SliceSpec | undefined;
  patterns: string[];
  targets: string[];
  help: boolean;
};

type FailureRecord = {
  file: string | undefined;
  line: number | undefined;
  column: number | undefined;
  name: string;
  durationMs: number;
  error: unknown;
};

function parsePositiveInt(value: string | undefined, flag: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`${flag} expects a positive integer, got: ${value ?? '(missing)'}`);
  }
  return parsed;
}

function canonicalFile(file: string): string {
  const abs = resolve(root, file);
  try {
    return realpathSync.native(abs);
  } catch {
    return abs;
  }
}

export function parseSliceSpec(raw: string | undefined, flag = '--slice'): SliceSpec {
  const trimmed = raw?.trim() ?? '';
  const match = /^(\d+)\/(\d+)$/.exec(trimmed);
  if (!match) {
    throw new Error(`${flag} expects <index>/<total> (e.g. 1/3), got: ${raw ?? '(missing)'}`);
  }
  const index = Number(match[1]);
  const total = Number(match[2]);
  if (
    !Number.isSafeInteger(index) ||
    !Number.isSafeInteger(total) ||
    total < 1 ||
    index < 1 ||
    index > total
  ) {
    throw new Error(`${flag} requires 1 <= index <= total, got: ${trimmed}`);
  }
  return { index, total };
}

function defaultSlice(): SliceSpec | undefined {
  const fromEnv = process.env.LOOM_TEST_SLICE?.trim();
  return fromEnv ? parseSliceSpec(fromEnv, 'LOOM_TEST_SLICE') : undefined;
}

/**
 * Deterministically partition test files across `slice.total` balanced bins using Longest
 * Processing Time (LPT) scheduling. Weights must come solely from the checkout (e.g. file size)
 * so independent CI runners compute the exact same partition without a planner job.
 */
export function selectSliceFiles(
  files: readonly string[],
  slice: SliceSpec,
  weightOf: (file: string) => number = (file) => {
    try {
      return statSync(file).size;
    } catch {
      return 0;
    }
  },
): string[] {
  const weighted = files.map((file) => ({
    file,
    rel: relative(root, file).replaceAll('\\', '/'),
    weight: Math.max(0, weightOf(file)),
  }));
  weighted.sort((left, right) => right.weight - left.weight || left.rel.localeCompare(right.rel));
  const bins: Array<{ weight: number; files: string[] }> = Array.from(
    { length: slice.total },
    () => ({ weight: 0, files: [] }),
  );
  for (const entry of weighted) {
    let target = bins[0] as { weight: number; files: string[] };
    for (let i = 1; i < bins.length; i++) {
      const candidate = bins[i] as { weight: number; files: string[] };
      if (candidate.weight < target.weight) target = candidate;
    }
    target.weight += entry.weight;
    target.files.push(entry.file);
  }
  return bins[slice.index - 1]?.files ?? [];
}

const DEFAULT_TEST_TIMEOUT_MS = 180_000;

function defaultConcurrency(): number {
  const fromEnv = process.env.LOOM_TEST_CONCURRENCY;
  if (fromEnv) {
    const parsed = Number(fromEnv);
    if (Number.isSafeInteger(parsed) && parsed >= 1) return parsed;
  }
  return Math.min(8, Math.max(1, Math.floor(availableParallelism() / 2)));
}

function defaultTimeoutMs(): number {
  const fromEnv = process.env.LOOM_TEST_TIMEOUT_MS;
  if (fromEnv !== undefined && fromEnv.trim() !== '') {
    const parsed = Number(fromEnv);
    if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed;
  }
  return DEFAULT_TEST_TIMEOUT_MS;
}

function parseNonNegativeInt(value: string | undefined, flag: string): number {
  const parsed = Number(value);
  if (!value || !Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`${flag} expects a non-negative integer, got: ${value ?? '(missing)'}`);
  }
  return parsed;
}

function parseArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = {
    verbose: false,
    coverage: false,
    concurrency: defaultConcurrency(),
    timeoutMs: defaultTimeoutMs(),
    slice: defaultSlice(),
    patterns: [],
    targets: [],
    help: false,
  };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index] as string;
    if (arg === '--') {
      // pnpm forwards the `--` separator on some versions; keep parsing options after it.
      continue;
    }
    if (arg === '-v' || arg === '--verbose') {
      options.verbose = true;
    } else if (arg === '--coverage') {
      options.coverage = true;
    } else if (arg === '-h' || arg === '--help') {
      options.help = true;
    } else if (arg === '--slice') {
      options.slice = parseSliceSpec(argv[++index], arg);
    } else if (arg.startsWith('--slice=')) {
      options.slice = parseSliceSpec(arg.slice('--slice='.length), '--slice');
    } else if (arg === '-j' || arg === '--concurrency' || arg === '--test-concurrency') {
      options.concurrency = parsePositiveInt(argv[++index], arg);
    } else if (arg.startsWith('-j') && arg.length > 2) {
      options.concurrency = parsePositiveInt(arg.slice(2), '-j');
    } else if (arg.startsWith('--concurrency=')) {
      options.concurrency = parsePositiveInt(arg.slice('--concurrency='.length), '--concurrency');
    } else if (arg.startsWith('--test-concurrency=')) {
      options.concurrency = parsePositiveInt(
        arg.slice('--test-concurrency='.length),
        '--test-concurrency',
      );
    } else if (arg === '--timeout') {
      options.timeoutMs = parseNonNegativeInt(argv[++index], arg);
    } else if (arg.startsWith('--timeout=')) {
      options.timeoutMs = parseNonNegativeInt(arg.slice('--timeout='.length), '--timeout');
    } else if (arg === '-t' || arg === '--test-name-pattern') {
      const pattern = argv[++index];
      if (!pattern) throw new Error(`${arg} expects a pattern`);
      options.patterns.push(pattern);
    } else if (arg.startsWith('--test-name-pattern=')) {
      const pattern = arg.slice('--test-name-pattern='.length);
      if (!pattern) throw new Error('--test-name-pattern expects a pattern');
      options.patterns.push(pattern);
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      options.targets.push(arg);
    }
  }
  return options;
}

function printHelp(): void {
  process.stdout.write(
    [
      'Usage: pnpm test [-- [options] [files...]]',
      '       node scripts/test.ts [options] [files...]',
      '',
      'Default mode prints minimal progress and only shows full details on failure.',
      '',
      'Options:',
      '  -v, --verbose                 Print full test output (spec reporter + logs)',
      '  -j, --concurrency <n>         Parallel worker processes (default: min(8, floor(CPUs/2)))',
      '      --timeout <ms>            Per-file timeout in ms (default: 180000; 0 disables)',
      '      --slice <k/n>             Run deterministic slice k of n (or LOOM_TEST_SLICE)',
      '  -t, --test-name-pattern <re>  Only run tests matching pattern',
      '      --coverage                Collect and print code coverage',
      '  -h, --help                    Show this help',
      '',
      'Examples:',
      '  pnpm test',
      '  pnpm test -- -v tests/proxy.test.ts',
      '  node scripts/test.ts -j 8 -t "cache"',
      '',
    ].join('\n'),
  );
}

function discoverAllTests(): string[] {
  return readdirSync(testsDir)
    .filter((name) => name.endsWith('.test.ts'))
    .sort()
    .map((name) => join(testsDir, name));
}

function resolveTargets(targets: readonly string[]): string[] {
  if (!targets.length) return discoverAllTests();
  const all = discoverAllTests();
  const selected = new Set<string>();
  for (const target of targets) {
    const direct = resolve(process.cwd(), target);
    if (existsSync(direct)) {
      selected.add(direct);
      continue;
    }
    const matches = all.filter((file) => {
      const rel = relative(root, file);
      return rel === target || rel.includes(target);
    });
    if (!matches.length) throw new Error(`No test file matched: ${target}`);
    for (const file of matches) selected.add(file);
  }
  return [...selected];
}

function loadTimings(): Record<string, number> {
  try {
    const parsed = JSON.parse(readFileSync(timingCachePath, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const result: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) result[key] = value;
    }
    return result;
  } catch {
    return {};
  }
}

function saveTimings(timings: Record<string, number>): void {
  try {
    mkdirSync(dirname(timingCachePath), { recursive: true });
    writeFileSync(timingCachePath, `${JSON.stringify(timings, null, 2)}\n`);
  } catch {
    // Best-effort cache: ignore read-only filesystems or concurrent write races.
  }
}

/** Longest-Job-First scheduling reduces parallel tail latency across worker processes. */
function orderFilesLongestFirst(
  files: readonly string[],
  timings: Record<string, number>,
): string[] {
  const weight = new Map<string, number>();
  for (const file of files) {
    const rel = relative(root, file);
    const cached = timings[rel];
    if (cached !== undefined) {
      weight.set(file, cached);
      continue;
    }
    try {
      // File size correlates well with test runtime before the timing cache is populated.
      weight.set(file, statSync(file).size);
    } catch {
      weight.set(file, 0);
    }
  }
  return [...files].sort((left, right) => {
    const diff = (weight.get(right) ?? 0) - (weight.get(left) ?? 0);
    return diff !== 0 ? diff : left.localeCompare(right);
  });
}

function appendBounded(buffer: string, chunk: string): string {
  const combined = buffer + chunk;
  if (combined.length <= maxCapturedOutput) return combined;
  return `...[truncated]\n${combined.slice(combined.length - maxCapturedOutput)}`;
}

function formatDuration(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${Math.round(ms)}ms`;
}

function formatError(error: unknown): string {
  if (!error) return '  (no error details)';
  const rootError =
    typeof error === 'object' &&
    error !== null &&
    'cause' in error &&
    (error as { cause?: unknown }).cause
      ? (error as { cause: unknown }).cause
      : error;
  if (rootError instanceof Error) {
    const lines: string[] = [];
    const header = `${rootError.name}: ${rootError.message}`;
    for (const line of header.split('\n')) lines.push(`  ${line}`);
    const extra = rootError as Error & { actual?: unknown; expected?: unknown; operator?: string };
    if (extra.operator && ('actual' in extra || 'expected' in extra)) {
      lines.push(`  operator: ${extra.operator}`);
      if ('expected' in extra) lines.push(`  expected: ${inspectCompact(extra.expected)}`);
      if ('actual' in extra) lines.push(`  actual:   ${inspectCompact(extra.actual)}`);
    }
    if (rootError.stack) {
      const frames = rootError.stack
        .split('\n')
        .slice(1)
        .filter(
          (line) =>
            !line.includes('node:internal/test_runner') && !line.includes('node:internal/process'),
        )
        .slice(0, 8);
      for (const frame of frames) lines.push(`  ${frame.trim()}`);
    }
    return lines.join('\n');
  }
  return `  ${String(rootError)}`;
}

function inspectCompact(value: unknown): string {
  if (value instanceof RegExp) return String(value);
  if (typeof value === 'string') {
    const text = value.length > 300 ? `${value.slice(0, 300)}...` : value;
    return JSON.stringify(text);
  }
  try {
    const json = JSON.stringify(value);
    if (json !== undefined) return json.length > 300 ? `${json.slice(0, 300)}...` : json;
  } catch {
    // Fall through to String() for non-JSON values (RegExp, Map, BigInt, etc.).
  }
  const text = String(value);
  return text.length > 300 ? `${text.slice(0, 300)}...` : text;
}

function formatLocation(file: string | undefined, line?: number, column?: number): string {
  const rel = file ? relative(root, file) : '(unknown)';
  if (line !== undefined && column !== undefined) return `${rel}:${line}:${column}`;
  if (line !== undefined) return `${rel}:${line}`;
  return rel;
}

async function main(): Promise<void> {
  let options: CliOptions;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
    return;
  }
  if (options.help) {
    printHelp();
    return;
  }

  let files: string[];
  try {
    files = resolveTargets(options.targets);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
    return;
  }
  if (!files.length) {
    process.stderr.write('No test files found.\n');
    process.exitCode = 1;
    return;
  }

  if (options.slice) {
    files = selectSliceFiles(files, options.slice);
    if (!files.length) {
      process.stderr.write(
        `Slice ${options.slice.index}/${options.slice.total} matched 0 test files.\n`,
      );
      process.exitCode = 1;
      return;
    }
  }

  const timings = loadTimings();
  const ordered = orderFilesLongestFirst(files, timings);
  const workers = Math.min(options.concurrency, ordered.length);
  const startedAt = performance.now();
  const controller = new AbortController();
  let interruptedSignal: NodeJS.Signals | undefined;
  const onSignal = (signal: NodeJS.Signals) => {
    if (interruptedSignal) {
      process.exit(signal === 'SIGINT' ? 130 : 143);
    }
    interruptedSignal = signal;
    controller.abort();
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  const stream = run({
    files: ordered,
    concurrency: workers,
    isolation: 'process',
    coverage: options.coverage,
    signal: controller.signal,
    execArgv: ['--disable-warning=ExperimentalWarning'],
    ...(options.timeoutMs > 0 ? { timeout: options.timeoutMs } : {}),
    ...(options.patterns.length ? { testNamePatterns: options.patterns } : {}),
  });

  const fileDurations = new Map<string, number>();

  if (options.verbose) {
    let failed = false;
    stream.on('test:fail', () => {
      failed = true;
    });
    stream.on('test:summary', (event) => {
      if (event.file) {
        fileDurations.set(relative(root, canonicalFile(event.file)), event.duration_ms);
      }
      if (!event.success) failed = true;
    });
    const formatted = stream.compose(spec);
    try {
      for await (const chunk of formatted) {
        process.stdout.write(chunk);
      }
    } finally {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
    }
    if (fileDurations.size > 0 && !options.patterns.length && !interruptedSignal) {
      for (const [file, ms] of fileDurations) timings[file] = Math.round(ms);
      saveTimings(timings);
    }
    if (interruptedSignal) {
      process.exitCode = interruptedSignal === 'SIGINT' ? 130 : 143;
    } else if (failed) {
      process.exitCode = 1;
    }
    return;
  }

  // Compact mode: buffer per-file output, show minimal progress, and only print details on failure.
  const fileOutput = new Map<string, string>();
  const failures: FailureRecord[] = [];
  let passed = 0;
  let failedCount = 0;
  let skipped = 0;
  let sawSummary = false;
  let summarySuccess = true;
  let coverageLine: string | undefined;
  const suiteFailures: FailureRecord[] = [];

  const isTTY = Boolean(process.stdout.isTTY) && process.env.TERM !== 'dumb' && !process.env.CI;
  const totalFiles = ordered.length;
  let completedFiles = 0;
  const activeFiles = new Set<string>();
  let progressVisible = false;
  let lastProgressAt = startedAt;
  let lastFileAt = startedAt;

  const formatProgressLine = (includeRunning = false): string => {
    const elapsed = formatDuration(performance.now() - startedAt);
    const counts = failedCount > 0 ? `${passed} passed, ${failedCount} failed` : `${passed} passed`;
    let line = `[${completedFiles}/${totalFiles} files] ${counts} (${elapsed})`;
    if (includeRunning && activeFiles.size > 0) {
      const sample = [...activeFiles].slice(0, 2).join(', ');
      const extra = activeFiles.size > 2 ? ` +${activeFiles.size - 2}` : '';
      line += ` · running: ${sample}${extra}`;
    }
    return line;
  };

  const clearProgressLine = (): void => {
    if (!progressVisible) return;
    process.stdout.write('\r\x1b[2K');
    progressVisible = false;
  };

  const renderProgress = (force = false, includeRunning = false): void => {
    const now = performance.now();
    if (isTTY) {
      if (!force && now - lastProgressAt < 250) return;
      lastProgressAt = now;
      const cols = process.stdout.columns || 80;
      const raw = formatProgressLine(includeRunning);
      const clipped = raw.length >= cols ? raw.slice(0, Math.max(1, cols - 1)) : raw;
      process.stdout.write(`\r\x1b[2K${clipped}`);
      progressVisible = true;
      return;
    }
    if ((totalFiles <= 1 || completedFiles >= totalFiles) && !includeRunning) return;
    const minIntervalMs = includeRunning ? 15_000 : 5_000;
    if (!force && now - lastProgressAt < minIntervalMs) return;
    lastProgressAt = now;
    process.stdout.write(`${formatProgressLine(includeRunning)}\n`);
  };

  const heartbeat = setInterval(() => {
    const now = performance.now();
    const stalled = now - lastFileAt >= 15_000;
    if (isTTY) {
      if (now - lastProgressAt >= 1_000) renderProgress(true, stalled);
    } else if (stalled && now - lastProgressAt >= 15_000) {
      renderProgress(true, true);
    }
  }, 1_000);
  heartbeat.unref();

  const emitFailureNow = (failure: FailureRecord): void => {
    clearProgressLine();
    const location = formatLocation(failure.file, failure.line, failure.column);
    process.stderr.write(
      `FAIL ${location} — ${failure.name} (${formatDuration(failure.durationMs)})\n`,
    );
    process.stderr.write(`${formatError(failure.error)}\n`);
  };
  const printedOutputFiles = new Set<string>();
  const emitCapturedOutputForFile = (absFile: string): void => {
    if (printedOutputFiles.has(absFile)) return;
    const captured = fileOutput.get(absFile)?.trim();
    if (!captured) return;
    printedOutputFiles.add(absFile);
    clearProgressLine();
    process.stderr.write(`  output (${relative(root, absFile)}):\n`);
    for (const line of captured.split('\n')) {
      process.stderr.write(`    ${line}\n`);
    }
  };

  try {
    for await (const event of stream) {
      switch (event.type) {
        case 'test:start': {
          if (event.data.file) {
            activeFiles.add(relative(root, canonicalFile(event.data.file)));
          }
          break;
        }
        case 'test:stdout':
        case 'test:stderr': {
          const key = event.data.file ? canonicalFile(event.data.file) : '(global)';
          fileOutput.set(key, appendBounded(fileOutput.get(key) ?? '', event.data.message));
          break;
        }
        case 'test:pass': {
          if (!sawSummary && event.data.details.type !== 'suite') {
            if (event.data.skip !== undefined) skipped++;
            else passed++;
          }
          if (isTTY) renderProgress();
          break;
        }
        case 'test:fail': {
          const absFile = event.data.file ? canonicalFile(event.data.file) : undefined;
          const record: FailureRecord = {
            file: absFile,
            line: event.data.line,
            column: event.data.column,
            name: event.data.name,
            durationMs: event.data.details.duration_ms,
            error: event.data.details.error,
          };
          if (event.data.details.type === 'suite') {
            // Node emits an aggregate suite failure for failing subtests; the failed
            // subtests are already recorded individually. Hook and other suite-level
            // failures are not included in Node 24's global summary counts.
            const failureType =
              typeof record.error === 'object' &&
              record.error !== null &&
              'failureType' in record.error
                ? (record.error as { failureType?: unknown }).failureType
                : undefined;
            if (failureType !== 'subtestsFailed') {
              suiteFailures.push(record);
              emitFailureNow(record);
            }
            break;
          }
          if (!sawSummary) failedCount++;
          failures.push(record);
          emitFailureNow(record);
          if (isTTY) renderProgress();
          break;
        }
        case 'test:summary': {
          if (event.data.file) {
            const absFile = canonicalFile(event.data.file);
            const relFile = relative(root, absFile);
            fileDurations.set(relFile, event.data.duration_ms);
            activeFiles.delete(relFile);
            completedFiles++;
            lastFileAt = performance.now();
            if (event.data.success) {
              fileOutput.delete(absFile);
            } else {
              emitCapturedOutputForFile(absFile);
            }
            renderProgress();
          } else {
            sawSummary = true;
            summarySuccess = event.data.success;
            passed = event.data.counts.passed;
            failedCount = event.data.counts.failed + event.data.counts.cancelled;
            skipped = event.data.counts.skipped + event.data.counts.todo;
          }
          break;
        }
        case 'test:coverage': {
          const totals = event.data.summary.totals;
          coverageLine = `COVERAGE lines ${totals.coveredLinePercent.toFixed(1)}% · branches ${totals.coveredBranchPercent.toFixed(1)}% · funcs ${totals.coveredFunctionPercent.toFixed(1)}%`;
          break;
        }
        default:
          break;
      }
    }
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    clearInterval(heartbeat);
    clearProgressLine();
  }

  if (fileDurations.size > 0 && !options.patterns.length && !interruptedSignal) {
    for (const [file, ms] of fileDurations) timings[file] = Math.round(ms);
    saveTimings(timings);
  }

  if (suiteFailures.length > 0) {
    failures.push(...suiteFailures);
    failedCount += suiteFailures.length;
  }

  // Emit any remaining buffered output for failing files that exited before a file summary arrived.
  for (const failure of failures) {
    if (failure.file) emitCapturedOutputForFile(failure.file);
  }

  const elapsed = formatDuration(performance.now() - startedAt);
  if (coverageLine) process.stdout.write(`${coverageLine}\n`);
  const sliceLabel = options.slice ? `slice ${options.slice.index}/${options.slice.total}, ` : '';
  const summary =
    failedCount > 0
      ? `FAIL ${failedCount} failed, ${passed} passed (${skipped} skipped) in ${elapsed} [${sliceLabel}${ordered.length} files, ${workers} workers]\n`
      : `PASS ${passed} passed (${skipped} skipped) in ${elapsed} [${sliceLabel}${ordered.length} files, ${workers} workers]\n`;
  process.stdout.write(summary);
  if (interruptedSignal) {
    process.exitCode = interruptedSignal === 'SIGINT' ? 130 : 143;
  } else if (failedCount > 0 || !summarySuccess) {
    process.exitCode = 1;
  }
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  canonicalFile(process.argv[1]) === canonicalFile(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  await main();
}
