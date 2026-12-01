import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as Baileys from 'baileys';
import { proto, type WAMessage } from 'baileys';
import { pino } from 'pino';
import {
  QR_EXPIRED_STOP_AFTER,
  WA_ERROR,
  WaUnavailableError,
  type WaDroppedMessage,
} from '../types.js';
import { FakeWaAdapter } from '../fake/fake-adapter.js';
import { BaileysAdapter, CONTACT_COLLECTION, PAIRING_ACTIVE_MS, addressKind } from './adapter.js';

const socketFactory = vi.hoisted(() => vi.fn());
const waWebLookup = vi.hoisted(() =>
  vi.fn(async () => ({ version: [2, 3000, 1], isLatest: true })),
);

vi.mock('baileys', async (importOriginal) => ({
  ...(await importOriginal<typeof Baileys>()),
  fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 1] }),
  fetchLatestWaWebVersion: waWebLookup,
  makeWASocket: socketFactory,
}));

type FakeSock = {
  ev: EventEmitter & { isBuffering: () => boolean };
  end: ReturnType<typeof vi.fn>;
  logout: ReturnType<typeof vi.fn>;
  requestPairingCode: ReturnType<typeof vi.fn>;
  user: { id: string };
};

/** An adapter on in-memory auth whose next sockets are fakes the test drives through `ev`. */
function connectHarness() {
  const records = new Map<string, string>();
  const logger = pino({ level: 'silent' });
  const info = vi.spyOn(logger, 'info');
  const warn = vi.spyOn(logger, 'warn');
  const a = new BaileysAdapter({
    authDir: 'reliability',
    historyDays: 0,
    logger,
    authStorage: {
      get: async (keys) => Object.fromEntries(keys.map((key) => [key, records.get(key) ?? null])),
      set: async (changes) => {
        for (const [key, value] of Object.entries(changes)) {
          if (value === null) records.delete(key);
          else records.set(key, value);
        }
      },
      clear: async () => records.clear(),
      backup: async () => 'backup-ref',
    },
  });
  const socks: FakeSock[] = [];
  socketFactory.mockReset();
  socketFactory.mockImplementation(() => {
    const ev = Object.assign(new EventEmitter(), { isBuffering: () => false });
    const sock: FakeSock = {
      ev,
      end: vi.fn(async () => {}),
      logout: vi.fn(async () => {}),
      requestPairingCode: vi.fn(async () => 'ABCD1234'),
      user: { id: '60123456789:1@s.whatsapp.net' },
    };
    socks.push(sock);
    return sock;
  });
  return { a, socks, info, warn };
}

const close = (code: number, message: string) => ({
  connection: 'close',
  lastDisconnect: { error: Object.assign(new Error(message), { output: { statusCode: code } }) },
});

/** Shows a QR on the newest socket, then WhatsApp ends that QR session unscanned. */
async function qrExpires(socks: FakeSock[]): Promise<void> {
  const sock = socks.at(-1)!;
  sock.ev.emit('connection.update', { qr: `QR-${socks.length}` });
  sock.ev.emit('connection.update', close(408, 'QR refs attempts ended'));
  await vi.advanceTimersByTimeAsync(0);
}

