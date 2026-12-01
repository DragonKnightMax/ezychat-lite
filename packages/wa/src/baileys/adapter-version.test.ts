import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type * as Baileys from 'baileys';
import { BaileysAdapter } from './adapter.js';

const socketFactory = vi.hoisted(() => vi.fn());
const fetchLatest = vi.hoisted(() => vi.fn());
const fetchWaWeb = vi.hoisted(() => vi.fn());
vi.mock('baileys', async (importOriginal) => ({
  ...(await importOriginal<typeof Baileys>()),
  fetchLatestBaileysVersion: fetchLatest,
  fetchLatestWaWebVersion: fetchWaWeb,
  makeWASocket: socketFactory,
}));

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
  it('opens the socket at once while the version lookup hangs, then uses the version WhatsApp Web reports', async () => {
    let answer!: (v: { version: [number, number, number]; isLatest: boolean }) => void;
    fetchWaWeb.mockReturnValueOnce(new Promise((r) => (answer = r)));

    const first = adapter();
    await first.connect();
    expect(socketFactory).toHaveBeenCalledTimes(1);
    expect(socketFactory.mock.calls[0]![0]).not.toHaveProperty('version');
    expect(first.status.state).toBe('connecting');

    answer({ version: [2, 3000, 7], isLatest: true });
    await vi.waitFor(() => expect(fetchWaWeb).toHaveBeenCalledTimes(1));
    await new Promise((r) => setImmediate(r));

    const second = adapter();
    await second.connect();
    expect(socketFactory.mock.calls[1]![0]).toMatchObject({ version: [2, 3000, 7] });
    expect(fetchWaWeb).toHaveBeenCalledTimes(1); // cached, not asked again
    expect(fetchLatest).not.toHaveBeenCalled(); // WhatsApp Web's page answered: no GitHub fallback
    await first.disconnect();
    await second.disconnect();
  });
});
