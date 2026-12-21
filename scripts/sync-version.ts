#!/usr/bin/env node
/**
 * Sync the version declared in `package.json` (the single source of truth) into README status markers.
 * Hooked into npm/pnpm's `version` lifecycle so `pnpm version patch|minor|major` updates every tracked
 * version in one command and includes the README changes in the release commit.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const README_VERSION_FILES = ['README.md', 'README.zh-CN.md'] as const;
export const SEMVER_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
export const README_STATUS_VERSION_RE =
  /(Status:\s*\*\*v)([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)(\*\*)/;

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export interface VersionDrift {
  file: string;
  actual: string;
  expected: string;
}

export interface SyncVersionResult {
  version: string;
  updated: string[];
  drifted: VersionDrift[];
}

export function readRootVersion(root = DEFAULT_ROOT): string {
  const pkgPath = join(root, 'package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown };
  const version = typeof pkg?.version === 'string' ? pkg.version.trim() : '';
  if (!SEMVER_RE.test(version)) {
    throw new Error(
      `Invalid or missing semver "version" in ${pkgPath}: ${JSON.stringify(pkg?.version)}`,
    );
  }
  return version;
}

/**
 * Synchronize or verify README status versions against `package.json`.
 * Throws if `package.json` lacks a valid semver version or any target README is missing its `Status: **v...**` marker.
 */
export function syncVersion({
  root = DEFAULT_ROOT,
  check = false,
}: {
  root?: string;
  check?: boolean;
} = {}): SyncVersionResult {
  const version = readRootVersion(root);
  const updated: string[] = [];
  const drifted: VersionDrift[] = [];
  for (const rel of README_VERSION_FILES) {
    const abs = join(root, rel);
    const raw = readFileSync(abs, 'utf8');
    const match = README_STATUS_VERSION_RE.exec(raw);
    if (!match) {
      throw new Error(`${rel} is missing a "Status: **v<semver>**" version marker`);
    }
    const current = match[2] ?? '';
    if (current === version) continue;
    if (check) {
      drifted.push({ file: rel, actual: current, expected: version });
      continue;
    }
    const next = raw.replace(README_STATUS_VERSION_RE, `$1${version}$3`);
    writeFileSync(abs, next, 'utf8');
    updated.push(rel);
  }
  return { version, updated, drifted };
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href;
}

if (isDirectExecution()) {
  const args = process.argv.slice(2);
  const show = args.includes('--show') || args.includes('-s') || args.includes('show');
  const check = args.includes('--check');
  const rootIdx = args.indexOf('--root');
  const rootArg = rootIdx >= 0 ? args[rootIdx + 1] : undefined;
  const rootDir = rootArg ? resolve(rootArg) : DEFAULT_ROOT;
  if (show) {
    const result = syncVersion({ root: rootDir, check: true });
    if (result.drifted.length > 0) {
      const drift = result.drifted.map((item) => `${item.file}=v${item.actual}`).join(', ');
      console.log(`v${result.version} (package.json; drift: ${drift} — run "pnpm version:sync")`);
    } else {
      console.log(`v${result.version} (package.json, ${README_VERSION_FILES.join(', ')} in sync)`);
    }
  } else {
    const result = syncVersion({ root: rootDir, check });
    if (check && result.drifted.length > 0) {
      for (const item of result.drifted) {
        console.error(
          `version drift in ${item.file}: found v${item.actual}, expected v${item.expected} (run "pnpm version:sync")`,
        );
      }
      process.exitCode = 1;
    } else if (check) {
      console.log(`version:sync --check ok (v${result.version})`);
    } else if (result.updated.length > 0) {
      console.log(`synced v${result.version} -> ${result.updated.join(', ')}`);
    } else {
      console.log(`version already synced (v${result.version})`);
    }
  }
}
