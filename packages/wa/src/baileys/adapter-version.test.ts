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
});
