import type { DevtoolsPanelId } from '../interfaces/options';
import {
  cachePanel,
  errorsPanel,
  logsPanel,
  ormPanel,
  performancePanel,
  requestsPanel,
} from './instrumentation';
import {
  bootPanel,
  configPanel,
  graphPanel,
  modelsPanel,
  routesPanel,
  schedulerPanel,
} from './introspection';
import { temporalPanel } from './temporal/panel';
import type { DevtoolsPanel } from './types';

/** Built-in panels by id. Mount order (and tab order) follows `DEVTOOLS_PANEL_IDS`. */
export const BUILT_IN_PANELS: Partial<Record<DevtoolsPanelId, DevtoolsPanel>> = {
  performance: performancePanel,
  requests: requestsPanel,
  orm: ormPanel,
  errors: errorsPanel,
  logs: logsPanel,
  graph: graphPanel,
  models: modelsPanel,
  routes: routesPanel,
  cache: cachePanel,
  scheduler: schedulerPanel,
  temporal: temporalPanel,
  boot: bootPanel,
  config: configPanel,
};

export type {
  DevtoolsPanel,
  DevtoolsPanelRisk,
  MountedPanelInfo,
  PanelMountContext,
} from './types';
