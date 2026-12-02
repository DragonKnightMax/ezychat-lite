import { describe, expect, it, vi } from 'vitest';
import type { WaCanaryResult } from '@ezychat/wa';
import {
  CANARY_FIRST_DELAY_MS,
  CANARY_INTERVAL_MS,
  CANARY_RETRY_MS,
  WA_WEB_VERSION_KEY,
  startWaCanary,
  waVersionMemory,
} from '../src/wa-canary.js';
import { defaultAdapterFactory } from '../src/inboxes/connections.js';

const createReal = vi.hoisted(() => vi.fn());
vi.mock('@ezychat/wa', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createBaileysAdapter: createReal,
}));

function timers() {
  const queue: { fn: () => void; ms: number; handle: object }[] = [];
  return {
    queue,
    setTimer: (fn: () => void, ms: number) => {
      const handle = {};
      queue.push({ fn, ms, handle });
      return handle;
    },
    clearTimer: (h: unknown) => {
      const i = queue.findIndex((t) => t.handle === h);
      if (i >= 0) queue.splice(i, 1);
    },
    /** Fires the only waiting timer. */
    async fire() {
      const t = queue.shift()!;
      t.fn();
      await new Promise((r) => setImmediate(r));
    },
  };
}
const logs = () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn() });
const OK: WaCanaryResult = { ok: true, waVersion: '2.3000.9', ms: 800 };
const REFUSED: WaCanaryResult = {
  ok: false,
  reason: 'closed',
  code: 405,
  message: 'Connection Failure',
  waVersion: '2.3000.9',
  nextVersion: '2.3000.10',
  ms: 400,
};

