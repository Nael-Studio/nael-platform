import { describe, expect, it } from 'bun:test';
import { Logger } from '@nl-framework/logger';
import {
  FeatureFlagNotFoundError,
  FeatureFlagsService,
  InMemoryFeatureFlagStore,
  normalizeFeatureFlagsOptions,
  type FeatureFlagCatalog,
  type FeatureFlagRecord,
  type FeatureFlagStore,
  type FeatureFlagsModuleOptions,
} from '../src';

const silentLoggerFactory = {
  create: () => new Logger({ transports: [{ log: () => undefined }] as never }),
} as never;

const CATALOG: FeatureFlagCatalog = [
  { key: 'reports', description: 'Reporting' },
  { key: 'beta', description: 'Beta area', defaultEnabled: false, metadata: { group: 'labs' } },
  {
    key: 'canary',
    defaultEnabled: false,
    targeting: { enabledForUsers: [' alice ', 'alice'], rolloutPercentage: 250 },
  },
];

/** Wraps a store and counts the calls the service makes. */
class CountingStore implements FeatureFlagStore {
  listCalls = 0;
  constructor(readonly inner: FeatureFlagStore = new InMemoryFeatureFlagStore()) {}
  list() {
    this.listCalls += 1;
    return this.inner.list();
  }
  get(key: string) {
    return this.inner.get(key);
  }
  insertIfMissing(record: FeatureFlagRecord) {
    return this.inner.insertIfMissing(record);
  }
  update(key: string, patch: Parameters<FeatureFlagStore['update']>[1]) {
    return this.inner.update(key, patch);
  }
}

const createService = (
  store: FeatureFlagStore,
  options: Partial<FeatureFlagsModuleOptions> = {},
): FeatureFlagsService =>
  new FeatureFlagsService(
    normalizeFeatureFlagsOptions({ catalog: CATALOG, ...options }),
    store,
    silentLoggerFactory,
  );

describe('seeding', () => {
  it('inserts every missing catalog flag with its defaults', async () => {
    const store = new InMemoryFeatureFlagStore();
    const service = createService(store);
    await service.onModuleInit();

    const reports = await store.get('reports');
    expect(reports?.enabled).toBe(true); // defaultEnabled defaults to true
    expect(reports?.description).toBe('Reporting');

    const beta = await store.get('beta');
    expect(beta?.enabled).toBe(false);
    expect(beta?.metadata).toEqual({ group: 'labs' });

    const canary = await store.get('canary');
    expect(canary?.enabledForUsers).toEqual(['alice']);
    expect(canary?.rolloutPercentage).toBe(100);
  });

  it('never overwrites a stored flag, and re-seeding is idempotent', async () => {
    const store = new InMemoryFeatureFlagStore([
      { key: 'reports', enabled: false, description: 'Admin wording', enabledForUsers: ['bob'] },
    ]);
    const service = createService(store);

    expect(await service.seed()).toEqual(['beta', 'canary']);
    expect(await store.get('reports')).toEqual({
      key: 'reports',
      enabled: false,
      description: 'Admin wording',
      enabledForUsers: ['bob'],
    });

    await service.set('beta', true);
    expect(await service.seed()).toEqual([]);
    expect((await store.get('beta'))?.enabled).toBe(true);
    expect((await store.list()).length).toBe(3);
  });

  it('keeps seeding the rest when one insert fails', async () => {
    const inner = new InMemoryFeatureFlagStore();
    const store: FeatureFlagStore = {
      list: () => inner.list(),
      get: (key) => inner.get(key),
      update: (key, patch) => inner.update(key, patch),
      insertIfMissing: async (record) => {
        if (record.key === 'reports') throw new Error('boom');
        return inner.insertIfMissing(record);
      },
    };
    expect(await createService(store).seed()).toEqual(['beta', 'canary']);
  });

  it('can be switched off', async () => {
    const store = new InMemoryFeatureFlagStore();
    await createService(store, { seed: false }).onModuleInit();
    expect(await store.list()).toEqual([]);
  });

  it('rejects duplicate catalog keys', () => {
    expect(() =>
      normalizeFeatureFlagsOptions({ catalog: [{ key: 'a' }, { key: 'a' }] }),
    ).toThrow(/duplicate catalog key "a"/);
  });
});

