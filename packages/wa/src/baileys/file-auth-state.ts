import { randomBytes } from 'node:crypto';
import { mkdir, open, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  BufferJSON,
  initAuthCreds,
  proto,
  type AuthenticationCreds,
  type AuthenticationState,
  type SignalDataSet,
  type SignalDataTypeMap,
} from 'baileys';

/**
 * Crash-safe replacement for Baileys' `useMultiFileAuthState` (7.0.0-rc14, same file names and JSON
 * encoding, so an existing `wa-auth/` folder loads unchanged). Differences:
 * - every write goes to `<file>.tmp-<random>`, is fsynced and renamed over the target;
 * - `creds.json` keeps the previous good copy in `creds.json.prev`;
 * - an unreadable `creds.json` falls back to `.prev`, else throws `AUTH_CREDS_CORRUPT`: never a new identity
 *   while a creds file exists (a fresh identity would overwrite the login on the next save);
 * - an unreadable key file is moved aside to `<file>.corrupt-<ts>` and read as missing.
 */

export const CREDS_FILE = 'creds.json';
export const CREDS_PREV_FILE = 'creds.json.prev';
export const AUTH_CREDS_CORRUPT = 'AUTH_CREDS_CORRUPT';

/** Key files written at once by one `keys.set` (each holds a file handle until it is renamed). */
export const KEY_WRITE_CONCURRENCY = 16;

/** Runs `tasks` with at most `limit` at once; rejects with the first error after all have settled. */
async function runLimited(tasks: Array<() => Promise<unknown>>, limit: number): Promise<void> {
  let next = 0;
  let firstError: unknown;
  const worker = async () => {
    while (next < tasks.length) {
      const task = tasks[next++]!;
      try {
        await task();
      } catch (err) {
        firstError ??= err;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
  if (firstError !== undefined) throw firstError;
}

const RENAME_TRIES = 3;
const RENAME_RETRY_MS = 50;
const TMP_MARK = '.tmp-';

/** Per-path lock (Baileys uses async-mutex keyed by path): one read or write of a file at a time. */
const fileLocks = new Map<string, Promise<unknown>>();
function withFileLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const prev = fileLocks.get(path) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => undefined);
  fileLocks.set(path, tail);
  void tail.then(() => {
    if (fileLocks.get(path) === tail) fileLocks.delete(path);
  });
  return run;
}

const fixFileName = (file: string): string => file.replaceAll('/', '__').replaceAll(':', '-');

const errCode = (err: unknown): string | undefined => (err as NodeJS.ErrnoException)?.code;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Renames, retrying a few times on Windows locks (antivirus, indexer). */
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (err) {
      const code = errCode(err);
      const retryable = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
      if (!retryable || attempt >= RENAME_TRIES) throw err;
      await sleep(RENAME_RETRY_MS * attempt);
    }
  }
}

async function syncDir(dir: string): Promise<void> {
  if (process.platform === 'win32') return; // directories cannot be opened for fsync there
  const handle = await open(dir, 'r').catch(() => null);
  if (!handle) return;
  await handle.sync().catch(() => undefined);
  await handle.close().catch(() => undefined);
}

