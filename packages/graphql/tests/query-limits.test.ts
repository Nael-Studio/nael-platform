import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { createClient } from 'graphql-ws';
import { Module } from '@nl-framework/core';
import { GraphqlMetadataStorage } from '../src/internal/metadata';
import { ObjectType } from '../src/decorators/object-type';
import { Field } from '../src/decorators/field';
import { Resolver, Query } from '../src/decorators/resolver';
import { InMemoryPubSub } from '../src/subscriptions/pubsub';
import {
  createGraphqlApplication,
  type GraphqlApplication,
  type GraphqlServerOptions,
} from '../src/application';

const buildModule = () => {
  @ObjectType()
  class Node {
    @Field()
    id!: string;

    @Field(() => Node, { nullable: true })
    child?: Node;
  }

  /** An endlessly nested node, materialised lazily as fields are read. */
  const makeNode = (id: string): Node =>
    ({
      id,
      get child() {
        return makeNode(`${id}.c`);
      },
    }) as Node;

  @Resolver(() => Node)
  class NodeResolver {
    @Query(() => Node)
    root(): Node {
      return makeNode('root');
    }
  }

  @Module({ resolvers: [NodeResolver] })
  class NodeModule {}

  return NodeModule;
};

/** `{ root { child { ... { id } } } }` whose deepest field sits at depth `levels` (>= 2). */
const nested = (levels: number): string => {
  let selection = 'id';
  for (let i = 2; i < levels; i += 1) {
    selection = `child { ${selection} }`;
  }
  return `{ root { ${selection} } }`;
};

const aliased = (count: number): string =>
  `{ ${Array.from({ length: count }, (_, i) => `a${i}: root { id }`).join(' ')} }`;

const INTROSPECTION = '{ __schema { queryType { name } } }';

describe('GraphQL query limits over HTTP', () => {
  let app: GraphqlApplication | undefined;

  beforeEach(() => GraphqlMetadataStorage.get().clear());
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  const create = (options: Partial<GraphqlServerOptions> = {}) =>
    createGraphqlApplication(buildModule(), { path: '/graphql', ...options });

  it('allows queries within the default depth and rejects deeper ones', async () => {
    app = await create();
    expect((await app.execute({ query: nested(15) })).errors).toBeUndefined();

    const deep = await app.execute({ query: nested(16) });
    expect(deep.errors?.[0]?.message).toMatch(/maximum query depth of 15/);
  });

  it('counts depth through fragments', async () => {
    app = await create({ maxDepth: 3 });
    const result = await app.execute({
      query: `query { root { ...A } } fragment A on Node { child { ...B } } fragment B on Node { child { id } }`,
    });
    expect(result.errors?.[0]?.message).toMatch(/maximum query depth of 3/);
  });

  it('rejects documents with too many aliases', async () => {
    app = await create({ maxAliases: 5 });
    expect((await app.execute({ query: aliased(5) })).errors).toBeUndefined();
    expect((await app.execute({ query: aliased(6) })).errors?.[0]?.message).toMatch(/maximum of 5 aliased/);
  });

  it('can disable the limits', async () => {
    app = await create({ maxDepth: false, maxAliases: false });
    expect((await app.execute({ query: nested(40) })).errors).toBeUndefined();
    expect((await app.execute({ query: aliased(100) })).errors).toBeUndefined();
  });

  it('honours introspection: false', async () => {
    app = await create({ introspection: false });
    const result = await app.execute({ query: INTROSPECTION });
    expect(result.errors?.[0]?.message).toMatch(/introspection/i);
  });
});

describe('GraphQL query limits over WebSocket', () => {
  let app: GraphqlApplication | undefined;
  let port = 0;

  beforeEach(() => GraphqlMetadataStorage.get().clear());
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  const start = async (options: Partial<GraphqlServerOptions> = {}) => {
    app = await createGraphqlApplication(buildModule(), {
      path: '/graphql',
      pubsub: new InMemoryPubSub(),
      // These run queries over the socket to exercise validation, so allow them.
      subscriptions: { operations: 'all' },
      ...options,
    });
    port = Number(new URL((await app.listen(0)).url).port);
  };

  /** Run one operation over graphql-ws and return its errors (or none). */
  const runWs = async (query: string): Promise<string[]> => {
    const client = createClient({ url: `ws://localhost:${port}/graphql`, lazy: false, retryAttempts: 0 });
    try {
      return await new Promise<string[]>((resolve) => {
        const errors: string[] = [];
        client.subscribe(
          { query },
          {
            next: (result) => {
              for (const error of result.errors ?? []) errors.push(error.message);
            },
            error: (error) => {
              const list = Array.isArray(error) ? error : [error];
              resolve(list.map((entry: { message?: string }) => entry.message ?? String(entry)));
            },
            complete: () => resolve(errors),
          },
        );
      });
    } finally {
      await client.dispose();
    }
  };

  it('applies the depth limit to WebSocket operations', async () => {
    await start({ maxDepth: 3 });
    expect(await runWs(nested(3))).toEqual([]);
    expect((await runWs(nested(4))).join(' ')).toMatch(/maximum query depth of 3/);
  });

  it('applies introspection: false to WebSocket operations', async () => {
    await start({ introspection: false });
    expect((await runWs(INTROSPECTION)).join(' ')).toMatch(/introspection/i);
  });
});
