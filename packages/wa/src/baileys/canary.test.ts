import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { runWaCanary, type CanarySocket, type CanaryUpdate } from './canary.js';
import { WA_BROWSER } from './adapter.js';

const LIVE: [number, number, number] = [2, 3000, 1056633114];

function fakeSocket() {
  const ev = new EventEmitter();
  const sock: CanarySocket & { emit(u: CanaryUpdate): void } = {
    ev: { on: (event, listener) => void ev.on(event, listener) },
    end: vi.fn(),
    emit: (u) => void ev.emit('connection.update', u),
  };
  return sock;
}

function versions(v: [number, number, number] | undefined = LIVE) {
  return { refresh: vi.fn(async () => ({ version: v })), current: () => v };
}

describe('runWaCanary', () => {
  it('passes when WhatsApp sends a QR, using the same version and browser identity as real inboxes', async () => {
    const sock = fakeSocket();
    const makeSocket = vi.fn(() => sock);
    const src = versions();
    const run = runWaCanary({ makeSocket, versions: src });
    await vi.waitFor(() => expect(makeSocket).toHaveBeenCalled());
    sock.emit({ qr: 'QR' });
    await expect(run).resolves.toMatchObject({ ok: true, waVersion: '2.3000.1056633114' });
    expect(src.refresh).toHaveBeenCalledTimes(1);
    expect(makeSocket).toHaveBeenCalledWith({ version: LIVE, browser: WA_BROWSER });
    expect(sock.end).toHaveBeenCalledTimes(1);
  });

  it('fails with the close code when WhatsApp refuses the handshake (405 old version, 428 identity)', async () => {
    for (const [code, message] of [
      [405, 'Connection Failure'],
      [428, 'Connection Terminated'],
    ] as const) {
      const sock = fakeSocket();
      const run = runWaCanary({ makeSocket: () => sock, versions: versions() });
      await new Promise((r) => setImmediate(r));
      sock.emit({ connection: 'connecting' });
      sock.emit({
        connection: 'close',
        lastDisconnect: { error: { output: { statusCode: code }, message } },
      });
      await expect(run).resolves.toMatchObject({
        ok: false,
        reason: 'closed',
        code,
        message,
        waVersion: '2.3000.1056633114',
      });
      expect(sock.end).toHaveBeenCalledTimes(1);
    }
  });

  it('fails with a timeout when neither a QR nor a close arrives', async () => {
    vi.useFakeTimers();
    try {
      const sock = fakeSocket();
      const run = runWaCanary({ makeSocket: () => sock, versions: versions(), timeoutMs: 20_000 });
      await vi.advanceTimersByTimeAsync(20_000);
      await expect(run).resolves.toMatchObject({ ok: false, reason: 'timeout', code: null });
      expect(sock.end).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports a socket that cannot be created as an error, and connects with the bundled build when no version is known', async () => {
    const makeSocket = vi.fn(() => {
      throw new Error('boom');
    });
    await expect(
      runWaCanary({
        makeSocket,
        versions: { refresh: async () => ({ version: undefined }), current: () => undefined },
      }),
    ).resolves.toMatchObject({
      ok: false,
      reason: 'error',
      message: 'boom',
      waVersion: null,
    });
    expect(makeSocket).toHaveBeenCalledWith({ browser: WA_BROWSER });
  });

  it('after a 405 looks the version up again at once, naming the refused one, and reports what it found', async () => {
    const NEXT: [number, number, number] = [2, 3000, 1056700000];
    const sock = fakeSocket();
    const refresh = vi
      .fn()
      .mockResolvedValueOnce({ version: LIVE })
      .mockResolvedValueOnce({ version: NEXT });
    const run = runWaCanary({ makeSocket: () => sock, versions: { refresh, current: () => LIVE } });
    await new Promise((r) => setImmediate(r));
    sock.emit({
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: 405 }, message: 'Connection Failure' } },
    });
    await expect(run).resolves.toMatchObject({
      ok: false,
      code: 405,
      nextVersion: '2.3000.1056700000',
    });
    expect(refresh).toHaveBeenLastCalledWith({ force: true, refused: '2.3000.1056633114' });
  });

  it('a close that is not a 405 looks nothing up again', async () => {
    const sock = fakeSocket();
    const src = versions();
    const run = runWaCanary({ makeSocket: () => sock, versions: src });
    await new Promise((r) => setImmediate(r));
    sock.emit({
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: 428 }, message: 'Connection Terminated' } },
    });
    const result = await run;
    expect(result).not.toHaveProperty('nextVersion');
    expect(src.refresh).toHaveBeenCalledTimes(1);
  });
});
