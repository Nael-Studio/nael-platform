import { Module, type ClassType, type Provider } from '@nl-framework/core';
import { TEMPORAL_MODULE_OPTIONS } from './constants';
import type { TemporalModuleAsyncOptions, TemporalModuleOptions } from './interfaces';
import { ScheduleManager } from './schedule-manager';
import { TemporalClient } from './temporal-client';

const sharedProviders: Provider[] = [
  {
    provide: TemporalClient,
    useFactory: (options: TemporalModuleOptions) => new TemporalClient(options),
    inject: [TEMPORAL_MODULE_OPTIONS],
  },
  {
    provide: ScheduleManager,
    useFactory: (client: TemporalClient, options: TemporalModuleOptions) =>
      new ScheduleManager(client, { owner: options.scheduleOwner, logger: options.logger }),
    inject: [TemporalClient, TEMPORAL_MODULE_OPTIONS],
  },
];

const exportedTokens = [TemporalClient, ScheduleManager, TEMPORAL_MODULE_OPTIONS];

export class TemporalModule {
  /**
   * Provide one shared, lazily-connected `TemporalClient` (and a
   * `ScheduleManager` bound to it). Address/namespace fall back to
   * `TEMPORAL_ADDRESS` / `TEMPORAL_NAMESPACE`, then `localhost:7233` / `default`.
   * The connection is closed when the application shuts down.
   */
  static forRoot(options: TemporalModuleOptions = {}): ClassType {
    @Module({
      providers: [{ provide: TEMPORAL_MODULE_OPTIONS, useValue: options }, ...sharedProviders],
      exports: exportedTokens,
    })
    class TemporalRootModule {}

    return TemporalRootModule;
  }

  /**
   * Config-driven variant: `useFactory` (with `inject`/`imports`) returns the
   * options, e.g. from `ConfigService`.
   */
  static forRootAsync(options: TemporalModuleAsyncOptions): ClassType {
    if (typeof options.useFactory !== 'function') {
      throw new Error('TemporalModule.forRootAsync requires a useFactory');
    }

    @Module({
      imports: options.imports ?? [],
      providers: [
        {
          provide: TEMPORAL_MODULE_OPTIONS,
          useFactory: options.useFactory,
          inject: options.inject ?? [],
        },
        ...sharedProviders,
      ],
      exports: exportedTokens,
    })
    class TemporalRootAsyncModule {}

    return TemporalRootAsyncModule;
  }
}
