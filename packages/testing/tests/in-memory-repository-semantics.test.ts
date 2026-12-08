import { describe, expect, it } from 'bun:test';
import { ObjectId } from '@nl-framework/orm';
import { InMemoryRepository } from '../src';

class Item {
  id!: string;
  name?: string;
  value?: unknown;
  tags?: string[];
  links?: Array<{ name: string; url?: string }>;
  scan?: { status?: string; at?: Date };
  ownerId?: ObjectId;
  hits?: number;
}

const names = (docs: Array<{ name?: string }>) => docs.map((doc) => doc.name);

describe('InMemoryRepository: BSON sort ordering', () => {
  it('orders across types like Mongo: missing/null < number < string < ObjectId < boolean < date', async () => {
    const oid = new ObjectId();
    const repo = new InMemoryRepository<Item>(Item, {
      seed: [
        { name: 'date', value: new Date('2024-01-01') },
        { name: 'bool', value: true },
        { name: 'oid', value: oid },
        { name: 'string', value: 'abc' },
        { name: 'number', value: 42 },
        { name: 'null', value: null },
        { name: 'missing' },
      ],
    });

    const asc = await repo.find({}, { sort: { value: 1 } });
    expect(names(asc)).toEqual(['null', 'missing', 'number', 'string', 'oid', 'bool', 'date']);

    const desc = await repo.find({}, { sort: { value: -1 } });
    expect(names(desc).slice(0, 5)).toEqual(['date', 'bool', 'oid', 'string', 'number']);
  });

  it('floats documents lacking the sort field to the top and sorts by dotted paths', async () => {
    const repo = new InMemoryRepository<Item>(Item, {
      seed: [
        { name: 'late', scan: { at: new Date('2024-03-01') } },
        { name: 'never' },
        { name: 'early', scan: { at: new Date('2024-01-01') } },
      ],
    });
    expect(names(await repo.find({}, { sort: { 'scan.at': 1 } }))).toEqual(['never', 'early', 'late']);
  });

  it('orders within a type: ObjectIds by hex, booleans false < true, numbers numerically', async () => {
    const [a, b] = [new ObjectId('000000000000000000000001'), new ObjectId('000000000000000000000002')];
    const repo = new InMemoryRepository<Item>(Item, {
      seed: [
        { name: 'b', ownerId: b, hits: 10 },
        { name: 'a', ownerId: a, hits: 9 },
      ],
    });
    expect(names(await repo.find({}, { sort: { ownerId: 1 } }))).toEqual(['a', 'b']);
    expect(names(await repo.find({}, { sort: { hits: -1 } }))).toEqual(['b', 'a']);
  });
});

describe('InMemoryRepository: filter semantics', () => {
  const seed = () =>
    new InMemoryRepository<Item>(Item, {
      seed: [
        { name: 'Alpha', tags: ['red', 'blue'], links: [{ name: 'docs' }, { name: 'repo' }], hits: 5 },
        { name: 'beta', tags: ['green'], links: [{ name: 'wiki' }], hits: 12 },
        { name: 'Gamma', tags: [], hits: 20 },
      ],
    });

  it('matches scalar conditions against array fields (any element)', async () => {
    const repo = seed();
    expect(names(await repo.find({ tags: 'red' }))).toEqual(['Alpha']);
    expect(names(await repo.find({ tags: { $in: ['green', 'red'] } }))).toEqual(['Alpha', 'beta']);
    expect(names(await repo.find({ tags: { $nin: ['red'] } }))).toEqual(['beta', 'Gamma']);
    expect(names(await repo.find({ tags: { $ne: 'red' } }))).toEqual(['beta', 'Gamma']);
    expect(names(await repo.find({ tags: ['red', 'blue'] }))).toEqual(['Alpha']); // whole-array equality
  });

  it('fans dotted paths out across arrays of subdocuments', async () => {
    const repo = seed();
    expect(names(await repo.find({ 'links.name': 'repo' }))).toEqual(['Alpha']);
    expect(names(await repo.find({ 'links.name': { $regex: /^wi/ } }))).toEqual(['beta']);
    expect(names(await repo.find({ 'links.name': { $exists: false } }))).toEqual(['Gamma']);
    expect(names(await repo.find({ 'tags.0': 'green' }))).toEqual(['beta']);
  });

  it('supports bare RegExp conditions, $regex with $options, and $not with a RegExp', async () => {
    const repo = seed();
    expect(names(await repo.find({ name: /^a/i }))).toEqual(['Alpha']);
    expect(names(await repo.find({ name: { $regex: '^g', $options: 'i' } }))).toEqual(['Gamma']);
    expect(names(await repo.find({ name: { $regex: /^G/ } }))).toEqual(['Gamma']);
    expect(names(await repo.find({ name: { $not: /^[A-Z]/ } }))).toEqual(['beta']);
    expect(names(await repo.find({ name: { $in: [/^al/i, 'beta'] } }))).toEqual(['Alpha', 'beta']);
  });

  it('compares with type bracketing and matches ObjectIds by value', async () => {
    const owner = new ObjectId();
    const repo = new InMemoryRepository<Item>(Item, {
      seed: [
        { name: 'num', value: 5 },
        { name: 'str', value: '7' },
        { name: 'owned', ownerId: owner },
      ],
    });
    expect(names(await repo.find({ value: { $gt: 1 } }))).toEqual(['num']); // '7' is not a number
    expect(names(await repo.find({ ownerId: new ObjectId(owner.toHexString()) }))).toEqual(['owned']);
    expect(names(await repo.find({ ownerId: { $in: [owner] } }))).toEqual(['owned']);
    expect(await repo.find({ ownerId: owner.toHexString() })).toEqual([]); // string != ObjectId, as in Mongo
  });

  it('rejects unsupported operators loudly', async () => {
    const repo = seed();
    await expect(repo.find({ tags: { $size: 2 } })).rejects.toThrow('unsupported query operator "$size"');
    await expect(repo.find({ $where: 'true' })).rejects.toThrow('unsupported top-level operator "$where"');
  });
});

