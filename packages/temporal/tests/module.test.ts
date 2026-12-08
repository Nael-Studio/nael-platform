import { afterEach, describe, expect, it } from 'bun:test';
import { Application, Injectable, Module, type ApplicationContext } from '@nl-framework/core';
import { ScheduleManager, TemporalClient, TemporalModule, TEMPORAL_MODULE_OPTIONS } from '../src';
import { createFakeSdk } from './fakes';

let app: ApplicationContext | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

const CONFIG = Symbol('config');

describe('TemporalModule', () => {
  it('forRoot provides one shared TemporalClient and a ScheduleManager', async () => {
    const sdk = createFakeSdk();

    @Injectable()
    class Dispatcher {
      constructor(readonly temporal: TemporalClient) {}
    }

    @Module({
      imports: [TemporalModule.forRoot({ address: 'temporal:7233', clientFactory: sdk.factory })],
      providers: [Dispatcher],
    })
    class AppModule {}

    app = await new Application().bootstrap(AppModule);
    const dispatcher = await app.get(Dispatcher);
    const client = await app.get(TemporalClient);
    expect(dispatcher.temporal).toBe(client);
    expect(client.address).toBe('temporal:7233');
    expect(sdk.connectCalls).toBe(0); // lazy by default

    const schedules = await app.get(ScheduleManager);
    expect(schedules).toBeInstanceOf(ScheduleManager);

    await dispatcher.temporal.startIdempotent('wf', { workflowId: 'w', taskQueue: 'q' });
    expect(sdk.connectCalls).toBe(1);

    await app.close();
    app = undefined;
    expect(sdk.clients[0]!.closed).toBe(true);
  });

  it('forRootAsync builds options from injected config', async () => {
    const sdk = createFakeSdk();

    @Module({
      providers: [{ provide: CONFIG, useValue: { TEMPORAL_ADDRESS: 'cfg:7233', TEMPORAL_NAMESPACE: 'cfg-ns' } }],
      exports: [CONFIG],
    })
    class ConfigModule {}

    @Module({
      imports: [
        TemporalModule.forRootAsync({
          imports: [ConfigModule],
          inject: [CONFIG],
          useFactory: (config: Record<string, string>) => ({
            address: config.TEMPORAL_ADDRESS,
            namespace: config.TEMPORAL_NAMESPACE,
            scheduleOwner: 'api',
            clientFactory: sdk.factory,
          }),
        }),
      ],
    })
    class AppModule {}

    app = await new Application().bootstrap(AppModule);
    const client = await app.get(TemporalClient);
    expect(client.address).toBe('cfg:7233');
    expect(client.namespace).toBe('cfg-ns');
    expect((await app.get(ScheduleManager)).owner).toBe('api');
    expect((await app.get<{ scheduleOwner?: string }>(TEMPORAL_MODULE_OPTIONS)).scheduleOwner).toBe('api');
  });

  it('forRootAsync requires a factory', () => {
    expect(() => TemporalModule.forRootAsync({} as never)).toThrow('useFactory');
  });
});
