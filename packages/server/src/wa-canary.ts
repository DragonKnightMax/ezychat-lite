// WhatsApp canary and the saved WhatsApp Web version (ported from EzyChat Cloud, 2026-12-01).
// WhatsApp changes what it accepts without notice (405 for an old version on 2026-12-01). Two guards:
// - the version WhatsApp last accepted is saved, so a restart never starts from Baileys' bundled build;
// - a timer runs the canary (`runWaCanary` in @ezychat/wa: one unlinked handshake up to the first QR)
//   and logs each result, so a refusal is in the log, and the version replaced, before a number drops.
import type { WaCanaryResult } from '@ezychat/wa';

export type WaVersionTriple = [number, number, number];

/** Setting: the WhatsApp Web version WhatsApp last accepted, as `[major, minor, build]`. */
export const WA_WEB_VERSION_KEY = 'wa_web_version';

interface SettingsLike {
  get<T>(key: string, fallback: T): T;
  set(key: string, value: unknown): void;
}

const isTriple = (v: unknown): v is WaVersionTriple =>
  Array.isArray(v) && v.length === 3 && v.every((n) => Number.isSafeInteger(n) && n >= 0);

/** Reads and saves the accepted version; a save happens only when the version changed. */
export function waVersionMemory(
  settings: SettingsLike,
  log: { info(obj: object, msg: string): void; warn(obj: object, msg: string): void },
): { saved(): WaVersionTriple | undefined; accepted(version: WaVersionTriple): void } {
  const saved = (): WaVersionTriple | undefined => {
    const v = settings.get<unknown>(WA_WEB_VERSION_KEY, null);
    return isTriple(v) ? [v[0], v[1], v[2]] : undefined;
  };
  let last = saved()?.join('.');
  return {
    saved,
    accepted(version) {
      if (!isTriple(version) || version.join('.') === last) return;
      try {
        settings.set(WA_WEB_VERSION_KEY, [version[0], version[1], version[2]]);
        last = version.join('.');
        log.info({ waVersion: last }, 'wa version accepted, saved');
      } catch (err) {
        log.warn({ err }, 'saving the accepted wa version failed');
      }
    },
  };
}

/** First probe after start: late enough that the inboxes have reconnected. */
export const CANARY_FIRST_DELAY_MS = 2 * 60_000;
/**
 * Probe interval while WhatsApp accepts our settings. Cloud probes hourly from one container; Lite
 * runs on every customer's computer beside the linked number, so it asks WhatsApp far less often.
 */
export const CANARY_INTERVAL_MS = 6 * 60 * 60_000;
/** Probe interval after a failure, until a probe passes again. */
export const CANARY_RETRY_MS = 30 * 60_000;

export interface WaCanaryTimerOptions {
  run: () => Promise<WaCanaryResult>;
  log: {
    info(obj: object, msg: string): void;
    error(obj: object, msg: string): void;
  };
  /** False skips a probe (no linked number: nothing to protect, and no reason to ask WhatsApp). */
  enabled?: () => boolean;
  firstDelayMs?: number;
  intervalMs?: number;
  retryMs?: number;
  setTimer?: (fn: () => void, ms: number) => { unref?(): unknown };
  clearTimer?: (handle: unknown) => void;
}

/**
 * Runs the canary on a timer and logs each result as one line: `wa canary ok` (info) or
 * `wa canary failed` (error, with the close code: 405 = version refused, 428 = identity or handshake
 * refused). A failure is probed again after `retryMs`; the next pass logs `recoveredAfter`. Probes
 * never overlap, and a probe that throws counts as a failure.
 */
export function startWaCanary(opts: WaCanaryTimerOptions): {
  stop(): void;
  runNow(): Promise<WaCanaryResult | undefined>;
} {
  const intervalMs = opts.intervalMs ?? CANARY_INTERVAL_MS;
  const retryMs = opts.retryMs ?? CANARY_RETRY_MS;
  const setTimer = opts.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer =
    opts.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
  let stopped = false;
  let timer: { unref?(): unknown } | null = null;
  let running: Promise<WaCanaryResult | undefined> | null = null;
  let failures = 0;

  const schedule = (ms: number) => {
    if (stopped) return;
    timer = setTimer(() => {
      timer = null;
      void tick();
    }, ms);
    timer.unref?.();
  };

  async function probe(): Promise<WaCanaryResult | undefined> {
    if (opts.enabled && !opts.enabled()) return undefined;
    let result: WaCanaryResult;
    try {
      result = await opts.run();
    } catch (error) {
      result = {
        ok: false,
        reason: 'error',
        code: null,
        message: String((error as Error)?.message ?? error).slice(0, 200),
        waVersion: null,
        ms: 0,
      };
    }
    if (stopped) return result;
    if (result.ok) {
      opts.log.info(
        {
          waVersion: result.waVersion,
          ms: result.ms,
          ...(failures ? { recoveredAfter: failures } : {}),
        },
        'wa canary ok',
      );
      failures = 0;
    } else {
      failures++;
      opts.log.error(
        {
          reason: result.reason,
          code: result.code,
          message: result.message,
          waVersion: result.waVersion,
          ...(result.nextVersion !== undefined ? { nextVersion: result.nextVersion } : {}),
          ms: result.ms,
          failures,
        },
        'wa canary failed',
      );
    }
    return result;
  }

  function tick(): Promise<WaCanaryResult | undefined> {
    if (stopped) return Promise.resolve(undefined);
    if (running) return running;
    if (timer) {
      clearTimer(timer);
      timer = null;
    }
    running = probe().finally(() => {
      running = null;
      schedule(failures ? retryMs : intervalMs);
    });
    return running;
  }

  schedule(opts.firstDelayMs ?? CANARY_FIRST_DELAY_MS);
  return {
    stop() {
      stopped = true;
      if (timer) {
        clearTimer(timer);
        timer = null;
      }
    },
    runNow: tick,
  };
}