describe('QR codes nobody scans', () => {
  afterEach(() => {
    vi.useRealTimers();
    socketFactory.mockReset();
  });

  it(`stops after ${QR_EXPIRED_STOP_AFTER} expired QR sessions in a row, not before`, async () => {
    vi.useFakeTimers();
    const { a, socks, warn } = connectHarness();
    await a.connect();
    for (let i = 1; i < QR_EXPIRED_STOP_AFTER; i++) {
      await qrExpires(socks);
      expect(a.status.state).toBe('connecting');
      await vi.advanceTimersByTimeAsync(3000);
      expect(socks).toHaveLength(i + 1);
    }
    await qrExpires(socks);
    expect(a.status).toMatchObject({
      state: 'disconnected',
      qr: null,
      lastError: WA_ERROR.qrExpired,
    });
    expect(warn).toHaveBeenCalledWith(
      { qrExpiries: QR_EXPIRED_STOP_AFTER },
      'wa qr expired, stopped asking for codes',
    );
    // No reconnect timer: nothing registers again.
    await vi.advanceTimersByTimeAsync(600_000);
    expect(socks).toHaveLength(QR_EXPIRED_STOP_AFTER);
  });

  it('starts counting again after the number opened', async () => {
    vi.useFakeTimers();
    const { a, socks } = connectHarness();
    await a.connect();
    for (let i = 1; i < QR_EXPIRED_STOP_AFTER; i++) {
      await qrExpires(socks);
      await vi.advanceTimersByTimeAsync(3000);
    }
    socks.at(-1)!.ev.emit('connection.update', { connection: 'open' });
    expect(a.status.state).toBe('open');
    // Linked, then later the phone unlinks into a fresh QR: the old expiries no longer count.
    socks.at(-1)!.ev.emit('connection.update', close(503, 'Stream Errored'));
    await vi.advanceTimersByTimeAsync(3000);
    for (let i = 1; i < QR_EXPIRED_STOP_AFTER; i++) {
      await qrExpires(socks);
      expect(a.status.state).toBe('connecting');
      await vi.advanceTimersByTimeAsync(3000);
    }
    await a.disconnect();
  });

  it('a connect from outside after the stop starts again with a fresh count', async () => {
    vi.useFakeTimers();
    const { a, socks } = connectHarness();
    await a.connect();
    for (let i = 0; i < QR_EXPIRED_STOP_AFTER; i++) {
      await qrExpires(socks);
      await vi.advanceTimersByTimeAsync(3000);
    }
    expect(a.status.lastError).toBe(WA_ERROR.qrExpired);
    const before = socks.length;

    await a.connect();
    expect(socks).toHaveLength(before + 1);
    expect(a.status.state).toBe('connecting');
    // A fresh count: one expiry reconnects instead of stopping.
    await qrExpires(socks);
    expect(a.status.state).toBe('connecting');
    await vi.advanceTimersByTimeAsync(3000);
    expect(socks).toHaveLength(before + 2);
    await a.disconnect();
  });

  it('does not count expiries while a person links with a pairing code', async () => {
    vi.useFakeTimers();
    const { a, socks } = connectHarness();
    const code = a.requestPairingCode('+60 12-345 6789');
    await vi.advanceTimersByTimeAsync(0);
    socks[0]!.ev.emit('connection.update', { qr: 'QR-PAIR' });
    await expect(code).resolves.toBe('ABCD1234');
    socks[0]!.ev.emit('connection.update', close(408, 'QR refs attempts ended'));
    await vi.advanceTimersByTimeAsync(3000);
    for (let i = 0; i < QR_EXPIRED_STOP_AFTER + 1; i++) {
      await qrExpires(socks);
      expect(a.status.state).toBe('connecting');
      await vi.advanceTimersByTimeAsync(3000);
    }
    expect(a.status.lastError).not.toBe(WA_ERROR.qrExpired);

    // After the pairing window the count applies again.
    await vi.advanceTimersByTimeAsync(PAIRING_ACTIVE_MS);
    for (let i = 0; i < QR_EXPIRED_STOP_AFTER; i++) {
      await qrExpires(socks);
      await vi.advanceTimersByTimeAsync(3000);
    }
    expect(a.status.lastError).toBe(WA_ERROR.qrExpired);
  });

  it('a 408 that is not a QR session (connection lost) never counts', async () => {
    vi.useFakeTimers();
    const { a, socks } = connectHarness();
    await a.connect();
    for (let i = 0; i < QR_EXPIRED_STOP_AFTER + 1; i++) {
      socks.at(-1)!.ev.emit('connection.update', close(408, 'Connection was lost'));
      await vi.advanceTimersByTimeAsync(0);
      expect(a.status.state).toBe('connecting');
      await vi.advanceTimersByTimeAsync(80_000);
    }
    await a.disconnect();
  });

  it('says version_refused for a 405 and logs the version on open', async () => {
    vi.useFakeTimers();
    const { a, socks, info } = connectHarness();
    await a.connect();
    await vi.advanceTimersByTimeAsync(0);
    socks[0]!.ev.emit('connection.update', close(405, 'Connection Failure'));
    await vi.advanceTimersByTimeAsync(0);
    expect(a.status).toMatchObject({ state: 'connecting', lastError: WA_ERROR.versionRefused });
    await vi.advanceTimersByTimeAsync(3000);
    socks[1]!.ev.emit('connection.update', { connection: 'open' });
    expect(info).toHaveBeenCalledWith(
      { waVersion: '2.3000.1', afterAttempts: 1 },
      'wa connection open',
    );
    expect(a.status.lastError).toBeNull();
    await a.disconnect();
  });
});

