import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { IsOptional, IsString } from 'class-validator';
import { Module } from '@nl-framework/core';
import { HttpException } from '@nl-framework/http';
import {
  Arg,
  clearGraphqlGuards,
  clearGraphqlInterceptors,
  createGraphqlApplication,
  Field,
  GraphqlMetadataStorage,
  InputType,
  Mutation,
  ObjectType,
  Query,
  registerGraphqlGuard,
  Resolver,
  type GraphqlApplication,
  type GraphqlExecutionContext,
} from '@nl-framework/graphql';
import {
  Audit,
  AuditModule,
  AuditOutcome,
  InMemoryAuditStore,
  NoAudit,
  withAuditOnDenied,
  type AuditModuleOptions,
} from '../src';

const AUTH_STATE = Symbol.for('@nl-framework/auth/request-state');
const signedIn = (id: string) => ({
  [AUTH_STATE]: { user: { id, email: `${id}@example.com`, name: `User ${id}` }, session: { id: 's' } },
});

const buildModule = () => {
  @InputType()
  class AddMemberInput {
    @Field()
    @IsString()
    projectId!: string;

    @Field()
    @IsString()
    userId!: string;

    @Field({ nullable: true })
    @IsOptional()
    @IsString()
    password?: string;
  }

  @ObjectType()
  class Member {
    @Field()
    id!: string;

    @Field()
    name!: string;
  }

  @Resolver(() => Member)
  class MemberResolver {
    @Query(() => [Member])
    members(): Member[] {
      return [{ id: 'm1', name: 'Ada' }];
    }

    @Audit({ action: 'member.export' })
    @Query(() => String)
    exportMembers(): string {
      return 'csv';
    }

    @Audit({
      target: { type: 'Member', id: 'input.userId' },
      scope: (ctx) => ({ type: 'project', id: String((ctx.args.input as AddMemberInput).projectId) }),
    })
    @Mutation(() => Member)
    addMember(@Arg('input', () => AddMemberInput) input: AddMemberInput): Member {
      return { id: input.userId, name: 'Grace' };
    }

    @Mutation(() => Boolean)
    renameProject(@Arg('id') id: string, @Arg('name') name: string): boolean {
      return Boolean(id && name);
    }

    @NoAudit()
    @Mutation(() => Boolean)
    markRead(): boolean {
      return true;
    }

    @Mutation(() => Boolean)
    explode(): boolean {
      throw new Error('downstream failed');
    }

    @Mutation(() => Boolean)
    stealProject(): boolean {
      throw HttpException.forbidden('not a project admin');
    }

    @Mutation(() => Boolean)
    adminOnly(): boolean {
      return true;
    }
  }

  @Module({ resolvers: [MemberResolver] })
  class MemberModule {}
  return MemberModule;
};

let app: GraphqlApplication | undefined;

beforeEach(() => {
  GraphqlMetadataStorage.get().clear();
  clearGraphqlInterceptors();
  clearGraphqlGuards();
});

afterEach(async () => {
  await app?.close();
  app = undefined;
  clearGraphqlInterceptors();
  clearGraphqlGuards();
});

const boot = async (options: AuditModuleOptions = {}) => {
  const store = new InMemoryAuditStore();
  const MemberModule = buildModule();

  @Module({ imports: [AuditModule.forRoot({ graphql: true, store, ...options }), MemberModule] })
  class RootModule {}

  app = await createGraphqlApplication(RootModule);
  return { app, store };
};

