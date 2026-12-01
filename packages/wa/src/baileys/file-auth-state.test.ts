import { mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import type * as FsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BufferJSON, initAuthCreds, proto } from 'baileys';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fsFault = vi.hoisted(() => ({ emfileOnce: false, renameLocked: 0 }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof FsPromises>();
  return {
    ...real,
    rename: (async (from: string, to: string) => {
      if (fsFault.renameLocked > 0) {
        fsFault.renameLocked--;
        throw Object.assign(new Error('locked by antivirus'), { code: 'EPERM' });
      }
      return real.rename(from, to);
    }) as typeof real.rename,
    readFile: ((...args: Parameters<typeof real.readFile>) => {
      if (fsFault.emfileOnce && String(args[0]).includes('session-')) {
        fsFault.emfileOnce = false;
        return Promise.reject(Object.assign(new Error('too many open files'), { code: 'EMFILE' }));
      }
      return real.readFile(...args);
    }) as typeof real.readFile,
  };
});
import {
  AUTH_CREDS_CORRUPT,
  CREDS_FILE,
  CREDS_PREV_FILE,
  STRAY_TMP_AGE_MS,
  useFileAuthState,
  writeFileAtomic,
} from './file-auth-state.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'wa-file-auth-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const credsText = (registrationId: number) =>
  JSON.stringify({ ...initAuthCreds(), registrationId }, BufferJSON.replacer);

