import type { DocumentClass, OrmEntityDocument, OrmRepository } from '@nl-framework/orm';

/**
 * A Mongo-ish filter for the in-memory repository. Supports plain equality plus
 * the operator subset the ORM itself relies on: logical (`$and`/`$or`/`$nor`),
 * `$eq`/`$ne`/`$in`/`$nin`/`$exists`/`$not`, comparison (`$gt`/`$gte`/`$lt`/`$lte`),
 * `$regex` (+ `$options`) and bare `RegExp` conditions. Dot-notation paths are
 * matched against nested values and fan out across arrays of subdocuments, and a
 * scalar condition matches an array field when any element matches — as in Mongo.
 */
export type InMemoryFilter<T> = Record<string, unknown>;

export interface InMemoryFindOptions {
  /** Include soft-deleted documents in the result. */
  withDeleted?: boolean;
  sort?: Record<string, 1 | -1>;
  skip?: number;
  limit?: number;
  projection?: Record<string, 0 | 1>;
  /** Accepted and ignored, for signature parity with the real repository. */
  session?: unknown;
}

/** Mirrors `MongoRepository.paginate`'s options. */
export interface InMemoryPaginateOptions {
  limit: number;
  cursor?: string;
  /** `{ field: 1 | -1 }`, `[[field, dir], ...]`, `[field, dir]` or a field name. `_id` is appended as tiebreaker. */
  sort?: unknown;
  withDeleted?: boolean;
  projection?: Record<string, 0 | 1>;
  session?: unknown;
}

/** Mirrors `MongoRepository`'s `PaginatedResult`. */
export interface InMemoryPaginatedResult<TDoc> {
  items: TDoc[];
  nextCursor: string | null;
  hasMore: boolean;
}

/** Mirrors `MongoRepository`'s `BulkUpsertResult`. */
export interface InMemoryBulkUpsertResult {
  matchedCount: number;
  modifiedCount: number;
  upsertedCount: number;
}

export interface InMemoryAggregateOptions {
  withDeleted?: boolean;
  session?: unknown;
  [key: string]: unknown;
}

/**
 * Scripts what `aggregate` / `aggregateCursor` return. The fake does not run
 * pipelines — implementing a pipeline engine would be building a second MongoDB —
 * so the test decides the result, typically by inspecting `pipeline`.
 */
export type InMemoryAggregateHandler = (
  pipeline: Array<Record<string, unknown>>,
  options: InMemoryAggregateOptions,
) => unknown[] | Promise<unknown[]>;

export interface InMemoryRepositoryOptions<T extends object> {
  collectionName?: string;
  /** Defaults to `true`, matching `@Document`'s default. */
  timestamps?: boolean;
  /** Defaults to `true`, matching `@Document`'s default. */
  softDelete?: boolean;
  /** Documents to preload. Prepared exactly like `insertMany`. */
  seed?: Array<Partial<T>>;
  /** Scripted `aggregate` results; see {@link InMemoryRepository.onAggregate}. */
  onAggregate?: InMemoryAggregateHandler;
}

type StoredDocument = Record<string, unknown>;

let idCounter = 0;

const generateId = (): string => {
  idCounter = (idCounter + 1) >>> 0;
  const time = Math.floor(Date.now() / 1000)
    .toString(16)
    .padStart(8, '0');
  const rand = Math.floor(Math.random() * 0xffffff)
    .toString(16)
    .padStart(6, '0');
  const inc = idCounter.toString(16).padStart(10, '0').slice(-10);
  return (time + rand + inc).slice(0, 24);
};

const defaultCollectionName = (entity: DocumentClass): string =>
  entity.name
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/\s+/g, '-')
    .toLowerCase();

// --- BSON value helpers (duck-typed: no runtime dependency on `mongodb`) -------

const bsonTypeOf = (value: unknown): string | undefined => {
  if (typeof value !== 'object' || value === null) return undefined;
  const type = (value as { _bsontype?: unknown })._bsontype;
  return typeof type === 'string' ? type : undefined;
};

const NUMERIC_BSON_TYPES = new Set(['Int32', 'Double', 'Long', 'Decimal128']);

const isObjectId = (value: unknown): value is { toHexString(): string } =>
  bsonTypeOf(value) === 'ObjectId' || bsonTypeOf(value) === 'ObjectID';

const asNumber = (value: unknown): number | undefined => {
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  const type = bsonTypeOf(value);
  if (type && NUMERIC_BSON_TYPES.has(type)) return Number(String(value));
  return undefined;
};

const objectIdHex = (value: { toHexString(): string }): string => value.toHexString();

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  !(value instanceof Date) &&
  !(value instanceof RegExp) &&
  bsonTypeOf(value) === undefined;

const isOperatorObject = (value: unknown): value is Record<string, unknown> =>
  isPlainObject(value) && Object.keys(value).length > 0 && Object.keys(value).every((key) => key.startsWith('$'));