describe('GraphQL capture', () => {
  it('records a mutation with actor, target, scope and redacted args', async () => {
    const { app, store } = await boot();
    const result = await app.execute({
      query: 'mutation { addMember(input: { projectId: "p1", userId: "u9", password: "hunter2" }) { id } }',
      contextValue: signedIn('u1'),
    });
    expect(result.errors).toBeUndefined();

    const [event] = store.all();
    expect(event!.action).toBe('addMember');
    expect(event!.source).toBe('graphql');
    expect(event!.outcome).toBe(AuditOutcome.SUCCESS);
    expect(event!.actor.id).toBe('u1');
    expect(event!.target).toEqual({ type: 'Member', id: 'u9', name: 'Grace' });
    expect(event!.scope).toEqual({ type: 'project', id: 'p1' });
    expect(event!.payload).toEqual({ input: { projectId: 'p1', userId: 'u9', password: '[redacted]' } });
    expect(event!.summary).toBe('Add member — Grace');
  });

  it('does not record queries unless @Audit() opts them in', async () => {
    const { app, store } = await boot();
    await app.execute({ query: '{ members { id } }' });
    expect(store.all()).toHaveLength(0);

    await app.execute({ query: '{ exportMembers }' });
    expect(store.all().map((event) => event.action)).toEqual(['member.export']);
  });

  it('honours @NoAudit()', async () => {
    const { app, store } = await boot();
    await app.execute({ query: 'mutation { markRead }' });
    expect(store.all()).toHaveLength(0);
  });

  it('records FAILURE and DENIED outcomes and rethrows', async () => {
    const { app, store } = await boot();
    const failed = await app.execute({ query: 'mutation { explode }' });
    expect(failed.errors?.[0]?.message).toContain('downstream failed');
    const denied = await app.execute({ query: 'mutation { stealProject }' });
    expect(denied.errors).toBeDefined();

    const byAction = new Map(store.all().map((event) => [event.action, event]));
    expect(byAction.get('explode')!.outcome).toBe(AuditOutcome.FAILURE);
    expect(byAction.get('explode')!.reason).toBe('downstream failed');
    expect(byAction.get('stealProject')!.outcome).toBe(AuditOutcome.DENIED);
  });

  it('shares one correlation id across the mutations of a request', async () => {
    const { app, store } = await boot();
    await app.execute({ query: 'mutation { a: renameProject(id: "p1", name: "x") b: renameProject(id: "p2", name: "y") }' });
    const events = store.all();
    expect(events).toHaveLength(2);
    expect(events[0]!.correlationId).toBeString();
    expect(events[0]!.correlationId).toBe(events[1]!.correlationId!);
  });

  it('maps operations through the catalog and applies the unknown-action policy', async () => {
    const { app, store } = await boot({
      catalog: {
        unknownActions: 'refuse',
        actions: [
          {
            action: 'project.rename',
            operations: ['renameProject'],
            label: 'Renamed a project',
            category: 'SETTINGS',
            severity: 'NOTABLE',
            target: { type: 'Project', name: 'name' },
            payload: 'summary',
          },
          { action: 'member.add', operations: ['addMember'], capture: false },
        ],
      },
    });
    const originalWarn = console.warn;
    try {
      await app.execute({ query: 'mutation { renameProject(id: "p1", name: "Apollo") }' });
      await app.execute({ query: 'mutation { addMember(input: { projectId: "p", userId: "u" }) { id } }' });
      await app.execute({ query: 'mutation { adminOnly }' });
    } finally {
      console.warn = originalWarn;
    }

    const events = store.all();
    expect(events).toHaveLength(1);
    expect(events[0]!).toMatchObject({
      action: 'project.rename',
      category: 'SETTINGS',
      severity: 'NOTABLE',
      summary: 'Renamed a project — Apollo',
      target: { type: 'Project', id: 'p1', name: 'Apollo' },
      payload: { id: 'p1', name: 'Apollo' },
    });
  });

  it('records uncatalogued operations as uncatalogued.* under the default policy', async () => {
    const { app, store } = await boot({ catalog: { unknownActions: 'default', actions: [] } });
    await app.execute({ query: 'mutation { adminOnly }' });
    expect(store.all()[0]!.action).toBe('uncatalogued.adminOnly');
  });

  it('records a guard refusal through withAuditOnDenied()', async () => {
    const { app, store } = await boot();
    registerGraphqlGuard(
      withAuditOnDenied((context) => (context as unknown as GraphqlExecutionContext).getInfo().fieldName !== 'adminOnly'),
    );
    const result = await app.execute({ query: 'mutation { adminOnly }', contextValue: signedIn('u3') });
    expect(result.errors?.[0]?.message).toBe('Forbidden');
    const [event] = store.all();
    expect(event!.action).toBe('adminOnly');
    expect(event!.outcome).toBe(AuditOutcome.DENIED);
    expect(event!.actor.id).toBe('u3');
  });

  it('uses the enrich hook and survives it throwing', async () => {
    let calls = 0;
    const { app, store } = await boot({
      enrich: (input) => {
        calls += 1;
        if (calls === 2) throw new Error('lookup failed');
        return { ...input, scope: { id: 'from-enrich' } };
      },
    });
    await app.execute({ query: 'mutation { adminOnly }' });
    await app.execute({ query: 'mutation { adminOnly }' });
    const scopes = store.all().map((event) => event.scope?.id);
    expect(scopes.sort()).toEqual(['from-enrich', undefined].sort());
  });
});
