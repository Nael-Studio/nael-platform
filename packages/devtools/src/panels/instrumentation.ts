import { registerCacheObserver } from '@nl-framework/core';
import { LoggerFactory } from '@nl-framework/logger';
import { registerQueryObserver } from '@nl-framework/orm';
import {
  mountCacheRoutes,
  mountExceptionRoutes,
  mountLogRoutes,
  mountQueryRoutes,
  mountRequestRoutes,
} from '../http/api-routes';
import {
  DevtoolsLoggerTransport,
  createCacheObserver,
  createOrmQueryObserver,
  installGraphqlInstrumentation,
  installRequestInstrumentation,
} from '../instrumentation';
import type { DevtoolsBus } from '../instrumentation/bus';
import { getMetricsCollector } from '../metrics/collector';
import { installMetricsInterceptors } from '../metrics/interceptors';
import { createMetricsSseResponse } from '../metrics/sse';
import { getRuntimeSampler } from '../metrics/runtime';
import { jsonResponse, type DevtoolsPanel } from './types';

/**
 * The HTTP + GraphQL request interceptors feed both the request inspector and
 * the error explorer (they emit `request:*`, `step` and `exception`). Both
 * installers are idempotent.
 */
const ensureRequestInterceptors = (bus: DevtoolsBus): void => {
  installRequestInstrumentation(bus);
  installGraphqlInstrumentation(bus);
};

export const performancePanel: DevtoolsPanel = {
  id: 'performance',
  title: 'Performance',
  risk: 'safe',
  mount: ({ api, basePath, options }) => {
    const collector = getMetricsCollector();
    collector.configure(options.maxSamples);
    installMetricsInterceptors();
    api.registerRoute('GET', `${basePath}/api/metrics`, () =>
      jsonResponse(collector.snapshot(Date.now())),
    );
    api.registerRoute('GET', `${basePath}/api/metrics/stream`, () =>
      createMetricsSseResponse(collector, options.streamIntervalMs),
    );
    const runtime = getRuntimeSampler();
    runtime.start();
    api.registerRoute('GET', `${basePath}/api/runtime`, () => jsonResponse(runtime.snapshot()));
  },
};

export const requestsPanel: DevtoolsPanel = {
  id: 'requests',
  title: 'Requests',
  risk: 'sampled',
  events: ['request:start', 'request:end', 'step'],
  mount: ({ api, basePath, bus }) => {
    ensureRequestInterceptors(bus);
    mountRequestRoutes(api, basePath, bus);
  },
};

export const ormPanel: DevtoolsPanel = {
  id: 'orm',
  title: 'ORM queries',
  risk: 'sampled',
  events: ['orm:query'],
  mount: ({ api, basePath, bus }) => {
    registerQueryObserver(createOrmQueryObserver(bus));
    mountQueryRoutes(api, basePath, bus);
  },
};

export const errorsPanel: DevtoolsPanel = {
  id: 'errors',
  title: 'Errors',
  risk: 'safe',
  events: ['exception'],
  mount: ({ api, basePath, bus }) => {
    ensureRequestInterceptors(bus);
    mountExceptionRoutes(api, basePath, bus);
  },
};

export const logsPanel: DevtoolsPanel = {
  id: 'logs',
  title: 'Logs',
  risk: 'sensitive',
  events: ['log'],
  mount: async ({ api, basePath, bus }) => {
    // Mirror ALL application logs into the bus by attaching to the LoggerFactory
    // (retro-applies to loggers already created at bootstrap).
    try {
      const loggerFactory = await api.resolve<LoggerFactory>(LoggerFactory);
      loggerFactory.addGlobalTransport(new DevtoolsLoggerTransport(bus));
    } catch {
      // LoggerFactory not resolvable in this context — the log tail stays empty.
    }
    mountLogRoutes(api, basePath, bus);
  },
};

export const cachePanel: DevtoolsPanel = {
  id: 'cache',
  title: 'Cache',
  risk: 'writes',
  events: ['cache'],
  mount: ({ api, basePath, bus }) => {
    registerCacheObserver(createCacheObserver(bus));
    mountCacheRoutes(api, basePath, bus);
  },
};
