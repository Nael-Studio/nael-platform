import { describe, expect, it } from 'bun:test';
import { fileURLToPath } from 'node:url';

/**
 * Real server round-trip. Needs the Temporal CLI (`brew install temporal`) —
 * set TEMPORAL_CLI_PATH or have `temporal` on PATH; skipped otherwise, so no
 * binary is ever downloaded. Runs in a subprocess so the `@temporalio/worker`
 * mock in worker.test.ts cannot leak in.
 *
 * The worker half additionally needs Bun >= 1.4 (the SDK refuses older Bun);
 * on older Bun only the client + schedule half runs.
 */
const cli = process.env.TEMPORAL_CLI_PATH ?? Bun.which('temporal');
const packageDir = fileURLToPath(new URL('..', import.meta.url));

describe.skipIf(!cli)('Temporal integration (ephemeral dev server)', () => {
  it(
    'starts idempotently, upserts and prunes schedules, and runs DI activities on a worker',
    async () => {
      const proc = Bun.spawn(['bun', 'tests/integration/e2e.ts', cli!], {
        cwd: packageDir,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      if (code !== 0) throw new Error(`e2e failed (${code}):\n${stderr}\n${stdout}`);
      const lines = stdout.trim().split('\n');
      const result = JSON.parse(lines[lines.length - 1]!);

      expect(result.health).toBe('up');
      expect(result.starts).toEqual([true, false]);
      expect(result.sameRun).toBe(true);
      expect(result.upserts).toEqual(['created', 'updated']);
      expect(result.scheduleEvery).toBe(2 * 60 * 60 * 1000);
      expect(result.pruned).toEqual(['e2e-stale']);
      if (result.workerSupported) {
        expect(result.greeting).toBe('Hello, Ada');
        expect(result.sum).toBe(5);
        expect(result.telemetryJoin).toBe(true);
        expect(result.statsReported).toBe(true);
      }
    },
    120_000,
  );
});
