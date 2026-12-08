import 'reflect-metadata';
import { Injectable, SetMetadata, type ClassType, type CustomDecorator, type Token } from '@nl-framework/core';
import { ACTIVITIES_METADATA_KEY, ACTIVITY_METADATA_KEY } from './constants';

/** A Temporal activity implementation. */
export type ActivityFunction = (...args: any[]) => any;
export type ActivityMap = Record<string, ActivityFunction>;

export interface ActivitiesOptions {
  /** Prefix prepended to every activity name of the class (e.g. `"billing."`). */
  prefix?: string;
}

export interface ActivityOptions {
  /** Register under this name instead of the method name. */
  name?: string;
}

/**
 * Mark a provider class whose methods are Temporal activities. The class is
 * made `@Injectable()`, so its constructor can inject any service from the
 * nl-framework container.
 *
 * Which methods are registered: if any method carries `@Activity()`, only
 * those; otherwise every public prototype method (names not starting with `_`).
 * Methods are bound to the resolved instance.
 *
 * @example
 * ```ts
 * @Activities()
 * export class GreetingActivities {
 *   constructor(private readonly users: UserService) {}
 *   async greet(id: string) { return `Hello ${(await this.users.find(id)).name}`; }
 * }
 * ```
 */
export const Activities = (options: ActivitiesOptions = {}): ClassDecorator =>
  ((target: object, context?: unknown) => {
    (Injectable() as CustomDecorator)(target as never, context as never);
    return (SetMetadata(ACTIVITIES_METADATA_KEY, options) as CustomDecorator)(
      target as never,
      context as never,
    );
  }) as ClassDecorator;

/** Mark (and optionally rename) one method of an `@Activities()` class as an activity. */
export const Activity = (nameOrOptions?: string | ActivityOptions): MethodDecorator => {
  const options: ActivityOptions =
    typeof nameOrOptions === 'string' ? { name: nameOrOptions } : (nameOrOptions ?? {});
  return SetMetadata(ACTIVITY_METADATA_KEY, options) as MethodDecorator;
};

/** `true` for classes decorated with `@Activities()`. */
export const isActivitiesClass = (value: unknown): value is ClassType =>
  typeof value === 'function' &&
  Reflect.getMetadata(ACTIVITIES_METADATA_KEY, value as object) !== undefined;

const prototypeMethods = (type: ClassType): string[] => {
  const names = new Set<string>();
  let proto: object | null = type.prototype;
  while (proto && proto !== Object.prototype) {
    for (const name of Object.getOwnPropertyNames(proto)) {
      if (name === 'constructor') continue;
      const descriptor = Object.getOwnPropertyDescriptor(proto, name);
      if (descriptor && typeof descriptor.value === 'function') names.add(name);
    }
    proto = Object.getPrototypeOf(proto);
  }
  return Array.from(names);
};

/**
 * The `name -> method name` map an `@Activities()` class contributes. Throws if
 * the class is not decorated.
 */
export const getActivityNames = (type: ClassType): Map<string, string> => {
  const classOptions = Reflect.getMetadata(ACTIVITIES_METADATA_KEY, type) as
    | ActivitiesOptions
    | undefined;
  if (!classOptions) {
    throw new Error(`${type.name || 'Anonymous class'} is not decorated with @Activities()`);
  }

  const methods = prototypeMethods(type);
  const explicit = new Map<string, ActivityOptions>();
  for (const method of methods) {
    const meta =
      (Reflect.getMetadata(ACTIVITY_METADATA_KEY, type.prototype, method) as ActivityOptions | undefined) ??
      (Reflect.getMetadata(ACTIVITY_METADATA_KEY, type.prototype[method]) as ActivityOptions | undefined);
    if (meta) explicit.set(method, meta);
  }

  const selected = explicit.size
    ? Array.from(explicit.keys())
    : methods.filter((name) => !name.startsWith('_'));

  const prefix = classOptions.prefix ?? '';
  const out = new Map<string, string>();
  for (const method of selected) {
    out.set(`${prefix}${explicit.get(method)?.name ?? method}`, method);
  }
  return out;
};

/** Anything that resolves providers — an `ApplicationContext`, `ModuleRef`, a test module, … */
export interface ActivityResolver {
  get<T>(token: Token<T>): Promise<T> | T;
}

export type ActivitySource = ActivityMap | ClassType | object;

/**
 * Merge plain activity functions, `@Activities()` classes (resolved through
 * `resolver`) and already-built instances of `@Activities()` classes into one
 * activity map for `Worker.create`. Duplicate names throw — a silent override
 * would route calls to the wrong implementation.
 */
export const collectActivities = async (
  sources: ActivitySource[],
  resolver?: ActivityResolver,
): Promise<ActivityMap> => {
  const out: ActivityMap = {};
  const owner = new Map<string, string>();

  const add = (name: string, fn: ActivityFunction, from: string) => {
    if (name in out) {
      throw new Error(
        `Duplicate Temporal activity "${name}" (from ${owner.get(name)} and ${from})`,
      );
    }
    out[name] = fn;
    owner.set(name, from);
  };

  for (const source of sources) {
    if (isActivitiesClass(source)) {
      if (!resolver) {
        throw new Error(
          `Cannot resolve @Activities() class ${source.name}: no application context was given`,
        );
      }
      const instance = (await resolver.get(source)) as Record<string, ActivityFunction>;
      for (const [name, method] of getActivityNames(source)) {
        add(name, instance[method]!.bind(instance), source.name);
      }
      continue;
    }

    const ctor = (source as { constructor?: unknown }).constructor;
    if (source && typeof source === 'object' && isActivitiesClass(ctor)) {
      const instance = source as Record<string, ActivityFunction>;
      for (const [name, method] of getActivityNames(ctor)) {
        add(name, instance[method]!.bind(instance), ctor.name);
      }
      continue;
    }

    if (typeof source === 'function') {
      throw new Error(
        `Activity source ${source.name || '(anonymous)'} is a function — pass plain activities as an object ({ ${source.name || 'fn'} }) or decorate the class with @Activities()`,
      );
    }

    for (const [name, fn] of Object.entries(source as Record<string, unknown>)) {
      if (typeof fn === 'function') add(name, fn as ActivityFunction, 'activity map');
    }
  }

  return out;
};
