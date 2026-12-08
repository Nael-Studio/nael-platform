import {
  Inject,
  Injectable,
  Module,
  ModuleRef,
  type ClassType,
  type OnModuleDestroy,
  type OnModuleInit,
  type Provider,
} from '@nl-framework/core';
import { LoggerFactory } from '@nl-framework/logger';
import { listHttpInterceptors, registerHttpInterceptor } from '@nl-framework/http';
import { listGraphqlInterceptors, registerGraphqlInterceptor } from '@nl-framework/graphql';
import { AUDIT_OPTIONS, AUDIT_STORE } from './constants';
import type { AuditModuleAsyncOptions, AuditModuleOptions, AuditStore, AuditStoreFactory } from './interfaces';
import { normalizeAuditOptions, type NormalizedAuditOptions } from './options';
import { AuditService } from './audit.service';
import { InMemoryAuditStore } from './stores/memory.store';
import {
  auditGraphqlInterceptor,
  auditHttpInterceptor,
  bindAuditService,
  getBoundAuditService,
} from './capture/interceptors';

/** The raw options, kept so the store factory can be read after async resolution. */
const AUDIT_RAW_OPTIONS = Symbol.for('@nl-framework/audit/raw-options');

const isStoreFactory = (store: AuditStore | AuditStoreFactory): store is AuditStoreFactory =>
  typeof (store as AuditStoreFactory).useFactory === 'function';

const storeProvider: Provider = {
  provide: AUDIT_STORE,
  useFactory: async (raw: AuditModuleOptions, moduleRef: ModuleRef, loggerFactory: LoggerFactory) => {
    const store = raw.store;
    if (!store) {
      loggerFactory
        .create({ context: 'Audit' })
        .warn('AuditModule has no store configured; using an in-memory store. Events are lost on restart.');
      return new InMemoryAuditStore();
    }
    if (!isStoreFactory(store)) {
      return store;
    }
    const deps = await Promise.all((store.inject ?? []).map((token) => moduleRef.resolve(token)));
    return store.useFactory(...deps);
  },
  inject: [AUDIT_RAW_OPTIONS, ModuleRef, LoggerFactory],
};

/**
 * Eagerly instantiated at boot: initializes the store (indexes) and installs
 * the capture interceptors the options ask for.
 */
@Injectable()
export class AuditBootstrap implements OnModuleInit, OnModuleDestroy {
  constructor(
    @Inject(AuditService) private readonly service: AuditService,
    @Inject(AUDIT_STORE) private readonly store: AuditStore,
    @Inject(AUDIT_OPTIONS) private readonly options: NormalizedAuditOptions,
    @Inject(LoggerFactory) private readonly loggerFactory: LoggerFactory,
  ) {}

  async onModuleInit(): Promise<void> {
    const logger = this.loggerFactory.create({ context: 'Audit' });
    if (this.store.init) {
      try {
        await this.store.init();
      } catch (error) {
        // A store that cannot ensure its indexes is degraded, not a reason to refuse to boot.
        logger.error('Audit store initialization failed', error);
      }
    }

    bindAuditService(this.service);
    if (this.options.graphql.enabled && !listGraphqlInterceptors().includes(auditGraphqlInterceptor)) {
      registerGraphqlInterceptor(auditGraphqlInterceptor);
    }
    if (this.options.http.enabled && !listHttpInterceptors().includes(auditHttpInterceptor)) {
      registerHttpInterceptor(auditHttpInterceptor);
    }
  }

  onModuleDestroy(): void {
    if (getBoundAuditService() === this.service) {
      bindAuditService(null);
    }
  }
}

const buildModule = (optionProviders: Provider[], imports: ClassType[] = []): ClassType => {
  @Module({
    imports,
    providers: [
      ...optionProviders,
      {
        provide: AUDIT_OPTIONS,
        useFactory: (raw: AuditModuleOptions) => normalizeAuditOptions(raw),
        inject: [AUDIT_RAW_OPTIONS],
      },
      storeProvider,
      AuditService,
      AuditBootstrap,
    ],
    exports: [AuditService, AUDIT_OPTIONS, AUDIT_STORE],
    bootstrap: [AuditBootstrap],
  })
  class AuditRootModule {}

  return AuditRootModule;
};

export class AuditModule {
  /**
   * Register the audit log. Provides `AuditService` and, when `graphql` /
   * `http` are set, installs global interceptors that record GraphQL
   * mutations and non-GET HTTP handlers automatically.
   *
   * ```ts
   * AuditModule.forRoot({
   *   store: mongoAuditStore(),
   *   graphql: true,
   *   http: true,
   *   retention: { days: 400 },
   * })
   * ```
   */
  static forRoot(options: AuditModuleOptions = {}): ClassType {
    // Validate eagerly so a bad option fails at import time, not first request.
    normalizeAuditOptions(options);
    return buildModule([{ provide: AUDIT_RAW_OPTIONS, useValue: options }]);
  }

  /** As {@link forRoot}, with options from DI (e.g. `ConfigService`). */
  static forRootAsync(options: AuditModuleAsyncOptions): ClassType {
    return buildModule(
      [
        {
          provide: AUDIT_RAW_OPTIONS,
          useFactory: async (...args: unknown[]) => (await options.useFactory(...args)) ?? {},
          inject: options.inject ?? [],
        },
      ],
      options.imports ?? [],
    );
  }
}