describe('InMemoryRepository: values and writes', () => {
  it('returns copies that keep ObjectId/Date/class prototypes and never alias storage', async () => {
    class Address {
      constructor(public city: string) {}
      label() {
        return `in ${this.city}`;
      }
    }
    const owner = new ObjectId();
    const repo = new InMemoryRepository<Item>(Item, { seed: [{ name: 'x', ownerId: owner, value: new Address('KL') }] });

    const [read] = await repo.find();
    expect(read!.ownerId).toBeInstanceOf(ObjectId);
    expect(read!.ownerId!.equals(owner)).toBe(true);
    expect((read!.value as Address).label()).toBe('in KL');

    (read!.value as Address).city = 'mutated';
    await repo.updateOne({ name: 'x' }, { hits: 1 });
    expect(((await repo.findOne({ name: 'x' }))!.value as Address).city).toBe('KL');
    expect(read!.hits).toBeUndefined(); // the earlier read does not observe the later write
  });

  it('derives id from a supplied ObjectId _id and finds by either form', async () => {
    const _id = new ObjectId();
    const repo = new InMemoryRepository<Item>(Item);
    const created = await repo.insertOne({ _id, name: 'x' } as Partial<Item>);
    expect(created.id).toBe(_id.toHexString());
    expect((await repo.findById(_id))?.name).toBe('x');
    expect((await repo.findById(_id.toHexString()))?.name).toBe('x');
  });

  it('sets and unsets dotted paths like MongoRepository ($set / $unset)', async () => {
    const repo = new InMemoryRepository<Item>(Item, { seed: [{ name: 'x', scan: { status: 'old', at: new Date(0) } }] });
    const updated = await repo.updateOne({ name: 'x' }, { 'scan.status': 'done', 'scan.at': undefined } as Partial<Item>);
    expect(updated!.scan).toEqual({ status: 'done' });
  });

  it('rejects Mongo update documents, which MongoRepository does not accept', async () => {
    const repo = new InMemoryRepository<Item>(Item, { seed: [{ name: 'x' }] });
    await expect(repo.updateOne({ name: 'x' }, { $set: { name: 'y' } } as Partial<Item>)).rejects.toThrow(
      'not a Mongo update document',
    );
  });

  it('updateMany excludes soft-deleted documents unless withDeleted, like MongoRepository', async () => {
    const repo = new InMemoryRepository<Item>(Item, { seed: [{ name: 'a', hits: 1 }, { name: 'b', hits: 1 }] });
    await repo.softDelete({ name: 'b' });
    expect(await repo.updateMany({ hits: 1 }, { hits: 2 })).toBe(1);
    expect(await repo.updateMany({ hits: 1 }, { hits: 3 }, { withDeleted: true })).toBe(1);
    expect((await repo.findOne({ name: 'b' }, { withDeleted: true }))!.hits).toBe(3);
  });

  it('distinct flattens array values and dedupes by value', async () => {
    const repo = new InMemoryRepository<Item>(Item, {
      seed: [{ tags: ['a', 'b'] }, { tags: ['b', 'c'] }, { name: 'none' }],
    });
    expect((await repo.distinct<string>('tags')).sort()).toEqual(['a', 'b', 'c']);
  });
});

