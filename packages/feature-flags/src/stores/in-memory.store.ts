import type { FeatureFlagPatch, FeatureFlagRecord, FeatureFlagStore } from '../interfaces';
import { applyPatch, cloneRecord } from './patch';

/**
 * Process-local store. The default when no store is configured: right for
 * tests and single-instance apps; flag changes are lost on restart.
 */
export class InMemoryFeatureFlagStore implements FeatureFlagStore {
  private readonly records = new Map<string, FeatureFlagRecord>();

  constructor(initial: FeatureFlagRecord[] = []) {
    for (const record of initial) {
      this.records.set(record.key, cloneRecord(record));
    }
  }

  async list(): Promise<FeatureFlagRecord[]> {
    return [...this.records.values()].map(cloneRecord);
  }

  async get(key: string): Promise<FeatureFlagRecord | null> {
    const record = this.records.get(key);
    return record ? cloneRecord(record) : null;
  }

  async insertIfMissing(record: FeatureFlagRecord): Promise<boolean> {
    if (this.records.has(record.key)) {
      return false;
    }
    this.records.set(record.key, cloneRecord(record));
    return true;
  }

  async update(
    key: string,
    patch: FeatureFlagPatch & { updatedAt: Date },
  ): Promise<FeatureFlagRecord | null> {
    const record = this.records.get(key);
    if (!record) {
      return null;
    }
    const next = applyPatch(record, patch);
    this.records.set(key, next);
    return cloneRecord(next);
  }
}