describe('messageDropped', () => {
  function adapter() {
    const a = new BaileysAdapter({ authDir: 'unused', historyDays: 7 });
    const dropped: WaDroppedMessage[] = [];
    const messages: unknown[] = [];
    a.on('messageDropped', (d) => dropped.push(d));
    a.on('message', (m) => messages.push(m));
    return { a, dropped, messages };
  }
  const msg = (over: Partial<WAMessage> & { key: WAMessage['key'] }): WAMessage =>
    ({ messageTimestamp: Math.floor(Date.now() / 1000), ...over }) as WAMessage;

  it('reports a live message that could not be decrypted, with ids and kinds only', () => {
    const { a, dropped } = adapter();
    a.handleUpsert(
      [
        msg({
          key: { remoteJid: '60111@s.whatsapp.net', id: 'C1', fromMe: false },
          messageStubType: proto.WebMessageInfo.StubType.CIPHERTEXT,
          messageStubParameters: ['Key used already or never filled'],
        }),
      ],
      'notify',
    );
    expect(dropped).toEqual([
      {
        id: 'C1',
        chatJid: '60111@s.whatsapp.net',
        reason: 'ciphertext',
        detail: 'missing_keys',
        kind: 'phone',
        source: 'live',
      },
    ]);
  });

  it('reports an unsupported kind and an empty message', () => {
    const { a, dropped } = adapter();
    a.handleUpsert(
      [
        msg({
          key: { remoteJid: '123@lid', id: 'P1', fromMe: false },
          message: { pollCreationMessage: { name: 'Lunch?' } },
        }),
        msg({ key: { remoteJid: '60111@s.whatsapp.net', id: 'E1', fromMe: false } }),
      ],
      'notify',
    );
    expect(dropped).toEqual([
      {
        id: 'P1',
        chatJid: '123@lid',
        reason: 'unsupported',
        detail: 'pollCreationMessage',
        kind: 'lid',
        source: 'live',
      },
      { id: 'E1', chatJid: '60111@s.whatsapp.net', reason: 'empty', kind: 'phone', source: 'live' },
    ]);
    // The poll's text is never in the event.
    expect(JSON.stringify(dropped)).not.toContain('Lunch');
  });

  it('stays quiet for status, newsletters, own messages, housekeeping, notices and history', () => {
    const { a, dropped } = adapter();
    const cipher = {
      messageStubType: proto.WebMessageInfo.StubType.CIPHERTEXT,
      messageStubParameters: ['x'],
    };
    a.handleUpsert(
      [
        msg({ key: { remoteJid: 'status@broadcast', id: 'S1', fromMe: false }, ...cipher }),
        msg({ key: { remoteJid: '1@newsletter', id: 'N1', fromMe: false }, ...cipher }),
        msg({ key: { remoteJid: '60111@s.whatsapp.net', id: 'M1', fromMe: true }, ...cipher }),
        msg({
          key: { remoteJid: '60111@s.whatsapp.net', id: 'K1', fromMe: false },
          message: { senderKeyDistributionMessage: { groupId: 'g' } },
        }),
        msg({
          key: {
            remoteJid: '1203@g.us',
            id: 'G1',
            fromMe: false,
            participant: '60111@s.whatsapp.net',
          },
          messageStubType: proto.WebMessageInfo.StubType.GROUP_PARTICIPANT_ADD,
        }),
        msg({
          key: { remoteJid: '60111@s.whatsapp.net', id: 'T1', fromMe: false },
          messageStubType: proto.WebMessageInfo.StubType.CALL_MISSED_VOICE,
        }),
      ],
      'notify',
    );
    a.onHistory({
      messages: [
        msg({ key: { remoteJid: '60111@s.whatsapp.net', id: 'H1', fromMe: false }, ...cipher }),
      ],
      chats: [],
      contacts: [],
      isLatest: true,
    } as unknown as Parameters<BaileysAdapter['onHistory']>[0]);
    expect(dropped).toEqual([]);
  });

  it('does not report a message that became an inbox message', () => {
    const { a, dropped, messages } = adapter();
    a.handleUpsert(
      [
        msg({
          key: { remoteJid: '60111@s.whatsapp.net', id: 'OK1', fromMe: false },
          message: { conversation: 'hello' },
        }),
      ],
      'notify',
    );
    expect(messages).toHaveLength(1);
    expect(dropped).toEqual([]);
  });

  it('names address kinds without the address', () => {
    expect(addressKind('1@hosted')).toBe('hosted');
    expect(addressKind('1@hosted.lid')).toBe('hosted_lid');
    expect(addressKind('1@g.us')).toBe('group');
    expect(addressKind('weird')).toBe('other');
  });
});

