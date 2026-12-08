import { DEFAULT_BASE_PATH, DEFAULT_DASHBOARD_TITLE } from './constants';
import type {
  DevtoolsPanelId,
  DevtoolsProfile,
  DevtoolsTemporalOptions,
  NaelDevtoolsOptions,
  NormalizedDevtoolsOptions,
  NormalizedTemporalOptions,
} from './interfaces/options';

/** Every panel, in dashboard tab order. */
export const DEVTOOLS_PANEL_IDS: readonly DevtoolsPanelId[] = [
  'performance',
  'requests',
  'orm',
  'errors',
  'logs',
  'graph',
  'models',
  'routes',
  'cache',
  'scheduler',
  'temporal',
  'boot',
  'config',
];

/** Panels that can show sensitive text or data; refused in production without `allowSensitiveInProduction`. */
export const SENSITIVE_PANELS: readonly DevtoolsPanelId[] = ['logs', 'config', 'models'];

interface ProfileDefaults {
  panels: readonly DevtoolsPanelId[];
  readOnly: boolean;
  sampleRate: number;
}

export const PROFILE_DEFAULTS: Readonly<Record<DevtoolsProfile, ProfileDefaults>> = {
  development: { panels: DEVTOOLS_PANEL_IDS, readOnly: false, sampleRate: 1 },
  staging: {
    panels: DEVTOOLS_PANEL_IDS.filter((id) => id !== 'models'),
    readOnly: false,
    sampleRate: 0.25,
  },
  production: {
    panels: ['performance', 'graph', 'routes', 'boot', 'errors', 'temporal'],
    readOnly: true,
    sampleRate: 0.05,
  },
};

const PROFILES = new Set<DevtoolsProfile>(['development', 'staging', 'production']);

/** The profile `NODE_ENV` implies when none is given. */
export const profileFromEnvironment = (nodeEnv = process.env.NODE_ENV): DevtoolsProfile => {
  const env = (nodeEnv ?? '').toLowerCase();
  if (env === 'production') return 'production';
  if (env === 'staging') return 'staging';
  return 'development';
};

const clampRate = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : fallback;

/** Drop trailing `/` characters with a linear scan (no regex backtracking on long inputs). */
const stripTrailingSlashes = (value: string): string => {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return value.slice(0, end);
};

const normalizeTemporal = (
  options: DevtoolsTemporalOptions | undefined,
  profile: DevtoolsProfile,
): NormalizedTemporalOptions => ({
  taskQueues: [
    ...new Set(
      (options?.taskQueues ?? [])
        .filter((q) => typeof q === 'string' && q.trim())
        .map((q) => q.trim()),
    ),
  ],
  pollIntervalMs: Math.max(2000, positiveInt(options?.pollIntervalMs, 5000)),
  staleAfterMs: positiveInt(options?.staleAfterMs, 60_000),
  listWorkflows: options?.listWorkflows ?? profile !== 'production',
  uiUrl: stripTrailingSlashes(options?.uiUrl?.trim() ?? '') || undefined,
  reportSource: options?.reportSource,
});

const normalizeBasePath = (basePath?: string): string => {
  if (!basePath) {
    return DEFAULT_BASE_PATH;
  }
  const trimmed = basePath.trim();
  if (!trimmed || trimmed === '/') {
    return DEFAULT_BASE_PATH;
  }
  const withLeading = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  // strip any trailing slash so `${basePath}/api/...` composes cleanly
  return withLeading.endsWith('/') ? withLeading.slice(0, -1) : withLeading;
};

const positiveInt = (value: number | undefined, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;

export const normalizeDevtoolsOptions = (
  options: NaelDevtoolsOptions = {},
): NormalizedDevtoolsOptions => {
  const profile =
    options.profile && PROFILES.has(options.profile) ? options.profile : profileFromEnvironment();
  const defaults = PROFILE_DEFAULTS[profile];
  const panels = {} as Record<DevtoolsPanelId, boolean>;
  for (const id of DEVTOOLS_PANEL_IDS) {
    const override = options.panels?.[id];
    panels[id] = typeof override === 'boolean' ? override : defaults.panels.includes(id);
  }
  return {
    enabled: options.enabled ?? false,
    allowInProduction: options.allowInProduction ?? false,
    allowRemote: options.allowRemote ?? false,
    basePath: normalizeBasePath(options.basePath),
    title: options.title?.trim() || DEFAULT_DASHBOARD_TITLE,
    maxSamples: positiveInt(options.maxSamples, 2000),
    streamIntervalMs: positiveInt(options.streamIntervalMs, 2000),
    bufferSizes: options.bufferSizes ?? {},
    redactKeys: (options.redactKeys ?? []).filter(
      (key) => typeof key === 'string' && key.trim().length > 0,
    ),
    sampleDocuments: options.sampleDocuments ?? false,
    profile,
    panels,
    readOnly: options.readOnly ?? defaults.readOnly,
    sampleRate: clampRate(options.sampleRate, defaults.sampleRate),
    allowSensitiveInProduction: options.allowSensitiveInProduction ?? false,
    temporal: normalizeTemporal(options.temporal, profile),
  };
};

export const isProductionEnvironment = (): boolean =>
  (process.env.NODE_ENV ?? '').toLowerCase() === 'production';

export interface GuardDecision {
  armed: boolean;
  reason?: string;
}

/**
 * Decide whether the dashboard may arm. Fail-safe: disabled by default, and
 * blocked in production unless `allowInProduction` is explicitly set. This is
 * the single authoritative gate — the route registrar consults it before
 * mounting anything.
 */
export const evaluateGuard = (options: NormalizedDevtoolsOptions): GuardDecision => {
  if (!options.enabled) {
    return { armed: false, reason: 'disabled (enabled: false)' };
  }
  if (isProductionEnvironment() && !options.allowInProduction) {
    return {
      armed: false,
      reason: 'blocked in production (NODE_ENV=production and allowInProduction is not set)',
    };
  }
  return { armed: true };
};

export interface ProductionLimits {
  options: NormalizedDevtoolsOptions;
  /** One message per limit applied, for a startup warning. */
  notes: string[];
}

/**
 * Apply the limits that hold whenever the dashboard is armed with
 * `NODE_ENV=production`: read-only is forced on, and the sensitive panels
 * (`logs`, `config`, `models`) are refused unless `allowSensitiveInProduction`
 * is set. Outside production the options pass through unchanged. Pure.
 */
export const applyProductionLimits = (
  options: NormalizedDevtoolsOptions,
  production = isProductionEnvironment(),
): ProductionLimits => {
  if (!production) {
    return { options, notes: [] };
  }
  const notes: string[] = [];
  const panels = { ...options.panels };
  if (!options.readOnly) {
    notes.push('readOnly forced on in production (readOnly: false is ignored)');
  }
  for (const id of SENSITIVE_PANELS) {
    if (!panels[id]) continue;
    if (options.allowSensitiveInProduction) {
      notes.push(`sensitive panel "${id}" enabled in production via allowSensitiveInProduction`);
    } else {
      panels[id] = false;
      notes.push(
        `sensitive panel "${id}" refused in production (set allowSensitiveInProduction to allow it)`,
      );
    }
  }
  return { options: { ...options, readOnly: true, panels }, notes };
};
