import type { OrmConnection } from '@nl-framework/orm';
import { DEFAULT_ASSIGNMENTS_COLLECTION, DEFAULT_ROLES_COLLECTION } from '../constants';
import type { RbacAssignmentFilter, RbacRole, RbacRoleAssignment, RbacStore } from '../interfaces';

/* The subset of the MongoDB driver this store uses, kept structural so the
 * package carries no hard dependency on a particular `mongodb` version. */
type MongoFilter = Record<string, unknown>;

interface MongoCursorLike<T> {
  toArray(): Promise<T[]>;
}

export interface MongoCollectionLike<T = Record<string, unknown>> {
  find(filter: MongoFilter): MongoCursorLike<T>;
  findOne(filter: MongoFilter): Promise<T | null>;
  replaceOne(filter: MongoFilter, doc: T, options?: { upsert?: boolean }): Promise<unknown>;
  updateOne(filter: MongoFilter, update: Record<string, unknown>, options?: { upsert?: boolean }): Promise<unknown>;
  deleteOne(filter: MongoFilter): Promise<{ deletedCount?: number }>;
  deleteMany(filter: MongoFilter): Promise<{ deletedCount?: number }>;
  createIndex(spec: Record<string, 1 | -1>, options?: Record<string, unknown>): Promise<unknown>;
}

export interface MongoDatabaseLike {
  collection(name: string): unknown;
}

export interface MongoRbacStoreOptions {
  rolesCollection?: string;
  assignmentsCollection?: string;
  /** Create the indexes on `init()`. Default `true`. */
  createIndexes?: boolean;
}

interface RoleDocument {
  _id: string;
  name: string;
  description?: string;
  permissions: string[];
  system: boolean;
  createdAt: Date;
  updatedAt: Date;
  createdBy?: string;
  updatedBy?: string;
}

interface AssignmentDocument {
  _id: string;
  principalId: string;
  roleId: string;
  /** Flattened so the unique index can cover the scope; `null` = global. */
  scopeType: string | null;
  scopeId: string | null;
  assignedAt: Date;
  assignedBy?: string;
}

const isDuplicateKey = (error: unknown): boolean =>
  Boolean(error) && (error as { code?: number }).code === 11000;

const toRole = (doc: RoleDocument): RbacRole => ({
  id: doc._id,
  name: doc.name,
  description: doc.description,
  permissions: [...(doc.permissions ?? [])],
  system: Boolean(doc.system),
  createdAt: doc.createdAt,
  updatedAt: doc.updatedAt,
  createdBy: doc.createdBy,
  updatedBy: doc.updatedBy,
});

const toAssignment = (doc: AssignmentDocument): RbacRoleAssignment => ({
  id: doc._id,
  principalId: doc.principalId,
  roleId: doc.roleId,
  scope: doc.scopeType && doc.scopeId ? { type: doc.scopeType, id: doc.scopeId } : null,
  assignedAt: doc.assignedAt,
  assignedBy: doc.assignedBy,
});

const stripUndefined = <T extends object>(value: T): T =>
  Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T;

/**
 * MongoDB-backed {@link RbacStore}. Roles live in `rbac_roles` and assignments
 * in `rbac_role_assignments` (both configurable), with string `_id`s.
 *
 * ```ts
 * RbacModule.forRootAsync({
 *   inject: [getDatabaseToken()],
 *   useFactory: (db: Db) => ({ catalog, store: new MongoRbacStore(db) }),
 * });
 * ```
 */
export class MongoRbacStore implements RbacStore {
  private readonly roles: MongoCollectionLike<RoleDocument>;
  private readonly assignments: MongoCollectionLike<AssignmentDocument>;
  private readonly createIndexes: boolean;

  constructor(db: MongoDatabaseLike, options: MongoRbacStoreOptions = {}) {
    this.roles = db.collection(options.rolesCollection ?? DEFAULT_ROLES_COLLECTION) as MongoCollectionLike<RoleDocument>;
    this.assignments = db.collection(
      options.assignmentsCollection ?? DEFAULT_ASSIGNMENTS_COLLECTION,
    ) as MongoCollectionLike<AssignmentDocument>;
    this.createIndexes = options.createIndexes ?? true;
  }