/**
 * Deep copy that, unlike `structuredClone`, keeps prototypes: entity class
 * instances stay instances and BSON values (`ObjectId`, `Decimal128`, …) keep
 * their identity type. Reads hand back copies, as a real driver deserialises a
 * fresh document per query — so a test's earlier read never observes a later write.
 */
const cloneValue = <V>(value: V): V => {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date) return new Date(value.getTime()) as V;
  if (Array.isArray(value)) return value.map((item) => cloneValue(item)) as V;
  if (value instanceof RegExp || bsonTypeOf(value) !== undefined || ArrayBuffer.isView(value)) return value;
  if (value instanceof Map) return new Map([...value].map(([k, v]) => [k, cloneValue(v)])) as V;
  if (value instanceof Set) return new Set([...value].map((v) => cloneValue(v))) as V;
  const copy = Object.create(Object.getPrototypeOf(value) as object | null) as Record<string, unknown>;
  for (const key of Object.keys(value as object)) {
    copy[key] = cloneValue((value as Record<string, unknown>)[key]);
  }
  return copy as V;
};

/**
 * Read a dotted path. A path that crosses an array of subdocuments fans out
 * (`links.name` yields every link's name), numeric segments index into arrays
 * (`tags.0`), and missing values are dropped from a fan-out.
 */
const getPath = (doc: unknown, path: string): unknown => {
  const segments = path.split('.');
  let current: unknown = doc;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!;
    if (Array.isArray(current) && !/^\d+$/.test(segment)) {
      const rest = segments.slice(index).join('.');
      const values = current
        .flatMap((item) => {
          const value = getPath(item, rest);
          return Array.isArray(value) ? value : [value];
        })
        .filter((value) => value !== undefined);
      return values.length ? values : undefined;
    }
    if (current === null || typeof current !== 'object') {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
};

const refuseUnsafePath = (path: string, segment: string): never => {
  throw new Error(`InMemoryRepository: refusing to write the field path "${path}" (segment "${segment}")`);
};

/**
 * Writes `value` at a dotted path. Every segment is checked inline (not in a
 * helper) so static analysers see the guard: `__proto__`, `constructor` and
 * `prototype` would reach an object's prototype instead of a field. Writes use
 * `defineProperty`, which never invokes the `__proto__` setter.
 */
const setPath = (doc: StoredDocument, path: string, value: unknown): void => {
  const segments = path.split('.');
  let target: Record<string, unknown> = doc;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!;
    if (segment === '__proto__' || segment === 'constructor' || segment === 'prototype') {
      refuseUnsafePath(path, segment);
    }
    if (index === segments.length - 1) {
      Object.defineProperty(target, segment, { value, writable: true, enumerable: true, configurable: true });
      return;
    }
    const next = Object.hasOwn(target, segment) ? target[segment] : undefined;
    if (next === null || typeof next !== 'object') {
      Object.defineProperty(target, segment, { value: {}, writable: true, enumerable: true, configurable: true });
    }
    target = target[segment] as Record<string, unknown>;
  }
};

const unsetPath = (doc: StoredDocument, path: string): void => {
  const segments = path.split('.');
  for (const segment of segments) {
    if (segment === '__proto__' || segment === 'constructor' || segment === 'prototype') {
      refuseUnsafePath(path, segment);
    }
  }
  const last = segments.pop()!;
  let target: unknown = doc;
  for (const segment of segments) {
    if (target === null || typeof target !== 'object' || !Object.hasOwn(target, segment)) return;
    target = (target as Record<string, unknown>)[segment];
  }
  if (target !== null && typeof target === 'object') {
    delete (target as Record<string, unknown>)[last];
  }
};

const valuesEqual = (value: unknown, expected: unknown): boolean => {
  // Mongo semantics: `{ field: null }` also matches a missing field.
  if (expected === null) {
    return value === null || value === undefined;
  }
  if (isObjectId(value) || isObjectId(expected)) {
    return isObjectId(value) && isObjectId(expected) && objectIdHex(value) === objectIdHex(expected);
  }
  if (value instanceof Date && expected instanceof Date) {
    return value.getTime() === expected.getTime();
  }
  const valueNumber = asNumber(value);
  const expectedNumber = asNumber(expected);
  if (valueNumber !== undefined && expectedNumber !== undefined) {
    return valueNumber === expectedNumber;
  }
  if (Array.isArray(expected)) {
    return Array.isArray(value) && value.length === expected.length && value.every((v, i) => valuesEqual(v, expected[i]));
  }
  if (isPlainObject(value) && isPlainObject(expected)) {
    const a = Object.keys(value);
    const b = Object.keys(expected);
    return a.length === b.length && a.every((key) => valuesEqual(value[key], expected[key]));
  }
  return Object.is(value, expected);
};