describe('useFileAuthState', () => {
  it('starts with fresh creds when creds.json does not exist', async () => {
    const { state } = await useFileAuthState(join(dir, 'new'));
    expect(state.creds.registrationId).toBeTypeOf('number');
    expect(state.creds.noiseKey.private).toBeInstanceOf(Uint8Array);
    expect(await readdir(join(dir, 'new'))).toEqual([]);
  });

  it('round-trips creds (with buffers) and keys, and removes a key set to null', async () => {
    const first = await useFileAuthState(dir);
    Object.assign(first.state.creds, { registrationId: 4242 });
    await first.saveCreds();
    await first.state.keys.set({
      session: { 'abc:1': new Uint8Array([1, 2, 3]) },
      'pre-key': { '7': { public: new Uint8Array([9]), private: new Uint8Array([8]) } },
    });
    // Baileys' file naming: ':' → '-', '/' → '__'
    expect(await readdir(dir)).toEqual(
      expect.arrayContaining([CREDS_FILE, 'session-abc-1.json', 'pre-key-7.json']),
    );

    const second = await useFileAuthState(dir);
    expect(second.state.creds.registrationId).toBe(4242);
    expect(Buffer.from(second.state.creds.noiseKey.private)).toEqual(
      Buffer.from(first.state.creds.noiseKey.private),
    );
    const sessions = await second.state.keys.get('session', ['abc:1', 'missing']);
    expect(Buffer.from(sessions['abc:1'] as Uint8Array)).toEqual(Buffer.from([1, 2, 3]));
    expect(sessions.missing).toBeNull();
    const preKeys = await second.state.keys.get('pre-key', ['7']);
    expect(Buffer.from(preKeys['7']!.public)).toEqual(Buffer.from([9]));

    await second.state.keys.set({ session: { 'abc:1': null } });
    expect(await readdir(dir)).not.toContain('session-abc-1.json');
    // removing a file that is already gone is fine
    await second.state.keys.set({ session: { 'abc:1': null } });
  });

  it('revives app-state-sync-key values through proto', async () => {
    const { state } = await useFileAuthState(dir);
    const keyData = proto.Message.AppStateSyncKeyData.fromObject({
      keyData: new Uint8Array([5, 6, 7]),
      timestamp: 1234,
    });
    await state.keys.set({ 'app-state-sync-key': { AAAA: keyData } });
    const again = await useFileAuthState(dir);
    const got = await again.state.keys.get('app-state-sync-key', ['AAAA']);
    expect(got.AAAA).toBeInstanceOf(proto.Message.AppStateSyncKeyData);
    expect(Buffer.from(got.AAAA!.keyData!)).toEqual(Buffer.from([5, 6, 7]));
  });

  it('keeps the previous good creds in creds.json.prev and leaves no temp files', async () => {
    const { state, saveCreds } = await useFileAuthState(dir);
    Object.assign(state.creds, { registrationId: 1 });
    await saveCreds();
    expect(await readdir(dir)).toEqual([CREDS_FILE]); // nothing before the first save to keep
    Object.assign(state.creds, { registrationId: 2 });
    await saveCreds();
    Object.assign(state.creds, { registrationId: 3 });
    await saveCreds();
    const prev = JSON.parse(await readFile(join(dir, CREDS_PREV_FILE), 'utf-8')) as {
      registrationId: number;
    };
    expect(prev.registrationId).toBe(2);
    const names = await readdir(dir);
    expect(names.sort()).toEqual([CREDS_FILE, CREDS_PREV_FILE]);
    expect(names.some((n) => n.includes('.tmp-'))).toBe(false);
  });

  it('never promotes a damaged creds.json over a good .prev', async () => {
    await writeFile(join(dir, CREDS_FILE), '{"registrationId": 7, "noi');
    await writeFile(join(dir, CREDS_PREV_FILE), credsText(6));
    const { state, saveCreds } = await useFileAuthState(dir);
    expect(state.creds.registrationId).toBe(6);
    await saveCreds();
    const prev = JSON.parse(await readFile(join(dir, CREDS_PREV_FILE), 'utf-8')) as {
      registrationId: number;
    };
    expect(prev.registrationId).toBe(6);
  });

  it('loads creds.json.prev when creds.json is truncated', async () => {
    await writeFile(join(dir, CREDS_FILE), '');
    await writeFile(join(dir, CREDS_PREV_FILE), credsText(555));
    const { state } = await useFileAuthState(dir);
    expect(state.creds.registrationId).toBe(555);
  });

  it('loads creds.json.prev when creds.json is missing', async () => {
    await writeFile(join(dir, CREDS_PREV_FILE), credsText(556));
    const { state } = await useFileAuthState(dir);
    expect(state.creds.registrationId).toBe(556);
  });

  it('throws AUTH_CREDS_CORRUPT instead of making a new identity when creds are damaged', async () => {
    await writeFile(join(dir, CREDS_FILE), '{"registrationId": 1, "noiseKey": {');
    await expect(useFileAuthState(dir)).rejects.toMatchObject({ code: AUTH_CREDS_CORRUPT });
    // the damaged file is left in place, untouched
    expect(await readFile(join(dir, CREDS_FILE), 'utf-8')).toBe(
      '{"registrationId": 1, "noiseKey": {',
    );

    await writeFile(join(dir, CREDS_PREV_FILE), 'garbage');
    await expect(useFileAuthState(dir)).rejects.toMatchObject({ code: AUTH_CREDS_CORRUPT });
  });

  it('reads a damaged key file as missing and keeps it as .corrupt-*', async () => {
    await writeFile(join(dir, CREDS_FILE), credsText(1));
    await writeFile(join(dir, 'session-bad.json'), '{"type":"Buffer","da');
    const { state } = await useFileAuthState(dir);
    const got = await state.keys.get('session', ['bad']);
    expect(got.bad).toBeNull();
    const names = await readdir(dir);
    expect(names).not.toContain('session-bad.json');
    const kept = names.filter((n) => n.startsWith('session-bad.json.corrupt-'));
    expect(kept).toHaveLength(1);
    expect(await readFile(join(dir, kept[0]!), 'utf-8')).toBe('{"type":"Buffer","da');
  });

  it('cleans old temp files left by an interrupted write on load, never a young one', async () => {
    await writeFile(join(dir, CREDS_FILE), credsText(1));
    const old = new Date(Date.now() - STRAY_TMP_AGE_MS - 1_000);
    for (const name of ['creds.json.tmp-abc123', 'session-x.json.tmp-ffff']) {
      await writeFile(join(dir, name), '{"half');
      await utimes(join(dir, name), old, old);
    }
    // A write still in flight (a reconnect right after pairing loads meanwhile): kept.
    await writeFile(join(dir, 'creds.json.tmp-young1'), '{"paired');
    await useFileAuthState(dir);
    expect((await readdir(dir)).sort()).toEqual([CREDS_FILE, 'creds.json.tmp-young1']);
  });

  it('serialises concurrent writes to one file so the last one wins whole', async () => {
    const { state } = await useFileAuthState(dir);
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        state.keys.set({ session: { same: new Uint8Array([i]) } }),
      ),
    );
    const got = await state.keys.get('session', ['same']);
    expect(Buffer.from(got.same as Uint8Array)).toEqual(Buffer.from([19]));
    expect((await readdir(dir)).some((n) => n.includes('.tmp-'))).toBe(false);
  });

  it('never reports a key missing when the computer is out of file handles', async () => {
    const { state } = await useFileAuthState(dir);
    await state.keys.set({ session: { a: new Uint8Array([1]) } });
    fsFault.emfileOnce = true;
    await expect(state.keys.get('session', ['a'])).rejects.toThrow('too many open files');
    const again = await state.keys.get('session', ['a']);
    expect(Buffer.from(again.a as Uint8Array)).toEqual(Buffer.from([1]));
  });

  it('refuses a path that is not a folder', async () => {
    const file = join(dir, 'file');
    await writeFile(file, 'x');
    await expect(useFileAuthState(file)).rejects.toThrow(/not a directory/);
  });
});

describe('writeFileAtomic', () => {
  it('waits out a file locked by antivirus for a while (Windows) instead of failing the save', async () => {
    const target = join(dir, CREDS_FILE);
    fsFault.renameLocked = 5; // longer than the old 3 tries
    const text = '{"saved":"after the lock"}';
    await writeFileAtomic(target, text);
    expect(fsFault.renameLocked).toBe(0);
    expect(await readFile(target, 'utf-8')).toBe(text);
    expect((await readdir(dir)).some((n) => n.includes('.tmp-'))).toBe(false);
  });

  it('removes its temp file and throws when the rename target cannot be written', async () => {
    // target is an existing folder: rename of a file over a directory fails
    const target = join(dir, 'occupied');
    await (await import('node:fs/promises')).mkdir(target);
    // (Windows reports EPERM there, which is retried: keep the retry window short in the test)
    await expect(writeFileAtomic(target, 'x', true, 200)).rejects.toBeTruthy();
    expect(await readdir(dir)).toEqual(['occupied']);
  });
});
