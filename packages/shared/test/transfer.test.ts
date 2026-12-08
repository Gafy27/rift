import { describe, expect, it } from 'vitest';
import { chunks, downloadUrlsRequest, linkBatchRequest, mapLimit, transferLimits, uploadUrlsRequest } from '../src';

const paths = (n: number) => Array.from({ length: n }, (_, i) => `d/f${i}.txt`);

const UPLOAD = '0b8f3c1e-6d2a-4f7b-9c1e-2a5d8e7f1b30';

describe('transferLimits (P2.7)', () => {
  it('defaults: 1000 paths per request, 128 per CLI chunk, 16 transfers, 8 lakeFS calls', () => {
    expect(transferLimits).toEqual({ maxPaths: 1000, chunk: 128, transfers: 16, lakefsCalls: 8 });
  });
});

describe('mapLimit', () => {
  it('never runs more than `width` at once, and returns results in input order', async () => {
    let inFlight = 0;
    let peak = 0;
    const out = await mapLimit([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5 - (n % 3)));
      inFlight--;
      return n * 10;
    });
    expect(peak).toBe(3);
    expect(out).toEqual([10, 20, 30, 40, 50, 60, 70]);
  });

  it('stops handing out new work after a failure', async () => {
    const started: number[] = [];
    await expect(
      mapLimit([1, 2, 3, 4, 5], 1, async (n) => {
        started.push(n);
        if (n === 2) throw new Error('boom');
        return n;
      }),
    ).rejects.toThrow('boom');
    expect(started).toEqual([1, 2]);
  });

  it('an empty list runs nothing', async () => {
    expect(await mapLimit([], 4, async () => 1)).toEqual([]);
  });
});

describe('chunks', () => {
  it('splits into consecutive groups of at most `size`', () => {
    expect(chunks([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunks([], 2)).toEqual([]);
  });
});

describe('batch requests (P2.7)', () => {
  it('download-urls and upload-urls accept up to maxPaths, and refuse one more', () => {
    expect(downloadUrlsRequest.safeParse({ ref: 'main', paths: paths(transferLimits.maxPaths) }).success).toBe(true);
    expect(downloadUrlsRequest.safeParse({ ref: 'main', paths: paths(transferLimits.maxPaths + 1) }).success).toBe(false);
    expect(uploadUrlsRequest.safeParse({ branch: 'feat/x', paths: paths(transferLimits.maxPaths + 1) }).success).toBe(false);
  });

  it('refuse an empty list and a path listed twice', () => {
    expect(downloadUrlsRequest.safeParse({ ref: 'main', paths: [] }).success).toBe(false);
    expect(uploadUrlsRequest.safeParse({ branch: 'feat/x', paths: ['a.txt', 'a.txt'] }).success).toBe(false);
  });

  it('refuse a path that is not a valid object path', () => {
    expect(uploadUrlsRequest.safeParse({ branch: 'feat/x', paths: ['../escape'] }).success).toBe(false);
  });

  it('link-batch needs at least one item, counts puts and deletes together, and refuses a path in both', () => {
    const put = { path: 'a.txt', checksum: 'c1', size: 1, upload_id: UPLOAD };
    expect(linkBatchRequest.safeParse({ branch: 'feat/x', puts: [put] }).success).toBe(true);
    expect(linkBatchRequest.safeParse({ branch: 'feat/x', deletes: [{ path: 'old.txt', if_match: 'c9' }] }).success).toBe(true);
    expect(linkBatchRequest.safeParse({ branch: 'feat/x' }).success).toBe(false);
    expect(
      linkBatchRequest.safeParse({ branch: 'feat/x', puts: [put], deletes: [{ path: 'a.txt', if_match: 'c1' }] }).success,
    ).toBe(false);
  });

  it('link-batch refuses more than maxPaths across puts and deletes together', () => {
    const puts = paths(600).map((path) => ({ path, checksum: 'c1', size: 1, upload_id: UPLOAD }));
    const deletes = paths(600).map((path) => ({ path: `gone/${path}`, if_match: 'c1' }));
    expect(linkBatchRequest.safeParse({ branch: 'feat/x', puts, deletes }).success).toBe(false);
  });

  it('link-batch: an `absent` put is allowed, a checksum put is allowed', () => {
    expect(
      linkBatchRequest.safeParse({
        branch: 'feat/x',
        puts: [
          { path: 'new.txt', checksum: 'c1', size: 1, if_match: 'absent', upload_id: UPLOAD },
          { path: 'old.txt', checksum: 'c2', size: 1, if_match: 'c1', upload_id: UPLOAD },
        ],
      }).success,
    ).toBe(true);
  });
});
