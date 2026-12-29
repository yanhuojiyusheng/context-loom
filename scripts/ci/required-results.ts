import { appendFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface NeedsEntry {
  result?: string;
}

export interface GateEvaluation {
  ok: boolean;
  errors: string[];
  rows: Array<{ job: string; result: string; status: 'pass' | 'skip-ok' | 'fail' }>;
}

const ALWAYS_REQUIRED_JOBS = ['detect', 'guards'] as const;
const CODE_LANE_JOBS = ['test-linux', 'test-os', 'test-macos', 'test-arm'] as const;

/**
 * Evaluate the aggregate CI gate from GitHub Actions `toJSON(needs)`.
 *
 * - `detect` and `guards` must always be `success`.
 * - When `codeLane` is true, every code-test job must be `success` (even `skipped` fails).
 * - When `codeLane` is false (docs-only PR), code-test jobs may be `skipped` or `success`,
 *   but any `failure` or `cancelled` result still fails the gate.
 */
export function evaluateRequiredResults(
  needs: Record<string, NeedsEntry | undefined>,
  codeLane: boolean,
): GateEvaluation {
  const errors: string[] = [];
  const rows: GateEvaluation['rows'] = [];

  for (const job of ALWAYS_REQUIRED_JOBS) {
    const result = needs[job]?.result ?? 'missing';
    if (result === 'success') {
      rows.push({ job, result, status: 'pass' });
    } else {
      rows.push({ job, result, status: 'fail' });
      errors.push(`required job "${job}" ended with "${result}"`);
    }
  }

  for (const job of CODE_LANE_JOBS) {
    const result = needs[job]?.result ?? 'missing';
    if (result === 'success') {
      rows.push({ job, result, status: 'pass' });
    } else if (!codeLane && result === 'skipped') {
      rows.push({ job, result, status: 'skip-ok' });
    } else {
      rows.push({ job, result, status: 'fail' });
      errors.push(
        `job "${job}" ended with "${result}" (expected success${codeLane ? '' : ' or skipped'})`,
      );
    }
  }

  // Fail closed on any unexpected job in `needs` that did not succeed or skip cleanly.
  const known = new Set<string>([...ALWAYS_REQUIRED_JOBS, ...CODE_LANE_JOBS]);
  for (const [job, entry] of Object.entries(needs)) {
    if (known.has(job)) continue;
    const result = entry?.result ?? 'missing';
    if (result === 'success') {
      rows.push({ job, result, status: 'pass' });
    } else if (result === 'skipped') {
      rows.push({ job, result, status: 'skip-ok' });
    } else {
      rows.push({ job, result, status: 'fail' });
      errors.push(`additional job "${job}" ended with "${result}"`);
    }
  }

  return { ok: errors.length === 0, errors, rows };
}

function canonical(file: string): string {
  const abs = resolve(file);
  try {
    return realpathSync.native(abs);
  } catch {
    return abs;
  }
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  canonical(process.argv[1]) === canonical(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  const rawNeeds = process.env.NEEDS_JSON ?? '{}';
  const codeLane = process.env.CODE_LANE !== 'false';
  let needs: Record<string, NeedsEntry | undefined>;
  try {
    needs = JSON.parse(rawNeeds) as Record<string, NeedsEntry | undefined>;
  } catch (error) {
    process.stderr.write(
      `Failed to parse NEEDS_JSON: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
    needs = {};
  }
  if (process.exitCode !== 1) {
    const verdict = evaluateRequiredResults(needs, codeLane);
    const summaryPath = process.env.GITHUB_STEP_SUMMARY;
    if (summaryPath) {
      const icon = (status: 'pass' | 'skip-ok' | 'fail') =>
        status === 'pass' ? 'pass' : status === 'skip-ok' ? 'skipped (allowed)' : 'FAIL';
      const lines = [
        `### All required checks (${codeLane ? 'code + docs' : 'docs-only'})`,
        '',
        '| Job | Result | Verdict |',
        '| --- | --- | --- |',
        ...verdict.rows.map(
          (row) => `| \`${row.job}\` | \`${row.result}\` | ${icon(row.status)} |`,
        ),
        '',
      ];
      appendFileSync(summaryPath, `${lines.join('\n')}\n`, 'utf8');
    }
    if (!verdict.ok) {
      for (const err of verdict.errors) {
        process.stderr.write(`::error::${err}\n`);
      }
      process.exitCode = 1;
    } else {
      process.stdout.write(`all-checks-pass ok (codeLane=${codeLane})\n`);
    }
  }
}
