import { ConfigService, DiscoveryService, getBootReport } from '@nl-framework/core';
import type { HttpRouteRegistrationApi } from '@nl-framework/http';
import { Logger } from '@nl-framework/logger';
import { getConnectionToken, type DocumentClass, type MongoConnection } from '@nl-framework/orm';
import { buildConfigTree } from '../introspection/config';
import { buildSystemGraph } from '../introspection/graph';
import {
  buildModelCatalog,
  findModelByName,
  readModelStats,
  sampleModelSchema,
} from '../introspection/models';
import { buildRouteCatalog } from '../introspection/routes';
import { buildSchedulerReport } from '../introspection/scheduler';
import { errorResponse, jsonResponse, type DevtoolsPanel } from './types';

const logger = new Logger({ context: 'devtools:panels' });

const resolveDiscovery = (api: HttpRouteRegistrationApi): Promise<DiscoveryService> =>
  api.resolve(DiscoveryService);

export const graphPanel: DevtoolsPanel = {
  id: 'graph',
  title: 'Dependency graph',
  risk: 'safe',
  mount: async ({ api, basePath }) => {
    const discovery = await resolveDiscovery(api);
    api.registerRoute('GET', `${basePath}/api/graph`, () =>
      jsonResponse(buildSystemGraph(discovery)),
    );
  },
};

export const routesPanel: DevtoolsPanel = {
  id: 'routes',
  title: 'Routes',
  risk: 'safe',
  mount: async ({ api, basePath }) => {
    const discovery = await resolveDiscovery(api);
    api.registerRoute('GET', `${basePath}/api/routes`, () =>
      jsonResponse(buildRouteCatalog(discovery)),
    );
  },
};

export const bootPanel: DevtoolsPanel = {
  id: 'boot',
  title: 'Boot',
  risk: 'safe',
  mount: ({ api, basePath }) => {
    api.registerRoute('GET', `${basePath}/api/boot`, () => jsonResponse(getBootReport()));
  },
};

export const configPanel: DevtoolsPanel = {
  id: 'config',
  title: 'Config',
  risk: 'sensitive',
  mount: async ({ api, basePath, options }) => {
    // ConfigService is optional — apps without ConfigModule get an empty panel.
    let configService: ConfigService | undefined;
    try {
      configService = await api.resolve<ConfigService>(ConfigService);
    } catch {
      configService = undefined;
    }
    api.registerRoute('GET', `${basePath}/api/config`, () =>
      jsonResponse(buildConfigTree(configService?.all(), { redactKeys: options.redactKeys })),
    );
  },
};

/**
 * Shared guard for the opt-in per-model endpoints: verify sampling is enabled,
 * a connection resolved, and the model exists, then run `fn` and shape errors.
 */
const withModel = async (
  name: string | undefined,
  connection: MongoConnection | undefined,
  enabled: boolean,
  fn: (
    connection: MongoConnection,
    model: { target: DocumentClass; collection: string },
  ) => Promise<unknown>,
): Promise<Response> => {
  if (!enabled) {
    return jsonResponse({ enabled: false });
  }
  if (!connection) {
    return errorResponse('No ORM connection available', 404);
  }
  if (!name) {
    return errorResponse('Missing model name', 400);
  }
  const model = findModelByName(name);
  if (!model) {
    return errorResponse(`Unknown model "${name}"`, 404);
  }
  try {
    return jsonResponse({ enabled: true, ...((await fn(connection, model)) as object) });
  } catch (error) {
    logger.error('Failed to resolve model devtools request', error);
    return errorResponse('Internal server error', 500);
  }
};

export const modelsPanel: DevtoolsPanel = {
  id: 'models',
  title: 'Data models',
  risk: 'data',
  mount: async ({ api, basePath, options }) => {
    // Default ORM connection, resolved only when document sampling is opted in.
    let ormConnection: MongoConnection | undefined;
    if (options.sampleDocuments) {
      try {
        ormConnection = await api.resolve<MongoConnection>(getConnectionToken());
      } catch {
        ormConnection = undefined;
      }
    }
    api.registerRoute('GET', `${basePath}/api/models`, () => jsonResponse(buildModelCatalog()));
    api.registerRoute('GET', `${basePath}/api/models/:name/sample`, async (ctx) =>
      withModel(ctx.params?.name, ormConnection, options.sampleDocuments, (connection, model) =>
        sampleModelSchema(connection, model.target, model.collection),
      ),
    );
    api.registerRoute('GET', `${basePath}/api/models/:name/stats`, async (ctx) =>
      withModel(ctx.params?.name, ormConnection, options.sampleDocuments, (connection, model) =>
        readModelStats(connection, model.target, model.collection),
      ),
    );
  },
};

interface ResolvedScheduler {
  registry?: import('@nl-framework/scheduler').SchedulerRegistry;
  service?: import('@nl-framework/scheduler').SchedulerService;
}

/**
 * Resolve the optional scheduler integration. The package is an optional peer:
 * if it isn't installed the dynamic import throws and we return an empty result,
 * so the Scheduler panel renders an empty state instead of a broken route.
 */
const resolveScheduler = async (api: HttpRouteRegistrationApi): Promise<ResolvedScheduler> => {
  try {
    const mod = await import('@nl-framework/scheduler');
    const result: ResolvedScheduler = {};
    try {
      result.registry = await api.resolve(mod.SchedulerRegistry);
    } catch {
      // Registry not provided (SchedulerModule not imported).
    }
    try {
      result.service = await api.resolve(mod.SchedulerService);
    } catch {
      // Service not provided.
    }
    return result;
  } catch {
    return {};
  }
};

export const schedulerPanel: DevtoolsPanel = {
  id: 'scheduler',
  title: 'Scheduler',
  risk: 'writes',
  mount: async ({ api, basePath }) => {
    const scheduler = await resolveScheduler(api);
    api.registerRoute('GET', `${basePath}/api/scheduler`, () =>
      jsonResponse(buildSchedulerReport(scheduler.registry?.getJobSnapshots())),
    );
    // Skipped by the read-only wrapper.
    api.registerRoute('POST', `${basePath}/api/scheduler/:job/run`, async (ctx) => {
      const job = ctx.params?.job;
      if (!scheduler.service) {
        return errorResponse('Scheduler not available', 404);
      }
      if (!job) {
        return errorResponse('Missing job id', 400);
      }
      try {
        await scheduler.service.triggerTask(decodeURIComponent(job));
        return jsonResponse({ triggered: job });
      } catch (error) {
        api.logger.warn(
          `[devtools] failed to trigger scheduler job "${job}": ${error instanceof Error ? error.message : String(error)}`,
        );
        return errorResponse('Failed to trigger job', 400);
      }
    });
  },
};
