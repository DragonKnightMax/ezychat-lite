/**
 * The WhatsApp Web version to announce. WhatsApp refuses clients whose version is too old, so Baileys
 * suggests looking up the newest one from its GitHub copy on every connect. That lookup has no
 * timeout, and awaiting it before the socket held every connect (and every new QR) at "connecting"
 * while GitHub was slow or blocked. A connect never waits for it now: it uses the last version
 * looked up (or Baileys' bundled one) at once, and the lookup refreshes in the background, bounded
 * by `timeoutMs` and cached, so a connect WhatsApp refused for an old version retries with the new one.
 */
export type WaVersion = [number, number, number];

export interface WaVersionLookup {
  version: WaVersion;
  /** From Baileys' GitHub file because WhatsApp Web's page failed: it may lag behind WhatsApp Web. */
  fallback?: boolean;
}

export interface WaVersionSourceOptions {
  fetchLatest: () => Promise<WaVersionLookup>;
  timeoutMs?: number;
  /** How long a fetched version is reused before the next lookup. */
  ttlMs?: number;
  /** How long to skip the lookup after a failure or timeout. */
  failureTtlMs?: number;
  now?: () => number;
}

export const WA_VERSION_TIMEOUT_MS = 10_000;
/** The WhatsApp Web page gets half the lookup time, so the fallback still fits inside `WA_VERSION_TIMEOUT_MS`. */
export const WA_WEB_LOOKUP_MS = 5_000;

export interface NewestVersionLookups {
  /** WhatsApp Web's own page (Baileys `fetchLatestWaWebVersion`): `isLatest` false means it failed. */
  waWeb: () => Promise<{ version: number[]; isLatest: boolean }>;
  /** Baileys' version file on GitHub (`fetchLatestBaileysVersion`). */
  baileys: () => Promise<{ version: number[] }>;
  waWebTimeoutMs?: number;
}

/** A well-formed WhatsApp Web version triple, as stored or looked up. */
export const isWaVersion = (v: unknown): v is WaVersion =>
  Array.isArray(v) && v.length === 3 && v.every((n) => Number.isSafeInteger(n) && n >= 0);

/**
 * The newest WhatsApp Web version: WhatsApp's own page first, Baileys' GitHub file only when the page fails.
 * The GitHub file can lag behind WhatsApp Web, and WhatsApp then refuses every new link with 405
 * "Connection Failure" before any QR.
 */
export async function fetchNewestWaVersion(
  lookups: NewestVersionLookups,
): Promise<WaVersionLookup> {
  let timer: NodeJS.Timeout | undefined;
  const bound = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), lookups.waWebTimeoutMs ?? WA_WEB_LOOKUP_MS);
    timer.unref?.();
  });
  const web = await Promise.race([lookups.waWeb().catch(() => null), bound]).finally(() =>
    clearTimeout(timer),
  );
  if (web?.isLatest && isWaVersion(web.version)) return { version: web.version };
  const { version } = await lookups.baileys();
  if (!isWaVersion(version)) throw new Error('WA version lookup returned no version');
  return { version, fallback: true };
}
const WA_VERSION_TTL_MS = 6 * 60 * 60_000;
const WA_VERSION_FAILURE_TTL_MS = 10 * 60_000;

export interface WaVersionRefresh {
  version: WaVersion | undefined;
  /** Set when this refresh tried the lookup and it failed or timed out. */
  error?: unknown;
}

export interface WaVersionSource {
  /** The version to connect with now: the last one looked up, else undefined (Baileys' bundled one). */
  current(): WaVersion | undefined;
  /**
   * Looks the version up unless a recent result is cached (`force` skips the cache: WhatsApp refused
   * the version with 405); never rejects, one lookup at a time.
   * `refused` names the version WhatsApp refused ('bundled' = none was known): when another inbox
   * already replaced it, nothing is looked up and the newer version is returned as it is.
   */
  refresh(opts?: { force?: boolean; refused?: string }): Promise<WaVersionRefresh>;
  /**
   * Starts from a version saved by an earlier process (the last one WhatsApp accepted), so the first
   * connect after a restart does not announce Baileys' bundled build. Ignored when a version is
   * already known or the value is malformed; does not delay the next lookup.
   */
  seed(version: unknown): void;
}

export function createWaVersionSource(opts: WaVersionSourceOptions): WaVersionSource {
  const timeoutMs = opts.timeoutMs ?? WA_VERSION_TIMEOUT_MS;
  const ttlMs = opts.ttlMs ?? WA_VERSION_TTL_MS;
  const failureTtlMs = opts.failureTtlMs ?? WA_VERSION_FAILURE_TTL_MS;
  const now = opts.now ?? Date.now;
  let version: WaVersion | undefined;
  let nextLookupAt = 0;
  let inflight: Promise<WaVersionRefresh> | null = null;
  let inflightForced = false;
  const label = () => version?.join('.') ?? 'bundled';

  const lookup = async (forced: boolean): Promise<WaVersionRefresh> => {
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`WA version lookup timed out after ${timeoutMs} ms`)),
          timeoutMs,
        );
        timer.unref?.();
      });
      const found = await Promise.race([opts.fetchLatest(), timeout]);
      const refusedSame = forced && found.version.join('.') === version?.join('.');
      if (found.fallback && version && (!forced || refusedSame)) {
        // GitHub's file can lag behind WhatsApp Web: never let it replace a version we already know,
        // unless WhatsApp just refused that version (forced) and GitHub has a different one.
        nextLookupAt = now() + failureTtlMs;
        return { version };
      }
      version = found.version;
      // WhatsApp Web's page still names the version WhatsApp just refused: it may be behind, ask again soon.
      nextLookupAt = now() + (found.fallback || refusedSame ? failureTtlMs : ttlMs);
      return { version };
    } catch (error) {
      nextLookupAt = now() + failureTtlMs;
      return { version, error };
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    current: () => version,
    seed(saved) {
      if (version === undefined && isWaVersion(saved)) version = [saved[0], saved[1], saved[2]];
    },
    refresh(refreshOpts) {
      // A refusal of a version another inbox already replaced needs no lookup: forcing one could put
      // the lagging GitHub version back in place of the newer one.
      const stale = refreshOpts?.refused !== undefined && refreshOpts.refused !== label();
      const force = !!refreshOpts?.force && !stale;
      if (inflight) {
        if (!force || inflightForced) return inflight;
        // The running lookup started before the refusal and may keep the refused version: look again
        // after it, forced.
        const queued: Promise<WaVersionRefresh> = inflight
          .then(() => lookup(true))
          .finally(() => {
            if (inflight === queued) inflight = null;
          });
        inflightForced = true;
        inflight = queued;
        return queued;
      }
      if (!force && now() < nextLookupAt) return Promise.resolve({ version });
      inflightForced = force;
      const started: Promise<WaVersionRefresh> = lookup(force).finally(() => {
        if (inflight === started) inflight = null;
      });
      inflight = started;
      return started;
    },
  };
}
