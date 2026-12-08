import { createRequire } from 'node:module';

/** Process facts for the overview header and its heap / event-loop tiles. */
export interface RuntimeSnapshot {
  pid: number;
  runtime: string;
  frameworkVersion: string;
  nodeEnv: string;
  uptimeSec: number;
  heapUsedBytes: number;
  heapTotalBytes: number;
  rssBytes: number;
  /** Mean event-loop delay over the last few seconds, ms. */
  eventLoopLagMs: number;
  /** p99 event-loop delay over the last minute, ms. */
  eventLoopLagP99Ms: number;
}

const readVersion = (): string => {
  try {
    // src/metrics and dist/metrics both sit two levels below package.json.
    const pkg = createRequire(import.meta.url)('../../package.json') as { version?: string };
    return pkg.version ?? 'unknown';
  } catch {
    return 'unknown';
  }
};

export const DEVTOOLS_VERSION = readVersion();

const TICK_MS = 500;
const WINDOW = 120; // one minute of ticks

/**
 * Measures event-loop delay as timer drift. The timer is unref'd, so it never
 * keeps the process alive, and it only runs once the performance panel mounts.
 */
class RuntimeSampler {
  private lags: number[] = [];
  private timer: ReturnType<typeof setInterval> | undefined;
  private expected = 0;

  start(): void {
    if (this.timer) return;
    this.expected = performance.now() + TICK_MS;
    this.timer = setInterval(() => {
      const now = performance.now();
      this.lags.push(Math.max(0, now - this.expected));
      if (this.lags.length > WINDOW) this.lags.shift();
      this.expected = now + TICK_MS;
    }, TICK_MS);
    (this.timer as { unref?: () => void }).unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.lags = [];
  }

  snapshot(): RuntimeSnapshot {
    const memory = process.memoryUsage();
    const recent = this.lags.slice(-10);
    const mean = recent.length ? recent.reduce((a, b) => a + b, 0) / recent.length : 0;
    const sorted = [...this.lags].sort((a, b) => a - b);
    const p99 = sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.99))]! : 0;
    const bun = (process.versions as Record<string, string | undefined>).bun;
    const round = (v: number): number => Math.round(v * 100) / 100;
    return {
      pid: process.pid,
      runtime: bun ? `bun ${bun}` : `node ${process.versions.node}`,
      frameworkVersion: DEVTOOLS_VERSION,
      nodeEnv: process.env.NODE_ENV ?? 'development',
      uptimeSec: Math.round(process.uptime()),
      heapUsedBytes: memory.heapUsed,
      heapTotalBytes: memory.heapTotal,
      rssBytes: memory.rss,
      eventLoopLagMs: round(mean),
      eventLoopLagP99Ms: round(p99),
    };
  }
}

let sampler: RuntimeSampler | undefined;

export const getRuntimeSampler = (): RuntimeSampler => {
  sampler ??= new RuntimeSampler();
  return sampler;
};