describe('startWaCanary', () => {
  it('probes after the first delay, then at the normal interval while WhatsApp accepts us', async () => {
    const t = timers();
    const log = logs();
    const run = vi.fn(async () => OK);
    startWaCanary({ run, log, setTimer: t.setTimer, clearTimer: t.clearTimer });
    expect(t.queue.map((q) => q.ms)).toEqual([CANARY_FIRST_DELAY_MS]);
    expect(run).not.toHaveBeenCalled();
    await t.fire();
    expect(log.info).toHaveBeenCalledWith({ waVersion: '2.3000.9', ms: 800 }, 'wa canary ok');
    expect(t.queue.map((q) => q.ms)).toEqual([CANARY_INTERVAL_MS]);
  });

  it('logs a refusal with its code and the next version, retries sooner, and logs the recovery', async () => {
    const t = timers();
    const log = logs();
    const run = vi
      .fn<() => Promise<WaCanaryResult>>()
      .mockResolvedValueOnce(REFUSED)
      .mockRejectedValueOnce(new Error('import failed'))
      .mockResolvedValueOnce(OK);
    startWaCanary({ run, log, setTimer: t.setTimer, clearTimer: t.clearTimer });
    await t.fire();
    expect(log.error).toHaveBeenCalledWith(
      {
        reason: 'closed',
        code: 405,
        message: 'Connection Failure',
        waVersion: '2.3000.9',
        nextVersion: '2.3000.10',
        ms: 400,
        failures: 1,
      },
      'wa canary failed',
    );
    expect(t.queue.map((q) => q.ms)).toEqual([CANARY_RETRY_MS]);
    await t.fire(); // a probe that throws counts as a failure
    expect(log.error).toHaveBeenLastCalledWith(
      expect.objectContaining({ reason: 'error', message: 'import failed', failures: 2 }),
      'wa canary failed',
    );
    await t.fire();
    expect(log.info).toHaveBeenCalledWith(
      { waVersion: '2.3000.9', ms: 800, recoveredAfter: 2 },
      'wa canary ok',
    );
    expect(t.queue.map((q) => q.ms)).toEqual([CANARY_INTERVAL_MS]);
  });

  it('asks WhatsApp nothing while no number is linked, and checks again at the next interval', async () => {
    const t = timers();
    const log = logs();
    const run = vi.fn(async () => OK);
    let linked = false;
    startWaCanary({
      run,
      log,
      enabled: () => linked,
      setTimer: t.setTimer,
      clearTimer: t.clearTimer,
    });
    await t.fire();
    expect(run).not.toHaveBeenCalled();
    expect(log.info).not.toHaveBeenCalled();
    expect(t.queue.map((q) => q.ms)).toEqual([CANARY_INTERVAL_MS]);
    linked = true;
    await t.fire();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('never runs two probes at once, and stop ends the timer and silences a probe still running', async () => {
    const t = timers();
    const log = logs();
    let finish!: (r: WaCanaryResult) => void;
    const run = vi.fn(() => new Promise<WaCanaryResult>((r) => (finish = r)));
    const canary = startWaCanary({ run, log, setTimer: t.setTimer, clearTimer: t.clearTimer });
    const first = canary.runNow();
    expect(t.queue).toHaveLength(0); // the waiting timer was taken over by this probe
    const second = canary.runNow();
    await Promise.resolve();
    expect(run).toHaveBeenCalledTimes(1);
    canary.stop();
    finish(OK);
    expect(await first).toEqual(OK);
    expect(await second).toEqual(OK);
    expect(log.info).not.toHaveBeenCalled();
    expect(t.queue).toHaveLength(0);
    expect(await canary.runNow()).toBeUndefined();
  });
});

describe('waVersionMemory', () => {
  function store(initial?: unknown) {
    const values = new Map<string, unknown>();
    if (initial !== undefined) values.set(WA_WEB_VERSION_KEY, initial);
    return {
      values,
      get: <T>(key: string, fallback: T) => (values.has(key) ? (values.get(key) as T) : fallback),
      set: vi.fn((key: string, value: unknown) => void values.set(key, value)),
    };
  }

  it('gives the saved version and nothing for a missing or malformed one', () => {
    expect(waVersionMemory(store([2, 3000, 7]), logs()).saved()).toEqual([2, 3000, 7]);
    expect(waVersionMemory(store(), logs()).saved()).toBeUndefined();
    expect(waVersionMemory(store('2.3000.7'), logs()).saved()).toBeUndefined();
    expect(waVersionMemory(store([2, -1, 7]), logs()).saved()).toBeUndefined();
  });

  it('saves an accepted version once, and again only when it changes', () => {
    const s = store([2, 3000, 7]);
    const log = logs();
    const memory = waVersionMemory(s, log);
    memory.accepted([2, 3000, 7]);
    expect(s.set).not.toHaveBeenCalled();
    memory.accepted([2, 3000, 8]);
    memory.accepted([2, 3000, 8]);
    expect(s.set).toHaveBeenCalledTimes(1);
    expect(memory.saved()).toEqual([2, 3000, 8]);
    expect(log.info).toHaveBeenCalledWith({ waVersion: '2.3000.8' }, 'wa version accepted, saved');
  });

  it('a failing save is logged and never thrown at the WhatsApp adapter', () => {
    const s = store();
    s.set.mockImplementation(() => {
      throw new Error('database is locked');
    });
    const log = logs();
    const memory = waVersionMemory(s, log);
    expect(() => memory.accepted([2, 3000, 8])).not.toThrow();
    expect(log.warn).toHaveBeenCalledWith(
      { err: expect.any(Error) },
      'saving the accepted wa version failed',
    );
    expect(memory.saved()).toBeUndefined();
  });
});

describe('defaultAdapterFactory with a saved version', () => {
  it('gives a real adapter the saved version and the save callback', async () => {
    createReal.mockReturnValueOnce({});
    const waVersion = { saved: () => [2, 3000, 7] as [number, number, number], accepted: vi.fn() };
    const child = { child: () => child };
    const create = defaultAdapterFactory({
      dataDir: '/tmp/none',
      fakeWa: false,
      historyDays: 3,
      log: child as never,
      waVersion,
    });
    await create({ id: 1, auth_dir: 'wa-auth', own_jid: null, name: 'Main' } as never);
    expect(createReal).toHaveBeenCalledWith(
      expect.objectContaining({
        initialWaVersion: [2, 3000, 7],
        onWaVersionAccepted: waVersion.accepted,
      }),
    );
  });
});
