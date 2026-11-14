import { type PiSyncOptions, PiSync as ProductionPiSync } from '../src/pi-sync.ts';

// Compatibility fixtures exercise the old entry-level recovery/merge API. The production
// default and its canonical-format invariants are tested in pi-sync-requests.test.ts.
export class LegacyPiSync extends ProductionPiSync {
  constructor(storage: ConstructorParameters<typeof ProductionPiSync>[0], options: PiSyncOptions) {
    super(storage, { ...options, storageFormat: 'entries' });
  }
}