/**
 * Same-type comparison used by `$gt`/`$gte`/`$lt`/`$lte`. Like Mongo's type
 * bracketing, values of different types never compare (→ `undefined`).
 */
const compareValues = (value: unknown, operand: unknown): number | undefined => {
  if (value instanceof Date && operand instanceof Date) {
    return value.getTime() - operand.getTime();
  }
  const a = asNumber(value);
  const b = asNumber(operand);
  if (a !== undefined && b !== undefined) {
    return a - b;
  }
  if (typeof value === 'string' && typeof operand === 'string') {
    return value < operand ? -1 : value > operand ? 1 : 0;
  }
  if (isObjectId(value) && isObjectId(operand)) {
    const x = objectIdHex(value);
    const y = objectIdHex(operand);
    return x < y ? -1 : x > y ? 1 : 0;
  }
  if (typeof value === 'boolean' && typeof operand === 'boolean') {
    return Number(value) - Number(operand);
  }
  return undefined;
};

/**
 * BSON comparison-order rank, so sorts order across types the way Mongo does:
 * null/missing < numbers < strings < objects < arrays < binary < ObjectId <
 * boolean < Date < RegExp. Sorting on a field some documents lack floats those
 * documents first (ascending) — code relies on that.
 */
const bsonRank = (value: unknown): number => {
  if (value === null || value === undefined) return 1;
  if (asNumber(value) !== undefined) return 2;
  if (typeof value === 'string' || typeof value === 'symbol') return 3;
  if (isObjectId(value)) return 7;
  if (typeof value === 'boolean') return 8;
  if (value instanceof Date) return 9;
  if (value instanceof RegExp) return 11;
  if (Array.isArray(value)) return 5;
  if (ArrayBuffer.isView(value) || bsonTypeOf(value) === 'Binary') return 6;
  return 4;
};

/** Total order over any two values: BSON type rank first, then value within the type. */
const compareBson = (a: unknown, b: unknown): number => {
  const rankDelta = bsonRank(a) - bsonRank(b);
  if (rankDelta !== 0) return rankDelta < 0 ? -1 : 1;
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
      const cmp = compareBson(a[i], b[i]);
      if (cmp !== 0) return cmp;
    }
    return Math.sign(a.length - b.length);
  }
  const same = compareValues(a, b);
  if (same !== undefined) return Math.sign(same);
  if (bsonRank(a) === 1) return 0; // null vs missing
  const x = JSON.stringify(a) ?? '';
  const y = JSON.stringify(b) ?? '';
  return x < y ? -1 : x > y ? 1 : 0;
};

/** Mongo applies positive operators element-wise to array fields: match the array itself or any element. */
const anyCandidate = (value: unknown, test: (candidate: unknown) => boolean): boolean =>
  test(value) || (Array.isArray(value) && value.some((item) => test(item)));

const toRegExp = (pattern: unknown, options?: unknown): RegExp => {
  if (pattern instanceof RegExp) {
    // An explicit `$options` overrides the literal's flags, as in Mongo.
    return typeof options === 'string' ? new RegExp(pattern.source, options) : pattern;
  }
  return new RegExp(String(pattern), typeof options === 'string' ? options : '');
};

const regexMatches = (value: unknown, pattern: RegExp): boolean =>
  anyCandidate(value, (candidate) => {
    if (typeof candidate !== 'string') return false;
    pattern.lastIndex = 0;
    return pattern.test(candidate);
  });

const matchesOperator = (
  value: unknown,
  op: string,
  operand: unknown,
  condition: Record<string, unknown>,
): boolean => {
  switch (op) {
    case '$eq':
      return anyCandidate(value, (candidate) => valuesEqual(candidate, operand));
    case '$ne':
      return !matchesOperator(value, '$eq', operand, condition);
    case '$in':
      if (!Array.isArray(operand)) {
        throw new Error('InMemoryRepository: $in needs an array');
      }
      return operand.some((entry) =>
        entry instanceof RegExp
          ? regexMatches(value, entry)
          : anyCandidate(value, (candidate) => valuesEqual(candidate, entry)),
      );
    case '$nin':
      return !matchesOperator(value, '$in', operand, condition);
    case '$exists':
      return (value !== undefined) === Boolean(operand);
    case '$not':
      return operand instanceof RegExp ? !regexMatches(value, operand) : !matchesCondition(value, operand);
    case '$gt':
    case '$gte':
    case '$lt':
    case '$lte':
      return anyCandidate(value, (candidate) => {
        const cmp = compareValues(candidate, operand);
        if (cmp === undefined) return false;
        return op === '$gt' ? cmp > 0 : op === '$gte' ? cmp >= 0 : op === '$lt' ? cmp < 0 : cmp <= 0;
      });
    case '$regex':
      return regexMatches(value, toRegExp(operand, condition.$options));
    case '$options':
      if (!('$regex' in condition)) {
        throw new Error('InMemoryRepository: $options needs a $regex');
      }
      return true; // applied by $regex
    default:
      throw new Error(`InMemoryRepository: unsupported query operator "${op}"`);
  }
};

