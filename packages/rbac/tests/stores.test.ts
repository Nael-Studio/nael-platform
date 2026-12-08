import { describe, expect, it } from 'bun:test';
import { InMemoryRbacStore, MongoRbacStore, type RbacRole, type RbacStore } from '../src';
import { createService } from './helpers';

/* A tiny in-process stand-in for the parts of the MongoDB driver the store
 * uses: equality, `$in`, `$or`, null-matches-missing and unique indexes. */
type Doc = Record<string, unknown>;

const matches = (doc: Doc, filter: Doc): boolean =>
  Object.entries(filter).every(([key, condition]) => {
    if (key === '$or') {
      return (condition as Doc[]).some((branch) => matches(doc, branch));
    }
    const value = doc[key];
    if (condition && typeof condition === 'object' && '$in' in (condition as Doc)) {
      return ((condition as { $in: unknown[] }).$in).includes(value);
    }
    if (condition === null) {
      return value === null || value === undefined;
    }
    return value === condition;
  });

class FakeCollection {
  docs: Doc[] = [];
  unique: string[][] = [];

  private assertUnique(candidate: Doc, ignore?: Doc) {
    for (const fields of this.unique) {
      const clash = this.docs.find(
        (doc) => doc !== ignore && fields.every((field) => (doc[field] ?? null) === (candidate[field] ?? null)),
      );
      if (clash) {
        throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
      }
    }
  }

  find(filter: Doc) {
    return { toArray: async () => this.docs.filter((doc) => matches(doc, filter)).map((doc) => ({ ...doc })) };
  }
  async findOne(filter: Doc) {
    const doc = this.docs.find((entry) => matches(entry, filter));
    return doc ? { ...doc } : null;
  }
  async replaceOne(filter: Doc, replacement: Doc, options?: { upsert?: boolean }) {
    const existing = this.docs.find((doc) => matches(doc, filter));
    this.assertUnique(replacement, existing);
    if (existing) {
      this.docs[this.docs.indexOf(existing)] = { ...replacement };
    } else if (options?.upsert) {
      this.docs.push({ ...replacement });
    }
  }
  async updateOne(filter: Doc, update: { $setOnInsert?: Doc }, options?: { upsert?: boolean }) {
    const existing = this.docs.find((doc) => matches(doc, filter));
    if (!existing && options?.upsert) {
      const doc = { ...filter, ...update.$setOnInsert };
      this.assertUnique(doc);
      this.docs.push(doc);
    }
  }
  async deleteOne(filter: Doc) {
    const index = this.docs.findIndex((doc) => matches(doc, filter));
    if (index >= 0) this.docs.splice(index, 1);
    return { deletedCount: index >= 0 ? 1 : 0 };
  }
  async deleteMany(filter: Doc) {
    const before = this.docs.length;
    this.docs = this.docs.filter((doc) => !matches(doc, filter));
    return { deletedCount: before - this.docs.length };
  }
  async createIndex(spec: Record<string, number>, options?: { unique?: boolean }) {
    if (options?.unique) this.unique.push(Object.keys(spec));
  }
}

class FakeDb {
  readonly collections = new Map<string, FakeCollection>();
  collection(name: string) {
    let collection = this.collections.get(name);
    if (!collection) {
      collection = new FakeCollection();
      this.collections.set(name, collection);
    }
    return collection;
  }
}

const role = (id: string, name: string, permissions: string[] = []): RbacRole => ({
  id,
  name,
  permissions,
  system: false,
  createdAt: new Date(),
  updatedAt: new Date(),
});

const assignment = (principalId: string, roleId: string, scope: { type: string; id: string } | null) => ({
  id: crypto.randomUUID(),
  principalId,
  roleId,
  scope,
  assignedAt: new Date(),
});

