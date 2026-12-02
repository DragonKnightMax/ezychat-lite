import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WaStatus } from '@ezychat/shared';
import { WaUnavailableError } from '@ezychat/wa';
import type { AppContext } from '../context.js';
import { makeTestApp, type TestApp } from '../../test/helpers.js';
import {
  CONTACTS_RESYNC_DELAY_MS,
  CONTACTS_RESYNC_RETRY_MS,
  GROUP_NAMES_DELAY_MS,
  GROUP_NAMES_EVERY_MS,
  attachWaBridge,
  contactsSyncedKey,
  jidKind,
} from './bridge.js';
import { getChats } from './index.js';

const ME = { jid: '60000000000@s.whatsapp.net', name: 'Fake' };
const GROUP = '120363000000000001@g.us';
const OTHER_GROUP = '120363000000000002@g.us';
const UNKNOWN_GROUP = '120363000000000099@g.us';

let t: TestApp;
let detach: () => void;
let log: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn> };

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

/** The bridge of inbox 1 again, on a context whose log the test reads; the fake phone is offline. */
async function setup() {
  t = await makeTestApp();
  t.ctx.services.waBridge!.shutdown();
  t.wa.simulateStatus({ state: 'disconnected', me: null });
  const fake = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    child: () => fake,
  };
  log = fake;
  const ctx = { ...t.ctx, log: fake as unknown as AppContext['log'] } as AppContext;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  detach = attachWaBridge(ctx, 1, t.wa);
}

const open = () => t.wa.simulateStatus({ state: 'open', me: ME } as Partial<WaStatus>);
const drop = () => t.wa.simulateStatus({ state: 'connecting' });
const logged = (msg: string) =>
  [...log.info.mock.calls, ...log.warn.mock.calls].filter(([, m]) => m === msg).map(([o]) => o);

beforeEach(setup);
afterEach(async () => {
  detach();
  vi.useRealTimers();
  await t.close();
});

describe('wa bridge / dropped messages', () => {
  it('logs one line per dropped message with ids and kinds only, never the chat digits', () => {
    t.wa.emit('messageDropped', {
      id: 'DROP-1',
      chatJid: '60123456789@s.whatsapp.net',
      reason: 'ciphertext',
      detail: 'missing_keys',
      kind: 'phone',
      source: 'live',
    });
    t.wa.emit('messageDropped', {
      id: 'DROP-2',
      chatJid: GROUP,
      reason: 'unsupported',
      detail: 'pollCreationMessage',
      source: 'live',
    });
    const lines = log.warn.mock.calls.filter(([, m]) => m === 'wa message dropped');
    expect(lines.map(([o]) => o)).toEqual([
      { inboxId: 1, id: 'DROP-1', reason: 'ciphertext', detail: 'missing_keys', kind: 'phone' },
      {
        inboxId: 1,
        id: 'DROP-2',
        reason: 'unsupported',
        detail: 'pollCreationMessage',
        kind: 'group',
      },
    ]);
    expect(JSON.stringify(lines)).not.toContain('60123456789');
  });

  it('jidKind names the address kind only', () => {
    expect(jidKind(GROUP)).toBe('group');
    expect(jidKind('123@lid')).toBe('lid');
    expect(jidKind('60123@s.whatsapp.net')).toBe('direct');
    expect(jidKind('status@broadcast')).toBe('other');
    expect(jidKind(null)).toBe('other');
  });

  it('a detached bridge logs nothing', () => {
    detach();
    t.wa.emit('messageDropped', { id: 'X', chatJid: GROUP, reason: 'empty', source: 'live' });
    expect(logged('wa message dropped')).toEqual([]);
  });
});

