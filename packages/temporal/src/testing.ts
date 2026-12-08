import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Where to read a worker's workflow exports from:
 * - a module namespace object (`await import('../worker/src/workflows')`) —
 *   exact, but evaluates the workflow code outside the sandbox;
 * - a path / `file://` URL to the workflows file or directory — parsed
 *   statically (no code is executed), following `export * from` / `export {…} from`.
 */
export type WorkflowsSource = string | URL | Record<string, unknown>;

const EXTENSIONS = ['.ts', '.mts', '.cts', '.tsx', '.js', '.mjs', '.cjs'];

const toPath = (source: string | URL): string =>
  source instanceof URL || source.startsWith('file://') ? fileURLToPath(source) : resolve(source);

const resolveModuleFile = (path: string): string | undefined => {
  if (existsSync(path) && statSync(path).isFile()) return path;
  // `./foo.js` written in TS sources usually means `./foo.ts`.
  const withoutJs = path.replace(/\.[cm]?js$/, '');
  for (const ext of EXTENSIONS) {
    if (existsSync(withoutJs + ext)) return withoutJs + ext;
  }
  if (existsSync(path) && statSync(path).isDirectory()) {
    for (const ext of EXTENSIONS) {
      const index = join(path, `index${ext}`);
      if (existsSync(index)) return index;
    }
  }
  return undefined;
};

const stripComments = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:"'`])\/\/.*$/gm, '$1');

const parseExports = (file: string, seen: Set<string>): Set<string> => {
  const names = new Set<string>();
  if (seen.has(file)) return names;
  seen.add(file);

  const source = stripComments(readFileSync(file, 'utf8'));
  const here = dirname(file);
  const follow = (specifier: string): Set<string> => {
    if (!specifier.startsWith('.')) return new Set();
    const target = resolveModuleFile(resolve(here, specifier));
    if (!target) {
      throw new Error(`Cannot resolve "${specifier}" re-exported from ${file}`);
    }
    return parseExports(target, seen);
  };

  // export (async) function name / export function* name
  for (const m of source.matchAll(/export\s+(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/g)) {
    names.add(m[1]!);
  }
  // export const name = (async) (...) => / function
  for (const m of source.matchAll(/export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g)) {
    names.add(m[1]!);
  }
  // export * from './x'
  for (const m of source.matchAll(/export\s+\*\s+from\s+['"]([^'"]+)['"]/g)) {
    for (const name of follow(m[1]!)) names.add(name);
  }
  // export { a, b as c } [from './x']
  for (const m of source.matchAll(/export\s+(type\s+)?\{([^}]*)\}(?:\s*from\s*['"]([^'"]+)['"])?/g)) {
    if (m[1]) continue; // export type { … }
    for (const part of m[2]!.split(',')) {
      const clause = part.trim();
      if (!clause || clause.startsWith('type ')) continue;
      const [, alias] = clause.split(/\s+as\s+/);
      const exported = (alias ?? clause).trim();
      if (exported !== 'default') names.add(exported);
    }
  }
  return names;
};

/**
 * Workflow type names a worker's workflows module exports. Module objects
 * yield their function-valued exports; paths are parsed statically.
 */
export const listExportedWorkflows = (source: WorkflowsSource): Set<string> => {
  if (typeof source === 'object' && !(source instanceof URL)) {
    return new Set(
      Object.entries(source)
        .filter(([name, value]) => typeof value === 'function' && name !== 'default')
        .map(([name]) => name),
    );
  }
  const path = toPath(source);
  const file = resolveModuleFile(path);
  if (!file) throw new Error(`No workflows module found at ${path}`);
  return parseExports(file, new Set());
};

/** Workflow types in `expected` that the worker does not export (sorted, de-duplicated). */
export const findUnregisteredWorkflows = (
  expected: Iterable<string>,
  source: WorkflowsSource,
): string[] => {
  const exported = listExportedWorkflows(source);
  return Array.from(new Set(expected))
    .filter((name) => !exported.has(name))
    .sort();
};

/**
 * Contract check: throw if any workflow type the client starts is not exported
 * by the worker that polls its task queue. A started workflow no worker
 * registers sits in the queue forever (the task fails with "workflow type not
 * found"), so pin this in a unit test on the client side.
 *
 * @example
 * ```ts
 * test('every workflow the API starts is registered by the worker', () => {
 *   assertWorkflowsRegistered(
 *     ['createRepositoryWorkflow', 'sendNotificationEmail'],
 *     new URL('../../provisioning-worker/src/workflows/index.ts', import.meta.url),
 *   );
 * });
 * ```
 */
export const assertWorkflowsRegistered = (
  expected: Iterable<string>,
  source: WorkflowsSource,
): void => {
  const missing = findUnregisteredWorkflows(expected, source);
  if (missing.length) {
    const where = typeof source === 'object' && !(source instanceof URL) ? 'the workflows module' : toPath(source);
    throw new Error(
      `Workflow type(s) not exported by ${where}: ${missing.join(', ')}`,
    );
  }
};

/**
 * Same check across several task queues: `{ [taskQueue]: { expected, source } }`.
 * Returns the missing names per queue (empty object when all are registered).
 */
export const findUnregisteredWorkflowsByQueue = (
  queues: Record<string, { expected: Iterable<string>; source: WorkflowsSource }>,
): Record<string, string[]> => {
  const out: Record<string, string[]> = {};
  for (const [queue, { expected, source }] of Object.entries(queues)) {
    const missing = findUnregisteredWorkflows(expected, source);
    if (missing.length) out[queue] = missing;
  }
  return out;
};

/**
 * A `TemporalClient` stand-in that records starts — use with
 * `TestingModule.overrideProvider(TemporalClient)` in service unit tests.
 */
export interface RecordedStart {
  workflowType: string;
  options: { workflowId: string; taskQueue: string; args?: unknown[]; [key: string]: unknown };
}

export const createFakeTemporalClient = (
  behaviour: { alreadyStarted?: (workflowId: string) => boolean } = {},
) => {
  const starts: RecordedStart[] = [];
  const running = new Set<string>();
  const handleFor = (workflowId: string) => ({
    workflowId,
    result: async () => undefined,
    describe: async () => ({ workflowId, status: { name: 'RUNNING' } }),
    signal: async () => undefined,
    cancel: async () => undefined,
    terminate: async () => undefined,
  });
  const record = (workflowType: unknown, options: RecordedStart['options']) => {
    const name = typeof workflowType === 'function' ? workflowType.name : String(workflowType);
    starts.push({ workflowType: name, options });
  };

  return {
    starts,
    async start(workflowType: unknown, options: RecordedStart['options']) {
      record(workflowType, options);
      running.add(options.workflowId);
      return handleFor(options.workflowId);
    },
    async startIdempotent(workflowType: unknown, options: RecordedStart['options']) {
      const already = running.has(options.workflowId) || behaviour.alreadyStarted?.(options.workflowId) === true;
      if (!already) {
        record(workflowType, options);
        running.add(options.workflowId);
      }
      return { started: !already, workflowId: options.workflowId, handle: handleFor(options.workflowId) };
    },
    async execute(workflowType: unknown, options: RecordedStart['options']) {
      record(workflowType, options);
      return undefined;
    },
    async signalWithStart(workflowType: unknown, options: RecordedStart['options']) {
      record(workflowType, options);
      running.add(options.workflowId);
      return handleFor(options.workflowId);
    },
    async getHandle(workflowId: string) {
      return handleFor(workflowId);
    },
    async checkHealth() {
      return { status: 'up' as const };
    },
    async close() {},
    async onModuleDestroy() {},
  };
};
