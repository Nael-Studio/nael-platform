import { registerHttpRouteRegistrar, type HttpRouteRegistrationApi } from '@nl-framework/http';
import { DEVTOOLS_OPTIONS } from '../constants';
import type { NormalizedDevtoolsOptions } from '../interfaces/options';
import { DEVTOOLS_PANEL_IDS, applyProductionLimits, evaluateGuard } from '../options';
import { createInstrumentationSseResponse, getDevtoolsBus } from '../instrumentation';
import type { DevtoolsEventType } from '../instrumentation/bus';
import { BUILT_IN_PANELS, type DevtoolsPanel, type MountedPanelInfo } from '../panels';
import { jsonResponse } from '../panels/types';
import { renderDashboardHtml } from './dashboard-html';
import { withDevtoolsAccess, withReadOnly } from './access';

let registered = false;

/** Look up a panel implementation by id (built-ins plus optional integrations). */
const resolvePanel = (id: string): DevtoolsPanel | undefined =>
  BUILT_IN_PANELS[id as keyof typeof BUILT_IN_PANELS];

const mountRoutes = async (rawApi: HttpRouteRegistrationApi): Promise<void> => {
  let resolvedOptions: NormalizedDevtoolsOptions;
  try {
    resolvedOptions = await rawApi.resolve<NormalizedDevtoolsOptions>(DEVTOOLS_OPTIONS);
  } catch {
    // Options provider absent — the module was not actually installed. Nothing to mount.
    return;
  }

  // Every devtools route goes through the loopback/Host/CSRF access check.
  const accessApi = withDevtoolsAccess(rawApi, { allowRemote: resolvedOptions.allowRemote });

  const decision = evaluateGuard(resolvedOptions);
  if (!decision.armed) {
    accessApi.logger.info(`[devtools] dashboard not mounted: ${decision.reason}`);
    return;
  }

  if (resolvedOptions.allowInProduction) {
    accessApi.logger.warn(
      '[devtools] dashboard armed in PRODUCTION via allowInProduction — this exposes internal system introspection. Disable it for real production traffic.',
    );
  }

  // Production caps (read-only forced, sensitive panels need a second key).
  const { options, notes } = applyProductionLimits(resolvedOptions);
  for (const note of notes) {
    accessApi.logger.warn(`[devtools] ${note}`);
  }

  // Read-only drops state-changing routes before they are registered.
  const api = withReadOnly(accessApi, options.readOnly);
  const { basePath } = options;
  const bus = getDevtoolsBus();
  bus.configure(options.bufferSizes);

  const mounted: MountedPanelInfo[] = [];
  const capture = new Set<DevtoolsEventType>();
  for (const id of DEVTOOLS_PANEL_IDS) {
    if (!options.panels[id]) continue;
    const panel = resolvePanel(id);
    if (!panel) continue;
    try {
      const result = await panel.mount({ api, options, basePath, bus });
      if (result === false) continue;
    } catch (error) {
      api.logger.warn(
        `[devtools] panel "${id}" failed to mount: ${error instanceof Error ? error.message : String(error)}`,
      );
      continue;
    }
    mounted.push({ id: panel.id, title: panel.title, risk: panel.risk });
    for (const type of panel.events ?? []) capture.add(type);
  }

  // Arm the instrumentation bus only for what the mounted panels read. Until
  // this point `DevtoolsBus.emit` is a no-op.
  if (capture.size > 0) {
    bus.setCapture(capture);
    bus.setSampleRate(options.sampleRate);
    bus.arm();
    api.registerRoute('GET', `${basePath}/api/events/stream`, () =>
      createInstrumentationSseResponse(bus),
    );
  }

  const panelsPayload = {
    profile: options.profile,
    readOnly: options.readOnly,
    sampleRate: options.sampleRate,
    panels: mounted,
  };
  api.registerRoute(
    'GET',
    basePath,
    () =>
      new Response(renderDashboardHtml({ basePath, title: options.title }), {
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
      }),
  );
  api.registerRoute('GET', `${basePath}/api/panels`, () => jsonResponse(panelsPayload));

  api.logger.info(
    `[devtools] dashboard mounted at ${basePath} (profile ${options.profile}${options.readOnly ? ', read-only' : ''}; panels: ${mounted.map((p) => p.id).join(', ') || 'none'})`,
  );
};

/**
 * Register the devtools route registrar once (idempotent). The authoritative
 * enable/disable + production guard runs inside, at mount time, so it holds for
 * both `forRoot` and `forRootAsync` regardless of when options resolve.
 */
export const ensureDevtoolsIntegration = (): void => {
  if (registered) {
    return;
  }
  registered = true;
  registerHttpRouteRegistrar(mountRoutes);
};

/** Test-only: reset the idempotent registration flag. */
export const resetDevtoolsIntegrationForTests = (): void => {
  registered = false;
};
