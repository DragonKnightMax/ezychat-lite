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