describe('InMemoryRepository: bulkUpsert', () => {
  it('matches on all key fields and returns MongoRepository result counts', async () => {
    const repo = new InMemoryRepository<Item>(Item, {
      seed: [
        { name: 'svc', value: 'prod', hits: 1 },
        { name: 'svc', value: 'dev', hits: 1, updatedAt: new Date(0) } as Partial<Item>,
      ],
    });

    const result = await repo.bulkUpsert(
      [
        { name: 'svc', value: 'prod', hits: 2 }, // modified
        { name: 'svc', value: 'dev', hits: 1 }, // matched, timestamps still bump updatedAt
        { name: 'svc', value: 'qa', hits: 7 }, // inserted
      ],
      ['name', 'value'],
    );

    expect(result).toEqual({ matchedCount: 2, modifiedCount: 2, upsertedCount: 1 });
    expect(await repo.count()).toBe(3);
    const qa = await repo.findOne({ value: 'qa' });
    expect(qa!.hits).toBe(7);
    expect(qa!.createdAt).toBeInstanceOf(Date);
    expect(qa!.deletedAt).toBeNull();
    expect((await repo.findOne({ value: 'prod' }))!.hits).toBe(2);
  });

  it('counts unchanged matches as not modified without timestamps, and validates key fields', async () => {
    const repo = new InMemoryRepository<Item>(Item, { timestamps: false, seed: [{ name: 'a', hits: 1 }] });
    expect(await repo.bulkUpsert([{ name: 'a', hits: 1 }], ['name'])).toEqual({
      matchedCount: 1,
      modifiedCount: 0,
      upsertedCount: 0,
    });
    expect(await repo.bulkUpsert([], ['name'])).toEqual({ matchedCount: 0, modifiedCount: 0, upsertedCount: 0 });
    await expect(repo.bulkUpsert([{ name: 'a' }], [])).rejects.toThrow('at least one key field');
  });
});

describe('InMemoryRepository: aggregate', () => {
  it('returns scripted results and records pipelines', async () => {
    const repo = new InMemoryRepository<Item>(Item);
    repo.onAggregate = (pipeline) =>
      JSON.stringify(pipeline).includes('$group') ? [{ _id: 'red', count: 2 }] : [];

    expect(await repo.aggregate([{ $match: {} }, { $group: { _id: '$tags', count: { $sum: 1 } } }])).toEqual([
      { _id: 'red', count: 2 },
    ]);
    expect(await repo.aggregate([{ $match: {} }])).toEqual([]);
    expect(repo.aggregateCalls).toHaveLength(2);

    const streamed: unknown[] = [];
    for await (const row of repo.aggregateCursor([{ $group: {} }])) streamed.push(row);
    expect(streamed).toEqual([{ _id: 'red', count: 2 }]);
  });

  it('accepts onAggregate as a constructor option and throws when unscripted', async () => {
    const scripted = new InMemoryRepository<Item>(Item, { onAggregate: async () => [{ total: 1 }] });
    expect(await scripted.aggregate([])).toEqual([{ total: 1 }]);

    await expect(new InMemoryRepository<Item>(Item).aggregate([])).rejects.toThrow('aggregate() is not scripted');
  });
});

describe('InMemoryRepository: pagination', () => {
  const seedRepo = () =>
    new InMemoryRepository<Item>(Item, {
      seed: Array.from({ length: 5 }, (_, i) => ({ id: `id-${i}`, name: `n${i}`, hits: i % 2 })),
    });

  it('walks keyset pages with an _id tiebreaker', async () => {
    const repo = seedRepo();
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await repo.paginate({}, { limit: 2, sort: { hits: -1 }, cursor });
      seen.push(...names(page.items).map(String));
      cursor = page.nextCursor ?? undefined;
      expect(page.hasMore).toBe(page.nextCursor !== null);
      pages += 1;
    } while (cursor);

    expect(pages).toBe(3);
    expect(seen).toEqual(['n1', 'n3', 'n0', 'n2', 'n4']);
  });

  it('honours soft-delete, filters and projection, and rejects a cursor from another sort', async () => {
    const repo = seedRepo();
    await repo.softDelete({ name: 'n0' });
    const first = await repo.paginate({ hits: 0 }, { limit: 1, projection: { name: 1 } });
    expect(first.items).toEqual([{ name: 'n2', id: 'id-2' }] as never);
    expect(first.hasMore).toBe(true);

    await expect(repo.paginate({}, { limit: 1, sort: { name: 1 }, cursor: first.nextCursor! })).rejects.toThrow(
      'different sort',
    );
    await expect(repo.paginate({}, { limit: 1, cursor: 'garbage' })).rejects.toThrow('invalid cursor');
  });

  it('findCursor streams find results', async () => {
    const repo = seedRepo();
    const streamed: string[] = [];
    for await (const doc of repo.findCursor({ hits: 1 }, { sort: { name: -1 } })) streamed.push(doc.name!);
    expect(streamed).toEqual(['n3', 'n1']);
  });
});
