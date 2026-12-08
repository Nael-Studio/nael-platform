import { SseResponse } from '@nl-framework/http';
import { errorResponse, jsonResponse, type DevtoolsPanel } from '../types';
import { TemporalSwarmMonitor, type SwarmReportSource, type SwarmTemporalClient } from './monitor';

/** What the panel needs from `@nl-framework/temporal` (loaded dynamically: it is an optional peer). */
interface TemporalPackage {
  TemporalClient: unknown;
  inProcessWorkerReports?: SwarmReportSource;
}

const loadTemporalPackage = async (): Promise<TemporalPackage | undefined> => {
  try {
    return (await import('@nl-framework/temporal')) as unknown as TemporalPackage;
  } catch {
    return undefined;
  }
};

const MAX_WORKFLOWS = 50;

/** The SDK wraps gRPC failures ("Failed to list workflows"); the server's reason is on `cause`. */
const describeError = (error: unknown): string => {
  const message = error instanceof Error ? error.message : String(error);
  const cause = error instanceof Error ? (error as { cause?: unknown }).cause : undefined;
  const detail = cause instanceof Error ? cause.message : undefined;
  return detail && detail !== message ? `${message}: ${detail}` : message;
};

/**
 * Temporal swarm: workers grouped by host, task-queue backlog and recent
 * workflows. Not mounted when `@nl-framework/temporal` is not installed, or
 * when the app has neither a `TemporalClient` nor a configured report source.
 * All routes are GET.
 */
export const temporalPanel: DevtoolsPanel = {
  id: 'temporal',
  title: 'Temporal',
  risk: 'safe',
  mount: async ({ api, basePath, options }) => {
    const pkg = await loadTemporalPackage();
    if (!pkg) return false;

    let client: SwarmTemporalClient | undefined;
    try {
      client = (await api.resolve(pkg.TemporalClient as never)) as SwarmTemporalClient | undefined;
    } catch {
      client = undefined;
    }
    const explicitSource = options.temporal.reportSource;
    if (!client && !explicitSource) return false;

    const monitor = new TemporalSwarmMonitor({
      client,
      source: explicitSource ?? pkg.inProcessWorkerReports,
      options: options.temporal,
    });

    api.registerRoute('GET', `${basePath}/api/temporal`, async () =>
      jsonResponse(await monitor.snapshot()),
    );

    api.registerRoute('GET', `${basePath}/api/temporal/workers/:identity`, async (ctx) => {
      const identity = ctx.params?.identity ? decodeURIComponent(ctx.params.identity) : '';
      const found = identity ? await monitor.getWorker(identity) : undefined;
      return found ? jsonResponse(found) : errorResponse('Worker not found', 404);
    });

    if (options.temporal.listWorkflows) {
      api.registerRoute('GET', `${basePath}/api/temporal/workflows`, async (ctx) => {
        const queue = ctx.query.get('queue') ?? '';
        const requested = Number(ctx.query.get('limit'));
        const limit =
          Number.isFinite(requested) && requested > 0
            ? Math.min(Math.floor(requested), MAX_WORKFLOWS)
            : 20;
        try {
          const workflows = await monitor.listWorkflows(queue, limit);
          // Only queue names the panel already knows are accepted, never free text.
          if (!workflows) return errorResponse('Unknown task queue', 404);
          return jsonResponse({ queue, workflows });
        } catch (error) {
          api.logger.warn(`[devtools] temporal workflow list failed: ${describeError(error)}`);
          return errorResponse('Failed to list workflows', 502);
        }
      });
    }

    api.registerRoute('GET', `${basePath}/api/temporal/stream`, () =>
      new SseResponse((emit) => {
        const unsubscribe = monitor.subscribe((snapshot) =>
          emit({ event: 'temporal', data: snapshot }),
        );
        void monitor
          .snapshot()
          .then((snapshot) => emit({ event: 'temporal', data: snapshot }))
          .catch(() => undefined);
        return unsubscribe;
      }).toResponse(),
    );
  },
};
