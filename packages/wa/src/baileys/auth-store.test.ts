import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AUTH_BACKUPS_KEPT, BACKUP_MARK, createAuthStore, pruneAuthBackups } from './auth-store.js';

let root: string | null = null;
afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true });
  root = null;
});

describe('auth store backups', () => {
  it('keeps only the newest backups it made, never an older-style backup', async () => {
    root = await mkdtemp(join(tmpdir(), 'wa-auth-'));
    const dir = join(root, 'wa-auth');
    await mkdir(dir);
    await writeFile(join(dir, 'creds.json'), '{}');
    for (const ts of [100, 300, 200, 400]) await mkdir(join(root, `wa-auth${BACKUP_MARK}${ts}`));
    await mkdir(join(root, `wa-auth${BACKUP_MARK}notanumber`));
    // Made by the 500 wipe before 0.1.91: may be the only copy of a login that still works.
    await mkdir(join(root, 'wa-auth.bak-50'));
    await mkdir(join(root, 'other.bak-logout-1'));

    const store = createAuthStore(dir);
    const target = await store.backup();
    const mine = (await readdir(root)).filter((n) => n.startsWith(`wa-auth${BACKUP_MARK}`)).sort();
    expect(mine).toHaveLength(AUTH_BACKUPS_KEPT + 1); // + the one that is not a timestamp
    expect(mine).toContain(target.slice(root.length + 1));
    expect(mine).toEqual(
      expect.arrayContaining([
        `wa-auth${BACKUP_MARK}300`,
        `wa-auth${BACKUP_MARK}400`,
        `wa-auth${BACKUP_MARK}notanumber`,
      ]),
    );
    expect(mine).not.toContain(`wa-auth${BACKUP_MARK}100`);
    expect(await readdir(join(root, target.slice(root.length + 1)))).toEqual(['creds.json']);
    expect(await readdir(root)).toEqual(
      expect.arrayContaining(['wa-auth.bak-50', 'other.bak-logout-1']),
    );
  });

  it('prunes nothing when the parent folder is missing', async () => {
    expect(await pruneAuthBackups('/no/such/dir/wa-auth')).toEqual([]);
  });
});

describe('auth store load', () => {
  it('creates the folder and saves creds crash-safely (keeps the previous copy)', async () => {
    root = await mkdtemp(join(tmpdir(), 'wa-auth-'));
    const dir = join(root, 'wa-auth');
    const store = createAuthStore(dir);
    const { state, saveCreds } = await store.load();
    await saveCreds();
    Object.assign(state.creds, { registrationId: 99 });
    await saveCreds();
    expect((await readdir(dir)).sort()).toEqual(['creds.json', 'creds.json.prev']);
    expect((await store.load()).state.creds.registrationId).toBe(99);
  });

  it('refuses to start over when creds.json is damaged', async () => {
    root = await mkdtemp(join(tmpdir(), 'wa-auth-'));
    const dir = join(root, 'wa-auth');
    await mkdir(dir);
    await writeFile(join(dir, 'creds.json'), '{"noiseKey":');
    await expect(createAuthStore(dir).load()).rejects.toMatchObject({
      code: 'AUTH_CREDS_CORRUPT',
    });
  });
});
