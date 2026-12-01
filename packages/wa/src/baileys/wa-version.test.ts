import { describe, expect, it, vi } from 'vitest';
import { createWaVersionSource, fetchNewestWaVersion, type WaVersion } from './wa-version.js';

const V: WaVersion = [2, 3000, 1];
const V2: WaVersion = [2, 3000, 2];

describe('createWaVersionSource', () => {
  it('has no version before a lookup finishes, so a connect uses the bundled one at once', async () => {
    let resolve!: (v: { version: WaVersion }) => void;
    const src = createWaVersionSource({
      fetchLatest: () => new Promise((r) => (resolve = r)),
    });
    const pending = src.refresh();
    expect(src.current()).toBeUndefined();
    resolve({ version: V });
    expect(await pending).toEqual({ version: V });
    expect(src.current()).toEqual(V);
  });

  it('gives up on a lookup that never answers and lets the next one try later', async () => {
    vi.useFakeTimers();
    try {
      let t = 0;
      const fetchLatest = vi
        .fn<() => Promise<{ version: WaVersion }>>()
        .mockReturnValueOnce(new Promise(() => {}))
        .mockResolvedValue({ version: V });
      const src = createWaVersionSource({
        fetchLatest,
        timeoutMs: 10_000,
        failureTtlMs: 600_000,
        now: () => t,
      });
      const pending = src.refresh();
      await vi.advanceTimersByTimeAsync(10_000);
      const r = await pending;
      expect(r.version).toBeUndefined();
      expect(String(r.error)).toMatch(/timed out after 10000 ms/);
      t = 599_999;
      await src.refresh();
      expect(fetchLatest).toHaveBeenCalledTimes(1);
      t = 600_000;
      expect(await src.refresh()).toEqual({ version: V });
      expect(src.current()).toEqual(V);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reuses a fetched version until it expires, then looks again', async () => {
    let t = 0;
    const fetchLatest = vi
      .fn<() => Promise<{ version: WaVersion }>>()
      .mockResolvedValueOnce({ version: V })
      .mockResolvedValue({ version: V2 });
    const src = createWaVersionSource({ fetchLatest, ttlMs: 1_000, now: () => t });
    await src.refresh();
    t = 999;
    expect(await src.refresh()).toEqual({ version: V });
    expect(fetchLatest).toHaveBeenCalledTimes(1);
    t = 1_000;
    await src.refresh();
    expect(fetchLatest).toHaveBeenCalledTimes(2);
    expect(src.current()).toEqual(V2);
  });

  it('shares one lookup between concurrent connects', async () => {
    let resolve!: (v: { version: WaVersion }) => void;
    const fetchLatest = vi.fn(() => new Promise<{ version: WaVersion }>((r) => (resolve = r)));
    const src = createWaVersionSource({ fetchLatest });
    const a = src.refresh();
    const b = src.refresh();
    resolve({ version: V });
    expect(await a).toEqual({ version: V });
    expect(await b).toEqual({ version: V });
    expect(fetchLatest).toHaveBeenCalledTimes(1);
  });

  it('keeps the last good version when a later lookup fails', async () => {
    let t = 0;
    const fetchLatest = vi
      .fn<() => Promise<{ version: WaVersion }>>()
      .mockResolvedValueOnce({ version: V })
      .mockRejectedValue(new Error('offline'));
    const src = createWaVersionSource({ fetchLatest, ttlMs: 10, now: () => t });
    await src.refresh();
    t = 10;
    const failed = await src.refresh();
    expect(failed.version).toEqual(V);
    expect((failed.error as Error).message).toBe('offline');
    expect(src.current()).toEqual(V);
  });
});

describe('createWaVersionSource: refused versions and the GitHub fallback', () => {
  it('force skips the cache (WhatsApp refused the version with 405)', async () => {
    const fetchLatest = vi
      .fn()
      .mockResolvedValueOnce({ version: V })
      .mockResolvedValueOnce({ version: [2, 3000, 99] as WaVersion });
    const src = createWaVersionSource({ fetchLatest });
    await src.refresh();
    expect(await src.refresh()).toEqual({ version: V });
    expect(fetchLatest).toHaveBeenCalledTimes(1);
    expect(await src.refresh({ force: true })).toEqual({ version: [2, 3000, 99] });
    expect(fetchLatest).toHaveBeenCalledTimes(2);
  });

  it('never lets the GitHub fallback replace a version already known, and asks again soon', async () => {
    let t = 0;
    const fetchLatest = vi
      .fn()
      .mockResolvedValueOnce({ version: V })
      .mockResolvedValueOnce({ version: [2, 3000, 1] as WaVersion, fallback: true })
      .mockResolvedValueOnce({ version: [2, 3000, 5] as WaVersion });
    const src = createWaVersionSource({
      fetchLatest,
      ttlMs: 1_000,
      failureTtlMs: 100,
      now: () => t,
    });
    await src.refresh();
    t = 2_000;
    expect(await src.refresh()).toEqual({ version: V });
    expect(src.current()).toEqual(V);
    t = 2_050;
    await src.refresh();
    expect(fetchLatest).toHaveBeenCalledTimes(2); // within the short retry time
    t = 2_200;
    expect(await src.refresh()).toEqual({ version: [2, 3000, 5] });
  });

  it('after a refusal (force) takes a different GitHub fallback, but never the refused one again', async () => {
    const fetchLatest = vi
      .fn()
      .mockResolvedValueOnce({ version: V })
      .mockResolvedValueOnce({ version: V, fallback: true })
      .mockResolvedValueOnce({ version: [2, 3000, 8] as WaVersion, fallback: true });
    const src = createWaVersionSource({ fetchLatest });
    await src.refresh();
    expect(await src.refresh({ force: true })).toEqual({ version: V });
    expect(await src.refresh({ force: true })).toEqual({ version: [2, 3000, 8] });
    expect(src.current()).toEqual([2, 3000, 8]);
  });

  it('takes the GitHub fallback when nothing is known yet, but asks again soon', async () => {
    let t = 0;
    const fetchLatest = vi
      .fn()
      .mockResolvedValueOnce({ version: V, fallback: true })
      .mockResolvedValueOnce({ version: [2, 3000, 5] as WaVersion });
    const src = createWaVersionSource({
      fetchLatest,
      ttlMs: 10_000,
      failureTtlMs: 100,
      now: () => t,
    });
    expect(await src.refresh()).toEqual({ version: V });
    t = 200;
    expect(await src.refresh()).toEqual({ version: [2, 3000, 5] });
  });
});

describe('createWaVersionSource: refusals that must not go wrong', () => {
  it('a refusal of a version another inbox already replaced looks nothing up and keeps the newer one', async () => {
    const NEW: WaVersion = [2, 3000, 9];
    const fetchLatest = vi
      .fn()
      .mockResolvedValueOnce({ version: V })
      .mockResolvedValueOnce({ version: NEW })
      .mockResolvedValueOnce({ version: V, fallback: true });
    const src = createWaVersionSource({ fetchLatest });
    await src.refresh();
    // Inbox 1: WhatsApp refused V, the lookup finds NEW.
    expect(await src.refresh({ force: true, refused: V.join('.') })).toEqual({ version: NEW });
    // Inbox 2 still announced V: the lagging GitHub file must not put V back.
    expect(await src.refresh({ force: true, refused: V.join('.') })).toEqual({ version: NEW });
    expect(fetchLatest).toHaveBeenCalledTimes(2);
    expect(src.current()).toEqual(NEW);
  });

  it('a refusal of the bundled version (nothing known yet) is looked up', async () => {
    const fetchLatest = vi.fn().mockResolvedValueOnce({ version: V });
    const src = createWaVersionSource({ fetchLatest });
    expect(await src.refresh({ force: true, refused: 'bundled' })).toEqual({ version: V });
  });

  it('a refusal while an ordinary lookup runs looks again after it, forced', async () => {
    const NEW: WaVersion = [2, 3000, 8];
    let release!: (v: { version: WaVersion; fallback: boolean }) => void;
    const fetchLatest = vi
      .fn()
      .mockResolvedValueOnce({ version: V })
      .mockReturnValueOnce(new Promise((r) => (release = r)))
      .mockResolvedValueOnce({ version: NEW, fallback: true });
    let t = 0;
    const src = createWaVersionSource({ fetchLatest, ttlMs: 1_000, now: () => t });
    await src.refresh();
    t = 2_000;
    const ordinary = src.refresh(); // cache ran out: background lookup of a connect
    const forced = src.refresh({ force: true, refused: V.join('.') });
    const again = src.refresh({ force: true, refused: V.join('.') });
    release({ version: NEW, fallback: true });
    // The ordinary lookup never takes the GitHub fallback over a known version...
    expect(await ordinary).toEqual({ version: V });
    // ...the forced one that follows it does, and a second refusal shares that lookup.
    expect(await forced).toEqual({ version: NEW });
    expect(await again).toEqual({ version: NEW });
    expect(fetchLatest).toHaveBeenCalledTimes(3);
    // Nothing is left running: the next call uses the cache.
    expect(await src.refresh()).toEqual({ version: NEW });
    expect(fetchLatest).toHaveBeenCalledTimes(3);
  });

  it("asks again soon when WhatsApp Web's page still names the refused version", async () => {
    const NEW: WaVersion = [2, 3000, 8];
    let t = 0;
    const fetchLatest = vi
      .fn()
      .mockResolvedValueOnce({ version: V })
      .mockResolvedValueOnce({ version: V })
      .mockResolvedValueOnce({ version: NEW });
    const src = createWaVersionSource({
      fetchLatest,
      ttlMs: 10_000,
      failureTtlMs: 100,
      now: () => t,
    });
    await src.refresh();
    expect(await src.refresh({ force: true, refused: V.join('.') })).toEqual({ version: V });
    t = 50;
    await src.refresh();
    expect(fetchLatest).toHaveBeenCalledTimes(2);
    t = 150; // long before the normal 10 s cache time
    expect(await src.refresh()).toEqual({ version: NEW });
  });
});

describe('createWaVersionSource: a saved version', () => {
  const S: WaVersion = [2, 3000, 4];
  it('starts from a saved version, so a restart does not announce the bundled build', () => {
    const src = createWaVersionSource({ fetchLatest: vi.fn() });
    src.seed(S);
    expect(src.current()).toEqual(S);
  });

  it('never lets a saved version replace one already looked up, and ignores a malformed one', async () => {
    const src = createWaVersionSource({ fetchLatest: async () => ({ version: V }) });
    src.seed(['2', 3000, 1]);
    src.seed([2, 3000]);
    src.seed('2.3000.1');
    src.seed(undefined);
    expect(src.current()).toBeUndefined();
    await src.refresh();
    src.seed(S);
    expect(src.current()).toEqual(V);
  });

  it('still looks the live version up after a seed (a seed does not count as a fresh lookup)', async () => {
    const fetchLatest = vi.fn(async () => ({ version: [2, 3000, 6] as WaVersion }));
    const src = createWaVersionSource({ fetchLatest });
    src.seed(S);
    await src.refresh();
    expect(fetchLatest).toHaveBeenCalledTimes(1);
    expect(src.current()).toEqual([2, 3000, 6]);
  });

  it('a refused saved version is replaced by a different GitHub fallback', async () => {
    const src = createWaVersionSource({
      fetchLatest: async () => ({ version: V, fallback: true }),
    });
    src.seed(S);
    await src.refresh();
    expect(src.current()).toEqual(S); // an ordinary lookup never takes the fallback over it
    await src.refresh({ force: true, refused: S.join('.') });
    expect(src.current()).toEqual(V);
  });
});

describe('fetchNewestWaVersion', () => {
  const WEB: WaVersion = [2, 3000, 1056616254];
  const GITHUB: WaVersion = [2, 3000, 1043857760];

  it('takes the version from WhatsApp Web and never asks GitHub', async () => {
    const baileys = vi.fn(async () => ({ version: GITHUB }));
    const got = await fetchNewestWaVersion({
      waWeb: async () => ({ version: WEB, isLatest: true }),
      baileys,
    });
    expect(got).toEqual({ version: WEB });
    expect(baileys).not.toHaveBeenCalled();
  });

  it("falls back to Baileys' GitHub file when the WhatsApp Web page fails", async () => {
    const baileys = async () => ({ version: GITHUB });
    expect(
      await fetchNewestWaVersion({
        waWeb: async () => ({ version: [2, 3000, 9], isLatest: false }),
        baileys,
      }),
    ).toEqual({
      version: GITHUB,
      fallback: true,
    });
    expect(
      await fetchNewestWaVersion({
        waWeb: async () => {
          throw new Error('offline');
        },
        baileys,
      }),
    ).toEqual({ version: GITHUB, fallback: true });
  });

  it('falls back when the WhatsApp Web page hangs or answers no version', async () => {
    const baileys = async () => ({ version: GITHUB });
    const hang = await fetchNewestWaVersion({
      waWeb: () => new Promise(() => {}),
      baileys,
      waWebTimeoutMs: 5,
    });
    expect(hang).toEqual({ version: GITHUB, fallback: true });
    const bad = await fetchNewestWaVersion({
      waWeb: async () => ({ version: [2, 3000], isLatest: true }),
      baileys,
    });
    expect(bad).toEqual({ version: GITHUB, fallback: true });
  });

  it('rejects when neither lookup gives a version, so the source keeps the last one', async () => {
    await expect(
      fetchNewestWaVersion({
        waWeb: async () => ({ version: [], isLatest: false }),
        baileys: async () => ({ version: [] }),
      }),
    ).rejects.toThrow('WA version lookup returned no version');
  });
});
