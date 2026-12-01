import { cp, mkdir, readdir, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { AuthenticationState } from 'baileys';
import type { WaAuthStorage } from '../types.js';
import { useFileAuthState } from './file-auth-state.js';
import { createRemoteAuthStore } from './remote-auth-store.js';

export interface AuthStore {
  readonly dir: string;
  /** Load (or create) the multi-file auth state (crash-safe writes, see file-auth-state.ts). */
  load(): Promise<{ state: AuthenticationState; saveCreds: () => Promise<void> }>;
  /** Remove all auth/session files. */
  wipe(): Promise<void>;
  /** Copy the auth dir to `${dir}.bak-<ts>` (the last AUTH_BACKUPS_KEPT are kept); returns the backup path. */
  backup(): Promise<string>;
}

/**
 * Backups this code makes and prunes. Older `.bak-<ts>` folders (the 500 wipe before 0.1.91) may hold
 * the only copy of a login that still works: they are never pruned.
 */
export const BACKUP_MARK = '.bak-logout-';

/** Login backups kept per auth folder: each one holds full credentials, so never keep them all. */
export const AUTH_BACKUPS_KEPT = 3;

/** Removes all but the newest `keep` `${dir}.bak-<ts>` folders. */
export async function pruneAuthBackups(dir: string, keep = AUTH_BACKUPS_KEPT): Promise<string[]> {
  const prefix = `${basename(dir)}${BACKUP_MARK}`;
  const parent = dirname(dir);
  const names = await readdir(parent).catch(() => [] as string[]);
  const old = names
    .filter((n) => n.startsWith(prefix) && /^\d+$/.test(n.slice(prefix.length)))
    .sort((a, b) => Number(b.slice(prefix.length)) - Number(a.slice(prefix.length)))
    .slice(keep);
  for (const name of old) await rm(join(parent, name), { recursive: true, force: true });
  return old;
}

export function createAuthStore(dir: string, storage?: WaAuthStorage): AuthStore {
  if (storage) return createRemoteAuthStore(dir, storage);
  return {
    dir,
    async load() {
      await mkdir(dir, { recursive: true });
      return useFileAuthState(dir);
    },
    async wipe() {
      await rm(dir, { recursive: true, force: true });
    },
    async backup() {
      const target = `${dir}${BACKUP_MARK}${Date.now()}`;
      await cp(dir, target, { recursive: true, force: true }).catch(
        (err: NodeJS.ErrnoException) => {
          if (err.code !== 'ENOENT') throw err;
        },
      );
      await pruneAuthBackups(dir);
      return target;
    },
  };
}
