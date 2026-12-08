import { afterEach, describe, expect, it } from 'bun:test';
import { Application, Injectable, Module, type ApplicationContext } from '@nl-framework/core';
import { Activities, Activity, collectActivities, getActivityNames, isActivitiesClass } from '../src';

@Injectable()
class GreetingService {
  greeting(name: string): string {
    return `Hello, ${name}`;
  }
}

@Activities()
class GreetingActivities {
  constructor(private readonly greetings: GreetingService) {}

  async greet(name: string): Promise<string> {
    return this.greetings.greeting(name);
  }

  _helper(): void {}
}

@Activities({ prefix: 'billing.' })
class BillingActivities {
  @Activity()
  async charge(amount: number): Promise<number> {
    return amount;
  }

  @Activity('refundPayment')
  async refund(amount: number): Promise<number> {
    return -amount;
  }

  notAnActivity(): void {}
}

let app: ApplicationContext | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

describe('@Activities()', () => {
  it('marks classes and selects methods', () => {
    expect(isActivitiesClass(GreetingActivities)).toBe(true);
    expect(isActivitiesClass(GreetingService)).toBe(false);
    expect(Array.from(getActivityNames(GreetingActivities))).toEqual([['greet', 'greet']]);
    expect(Array.from(getActivityNames(BillingActivities))).toEqual([
      ['billing.charge', 'charge'],
      ['billing.refundPayment', 'refund'],
    ]);
    expect(() => getActivityNames(GreetingService)).toThrow('not decorated');
  });

  it('resolves classes through the DI container so activities can inject services', async () => {
    @Module({ providers: [GreetingService, GreetingActivities, BillingActivities] })
    class WorkerModule {}

    app = await new Application().bootstrap(WorkerModule);
    const plain = { ping: async () => 'pong' };
    const activities = await collectActivities([plain, GreetingActivities, BillingActivities], app);

    expect(Object.keys(activities).sort()).toEqual(['billing.charge', 'billing.refundPayment', 'greet', 'ping']);
    expect(await activities.greet!('Ada')).toBe('Hello, Ada');
    expect(await activities['billing.refundPayment']!(5)).toBe(-5);
    expect(await activities.ping!()).toBe('pong');
  });

  it('accepts plain module namespaces and pre-built instances without a container', async () => {
    const namespace = Object.freeze(Object.assign(Object.create(null), { a: async () => 1, VERSION: 2 }));
    const instance = new GreetingActivities(new GreetingService());
    const activities = await collectActivities([namespace, instance]);
    expect(Object.keys(activities).sort()).toEqual(['a', 'greet']);
    expect(await activities.greet!('Bo')).toBe('Hello, Bo');
  });

  it('rejects duplicates, unresolvable classes and bare functions', async () => {
    await expect(collectActivities([{ a: () => 1 }, { a: () => 2 }])).rejects.toThrow('Duplicate Temporal activity "a"');
    await expect(collectActivities([GreetingActivities])).rejects.toThrow('no application context');
    await expect(collectActivities([function lonely() {}])).rejects.toThrow('is a function');
  });
});