describe('wa bridge / group names', () => {
  beforeEach(() => {
    const chats = getChats(t.ctx);
    chats.upsertFromWa({ jid: GROUP, type: 'group', name: 'Old name' });
    chats.upsertFromWa({ jid: OTHER_GROUP, type: 'group', name: 'Same name' });
  });
  const nameOf = (jid: string) => getChats(t.ctx).get(jid)?.name;

  it('20 s after open, renames stored groups whose WhatsApp name changed, creates nothing', async () => {
    const list = vi.spyOn(t.wa, 'listGroupSubjects').mockResolvedValue([
      { jid: GROUP, subject: '  New name ' },
      { jid: OTHER_GROUP, subject: 'Same name' },
      { jid: UNKNOWN_GROUP, subject: 'Never seen' },
      { jid: '60123@s.whatsapp.net', subject: 'Not a group' },
      { jid: GROUP, subject: '   ' },
    ]);
    const updated: string[] = [];
    t.ctx.bus.on('chat:updated', (c) => updated.push(c.jid));
    open();
    await vi.advanceTimersByTimeAsync(GROUP_NAMES_DELAY_MS - 1);
    expect(list).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(list).toHaveBeenCalledOnce();
    expect(nameOf(GROUP)).toBe('New name');
    expect(nameOf(OTHER_GROUP)).toBe('Same name');
    expect(getChats(t.ctx).get(UNKNOWN_GROUP)).toBeNull();
    expect(updated).toEqual([GROUP]);
    expect(logged('group names refreshed')).toEqual([{ inboxId: 1, checked: 5, changed: 1 }]);
  });

  it('never renames a hidden chat (it belongs to the number before a relink)', async () => {
    t.ctx.db.prepare('UPDATE chats SET hidden_at = ? WHERE jid = ?').run(Date.now(), GROUP);
    vi.spyOn(t.wa, 'listGroupSubjects').mockResolvedValue([{ jid: GROUP, subject: 'New name' }]);
    open();
    await vi.advanceTimersByTimeAsync(GROUP_NAMES_DELAY_MS);
    await flush();
    // (the open may also archive the hidden chat under a new key: look the name up anywhere)
    const renamed = t.ctx.db
      .prepare("SELECT COUNT(*) AS n FROM chats WHERE name = 'New name'")
      .get() as { n: number };
    expect(renamed.n).toBe(0);
    const row = t.ctx.db.prepare('SELECT hidden_at FROM chats WHERE jid = ?').get(GROUP) as
      { hidden_at: number | null } | undefined;
    expect(row?.hidden_at).not.toBeNull(); // still the hidden chat: chats.get skips it, so it is never renamed
    expect(logged('group names refreshed')).toEqual([{ inboxId: 1, checked: 1, changed: 0 }]);
  });

  it('at most once in 30 minutes per inbox, across reconnects', async () => {
    const list = vi.spyOn(t.wa, 'listGroupSubjects').mockResolvedValue([]);
    open();
    await vi.advanceTimersByTimeAsync(GROUP_NAMES_DELAY_MS);
    drop();
    open();
    await vi.advanceTimersByTimeAsync(GROUP_NAMES_DELAY_MS);
    expect(list).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(GROUP_NAMES_EVERY_MS);
    drop();
    open();
    await vi.advanceTimersByTimeAsync(GROUP_NAMES_DELAY_MS);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('a connection that drops before the delay cancels the refresh; detaching does too', async () => {
    const list = vi.spyOn(t.wa, 'listGroupSubjects').mockResolvedValue([]);
    open();
    await vi.advanceTimersByTimeAsync(GROUP_NAMES_DELAY_MS / 2);
    drop();
    await vi.advanceTimersByTimeAsync(GROUP_NAMES_DELAY_MS);
    expect(list).not.toHaveBeenCalled();
    open();
    detach();
    await vi.advanceTimersByTimeAsync(GROUP_NAMES_DELAY_MS);
    expect(list).not.toHaveBeenCalled();
  });

  it('WhatsApp unavailable is swallowed; another error logs its name only', async () => {
    const list = vi
      .spyOn(t.wa, 'listGroupSubjects')
      .mockRejectedValueOnce(new WaUnavailableError())
      .mockRejectedValueOnce(new TypeError('secret detail'));
    open();
    await vi.advanceTimersByTimeAsync(GROUP_NAMES_DELAY_MS);
    await flush();
    expect(logged('group names not refreshed')).toEqual([]);
    await vi.advanceTimersByTimeAsync(GROUP_NAMES_EVERY_MS);
    drop();
    open();
    await vi.advanceTimersByTimeAsync(GROUP_NAMES_DELAY_MS);
    await flush();
    expect(list).toHaveBeenCalledTimes(2);
    expect(logged('group names not refreshed')).toEqual([{ inboxId: 1, errName: 'TypeError' }]);
    expect(nameOf(GROUP)).toBe('Old name');
  });

  it('a result that arrives after the connection dropped changes nothing', async () => {
    let resolve!: (v: Array<{ jid: string; subject: string }>) => void;
    vi.spyOn(t.wa, 'listGroupSubjects').mockReturnValue(new Promise((r) => (resolve = r)));
    open();
    await vi.advanceTimersByTimeAsync(GROUP_NAMES_DELAY_MS);
    drop();
    resolve([{ jid: GROUP, subject: 'Late name' }]);
    await flush();
    expect(nameOf(GROUP)).toBe('Old name');
  });
});

describe('wa bridge / contact names resync', () => {
  const marker = () => t.ctx.settings.get<unknown>(contactsSyncedKey(1), null);

  it('30 s after the first open of a number, once; the marker keeps later opens quiet', async () => {
    const resync = vi.spyOn(t.wa, 'resyncContacts').mockResolvedValue();
    open();
    await vi.advanceTimersByTimeAsync(CONTACTS_RESYNC_DELAY_MS - 1);
    expect(resync).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(resync).toHaveBeenCalledOnce();
    expect(marker()).not.toBeNull();
    expect(logged('contacts resynced')).toEqual([{ inboxId: 1, ms: expect.any(Number) }]);

    drop();
    await vi.advanceTimersByTimeAsync(CONTACTS_RESYNC_RETRY_MS);
    open();
    await vi.advanceTimersByTimeAsync(CONTACTS_RESYNC_DELAY_MS);
    expect(resync).toHaveBeenCalledOnce();
  });

  it('a failed try waits a day; a dropped connection retries at the next open', async () => {
    const resync = vi
      .spyOn(t.wa, 'resyncContacts')
      .mockRejectedValueOnce(new Error('boom'))
      .mockRejectedValueOnce(new WaUnavailableError())
      .mockResolvedValue();
    open();
    await vi.advanceTimersByTimeAsync(CONTACTS_RESYNC_DELAY_MS);
    await flush();
    expect(marker()).toBeNull();
    expect(logged('contacts resync failed')).toEqual([{ inboxId: 1, errName: 'Error' }]);
    drop();
    open();
    await vi.advanceTimersByTimeAsync(CONTACTS_RESYNC_DELAY_MS);
    expect(resync).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(CONTACTS_RESYNC_RETRY_MS);
    drop();
    open();
    await vi.advanceTimersByTimeAsync(CONTACTS_RESYNC_DELAY_MS);
    await flush();
    expect(resync).toHaveBeenCalledTimes(2); // unavailable: no day's wait
    drop();
    open();
    await vi.advanceTimersByTimeAsync(CONTACTS_RESYNC_DELAY_MS);
    await flush();
    expect(resync).toHaveBeenCalledTimes(3);
    expect(marker()).not.toBeNull();
  });

  it('a log out or another number clears the marker, so the next link resyncs', async () => {
    const resync = vi.spyOn(t.wa, 'resyncContacts').mockResolvedValue();
    open();
    await vi.advanceTimersByTimeAsync(CONTACTS_RESYNC_DELAY_MS);
    await flush();
    expect(marker()).not.toBeNull();

    t.wa.simulateStatus({ state: 'logged_out', me: null });
    expect(marker()).toBeNull();
    open();
    await vi.advanceTimersByTimeAsync(CONTACTS_RESYNC_DELAY_MS);
    await flush();
    expect(resync).toHaveBeenCalledTimes(2);

    drop();
    t.wa.simulateStatus({ state: 'open', me: { jid: '60999999999@s.whatsapp.net', name: 'New' } });
    expect(t.ctx.inboxes.repo.get(1)?.own_jid).toBe('60999999999@s.whatsapp.net');
    await vi.advanceTimersByTimeAsync(CONTACTS_RESYNC_DELAY_MS);
    await flush();
    expect(resync).toHaveBeenCalledTimes(3);
  });

  it('an adapter without resyncContacts or listGroupSubjects schedules nothing', async () => {
    const wa = t.wa as unknown as Record<string, unknown>;
    wa.resyncContacts = undefined;
    wa.listGroupSubjects = undefined;
    open();
    await vi.advanceTimersByTimeAsync(CONTACTS_RESYNC_DELAY_MS + GROUP_NAMES_DELAY_MS);
    expect(vi.getTimerCount()).toBe(0);
    expect(marker()).toBeNull();
  });
});