const matchesCondition = (value: unknown, condition: unknown): boolean => {
  if (condition instanceof RegExp) {
    return regexMatches(value, condition);
  }
  if (isOperatorObject(condition)) {
    return Object.entries(condition).every(([op, operand]) => matchesOperator(value, op, operand, condition));
  }
  // A scalar (or whole-array) condition matches an array field equal to it or containing it.
  return anyCandidate(value, (candidate) => valuesEqual(candidate, condition));
};

const matchesFilter = (doc: StoredDocument, filter: Record<string, unknown>): boolean => {
  for (const [key, condition] of Object.entries(filter)) {
    if (key === '$and') {
      if (!(condition as Array<Record<string, unknown>>).every((sub) => matchesFilter(doc, sub))) {
        return false;
      }
      continue;
    }
    if (key === '$or') {
      if (!(condition as Array<Record<string, unknown>>).some((sub) => matchesFilter(doc, sub))) {
        return false;
      }
      continue;
    }
    if (key === '$nor') {
      if ((condition as Array<Record<string, unknown>>).some((sub) => matchesFilter(doc, sub))) {
        return false;
      }
      continue;
    }
    if (key.startsWith('$')) {
      throw new Error(`InMemoryRepository: unsupported top-level operator "${key}"`);
    }
    if (!matchesCondition(getPath(doc, key), condition)) {
      return false;
    }
  }
  return true;
};

type SortEntry = [string, 1 | -1];

const normalizeSortDirection = (dir: unknown): 1 | -1 =>
  dir === -1 || dir === '-1' || dir === 'desc' || dir === 'descending' ? -1 : 1;

/** Same normalisation as `MongoRepository.paginate`: ordered pairs with an `_id` tiebreaker. */
const normalizeSort = (sort: unknown): SortEntry[] => {
  const entries: SortEntry[] = [];
  if (typeof sort === 'string') {
    entries.push([sort, 1]);
  } else if (Array.isArray(sort)) {
    const [first, second] = sort as unknown[];
    if (sort.length === 2 && typeof first === 'string' && (typeof second === 'number' || typeof second === 'string')) {
      entries.push([first, normalizeSortDirection(second)]);
    } else {
      for (const item of sort as unknown[]) {
        if (typeof item === 'string') entries.push([item, 1]);
        else if (Array.isArray(item)) entries.push([String(item[0]), normalizeSortDirection(item[1])]);
      }
    }
  } else if (sort instanceof Map) {
    for (const [key, value] of sort.entries()) entries.push([String(key), normalizeSortDirection(value)]);
  } else if (sort && typeof sort === 'object') {
    for (const [key, value] of Object.entries(sort as Record<string, unknown>)) {
      entries.push([key, normalizeSortDirection(value)]);
    }
  }
  if (!entries.some(([field]) => field === '_id')) {
    entries.push(['_id', 1]);
  }
  return entries;
};

const compareBySort = (a: StoredDocument, b: StoredDocument, sort: SortEntry[]): number => {
  for (const [key, direction] of sort) {
    const cmp = compareBson(getPath(a, key), getPath(b, key));
    if (cmp !== 0) {
      return direction === 1 ? cmp : -cmp;
    }
  }
  return 0;
};

const isUpdateDocument = (update: unknown): boolean =>
  isPlainObject(update) && Object.keys(update).some((key) => key.startsWith('$'));

/**
 * A dependency-free, in-memory implementation of the ORM's repository contract.
 * Substitute it for a real repository in tests via
 * `overrideProvider(getRepositoryToken(Entity)).useValue(repo)`.
 *
 * Behavior mirrors `MongoRepository`: string `id` + `_id` assignment, `timestamps`
 * (`createdAt`/`updatedAt`), `softDelete` (`deletedAt`) semantics, count-returning
 * bulk writes, keyset `paginate` and `bulkUpsert`. `aggregate` is scripted via
 * {@link InMemoryRepository.onAggregate}. It does not emit write-notifier events,
 * run lifecycle hooks, `populate` relations, or implement `watch`/`bulkWrite`.
 */