/** An open adapter on a socket that only has what the test gives it. */
function openAdapter(sock: Record<string, unknown>, keys?: { set: ReturnType<typeof vi.fn> }) {
  const a = new BaileysAdapter({ authDir: 'unused', historyDays: 7 });
  Object.assign(a as unknown as Record<string, unknown>, {
    sock,
    signalKeys: keys ?? null,
    _status: { state: 'open', me: null, qr: null, lastError: null },
  });
  return a;
}

describe('listGroupSubjects', () => {
  it('maps every group with one query and leaves out blank subjects', async () => {
    const groupFetchAllParticipating = vi.fn(async () => ({
      '1@g.us': { id: '1@g.us', subject: '  Sales team ' },
      '2@g.us': { id: '2@g.us', subject: '   ' },
      '3@g.us': { id: '3@g.us' },
      '4@s.whatsapp.net': { id: '4@s.whatsapp.net', subject: 'Not a group' },
    }));
    const a = openAdapter({ groupFetchAllParticipating });
    await expect(a.listGroupSubjects()).resolves.toEqual([
      { jid: '1@g.us', subject: 'Sales team' },
    ]);
    expect(groupFetchAllParticipating).toHaveBeenCalledOnce();
  });

  it('throws WaUnavailableError when not open', async () => {
    const a = new BaileysAdapter({ authDir: 'unused', historyDays: 7 });
    await expect(a.listGroupSubjects()).rejects.toBeInstanceOf(WaUnavailableError);
  });
});

