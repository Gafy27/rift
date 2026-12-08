import { AsyncLocalStorage } from 'node:async_hooks';

// Per-request Server-Timing (P2.3 D3). The collector lives in AsyncLocalStorage, so lakefs.ts can record its time
// without a context argument. Outside a request, timed() just runs the function.

export const TIMING_PHASES = ['auth', 'db', 'lakefs', 'audit'] as const;
export type TimingPhase = (typeof TIMING_PHASES)[number];

type Totals = Record<TimingPhase, number>;

const store = new AsyncLocalStorage<Totals>();

const emptyTotals = (): Totals => ({ auth: 0, db: 0, lakefs: 0, audit: 0 });

/** Runs fn with a fresh collector and returns its result with the phase totals. */
export async function runTimed<T>(fn: () => Promise<T>): Promise<{ result: T; totals: Totals }> {
  const totals = emptyTotals();
  const result = await store.run(totals, fn);
  return { result, totals };
}

/** Adds the elapsed time of fn to `phase` in the current request. A no-op collector when none is active. */
export async function timed<T>(phase: TimingPhase, fn: () => Promise<T>): Promise<T> {
  const totals = store.getStore();
  const start = performance.now();
  try {
    return await fn();
  } finally {
    if (totals) totals[phase] += performance.now() - start;
  }
}

/** Formats totals as a Server-Timing value, always listing every phase in the same order. */
export function serverTiming(totals: Totals): string {
  return TIMING_PHASES.map((phase) => `${phase};dur=${totals[phase].toFixed(2)}`).join(', ');
}

/** Copies the response with a Server-Timing header. Copies, because some response headers are immutable. */
export function withServerTiming(res: Response, totals: Totals): Response {
  const headers = new Headers(res.headers);
  headers.set('Server-Timing', serverTiming(totals));
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}
