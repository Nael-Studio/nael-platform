import { describe, expect, it } from 'bun:test';
import { fileURLToPath } from 'node:url';

const packageDir = fileURLToPath(new URL('..', import.meta.url));

// Runs in a fresh process: other test files mock or load `@temporalio/*`.
const loadedTemporalModules = (entry: string): string[] => {
  const script = `
    await import('./src/${entry}');
    console.log(JSON.stringify(Object.keys(require.cache).filter((k) => k.includes('@temporalio'))));
  `;
  const result = Bun.spawnSync(['bun', '-e', script], { cwd: packageDir });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  const lines = result.stdout.toString().trim().split('\n');
  return JSON.parse(lines[lines.length - 1]!) as string[];
};

describe('entry points', () => {
  it('the client entry loads no @temporalio module until first connect', () => {
    expect(loadedTemporalModules('index.ts')).toEqual([]);
  });

  it('the worker entry loads @temporalio/worker', () => {
    expect(loadedTemporalModules('worker.ts').some((k) => k.includes('@temporalio/worker'))).toBe(true);
  });
});