  async init(): Promise<void> {
    if (!this.createIndexes) {
      return;
    }
    await this.roles.createIndex({ name: 1 }, { unique: true, name: 'rbac_roles_name_unique' });
    await this.assignments.createIndex(
      { principalId: 1, roleId: 1, scopeType: 1, scopeId: 1 },
      { unique: true, name: 'rbac_assignments_unique' },
    );
    await this.assignments.createIndex({ roleId: 1 }, { name: 'rbac_assignments_role' });
    await this.assignments.createIndex({ scopeType: 1, scopeId: 1 }, { name: 'rbac_assignments_scope' });
  }

  async listRoles(): Promise<RbacRole[]> {
    return (await this.roles.find({}).toArray()).map(toRole);
  }

  async findRoleById(id: string): Promise<RbacRole | null> {
    const doc = await this.roles.findOne({ _id: id });
    return doc ? toRole(doc) : null;
  }

  async findRoleByName(name: string): Promise<RbacRole | null> {
    const doc = await this.roles.findOne({ name });
    return doc ? toRole(doc) : null;
  }

  async findRolesByIds(ids: string[]): Promise<RbacRole[]> {
    if (!ids.length) {
      return [];
    }
    return (await this.roles.find({ _id: { $in: ids } }).toArray()).map(toRole);
  }

  async saveRole(role: RbacRole): Promise<RbacRole> {
    const doc: RoleDocument = stripUndefined({
      _id: role.id,
      name: role.name,
      description: role.description,
      permissions: [...role.permissions],
      system: role.system,
      createdAt: role.createdAt,
      updatedAt: role.updatedAt,
      createdBy: role.createdBy,
      updatedBy: role.updatedBy,
    });
    try {
      await this.roles.replaceOne({ _id: role.id }, doc, { upsert: true });
    } catch (error) {
      if (isDuplicateKey(error)) {
        throw new Error(`A role named "${role.name}" already exists.`);
      }
      throw error;
    }
    return toRole(doc);
  }

  async deleteRole(id: string): Promise<boolean> {
    const result = await this.roles.deleteOne({ _id: id });
    return (result.deletedCount ?? 0) > 0;
  }

  private toQuery(filter: RbacAssignmentFilter): MongoFilter {
    const query: MongoFilter = {};
    if (filter.principalId !== undefined) {
      query.principalId = filter.principalId;
    }
    if (filter.roleId !== undefined) {
      query.roleId = filter.roleId;
    }
    if (filter.scope === null) {
      query.scopeType = null;
    } else if (filter.scope !== undefined) {
      const scoped = { scopeType: filter.scope.type, scopeId: filter.scope.id };
      if (filter.includeGlobal) {
        query.$or = [scoped, { scopeType: null }];
      } else {
        Object.assign(query, scoped);
      }
    }
    return query;
  }

  async findAssignments(filter: RbacAssignmentFilter): Promise<RbacRoleAssignment[]> {
    return (await this.assignments.find(this.toQuery(filter)).toArray()).map(toAssignment);
  }

  async saveAssignment(assignment: RbacRoleAssignment): Promise<RbacRoleAssignment> {
    const key = {
      principalId: assignment.principalId,
      roleId: assignment.roleId,
      scopeType: assignment.scope?.type ?? null,
      scopeId: assignment.scope?.id ?? null,
    };
    const doc: AssignmentDocument = stripUndefined({
      _id: assignment.id,
      ...key,
      assignedAt: assignment.assignedAt,
      assignedBy: assignment.assignedBy,
    });
    try {
      await this.assignments.updateOne(key, { $setOnInsert: doc }, { upsert: true });
    } catch (error) {
      // A concurrent insert of the same assignment won the race; read it back.
      if (!isDuplicateKey(error)) {
        throw error;
      }
    }
    const stored = await this.assignments.findOne(key);
    return stored ? toAssignment(stored) : assignment;
  }

  async deleteAssignments(filter: RbacAssignmentFilter): Promise<number> {
    const result = await this.assignments.deleteMany(this.toQuery({ ...filter, includeGlobal: false }));
    return result.deletedCount ?? 0;
  }
}

/**
 * Builds a {@link MongoRbacStore} on the database behind an `@nl-framework/orm`
 * connection (inject it with `getConnectionToken()`).
 */
export const createMongoRbacStoreFromOrm = async (
  connection: OrmConnection,
  options?: MongoRbacStoreOptions,
): Promise<MongoRbacStore> => {
  await connection.ensureConnection();
  const database = connection.getDatabase() as unknown;
  if (!database || typeof (database as MongoDatabaseLike).collection !== 'function') {
    throw new Error('createMongoRbacStoreFromOrm: the ORM connection is not backed by MongoDB.');
  }
  return new MongoRbacStore(database as MongoDatabaseLike, options);
};
