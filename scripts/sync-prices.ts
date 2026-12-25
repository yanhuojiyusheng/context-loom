import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CostRates } from '../src/cost.ts';

interface PricesFile {
  source: string;
  additionalSources?: string[];
  revision: string;
  currency: string;
  perTokens: number;
  providers: Record<string, Record<string, CostRates>>;
}

// These Google models have explicit historical time-window transitions in src/cost.ts (`googleRatesForTime`).
// Keep their pre-Dec-2026 base rates in prices.json so older sessions remain accurately priced.
const TIME_WINDOWED_GOOGLE_MODELS = new Set([
  'gemini-2.5-pro',
  'gemini-3.6-flash',
  'gemini-3.7-flash',
  'gemini-3.8-flash',
  'gemini-4-argon',
  'gemini-4-carbon',
  'gemini-robotics-er-2-preview',
  'gemini-robotics-er-2-streaming-preview',
]);

function validRate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function normalizeCost(raw: unknown): CostRates | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (
    !validRate(obj.input) ||
    !validRate(obj.output) ||
    !validRate(obj.cacheRead) ||
    !validRate(obj.cacheWrite)
  )
    return null;
  const base: CostRates = {
    input: obj.input,
    output: obj.output,
    cacheRead: obj.cacheRead,
    cacheWrite: obj.cacheWrite,
  };
  if (Array.isArray(obj.tiers) && obj.tiers.length > 0) {
    const tiers: Array<CostRates & { inputTokensAbove: number }> = [];
    for (const entry of obj.tiers) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const t = entry as Record<string, unknown>;
      if (
        !validRate(t.inputTokensAbove) ||
        !validRate(t.input) ||
        !validRate(t.output) ||
        !validRate(t.cacheRead) ||
        !validRate(t.cacheWrite)
      )
        continue;
      tiers.push({
        inputTokensAbove: t.inputTokensAbove,
        input: t.input,
        output: t.output,
        cacheRead: t.cacheRead,
        cacheWrite: t.cacheWrite,
      });
    }
    if (tiers.length > 0) base.tiers = tiers;
  }
  return base;
}

function isNonZeroCost(rates: CostRates): boolean {
  return rates.input > 0 || rates.output > 0 || rates.cacheRead > 0 || rates.cacheWrite > 0;
}

const dataDirArg = process.argv[2];
if (!dataDirArg) {
  console.error('Usage: node scripts/sync-prices.ts <path-to-pi-ai/dist/providers/data>');
  process.exit(1);
}

const dataDir = resolve(dataDirArg);
const pricesPath = fileURLToPath(new URL('../src/prices.json', import.meta.url));
const current = JSON.parse(readFileSync(pricesPath, 'utf8')) as PricesFile;

// Build canonical model-id ownership map so third-party resellers (e.g. minimax/DeepSeek-Flash)
// never introduce unqualified model-id collisions with the canonical provider.
const existingOwner = new Map<string, string>();
for (const [provider, models] of Object.entries(current.providers)) {
  for (const id of Object.keys(models)) {
    existingOwner.set(id.toLowerCase(), provider);
  }
}

let addedCount = 0;
let updatedCount = 0;
let skippedCollisions = 0;

for (const provider of Object.keys(current.providers)) {
  const providerFile = join(dataDir, `${provider}.json`);
  if (!existsSync(providerFile)) continue;
  const rawCatalog = JSON.parse(readFileSync(providerFile, 'utf8')) as Record<
    string,
    Record<string, { id?: string; cost?: unknown }>
  >;
  const target = current.providers[provider] ?? {};
  for (const apiModels of Object.values(rawCatalog)) {
    if (!apiModels || typeof apiModels !== 'object') continue;
    for (const [key, entry] of Object.entries(apiModels)) {
      if (!key.startsWith('chat:') || !entry || typeof entry.id !== 'string') continue;
      const id = entry.id.trim();
      if (!id) continue;
      const cost = normalizeCost(entry.cost);
      if (!cost) continue;
      if (provider === 'google' && TIME_WINDOWED_GOOGLE_MODELS.has(id) && target[id]) continue;
      const owner = existingOwner.get(id.toLowerCase());
      if (owner && owner !== provider) {
        skippedCollisions++;
        continue;
      }
      const prev = target[id];
      if (!prev) {
        target[id] = cost;
        existingOwner.set(id.toLowerCase(), provider);
        addedCount++;
      } else if (isNonZeroCost(cost) && JSON.stringify(prev) !== JSON.stringify(cost)) {
        target[id] = cost;
        updatedCount++;
      }
    }
  }
  const sorted: Record<string, CostRates> = {};
  for (const id of Object.keys(target).sort()) {
    const val = target[id];
    if (val) sorted[id] = val;
  }
  current.providers[provider] = sorted;
}

const manifestPath = join(dataDir, '.manifest.json');
if (existsSync(manifestPath)) {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    structureHash?: string;
    generatedAt?: string;
  };
  if (typeof manifest.structureHash === 'string' && manifest.structureHash) {
    current.revision = manifest.structureHash;
  }
}
current.source = '@earendil-works/pi-ai dist/providers/data';

writeFileSync(pricesPath, `${JSON.stringify(current, null, 2)}\n`, 'utf8');
console.log(
  `Synced src/prices.json: +${addedCount} added, ~${updatedCount} updated, ${skippedCollisions} cross-provider collisions skipped (revision=${current.revision.slice(0, 12)})`,
);