const contract = (name: string, make: () => Promise<RbacStore>) => {
  describe(`${name} store contract`, () => {
    it('saves, finds, renames and deletes roles', async () => {
      const store = await make();
      await store.saveRole(role('r1', 'One', ['a:b']));
      await store.saveRole(role('r2', 'Two'));
      expect((await store.findRoleById('r1'))?.permissions).toEqual(['a:b']);
      expect((await store.findRoleByName('Two'))?.id).toBe('r2');
      expect((await store.findRolesByIds(['r2', 'nope'])).map((entry) => entry.id)).toEqual(['r2']);

      await store.saveRole(role('r1', 'Uno'));
      expect((await store.findRoleById('r1'))?.name).toBe('Uno');
      await expect(store.saveRole(role('r3', 'Two'))).rejects.toThrow(/already exists/);

      expect(await store.deleteRole('r1')).toBe(true);
      expect(await store.deleteRole('r1')).toBe(false);
      expect((await store.listRoles()).map((entry) => entry.id)).toEqual(['r2']);
    });

    it('treats principal/role/scope as unique and filters by scope', async () => {
      const store = await make();
      const scopeA = { type: 'project', id: 'a' };
      const first = await store.saveAssignment(assignment('u1', 'r1', null));
      const duplicate = await store.saveAssignment(assignment('u1', 'r1', null));
      expect(duplicate.id).toBe(first.id);
      await store.saveAssignment(assignment('u1', 'r1', scopeA));
      await store.saveAssignment(assignment('u1', 'r2', { type: 'project', id: 'b' }));
      await store.saveAssignment(assignment('u2', 'r1', scopeA));

      expect(await store.findAssignments({ principalId: 'u1' })).toHaveLength(3);
      expect((await store.findAssignments({ principalId: 'u1', scope: null })).map((a) => a.scope)).toEqual([null]);
      expect(await store.findAssignments({ principalId: 'u1', scope: scopeA })).toHaveLength(1);
      expect(await store.findAssignments({ principalId: 'u1', scope: scopeA, includeGlobal: true })).toHaveLength(2);
      expect(await store.findAssignments({ roleId: 'r1', scope: scopeA })).toHaveLength(2);

      expect(await store.deleteAssignments({ principalId: 'u1', roleId: 'r1', scope: null })).toBe(1);
      expect(await store.deleteAssignments({ roleId: 'r1' })).toBe(2);
      expect(await store.findAssignments({})).toHaveLength(1);
    });

    it('backs RbacService end to end', async () => {
      const { service } = await createService({}, await make());
      await service.assignRole('u1', 'viewer', { type: 'project', id: 'a' });
      expect(await service.can('u1', 'project:read', { type: 'project', id: 'a' })).toBe(true);
      expect(await service.can('u1', 'project:read')).toBe(false);
    });
  });
};

contract('InMemoryRbacStore', async () => new InMemoryRbacStore());
contract('MongoRbacStore', async () => {
  const store = new MongoRbacStore(new FakeDb());
  await store.init();
  return store;
});

describe('MongoRbacStore', () => {
  it('uses configurable collections, string ids and flattened scopes', async () => {
    const db = new FakeDb();
    const store = new MongoRbacStore(db, { rolesCollection: 'roles', assignmentsCollection: 'grants' });
    await store.init();
    await store.saveRole(role('r1', 'One'));
    await store.saveAssignment(assignment('u1', 'r1', { type: 'project', id: 'a' }));

    expect(db.collections.get('roles')?.docs[0]).toMatchObject({ _id: 'r1', name: 'One' });
    expect(db.collections.get('grants')?.docs[0]).toMatchObject({
      principalId: 'u1',
      roleId: 'r1',
      scopeType: 'project',
      scopeId: 'a',
    });
    expect(db.collections.get('grants')?.unique).toEqual([['principalId', 'roleId', 'scopeType', 'scopeId']]);
  });
});

describe('InMemoryRbacStore isolation', () => {
  it('returns copies so callers cannot mutate stored state', async () => {
    const store = new InMemoryRbacStore();
    await store.saveRole(role('r1', 'One', ['a:b']));
    const loaded = await store.findRoleById('r1');
    loaded!.permissions.push('c:d');
    expect((await store.findRoleById('r1'))?.permissions).toEqual(['a:b']);
  });
});
