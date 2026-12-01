import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Baileys from 'baileys';
import type { BaileysAdapter as BaileysAdapterClass } from './adapter.js';

const socketFactory = vi.hoisted(() => vi.fn());
const fetchLatest = vi.hoisted(() => vi.fn());
const fetchWaWeb = vi.hoisted(() => vi.fn());
vi.mock('baileys', async (importOriginal) => ({
  ...(await importOriginal<typeof Baileys>()),
  fetchLatestBaileysVersion: fetchLatest,
  fetchLatestWaWebVersion: fetchWaWeb,
  makeWASocket: socketFactory,
}));

// The looked-up version is one per process: every test gets a fresh adapter module.
let BaileysAdapter: typeof BaileysAdapterClass;
let FIRST_VERSION_WAIT_MS: number;
beforeEach(async () => {
  vi.resetModules();
  socketFactory.mockReset();
  fetchLatest.mockReset();
  fetchWaWeb.mockReset();
  ({ BaileysAdapter, FIRST_VERSION_WAIT_MS } = await import('./adapter.js'));
});
afterEach(() => vi.useRealTimers());

function adapter() {
  const a = new BaileysAdapter({ authDir: 'unused-auth-dir', historyDays: 0 });
  Object.assign(a as unknown as Record<string, unknown>, {
    auth: {
      load: async () => ({
        state: { creds: {}, keys: { get: async () => ({}), set: async () => {} } },
        saveCreds: async () => {},
      }),
      wipe: async () => {},
    },
  });
  socketFactory.mockReturnValueOnce({ ev: new EventEmitter(), end: vi.fn(), logout: vi.fn() });
  return a;
}

describe('BaileysAdapter WhatsApp Web version', () => {
  it('the first connect waits for the lookup and announces the version WhatsApp Web reports; later connects reuse it', async () => {
    fetchWaWeb.mockResolvedValueOnce({ version: [2, 3000, 7], isLatest: true });
    const first = adapter();
    await first.connect();
    expect(socketFactory.mock.calls[0]![0]).toMatchObject({ version: [2, 3000, 7] });

    const second = adapter();
    await second.connect();
    expect(socketFactory.mock.calls[1]![0]).toMatchObject({ version: [2, 3000, 7] });
    expect(fetchWaWeb).toHaveBeenCalledTimes(1); // cached, not asked again
    expect(fetchLatest).not.toHaveBeenCalled(); // WhatsApp Web's page answered: no GitHub fallback
    await first.disconnect();
    await second.disconnect();
  });

  it('the first connect waits at most FIRST_VERSION_WAIT_MS for a hanging lookup, then uses the bundled version', async () => {
    vi.useFakeTimers();
    fetchWaWeb.mockReturnValueOnce(new Promise(() => {}));
    fetchLatest.mockReturnValueOnce(new Promise(() => {}));
    const a = adapter();
    const connecting = a.connect();
    await vi.advanceTimersByTimeAsync(FIRST_VERSION_WAIT_MS - 1);
    expect(socketFactory).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await connecting;
    expect(socketFactory).toHaveBeenCalledTimes(1);
    expect(socketFactory.mock.calls[0]![0]).not.toHaveProperty('version');
    expect(a.status.state).toBe('connecting');
    await a.disconnect();
  });
  it('a 405 whose lookup failed forces the lookup again on the next 405, and then announces the new version', async () => {
    vi.useFakeTimers();
    const socks: EventEmitter[] = [];
    const refusal = {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: 405 }, message: 'Connection Failure' } },
    };
    fetchWaWeb
      .mockResolvedValueOnce({ version: [2, 3000, 7], isLatest: true })
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ version: [2, 3000, 9], isLatest: true });
    fetchLatest.mockRejectedValueOnce(new Error('offline'));
    const a = adapter();
    socketFactory.mockReset();
    socketFactory.mockImplementation(() => {
      const ev = new EventEmitter();
      socks.push(ev);
      return { ev, end: vi.fn(), logout: vi.fn() };
    });
    await a.connect();
    expect(socketFactory.mock.calls[0]![0]).toMatchObject({ version: [2, 3000, 7] });

    socks[0]!.emit('connection.update', refusal); // the forced lookup fails
    await vi.advanceTimersByTimeAsync(3_000);
    expect(socketFactory.mock.calls[1]![0]).toMatchObject({ version: [2, 3000, 7] });
    expect(fetchWaWeb).toHaveBeenCalledTimes(2);

    socks[1]!.emit('connection.update', refusal); // refused again: looked up again, not skipped
    await vi.advanceTimersByTimeAsync(6_000);
    expect(fetchWaWeb).toHaveBeenCalledTimes(3);
    expect(socketFactory.mock.calls[2]![0]).toMatchObject({ version: [2, 3000, 9] });
    await a.disconnect();
  });
  it('starts from the version the host saved, without waiting for the lookup, and reports the version WhatsApp accepted', async () => {
    fetchWaWeb.mockReturnValue(new Promise(() => {}));
    fetchLatest.mockReturnValue(new Promise(() => {}));
    const accepted = vi.fn();
    const ev = new EventEmitter();
    socketFactory.mockReturnValueOnce({ ev, end: vi.fn(), logout: vi.fn(), user: undefined });
    const a = new BaileysAdapter({
      authDir: 'unused-auth-dir',
      historyDays: 0,
      initialWaVersion: [2, 3000, 5],
      onWaVersionAccepted: accepted,
    });
    Object.assign(a as unknown as Record<string, unknown>, {
      auth: {
        load: async () => ({
          state: { creds: {}, keys: { get: async () => ({}), set: async () => {} } },
          saveCreds: async () => {},
        }),
        wipe: async () => {},
      },
    });
    await a.connect(); // would hang FIRST_VERSION_WAIT_MS without the saved version
    expect(socketFactory.mock.calls[0]![0]).toMatchObject({ version: [2, 3000, 5] });
    expect(accepted).not.toHaveBeenCalled();
    ev.emit('connection.update', { connection: 'open' });
    expect(accepted).toHaveBeenCalledWith([2, 3000, 5]);
    await a.disconnect();
  });

  it('a host that throws while saving the version never breaks the open', async () => {
    fetchWaWeb.mockResolvedValueOnce({ version: [2, 3000, 7], isLatest: true });
    const ev = new EventEmitter();
    const a = adapter();
    socketFactory.mockReset();
    socketFactory.mockReturnValueOnce({ ev, end: vi.fn(), logout: vi.fn(), user: undefined });
    Object.assign(a as unknown as Record<string, unknown>, {
      onWaVersionAccepted: () => {
        throw new Error('disk full');
      },
    });
    await a.connect();
    ev.emit('connection.update', { connection: 'open' });
    expect(a.status.state).toBe('open');
    await a.disconnect();
  });
});