describe('resyncContacts', () => {
  afterEach(() => vi.useRealTimers());

  it('clears only the contact collection version and asks WhatsApp for it again', async () => {
    let buffering = false;
    const resyncAppState = vi.fn(async () => {
      buffering = true;
      setTimeout(() => (buffering = false), 120);
    });
    const keys = { set: vi.fn(async () => {}) };
    const a = openAdapter({ ev: { isBuffering: () => buffering }, resyncAppState }, keys);
    await a.resyncContacts();
    expect(keys.set).toHaveBeenCalledWith({
      'app-state-sync-version': { [CONTACT_COLLECTION]: null },
    });
    expect(CONTACT_COLLECTION).toBe('critical_unblock_low');
    expect(resyncAppState).toHaveBeenCalledWith(['critical_unblock_low'], true);
    expect(buffering).toBe(false);
  });

  it('fails on timeout when the buffer is never released', async () => {
    vi.useFakeTimers();
    let buffering = false;
    const resyncAppState = vi.fn(async () => {
      buffering = true;
    });
    const a = openAdapter(
      { ev: { isBuffering: () => buffering }, resyncAppState },
      { set: vi.fn(async () => {}) },
    );
    const run = a.resyncContacts(1000);
    const check = expect(run).rejects.toThrow('contact_resync_timeout');
    await vi.advanceTimersByTimeAsync(1100);
    await check;
  });

  it('refuses offline and during the first sync', async () => {
    const offline = new BaileysAdapter({ authDir: 'unused', historyDays: 7 });
    await expect(offline.resyncContacts()).rejects.toBeInstanceOf(WaUnavailableError);
    const busy = openAdapter(
      { ev: { isBuffering: () => true }, resyncAppState: vi.fn() },
      { set: vi.fn() },
    );
    await expect(busy.resyncContacts()).rejects.toBeInstanceOf(WaUnavailableError);
  });
});

describe('FakeWaAdapter group subjects and contact resync', () => {
  it('lists the subjects of its groups and resyncs as a no-op', async () => {
    const f = new FakeWaAdapter();
    await expect(f.listGroupSubjects()).rejects.toBeInstanceOf(WaUnavailableError);
    await f.connect();
    const group = {
      description: null,
      createdAt: null,
      ownerJid: null,
      size: 0,
      participants: [],
    };
    f.setGroupInfo({ ...group, jid: '1@g.us', name: 'Team' });
    f.setGroupInfo({ ...group, jid: '2@g.us', name: ' ' });
    await expect(f.listGroupSubjects()).resolves.toEqual([{ jid: '1@g.us', subject: 'Team' }]);
    await expect(f.resyncContacts()).resolves.toBeUndefined();
  });
});

describe('damaged login files', () => {
  afterEach(() => {
    vi.useRealTimers();
    socketFactory.mockReset();
  });

  it('stops instead of retrying, and a later connect tries again', async () => {
    vi.useFakeTimers();
    const { a, socks } = connectHarness();
    const auth = (a as unknown as { auth: { load: () => Promise<unknown> } }).auth;
    const realLoad = auth.load.bind(auth);
    auth.load = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error('creds unreadable'), { code: 'AUTH_CREDS_CORRUPT' }),
      )
      .mockImplementation(realLoad);
    await expect(a.connect()).rejects.toThrow('creds unreadable');
    expect(a.status).toMatchObject({
      state: 'disconnected',
      qr: null,
      lastError: WA_ERROR.authCorrupt,
    });
    await vi.advanceTimersByTimeAsync(180_000);
    expect(socks).toHaveLength(0);
    expect(auth.load).toHaveBeenCalledOnce();

    await a.connect();
    expect(socks).toHaveLength(1);
    expect(a.status.state).toBe('connecting');
    await a.disconnect();
  });

  it('keeps "auth_corrupt" when the damage is found on a reconnect, and stops retrying', async () => {
    vi.useFakeTimers();
    const { a, socks } = connectHarness();
    await a.connect();
    expect(socks).toHaveLength(1);
    const auth = (a as unknown as { auth: { load: () => Promise<unknown> } }).auth;
    auth.load = vi
      .fn()
      .mockRejectedValue(
        Object.assign(new Error('creds unreadable'), { code: 'AUTH_CREDS_CORRUPT' }),
      );
    socks[0]!.ev.emit('connection.update', {
      connection: 'close',
      lastDisconnect: {
        error: Object.assign(new Error('Connection Terminated'), { output: { statusCode: 428 } }),
      },
    });
    await vi.advanceTimersByTimeAsync(3000);
    expect(a.status).toMatchObject({ state: 'disconnected', lastError: WA_ERROR.authCorrupt });
    await vi.advanceTimersByTimeAsync(180_000);
    expect(auth.load).toHaveBeenCalledOnce();
    expect(a.status.lastError).toBe(WA_ERROR.authCorrupt);
  });
});
