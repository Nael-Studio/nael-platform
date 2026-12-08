import 'reflect-metadata';
import { SetMetadata, type CustomDecorator } from '@nl-framework/core';
import { FEATURE_EXEMPT_METADATA_KEY, REQUIRE_FEATURE_METADATA_KEY } from './constants';

/**
 * Marks a controller/resolver class, or one handler, as belonging to a
 * switchable feature. `FeatureGuard` (global, or via `@UseGuards`) enforces it.
 *
 * A handler-level key replaces the class-level one. Prefer the class level: a
 * handler added later then inherits the gate instead of shipping ungated.
 *
 * ```ts
 * @Controller('/reports')
 * @RequireFeature('reports')
 * class ReportsController {}
 * ```
 */
export const RequireFeature = (key: string): CustomDecorator => {
  if (!key || typeof key !== 'string') {
    throw new Error('@RequireFeature requires a non-empty feature key');
  }
  return SetMetadata(REQUIRE_FEATURE_METADATA_KEY, key);
};

/**
 * Opts a handler (or a whole class) out of its feature gate, e.g. for machine
 * callers such as worker callbacks or ingest webhooks that should keep working
 * while the feature is hidden from people.
 */
export const FeatureExempt = (): CustomDecorator => SetMetadata(FEATURE_EXEMPT_METADATA_KEY, true);

/** The class and its prototype: method metadata lives on `(prototype, name)`. */
const metadataTargets = (target: object): object[] => {
  const targets: object[] = [target];
  if (typeof target === 'function' && (target as { prototype?: object }).prototype) {
    targets.push((target as { prototype: object }).prototype);
  }
  return targets;
};

const read = <T>(key: symbol, targets: object[], handlerName?: string | symbol): T | undefined => {
  for (const candidate of targets) {
    const value = (
      handlerName === undefined
        ? Reflect.getMetadata(key, candidate)
        : Reflect.getMetadata(key, candidate, handlerName)
    ) as T | undefined;
    if (value !== undefined) return value;
  }
  return undefined;
};

/**
 * The feature a handler requires, or `undefined` when it is ungated or exempt.
 * Whatever the handler declares (`@RequireFeature` or `@FeatureExempt`) wins
 * over the class; within one level, exemption wins.
 */
export const getRequiredFeature = (
  target: object | undefined,
  handlerName?: string | symbol,
): string | undefined => {
  if (!target) return undefined;
  const targets = metadataTargets(target);

  if (handlerName !== undefined) {
    if (read<boolean>(FEATURE_EXEMPT_METADATA_KEY, targets, handlerName)) return undefined;
    const feature = read<string>(REQUIRE_FEATURE_METADATA_KEY, targets, handlerName);
    if (feature !== undefined) return feature;
  }

  if (read<boolean>(FEATURE_EXEMPT_METADATA_KEY, targets)) return undefined;
  return read<string>(REQUIRE_FEATURE_METADATA_KEY, targets);
};
