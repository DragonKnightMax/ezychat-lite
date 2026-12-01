import { initAuthCreds, makeWASocket } from 'baileys';
import pino from 'pino';
import { currentWaVersion, refreshWaVersion, WA_BROWSER } from './adapter.js';
import { DisconnectCode } from './disconnect.js';

/**
 * WhatsApp canary (ported from EzyChat Cloud, 2026-12-01). WhatsApp changes what it accepts without
 * notice: a too-old version (405, 2026-12-01) or a retired browser identity (428) stops every new link
 * before the QR, and saved sessions on the next reconnect. The canary opens one throw-away, unlinked
 * connection with exactly the settings real inboxes use (version source, browser identity, Baileys
 * build), waits for the first QR and closes. No phone, number or saved session is involved: the auth
 * state lives in memory and is dropped.
 * A 405 also looks the version up again at once, so the next real reconnect does not announce the
 * refused one.
 */
export type WaCanaryResult =
  | { ok: true; waVersion: string | null; ms: number }
  | {
      ok: false;
      reason: 'closed' | 'timeout' | 'error';
      code: number | null;
      message: string;
      waVersion: string | null;
      /** After a 405: the version the forced lookup found (null = none, or the lookup failed). */
      nextVersion?: string | null;
      ms: number;
    };

type Triple = [number, number, number];

/** The smallest socket surface the canary uses, so tests can drive it without WhatsApp. */
export interface CanarySocket {
  ev: { on(event: 'connection.update', listener: (u: CanaryUpdate) => void): void };
  end(error: Error | undefined): void;
}
export interface CanaryUpdate {
  qr?: string;
  connection?: string;
  lastDisconnect?: { error?: { output?: { statusCode?: number }; message?: string } };
}

export interface WaCanaryOptions {
  timeoutMs?: number;
  now?: () => number;
  /** @internal tests */
  makeSocket?: (config: { version?: Triple; browser: [string, string, string] }) => CanarySocket;
  /** @internal tests: the version source; defaults to the one real inboxes share. */
  versions?: {
    refresh(opts?: { force?: boolean; refused?: string }): Promise<{ version: Triple | undefined }>;
    current(): Triple | undefined;
  };
}

export const WA_CANARY_TIMEOUT_MS = 20_000;

function defaultSocket(config: {
  version?: Triple;
  browser: [string, string, string];
}): CanarySocket {
  const keys: Record<string, Record<string, unknown>> = {};
  return makeWASocket({
    ...(config.version ? { version: config.version } : {}),
    browser: config.browser,
    logger: pino({ level: 'silent' }) as never,
    markOnlineOnConnect: false,
    syncFullHistory: false,
    auth: {
      creds: initAuthCreds(),
      keys: {
        get: (type: string, ids: string[]) =>
          Object.fromEntries(ids.map((id) => [id, keys[type]?.[id]])) as never,
        set: (data: Record<string, Record<string, unknown>>) => {
          for (const [type, values] of Object.entries(data))
            keys[type] = { ...keys[type], ...values };
        },
      },
    },
  }) as unknown as CanarySocket;
}

const text = (error: unknown) => String((error as Error)?.message ?? error).slice(0, 200);

/** One handshake probe. Never rejects; always closes its socket. */
export async function runWaCanary(opts: WaCanaryOptions = {}): Promise<WaCanaryResult> {
  const now = opts.now ?? Date.now;
  const timeoutMs = opts.timeoutMs ?? WA_CANARY_TIMEOUT_MS;
  const versions = opts.versions ?? { refresh: refreshWaVersion, current: currentWaVersion };
  const started = now();
  // Same version a real connect would use now: the cached live one, looked up first if the cache is stale.
  await versions.refresh();
  const version = versions.current();
  const waVersion = version ? version.join('.') : null;
  let sock: CanarySocket | undefined;
  try {
    sock = (opts.makeSocket ?? defaultSocket)({
      ...(version ? { version } : {}),
      browser: WA_BROWSER,
    });
  } catch (error) {
    return {
      ok: false,
      reason: 'error',
      code: null,
      message: text(error),
      waVersion,
      ms: now() - started,
    };
  }
  const made = sock;
  const result = await new Promise<WaCanaryResult>((resolve) => {
    const timer = setTimeout(
      () =>
        resolve({
          ok: false,
          reason: 'timeout',
          code: null,
          message: `no QR within ${timeoutMs} ms`,
          waVersion,
          ms: now() - started,
        }),
      timeoutMs,
    );
    timer.unref?.();
    made.ev.on('connection.update', (u) => {
      if (u.qr) {
        clearTimeout(timer);
        resolve({ ok: true, waVersion, ms: now() - started });
      } else if (u.connection === 'close') {
        clearTimeout(timer);
        const err = u.lastDisconnect?.error;
        resolve({
          ok: false,
          reason: 'closed',
          code: err?.output?.statusCode ?? null,
          message: text(err?.message ?? 'connection closed'),
          waVersion,
          ms: now() - started,
        });
      }
    });
  });
  try {
    made.end(undefined);
  } catch {
    // Already closed.
  }
  if (!result.ok && result.code === DisconnectCode.connectionFailure) {
    // WhatsApp refused the version: replace it now, before a real inbox has to reconnect with it.
    const found = await versions.refresh({ force: true, refused: waVersion ?? 'bundled' });
    return { ...result, nextVersion: found.version ? found.version.join('.') : null };
  }
  return result;
}
