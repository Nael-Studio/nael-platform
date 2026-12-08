import 'reflect-metadata';

export {
  Test,
  TestingModule,
  TestingModuleBuilder,
  OverrideBuilder,
  type TestingModuleMetadata,
  type OverrideFactoryOptions,
  type MicroserviceHarnessOptions,
} from './testing-module';
export {
  HttpTestClient,
  type JsonRequestInit,
  type JsonResponse,
} from './http-test-client';
export { GraphqlTestClient } from './graphql-test-client';
export { MicroserviceHarness, InMemoryTransport } from './microservice-harness';
export {
  InMemoryRepository,
  createInMemoryRepository,
  type InMemoryFilter,
  type InMemoryFindOptions,
  type InMemoryRepositoryOptions,
  type InMemoryAggregateHandler,
  type InMemoryAggregateOptions,
  type InMemoryBulkUpsertResult,
  type InMemoryPaginateOptions,
  type InMemoryPaginatedResult,
} from './in-memory-repository';
export {
  createFakeFetch,
  installFakeFetch,
  restoreFetch,
  withFakeFetch,
  withInstantTimers,
  type FakeFetch,
  type FakeFetchReply,
  type FakeFetchRequest,
  type FakeFetchResponse,
  type FakeFetchRoute,
  type FakeFetchUrlMatcher,
  type InstalledFakeFetch,
} from './fake-fetch';