/** Writes `text` to `path` atomically: temp file, fsync, rename. */
export async function writeFileAtomic(path: string, text: string): Promise<void> {
  const tmp = `${path}${TMP_MARK}${randomBytes(6).toString('hex')}`;
  try {
    const handle = await open(tmp, 'w', 0o600);
    try {
      await handle.writeFile(text, 'utf-8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await renameWithRetry(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

type ReadResult = { kind: 'missing' } | { kind: 'corrupt' } | { kind: 'ok'; value: unknown };

async function readJson(path: string): Promise<ReadResult> {
  let text: string;
  try {
    text = await readFile(path, { encoding: 'utf-8' });
  } catch (err) {
    if (errCode(err) === 'ENOENT') return { kind: 'missing' };
    throw err;
  }
  try {
    return { kind: 'ok', value: JSON.parse(text, BufferJSON.reviver) as unknown };
  } catch {
    return { kind: 'corrupt' };
  }
}

function credsCorrupt(dir: string): Error {
  const err = new Error(
    `WhatsApp login file ${join(dir, CREDS_FILE)} is damaged and no good backup copy exists`,
  ) as NodeJS.ErrnoException;
  err.code = AUTH_CREDS_CORRUPT;
  return err;
}

/** Removes `*.tmp-*` files left by a write that never finished. */
async function cleanStrayTmp(dir: string): Promise<void> {
  const names = await readdir(dir).catch(() => [] as string[]);
  await Promise.all(
    names
      .filter((n) => n.includes(TMP_MARK))
      .map((n) => rm(join(dir, n), { force: true }).catch(() => undefined)),
  );
}

async function loadCreds(dir: string): Promise<AuthenticationCreds> {
  const credsPath = join(dir, CREDS_FILE);
  const prevPath = join(dir, CREDS_PREV_FILE);
  const main = await withFileLock(credsPath, () => readJson(credsPath));
  if (main.kind === 'ok' && main.value) return main.value as AuthenticationCreds;
  const prev = await withFileLock(prevPath, () => readJson(prevPath));
  if (prev.kind === 'ok' && prev.value) return prev.value as AuthenticationCreds;
  if (main.kind === 'missing' && prev.kind === 'missing') return initAuthCreds();
  throw credsCorrupt(dir);
}

export async function useFileAuthState(
  dir: string,
): Promise<{ state: AuthenticationState; saveCreds: () => Promise<void> }> {
  const info = await stat(dir).catch(() => null);
  if (info && !info.isDirectory()) {
    throw new Error(
      `found something that is not a directory at ${dir}, either delete it or specify a different location`,
    );
  }
  if (!info) await mkdir(dir, { recursive: true });
  await cleanStrayTmp(dir);

  // Key files: each is fsynced and renamed; the folder is synced once per batch (keys.set), not per file.
  const writeData = (data: unknown, file: string) => {
    const path = join(dir, fixFileName(file));
    return withFileLock(path, () =>
      writeFileAtomic(path, JSON.stringify(data, BufferJSON.replacer)),
    );
  };

  const readKey = (file: string) => {
    const path = join(dir, fixFileName(file));
    return withFileLock(path, async () => {
      let result: ReadResult;
      try {
        result = await readJson(path);
      } catch {
        return null; // unreadable for another reason (locked, permissions): Baileys reads it as missing too
      }
      if (result.kind === 'ok') return result.value;
      if (result.kind === 'corrupt') {
        // Keep it for diagnosis; Baileys re-establishes the session or key.
        await renameWithRetry(path, `${path}.corrupt-${Date.now()}`).catch(() => undefined);
      }
      return null;
    });
  };

  const removeData = (file: string) => {
    const path = join(dir, fixFileName(file));
    return withFileLock(path, () => rm(path, { force: true }).catch(() => undefined));
  };

  const saveCredsFile = async (creds: AuthenticationCreds) => {
    const credsPath = join(dir, CREDS_FILE);
    const prevPath = join(dir, CREDS_PREV_FILE);
    await withFileLock(credsPath, async () => {
      // Promote the current file to .prev only when it is good, so a damaged file never replaces a good backup.
      const current = await readFile(credsPath, { encoding: 'utf-8' }).catch(() => null);
      if (current !== null) {
        let good: boolean;
        try {
          JSON.parse(current);
          good = true;
        } catch {
          good = false;
        }
        if (good) await withFileLock(prevPath, () => writeFileAtomic(prevPath, current));
      }
      await writeFileAtomic(credsPath, JSON.stringify(creds, BufferJSON.replacer));
      await syncDir(dir);
    });
  };

  const creds = await loadCreds(dir);

  return {
    state: {
      creds,
      keys: {
        get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
          const data: { [id: string]: SignalDataTypeMap[T] } = {};
          await Promise.all(
            ids.map(async (id) => {
              let value = (await readKey(`${type}-${id}.json`)) as unknown;
              if (type === 'app-state-sync-key' && value) {
                value = proto.Message.AppStateSyncKeyData.fromObject(value as object);
              }
              data[id] = value as SignalDataTypeMap[T];
            }),
          );
          return data;
        },
        set: async (data: SignalDataSet) => {
          const tasks: Array<() => Promise<unknown>> = [];
          for (const category in data) {
            const entries = data[category as keyof SignalDataSet] ?? {};
            for (const id in entries) {
              const value = (entries as Record<string, unknown>)[id];
              const file = `${category}-${id}.json`;
              tasks.push(() => (value ? writeData(value, file) : removeData(file)));
            }
          }
          // A pre-key upload writes ~800 files: bound the open handles (launchd allows 256 by default).
          await runLimited(tasks, KEY_WRITE_CONCURRENCY);
          if (tasks.length) await syncDir(dir);
        },
      },
    },
    saveCreds: () => saveCredsFile(creds),
  };
}
