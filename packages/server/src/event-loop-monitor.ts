// A blocked event loop stalls every request, the WhatsApp socket's keep-alives and the send queue at
// once: report each window that had a long stall, so a "the app froze" report has evidence in the log.
import { monitorEventLoopDelay } from 'node:perf_hooks';

/** The part of Node's `IntervalHistogram` the monitor reads (values in nanoseconds). */
export interface LoopDelayHistogram {
  readonly max: number;
  percentile(p: number): number;
  reset(): void;
  enable(): unknown;
  disable(): unknown;
}

export interface EventLoopMonitorOptions {
  log: { warn(obj: object, msg: string): void };
  /** Length of one window (default 5 s). */
  windowMs?: number;
  /** A window whose longest stall reaches this is logged (default 1 s). */
  thresholdMs?: number;
  histogram?: LoopDelayHistogram;
  setInterval?: (fn: () => void, ms: number) => { unref?(): unknown };
  clearInterval?: (handle: unknown) => void;
}

export const EVENT_LOOP_WINDOW_MS = 5_000;
export const EVENT_LOOP_STALL_MS = 1_000;

const toMs = (ns: number) => Math.round(ns / 1e6);

/**
 * Samples the event loop delay and logs `{ maxMs, p99Ms }` ("event loop blocked") once per window
 * that had a stall of at least `thresholdMs`. The timer never keeps the process alive. `stop()` ends it.
 */
export function startEventLoopMonitor(opts: EventLoopMonitorOptions): { stop(): void } {
  const windowMs = opts.windowMs ?? EVENT_LOOP_WINDOW_MS;
  const thresholdMs = opts.thresholdMs ?? EVENT_LOOP_STALL_MS;
  const histogram = opts.histogram ?? monitorEventLoopDelay({ resolution: 50 });
  const every = opts.setInterval ?? ((fn: () => void, ms: number) => setInterval(fn, ms));
  const clear =
    opts.clearInterval ??
    ((h: unknown) => clearInterval(h as ReturnType<typeof setInterval> | undefined));
  histogram.enable();
  const handle = every(() => {
    const maxMs = toMs(histogram.max);
    if (maxMs >= thresholdMs)
      opts.log.warn({ maxMs, p99Ms: toMs(histogram.percentile(99)) }, 'event loop blocked');
    histogram.reset();
  }, windowMs);
  handle.unref?.();
  let stopped = false;
  return {
    stop() {
      if (stopped) return;
      stopped = true;
      clear(handle);
      histogram.disable();
    },
  };
}