export class InMemoryRepository<T extends object>
  implements
    OrmRepository<
      T,
      InMemoryFilter<T>,
      InMemoryFindOptions,
      InMemoryFindOptions,
      Partial<T>,
      Partial<T>,
      OrmEntityDocument<T>
    >
{
  /**
   * Scripted result for `aggregate` / `aggregateCursor`. Receives the pipeline as
   * passed by the caller (without the soft-delete `$match` the real repository
   * prepends) and its options. Unscripted calls throw, so a test never passes
   * against an empty result it did not ask for.
   */
  onAggregate?: InMemoryAggregateHandler;
  /** Every pipeline passed to `aggregate` / `aggregateCursor`, in call order. */
  readonly aggregateCalls: Array<Array<Record<string, unknown>>> = [];

  private readonly documents: StoredDocument[] = [];
  private readonly _collectionName: string;
  private readonly timestamps: boolean;
  private readonly softDeleteEnabled: boolean;
  private readonly cursors = new Map<string, unknown[]>();
  private cursorCounter = 0;

  constructor(
    private readonly entityClass: DocumentClass<T>,
    options: InMemoryRepositoryOptions<T> = {},
  ) {
    this._collectionName = options.collectionName ?? defaultCollectionName(entityClass);
    this.timestamps = options.timestamps ?? true;
    this.softDeleteEnabled = options.softDelete ?? true;
    this.onAggregate = options.onAggregate;
    for (const doc of options.seed ?? []) {
      this.documents.push(this.prepareForInsert(doc));
    }
  }

  get collectionName(): string {
    return this._collectionName;
  }

  get entity(): DocumentClass<T> {
    return this.entityClass;
  }

  async find(
    filter: InMemoryFilter<T> = {},
    options: InMemoryFindOptions = {},
  ): Promise<Array<OrmEntityDocument<T>>> {
    let matched = this.documents.filter((doc) => this.matches(doc, filter, options.withDeleted));

    if (options.sort) {
      const sort = Object.entries(options.sort).map(
        ([key, direction]) => [key, normalizeSortDirection(direction)] as SortEntry,
      );
      matched = [...matched].sort((a, b) => compareBySort(a, b, sort));
    }
    if (options.skip) {
      matched = matched.slice(options.skip);
    }
    if (typeof options.limit === 'number' && options.limit > 0) {
      // Like the driver, `limit: 0` means "no limit".
      matched = matched.slice(0, options.limit);
    }

    return matched.map((doc) => this.mapDocument(doc, options.projection));
  }

  async findOne(
    filter: InMemoryFilter<T> = {},
    options: InMemoryFindOptions = {},
  ): Promise<OrmEntityDocument<T> | null> {
    const [first] = await this.find(filter, { ...options, limit: 1 });
    return first ?? null;
  }

  async findById(id: unknown, options: InMemoryFindOptions = {}): Promise<OrmEntityDocument<T> | null> {
    return this.findOne(this.buildIdFilter(id), options);
  }

  async count(filter: InMemoryFilter<T> = {}, options: InMemoryFindOptions = {}): Promise<number> {
    return this.documents.filter((doc) => this.matches(doc, filter, options.withDeleted)).length;
  }

  async insertOne(doc: Partial<T>): Promise<OrmEntityDocument<T>> {
    const prepared = this.prepareForInsert(doc);
    this.documents.push(prepared);
    return this.mapDocument(prepared);
  }

  async insertMany(docs: Partial<T>[]): Promise<Array<OrmEntityDocument<T>>> {
    return Promise.all(docs.map((doc) => this.insertOne(doc)));
  }

  async save(entity: Partial<T> & { id?: string; _id?: unknown }): Promise<OrmEntityDocument<T>> {
    const identifier = entity.id ?? entity._id;

    if (identifier !== undefined && identifier !== null) {
      const existing = this.documents.find((doc) => this.matches(doc, this.buildIdFilter(identifier), true));
      if (!existing) {
        // Mirrors MongoRepository: an update that matches nothing then fails to reload.
        throw new Error('Failed to load entity after update');
      }
      const { id: _ignoredId, _id: _ignoredMongoId, ...rest } = entity;
      this.applyUpdate(existing, rest as Partial<T>);
      return this.mapDocument(existing);
    }

    return this.insertOne(entity);
  }

  /**
   * Update every matching document; returns the number updated. Like
   * `MongoRepository.updateMany`, soft-deleted documents are excluded unless
   * `withDeleted` is set.
   */
  async updateMany(
    filter: InMemoryFilter<T>,
    update: Partial<T>,
    options: InMemoryFindOptions = {},
  ): Promise<number> {
    const matched = this.documents.filter((doc) => this.matches(doc, filter, options.withDeleted));
    for (const doc of matched) {
      this.applyUpdate(doc, update);
    }
    return matched.length;
  }

  async softDelete(filter: InMemoryFilter<T>): Promise<number> {
    if (!this.softDeleteEnabled) {
      return this.removeMatching(filter);
    }
    const now = new Date();
    const matched = this.documents.filter((doc) => this.matches(doc, filter, true));
    for (const doc of matched) {
      doc.deletedAt = now;
      if (this.timestamps) {
        doc.updatedAt = now;
      }
    }
    return matched.length;
  }

  async restore(filter: InMemoryFilter<T>): Promise<number> {
    if (!this.softDeleteEnabled) {
      return 0;
    }
    const now = new Date();
    const matched = this.documents.filter((doc) => this.matches(doc, filter, true));
    for (const doc of matched) {
      doc.deletedAt = null;
      if (this.timestamps) {
        doc.updatedAt = now;
      }
    }
    return matched.length;
  }

  async deleteHard(filter: InMemoryFilter<T>): Promise<number> {
    return this.removeMatching(filter);
  }

  async deleteMany(filter: InMemoryFilter<T>): Promise<number> {
    return this.removeMatching(filter);
  }

  async exists(filter: InMemoryFilter<T> = {}, options: InMemoryFindOptions = {}): Promise<boolean> {
    return this.documents.some((doc) => this.matches(doc, filter, options.withDeleted));
  }

  async findOneOrFail(
    filter: InMemoryFilter<T> = {},
    options: InMemoryFindOptions = {},
  ): Promise<OrmEntityDocument<T>> {
    const found = await this.findOne(filter, options);
    if (!found) {
      throw new Error(`${this.entityClass.name} not found matching ${JSON.stringify(filter)}`);
    }
    return found;
  }

  async findByIdOrFail(id: unknown, options: InMemoryFindOptions = {}): Promise<OrmEntityDocument<T>> {
    return this.findOneOrFail(this.buildIdFilter(id), options);
  }

  async updateOne(
    filter: InMemoryFilter<T>,
    update: Partial<T>,
    options: InMemoryFindOptions = {},
  ): Promise<OrmEntityDocument<T> | null> {
    const existing = this.documents.find((doc) => this.matches(doc, filter, options.withDeleted));
    if (!existing) {
      return null;
    }
    this.applyUpdate(existing, update);
    return this.mapDocument(existing);
  }

  async increment(
    filter: InMemoryFilter<T>,
    field: string,
    by = 1,
    _options: InMemoryFindOptions = {},
  ): Promise<number> {
    const matched = this.documents.filter((doc) => this.matches(doc, filter, false));
    for (const doc of matched) {
      setPath(doc, field, ((getPath(doc, field) as number) ?? 0) + by);
      if (this.timestamps) {
        doc.updatedAt = new Date();
      }
    }
    return matched.length;
  }

  async distinct<K = unknown>(
    field: string,
    filter: InMemoryFilter<T> = {},
    options: InMemoryFindOptions = {},
  ): Promise<K[]> {
    const distinct: unknown[] = [];
    for (const doc of this.documents) {
      if (!this.matches(doc, filter, options.withDeleted)) continue;
      const value = getPath(doc, field);
      // Like Mongo, array values contribute their elements.
      for (const item of Array.isArray(value) ? value : [value]) {
        if (item !== undefined && !distinct.some((seen) => valuesEqual(seen, item) && valuesEqual(item, seen))) {
          distinct.push(cloneValue(item));
        }
      }
    }
    return distinct as K[];
  }

  async findAndCount(
    filter: InMemoryFilter<T> = {},
    options: InMemoryFindOptions = {},
  ): Promise<[Array<OrmEntityDocument<T>>, number]> {
    const [items, total] = await Promise.all([this.find(filter, options), this.count(filter, options)]);
    return [items, total];
  }

  /** Streaming variant of {@link find}. */
  async *findCursor(
    filter: InMemoryFilter<T> = {},
    options: InMemoryFindOptions = {},
  ): AsyncIterable<OrmEntityDocument<T>> {
    for (const doc of await this.find(filter, options)) {
      yield doc;
    }
  }

  /**
   * Keyset pagination with the same contract as `MongoRepository.paginate`:
   * `_id` tiebreaker, `{ items, nextCursor, hasMore }`, and a cursor from a
   * different sort is rejected. Cursors are opaque and only valid on this instance.
   */
  async paginate(
    filter: InMemoryFilter<T> = {},
    options: InMemoryPaginateOptions,
  ): Promise<InMemoryPaginatedResult<OrmEntityDocument<T>>> {
    const limit = Math.max(1, Math.floor(options.limit));
    const sort = normalizeSort(options.sort);
    const signature = JSON.stringify(sort);

    let after: unknown[] | undefined;
    if (options.cursor) {
      let decoded: { sort?: string; ref?: string };
      try {
        decoded = JSON.parse(Buffer.from(options.cursor, 'base64url').toString('utf8'));
      } catch {
        throw new Error('paginate: invalid cursor');
      }
      after = decoded.ref ? this.cursors.get(decoded.ref) : undefined;
      if (!after || typeof decoded.sort !== 'string') {
        throw new Error('paginate: invalid cursor');
      }
      if (decoded.sort !== signature) {
        throw new Error('paginate: cursor was produced with a different sort; pass the same sort or omit the cursor');
      }
    }

    const sortKeys = sort.map(([key]) => key);
    const rows = this.documents
      .filter((doc) => this.matches(doc, filter, options.withDeleted))
      .filter((doc) => {
        if (!after) return true;
        const values = after;
        const pseudo: StoredDocument = {};
        sortKeys.forEach((key, i) => setPath(pseudo, key, values[i]));
        return compareBySort(doc, pseudo, sort) > 0;
      })
      .sort((a, b) => compareBySort(a, b, sort));

    const pageRows = rows.slice(0, limit);
    const hasMore = rows.length > limit;
    let nextCursor: string | null = null;
    if (hasMore && pageRows.length > 0) {
      const last = pageRows[pageRows.length - 1]!;
      const ref = String((this.cursorCounter += 1));
      this.cursors.set(ref, sortKeys.map((key) => cloneValue(getPath(last, key))));
      nextCursor = Buffer.from(JSON.stringify({ sort: signature, ref }), 'utf8').toString('base64url');
    }

    return {
      items: pageRows.map((doc) => this.mapDocument(doc, options.projection)),
      nextCursor,
      hasMore,
    };
  }

  /**
   * Upsert many documents matched on **all** `keyFields`, mirroring
   * `MongoRepository.bulkUpsert`: `updatedAt` on every write, `createdAt` (and
   * `deletedAt: null`) only on insert; soft-deleted documents still match.
   */
  async bulkUpsert(
    docs: Array<Partial<T>>,
    keyFields: Array<Extract<keyof T, string>> | string[],
    _options: Record<string, unknown> = {},
  ): Promise<InMemoryBulkUpsertResult> {
    if (!keyFields.length) {
      throw new Error('bulkUpsert requires at least one key field');
    }
    const result: InMemoryBulkUpsertResult = { matchedCount: 0, modifiedCount: 0, upsertedCount: 0 };
    const now = new Date();

    for (const doc of docs) {
      const source = doc as Record<string, unknown>;
      const keyFilter: Record<string, unknown> = {};
      for (const key of keyFields as string[]) {
        keyFilter[key] = source[key] ?? null;
      }
      const { id: _id1, _id: _id2, ...set } = cloneValue(source);
      if (this.timestamps) {
        delete set.createdAt;
        set.updatedAt = now;
      }

      const existing = this.documents.find((stored) => matchesFilter(stored, keyFilter));
      if (existing) {
        result.matchedCount += 1;
        const changed = Object.entries(set).some(([key, value]) => !valuesEqual(getPath(existing, key), value));
        for (const [key, value] of Object.entries(set)) {
          setPath(existing, key, value);
        }
        if (changed) result.modifiedCount += 1;
        continue;
      }

      const inserted: StoredDocument = {};
      for (const [key, value] of Object.entries(keyFilter)) {
        if (!isOperatorObject(value)) setPath(inserted, key, cloneValue(value));
      }
      Object.assign(inserted, set);
      if (this.timestamps) inserted.createdAt = now;
      if (this.softDeleteEnabled && !('deletedAt' in set)) inserted.deletedAt = null;
      this.documents.push(this.prepareForInsert(inserted as Partial<T>));
      result.upsertedCount += 1;
    }
    return result;
  }

  /**
   * Scripted aggregation: returns whatever {@link onAggregate} returns for the
   * pipeline. Throws when nothing is scripted.
   */
  async aggregate<R = Record<string, unknown>>(
    pipeline: Array<Record<string, unknown>>,
    options: InMemoryAggregateOptions = {},
  ): Promise<R[]> {
    this.aggregateCalls.push(pipeline);
    if (!this.onAggregate) {
      throw new Error(
        `InMemoryRepository(${this._collectionName}): aggregate() is not scripted — set repo.onAggregate ` +
          '(or the onAggregate constructor option) to return the pipeline result',
      );
    }
    return cloneValue(await this.onAggregate(pipeline, options)) as R[];
  }

  /** Streaming variant of {@link aggregate}. */
  async *aggregateCursor<R = Record<string, unknown>>(
    pipeline: Array<Record<string, unknown>>,
    options: InMemoryAggregateOptions = {},
  ): AsyncIterable<R> {
    for (const row of await this.aggregate<R>(pipeline, options)) {
      yield row;
    }
  }

  // --- Test-only conveniences -------------------------------------------------

  /** Number of stored documents (including soft-deleted). */
  get size(): number {
    return this.documents.length;
  }

  /** Isolated clones of every stored document, for direct assertions. */
  snapshot(): Array<OrmEntityDocument<T>> {
    return this.documents.map((doc) => this.mapDocument(doc));
  }

  /** Remove every stored document. */
  clear(): void {
    this.documents.length = 0;
  }

  // --- Internals --------------------------------------------------------------

  private matches(doc: StoredDocument, filter: Record<string, unknown>, withDeleted?: boolean): boolean {
    if (!matchesFilter(doc, filter ?? {})) {
      return false;
    }
    if (this.softDeleteEnabled && !withDeleted) {
      return doc.deletedAt === null || doc.deletedAt === undefined;
    }
    return true;
  }

  private removeMatching(filter: Record<string, unknown>): number {
    let removed = 0;
    for (let i = this.documents.length - 1; i >= 0; i -= 1) {
      if (matchesFilter(this.documents[i]!, filter ?? {})) {
        this.documents.splice(i, 1);
        removed += 1;
      }
    }
    return removed;
  }

  private prepareForInsert(doc: Partial<T>): StoredDocument {
    const now = new Date();
    // Stored as a plain object, like MongoRepository does: a model whose `id`
    // is a getter on its prototype must not make the assignment below throw.
    const prepared: StoredDocument = { ...cloneValue(doc as Record<string, unknown>) };

    let id: string;
    if (typeof prepared.id === 'string' && prepared.id.length > 0) {
      id = prepared.id;
    } else if (prepared._id !== undefined && prepared._id !== null) {
      // Mirrors MongoRepository: `id` is derived from a supplied `_id`.
      id = isObjectId(prepared._id) ? objectIdHex(prepared._id) : String(prepared._id);
    } else {
      id = generateId();
    }
    prepared.id = id;
    prepared._id ??= id;

    if (this.timestamps) {
      prepared.createdAt ??= now;
      prepared.updatedAt ??= now;
    }
    if (this.softDeleteEnabled) {
      prepared.deletedAt ??= null;
    }

    return prepared;
  }

  /**
   * Applies a partial-entity patch exactly like `MongoRepository` builds its
   * update: defined values are `$set` (dotted keys address nested fields),
   * `undefined` values are `$unset`. Mongo update documents (`{ $set: … }`) are
   * rejected, since the real repository does not accept them either.
   */
  private applyUpdate(doc: StoredDocument, update: Partial<T>): void {
    if (isUpdateDocument(update)) {
      throw new Error(
        'InMemoryRepository: repository updates take a partial entity, not a Mongo update document ' +
          `(got ${Object.keys(update).filter((key) => key.startsWith('$')).join(', ')}) — MongoRepository wraps the patch in $set itself`,
      );
    }
    const patch = cloneValue(update as Record<string, unknown>);
    if (this.timestamps) {
      delete patch.createdAt;
    }
    for (const [key, value] of Object.entries(patch)) {
      if (key === 'id' || key === '_id') {
        continue;
      }
      if (value === undefined) {
        unsetPath(doc, key);
      } else {
        setPath(doc, key, value);
      }
    }
    if (this.timestamps) {
      doc.updatedAt = new Date();
    }
  }

  private buildIdFilter(id: unknown): Record<string, unknown> {
    const normalized = isObjectId(id) ? objectIdHex(id) : String(id);
    return { $or: [{ id: normalized }, { _id: normalized }, { _id: id }] };
  }

  private mapDocument(doc: StoredDocument, projection?: Record<string, 0 | 1>): OrmEntityDocument<T> {
    const clone = cloneValue(doc) as StoredDocument & { id: string };
    if (!projection) {
      return clone as unknown as OrmEntityDocument<T>;
    }

    const entries = Object.entries(projection);
    const including = entries.some(([, flag]) => flag === 1);

    if (including) {
      const result: StoredDocument = {};
      for (const [key, flag] of entries) {
        if (flag === 1 && key in clone) {
          result[key] = clone[key];
        }
      }
      // `id` is returned unless explicitly excluded.
      if (projection.id !== 0) {
        result.id = clone.id;
      }
      return result as unknown as OrmEntityDocument<T>;
    }

    for (const [key, flag] of entries) {
      if (flag === 0) {
        delete clone[key];
      }
    }
    return clone as unknown as OrmEntityDocument<T>;
  }
}

/**
 * Build an {@link InMemoryRepository} that reads `timestamps`/`softDelete`/
 * `collection` from the entity's `@Document` metadata, so it faithfully mirrors
 * how the real repository would behave for that entity.
 *
 * Async because it lazily imports `@nl-framework/orm` (an optional peer) — the
 * `InMemoryRepository` constructor itself has no ORM runtime dependency, so you
 * can `new InMemoryRepository(Entity, { … })` directly when you already know the
 * options.
 */
export const createInMemoryRepository = async <T extends object>(
  entity: DocumentClass<T>,
  options: InMemoryRepositoryOptions<T> = {},
): Promise<InMemoryRepository<T>> => {
  const { getDocumentMetadata } = await import('@nl-framework/orm');
  const metadata = getDocumentMetadata(entity as DocumentClass<T & object>);
  return new InMemoryRepository<T>(entity, {
    collectionName: options.collectionName ?? metadata.collection,
    timestamps: options.timestamps ?? metadata.timestamps,
    softDelete: options.softDelete ?? metadata.softDelete,
    seed: options.seed,
    onAggregate: options.onAggregate,
  });
};
