import type { HttpRouteRegistrationApi } from '@nl-framework/http';
import type { DevtoolsPanelId, NormalizedDevtoolsOptions } from '../interfaces/options';
import type { DevtoolsBus, DevtoolsEventType } from '../instrumentation/bus';

/** How much a panel can expose; shown on the dashboard and in `/api/panels`. */
export type DevtoolsPanelRisk = 'safe' | 'sampled' | 'sensitive' | 'data' | 'writes';

export interface PanelMountContext {
  /** Already wrapped with the access check and the read-only filter. */
  api: HttpRouteRegistrationApi;
  options: NormalizedDevtoolsOptions;
  basePath: string;
  bus: DevtoolsBus;
}

export interface DevtoolsPanel {
  id: DevtoolsPanelId;
  /** Dashboard tab label. */
  title: string;
  risk: DevtoolsPanelRisk;
  /** Bus event types this panel reads; only the enabled panels' types are recorded. */
  events?: readonly DevtoolsEventType[];
  /**
   * Register the panel's routes and install its observers. Return `false` when
   * it cannot run in this app (an optional integration is missing): it is then
   * left out of `/api/panels` and its tab is not shown.
   */
  mount(context: PanelMountContext): boolean | void | Promise<boolean | void>;
}

export interface MountedPanelInfo {
  id: DevtoolsPanelId;
  title: string;
  risk: DevtoolsPanelRisk;
}

export const jsonResponse = (payload: unknown, status = 200): Response =>
  new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

export const errorResponse = (message: string, status: number): Response =>
  jsonResponse({ message }, status);
