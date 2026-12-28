#!/usr/bin/env node
/**
 * Sync the version declared in `package.json` (the single source of truth) into README status markers.
 * Hooked into npm/pnpm's `version` lifecycle so `pnpm version patch|minor|major` updates every tracked
 * version in one command and includes the README changes in the release commit.
 */
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const README_VERSION_FILES = ['README.md', 'README.zh-CN.md'] as const;
export const HERMES_MANIFEST_FILE = 'extensions/hermes/plugin.yaml';
export const OPENCLAW_MANIFEST_FILE = 'openclaw.plugin.json';
export const ANTIGRAVITY_MANIFEST_FILE = 'extensions/antigravity/plugin.json';
export const CHANGELOG_FILE = 'CHANGELOG.md';
export const SEMVER_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
export const README_STATUS_VERSION_RE =
  /(Status:\s*\*\*v)([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)(\*\*)/;
export const HERMES_MANIFEST_VERSION_RE =
  /^(version:\s*")([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)(")/m;
export const OPENCLAW_MANIFEST_VERSION_RE =
  /("version"\s*:\s*")([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)(")/;
const UNRELEASED_HEADING_RE = /^##\s+\[?Unreleased\]?\s*$/i;
const SECTION_HEADING_RE = /^##\s+/;

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export interface VersionDrift {
  file: string;
  actual: string;
  expected: string;
}

export type ChangelogPromoteStatus =
  | 'promoted'
  | 'already-present'
  | 'empty-unreleased'
  | 'no-unreleased'
  | 'missing';

export interface SyncVersionResult {
  version: string;
  updated: string[];
  drifted: VersionDrift[];
  changelogStatus?: ChangelogPromoteStatus;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function localIsoDate(now = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Promote non-empty `## [Unreleased]` entries in `CHANGELOG.md` into `## [<version>] - <YYYY-MM-DD>`
 * while keeping a fresh empty `## [Unreleased]` heading at the top. Idempotent if the version already exists.
 */
export function promoteChangelog({
  root = DEFAULT_ROOT,
  version = readRootVersion(root),
  date = localIsoDate(),
}: {
  root?: string;
  version?: string;
  date?: string;
} = {}): ChangelogPromoteStatus {
  const abs = join(root, CHANGELOG_FILE);
  if (!existsSync(abs)) return 'missing';
  const raw = readFileSync(abs, 'utf8');
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const lines = raw.split(/\r?\n/);
  const versionHeadingRe = new RegExp(`^##\\s+\\[?${escapeRegExp(version)}\\]?(?:\\s|$|\\])`);
  if (lines.some((line) => versionHeadingRe.test(line))) return 'already-present';

  const unreleasedIdx = lines.findIndex((line) => UNRELEASED_HEADING_RE.test(line));
  if (unreleasedIdx < 0) return 'no-unreleased';

  let nextHeadingIdx = lines.length;
  for (let i = unreleasedIdx + 1; i < lines.length; i++) {
    if (SECTION_HEADING_RE.test(lines[i] ?? '')) {
      nextHeadingIdx = i;
      break;
    }
  }
  const bodyLines = lines.slice(unreleasedIdx + 1, nextHeadingIdx);
  if (!bodyLines.some((line) => line.trim().length > 0)) return 'empty-unreleased';

  const promoted = [
    ...lines.slice(0, unreleasedIdx + 1),
    '',
    `## [${version}] - ${date}`,
    ...lines.slice(unreleasedIdx + 1),
  ].join(eol);
  writeFileSync(abs, promoted, 'utf8');
  return 'promoted';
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
  changelog = false,
  date,
}: {
  root?: string;
  check?: boolean;
  changelog?: boolean;
  date?: string;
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
  const hermesManifestAbs = join(root, HERMES_MANIFEST_FILE);
  if (existsSync(hermesManifestAbs)) {
    const raw = readFileSync(hermesManifestAbs, 'utf8');
    const match = HERMES_MANIFEST_VERSION_RE.exec(raw);
    if (!match) {
      throw new Error(`${HERMES_MANIFEST_FILE} is missing a version: "<semver>" field`);
    }
    const current = match[2] ?? '';
    if (current !== version) {
      if (check) {
        drifted.push({ file: HERMES_MANIFEST_FILE, actual: current, expected: version });
      } else {
        const next = raw.replace(HERMES_MANIFEST_VERSION_RE, `$1${version}$3`);
        writeFileSync(hermesManifestAbs, next, 'utf8');
        updated.push(HERMES_MANIFEST_FILE);
      }
    }
  }
  const openclawManifestAbs = join(root, OPENCLAW_MANIFEST_FILE);
  if (existsSync(openclawManifestAbs)) {
    const raw = readFileSync(openclawManifestAbs, 'utf8');
    const match = OPENCLAW_MANIFEST_VERSION_RE.exec(raw);
    if (!match) {
      throw new Error(`${OPENCLAW_MANIFEST_FILE} is missing a "version": "<semver>" field`);
    }
    const current = match[2] ?? '';
    if (current !== version) {
      if (check) {
        drifted.push({ file: OPENCLAW_MANIFEST_FILE, actual: current, expected: version });
      } else {
        const next = raw.replace(OPENCLAW_MANIFEST_VERSION_RE, `$1${version}$3`);
        writeFileSync(openclawManifestAbs, next, 'utf8');
        updated.push(OPENCLAW_MANIFEST_FILE);
      }
    }
  }
  const antigravityManifestAbs = join(root, ANTIGRAVITY_MANIFEST_FILE);
  if (existsSync(antigravityManifestAbs)) {
    const raw = readFileSync(antigravityManifestAbs, 'utf8');
    const match = OPENCLAW_MANIFEST_VERSION_RE.exec(raw);
    if (!match) {
      throw new Error(`${ANTIGRAVITY_MANIFEST_FILE} is missing a "version": "<semver>" field`);
    }
    const current = match[2] ?? '';
    if (current !== version) {
      if (check) {
        drifted.push({ file: ANTIGRAVITY_MANIFEST_FILE, actual: current, expected: version });
      } else {
        const next = raw.replace(OPENCLAW_MANIFEST_VERSION_RE, `$1${version}$3`);
        writeFileSync(antigravityManifestAbs, next, 'utf8');
        updated.push(ANTIGRAVITY_MANIFEST_FILE);
      }
    }
  }
  let changelogStatus: ChangelogPromoteStatus | undefined;
  if (!check && changelog) {
    changelogStatus = promoteChangelog({ root, version, ...(date ? { date } : {}) });
    if (changelogStatus === 'promoted') updated.push(CHANGELOG_FILE);
  }
  return { version, updated, drifted, ...(changelogStatus ? { changelogStatus } : {}) };
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  const canonical = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  };
  return canonical(fileURLToPath(import.meta.url)) === canonical(resolve(entry));
}

if (isDirectExecution()) {
  const args = process.argv.slice(2);
  const show = args.includes('--show') || args.includes('-s') || args.includes('show');
  const check = args.includes('--check');
  const changelog = args.includes('--changelog');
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
    const result = syncVersion({ root: rootDir, check, changelog });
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
