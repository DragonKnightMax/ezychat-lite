import { describe, expect, it, vi } from 'vitest';
import { startEventLoopMonitor, type LoopDelayHistogram } from './event-loop-monitor.js';

function fakeHistogram() {
  const h = {
    max: 0,
    p99: 0,
    enabled: false,
    resets: 0,
    percentile: vi.fn((_p: number) => h.p99),
    reset() {
      h.resets++;
      h.max = 0;
      h.p99 = 0;
    },
    enable() {
      h.enabled = true;
    },
    disable() {
      h.enabled = false;
    },
  };
  return h;
}

function harness(opts: { thresholdMs?: number } = {}) {
  const histogram = fakeHistogram();
  const warn = vi.fn();
  let tick: (() => void) | null = null;
  let windowMs = 0;
  const unref = vi.fn();
  const clearInterval = vi.fn();
  const monitor = startEventLoopMonitor({
    log: { warn },
    histogram: histogram as unknown as LoopDelayHistogram,
    setInterval: (fn, ms) => {
      tick = fn;
      windowMs = ms;
      return { unref };
    },
    clearInterval,
    ...opts,
  });
  return {
    histogram,
    warn,
    tick: () => tick!(),
    windowMs: () => windowMs,
    unref,
    clearInterval,
    monitor,
  };
}

describe('event loop monitor', () => {
  it('logs a 5 s window with a stall of at least 1 s, in ms, then starts a new window', () => {
    const h = harness();
    expect(h.windowMs()).toBe(5_000);
    expect(h.histogram.enabled).toBe(true);
    expect(h.unref).toHaveBeenCalledOnce();

    h.histogram.max = 1_234_600_000; // 1234.6 ms in ns
    h.histogram.p99 = 40_200_000;
    h.tick();
    expect(h.warn).toHaveBeenCalledWith({ maxMs: 1235, p99Ms: 40 }, 'event loop blocked');
    expect(h.histogram.percentile).toHaveBeenCalledWith(99);
    expect(h.histogram.resets).toBe(1);
  });

  it('stays quiet below the threshold but still resets the window', () => {
    const h = harness();
    h.histogram.max = 999_000_000;
    h.tick();
    expect(h.warn).not.toHaveBeenCalled();
    expect(h.histogram.resets).toBe(1);
    // the earlier window's stall does not count in the next one
    h.tick();
    expect(h.warn).not.toHaveBeenCalled();
  });

  it('honours another threshold', () => {
    const h = harness({ thresholdMs: 200 });
    h.histogram.max = 250_000_000;
    h.tick();
    expect(h.warn).toHaveBeenCalledOnce();
  });

  it('stop clears the timer and disables the histogram once', () => {
    const h = harness();
    h.monitor.stop();
    h.monitor.stop();
    expect(h.clearInterval).toHaveBeenCalledOnce();
    expect(h.histogram.enabled).toBe(false);
  });

  it('runs on the real Node histogram and timer without keeping the process alive', () => {
    const warn = vi.fn();
    const m = startEventLoopMonitor({ log: { warn } });
    m.stop();
    expect(warn).not.toHaveBeenCalled();
  });
});
