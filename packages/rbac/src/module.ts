import { Module, type ClassType, type Provider } from '@nl-framework/core';
import { DEFAULT_CACHE_TTL_MS, RBAC_OPTIONS, RBAC_STORE } from './constants';
import { RbacCatalog, defineRbacCatalog } from './catalog';
import { PermissionsGuard, registerPermissionsGuard } from './guard';
import { defaultPermissionMatcher } from './matcher';
import { RbacService } from './rbac.service';
import { InMemoryRbacStore } from './stores/in-memory.store';
import type {
  NormalizedRbacOptions,
  RbacModuleAsyncOptions,
  RbacModuleOptions,
  RbacStore,
} from './interfaces';

const normalizeList = (values: string[] | undefined, lower = false): Set<string> =>
  new Set(
    (values ?? [])
      .map((value) => String(value).trim())
      .filter(Boolean)
      .map((value) => (lower ? value.toLowerCase() : value)),
  );

export const normalizeRbacOptions = (options: RbacModuleOptions): NormalizedRbacOptions => {
  if (!options?.catalog) {
    throw new Error('RbacModule requires a permission catalog.');
  }
  const catalog =
    options.catalog instanceof RbacCatalog
      ? options.catalog
      : defineRbacCatalog({ permissions: options.catalog });
  const superAdmins = Array.isArray(options.superAdmins)
    ? { emails: options.superAdmins }
    : (options.superAdmins ?? {});
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  if (!Number.isFinite(cacheTtlMs) || cacheTtlMs < 0) {
    throw new Error('RbacModule: cacheTtlMs must be a non-negative number.');
  }

  return {
    catalog,
    superAdminEmails: normalizeList(superAdmins.emails, true),
    superAdminUserIds: normalizeList(superAdmins.userIds),
    superAdminRequireVerifiedEmail: superAdmins.requireVerifiedEmail ?? true,
    cacheTtlMs,
    strictCatalog: options.strictCatalog ?? true,
    matcher: options.matcher ?? defaultPermissionMatcher,
    identityPermissions: options.identityPermissions,
    identityOnlyPermissions: normalizeList(options.identityOnlyPermissions),
    authorizationBridge: options.authorizationBridge,
  };
};

const EXPORTS = [RbacService, PermissionsGuard, RBAC_OPTIONS, RBAC_STORE];

export class RbacModule {
  /**
   * Registers {@link RbacService} and {@link PermissionsGuard}.
   *
   * ```ts
   * RbacModule.forRoot({
   *   catalog,
   *   store: new MongoRbacStore(db),
   *   superAdmins: ['ops@example.com'],
   * });
   * ```
   */
  static forRoot(options: RbacModuleOptions): ClassType {
    const normalized = normalizeRbacOptions(options);
    const store: RbacStore = options.store ?? new InMemoryRbacStore();
    if (options.registerGlobalGuard) {
      registerPermissionsGuard();
    }

    @Module({
      providers: [
        { provide: RBAC_OPTIONS, useValue: normalized },
        { provide: RBAC_STORE, useValue: store },
        RbacService,
        PermissionsGuard,
      ],
      exports: EXPORTS,
      bootstrap: [RbacService],
    })
    class RbacRootModule {}

    return RbacRootModule;
  }

  /**
   * Async variant: resolve options (typically the store) from DI.
   *
   * ```ts
   * RbacModule.forRootAsync({
   *   inject: [getConnectionToken()],
   *   useFactory: async (connection: OrmConnection) => ({
   *     catalog,
   *     store: await createMongoRbacStoreFromOrm(connection),
   *   }),
   * });
   * ```
   */
  static forRootAsync(options: RbacModuleAsyncOptions): ClassType {
    if (typeof options?.useFactory !== 'function') {
      throw new Error('RbacModule.forRootAsync requires useFactory.');
    }
    if (options.registerGlobalGuard) {
      registerPermissionsGuard();
    }

    const RAW_OPTIONS = Symbol('rbac-raw-options');
    const providers: Provider[] = [
      ...(options.providers ?? []),
      {
        provide: RAW_OPTIONS,
        useFactory: options.useFactory,
        inject: options.inject ?? [],
      },
      {
        provide: RBAC_OPTIONS,
        useFactory: (raw: RbacModuleOptions) => normalizeRbacOptions(raw),
        inject: [RAW_OPTIONS],
      },
      {
        provide: RBAC_STORE,
        useFactory: (raw: RbacModuleOptions) => raw.store ?? new InMemoryRbacStore(),
        inject: [RAW_OPTIONS],
      },
      RbacService,
      PermissionsGuard,
    ];

    @Module({
      imports: options.imports ?? [],
      providers,
      exports: EXPORTS,
      bootstrap: [RbacService],
    })
    class RbacRootAsyncModule {}

    return RbacRootAsyncModule;
  }
}