describe('reads', () => {
  it('lists flags in catalog order, then unknown stored flags', async () => {
    const store = new InMemoryFeatureFlagStore([{ key: 'legacy', enabled: true }]);
    const service = createService(store);
    await service.seed();
    expect((await service.list()).map((flag) => flag.key)).toEqual([
      'reports',
      'beta',
      'canary',
      'legacy',
    ]);
  });

  it('answers unknown keys with unknownFlagEnabled (fail open by default)', async () => {
    const store = new InMemoryFeatureFlagStore();
    expect(await createService(store).isEnabled('nope')).toBe(true);
    expect(await createService(store, { unknownFlagEnabled: false }).isEnabled('nope')).toBe(false);
  });

  it('falls back to the catalog default when a catalog flag has no stored row', async () => {
    const store = new InMemoryFeatureFlagStore();
    const service = createService(store, { seed: false });
    const off = CATALOG.find((entry) => entry.defaultEnabled === false)!;
    expect(await service.isEnabled(off.key)).toBe(false);
  });

  it('writes only known patch fields', async () => {
    const store = new InMemoryFeatureFlagStore();
    const service = createService(store);
    await service.seed();
    const key = CATALOG[0]!.key;
    await service.update(key, { enabled: false, key: 'renamed', 'metadata.x': 1 } as never);
    expect((await store.get(key))?.enabled).toBe(false);
    expect(await store.get('renamed')).toBeNull();
    expect(await service.update(key, { enabledForUsers: 'u1' } as never).catch((e) => String(e))).toContain('array');
  });

  it('evaluates targeting and lists the keys enabled for a caller', async () => {
    const service = createService(new InMemoryFeatureFlagStore());
    await service.seed();
    expect(await service.isEnabled('beta')).toBe(false);
    expect(await service.isEnabled('canary', 'alice')).toBe(true);
    expect(await service.enabledKeys()).toEqual(['reports']);
    // canary is at 100% rollout, so every identified user gets it.
    expect(await service.enabledKeys({ userId: 'zed' })).toEqual(['reports', 'canary']);
  });
});

describe('writes', () => {
  it('set flips the global switch and records who did it', async () => {
    const service = createService(new InMemoryFeatureFlagStore());
    await service.seed();
    const updated = await service.set('beta', true, { updatedBy: 'admin-1' });
    expect(updated.enabled).toBe(true);
    expect(updated.updatedBy).toBe('admin-1');
    expect(await service.isEnabled('beta')).toBe(true);
  });

  it('update replaces targeting lists (normalized) and leaves omitted fields alone', async () => {
    const service = createService(new InMemoryFeatureFlagStore());
    await service.seed();
    const updated = await service.update('beta', {
      enabledForRoles: ['admin', ' admin ', ''],
      rolloutPercentage: -5,
    });
    expect(updated.enabledForRoles).toEqual(['admin']);
    expect(updated.rolloutPercentage).toBe(0);
    expect(updated.enabled).toBe(false);
    expect(updated.metadata).toEqual({ group: 'labs' });
    expect(await service.isEnabled('beta', { userId: 'u', roles: ['admin'] })).toBe(true);
  });

  it('throws FeatureFlagNotFoundError for an unknown key', async () => {
    const service = createService(new InMemoryFeatureFlagStore());
    await expect(service.set('missing', true)).rejects.toBeInstanceOf(FeatureFlagNotFoundError);
  });
});

describe('caching', () => {
  it('serves reads from the cache within the TTL', async () => {
    const store = new CountingStore();
    const service = createService(store, { cacheTtlMs: 60_000 });
    await service.seed();
    store.listCalls = 0;

    await Promise.all([service.isEnabled('reports'), service.isEnabled('beta')]);
    await service.list();
    expect(store.listCalls).toBe(1);
  });

  it('reloads after the TTL lapses', async () => {
    const store = new CountingStore();
    const service = createService(store, { cacheTtlMs: 20 });
    await service.seed();
    store.listCalls = 0;

    await service.isEnabled('reports');
    await Bun.sleep(30);
    await service.isEnabled('reports');
    expect(store.listCalls).toBe(2);
  });

  it('invalidates on set so the writer sees the change immediately', async () => {
    const store = new CountingStore();
    const service = createService(store, { cacheTtlMs: 60_000 });
    await service.seed();

    expect(await service.isEnabled('beta')).toBe(false);
    await service.set('beta', true);
    expect(await service.isEnabled('beta')).toBe(true);
  });

  it('does not see out-of-band writes until the TTL lapses or invalidate() is called', async () => {
    const store = new CountingStore();
    const service = createService(store, { cacheTtlMs: 60_000 });
    await service.seed();

    expect(await service.isEnabled('beta')).toBe(false);
    // Another replica flips the flag directly in the shared store.
    await store.inner.update('beta', { enabled: true, updatedAt: new Date() });
    expect(await service.isEnabled('beta')).toBe(false);
    service.invalidate();
    expect(await service.isEnabled('beta')).toBe(true);
  });

  it('does not cache a load that raced with a write', async () => {
    const inner = new InMemoryFeatureFlagStore();
    let release!: () => void;
    let gate: Promise<void> | null = null;
    const store: FeatureFlagStore = {
      list: async () => {
        const snapshot = await inner.list();
        if (gate) await gate;
        return snapshot;
      },
      get: (key) => inner.get(key),
      insertIfMissing: (record) => inner.insertIfMissing(record),
      update: (key, patch) => inner.update(key, patch),
    };
    const service = createService(store, { cacheTtlMs: 60_000 });
    await service.seed();

    gate = new Promise<void>((resolve) => (release = resolve));
    const stale = service.isEnabled('beta');
    await service.set('beta', true);
    gate = null;
    release();
    expect(await stale).toBe(false);
    expect(await service.isEnabled('beta')).toBe(true);
  });

  it('cacheTtlMs: 0 always reads the store', async () => {
    const store = new CountingStore();
    const service = createService(store, { cacheTtlMs: 0 });
    await service.seed();
    store.listCalls = 0;
    await service.isEnabled('reports');
    await service.isEnabled('reports');
    expect(store.listCalls).toBe(2);
  });
});
