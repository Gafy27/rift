import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeleteTreeResponse } from '@rift/shared';
import { deleteAllPages, RiftApiError, type TreeRemoval } from '../src/client';
import { rmTree } from '../src/cli/remote';
import { CliError, EXIT_FAILURE, EXIT_USAGE } from '../src/cli/context';

// Pure logic only: the page loop and the exit codes, with a fake client.

const page = (over: Partial<DeleteTreeResponse>): DeleteTreeResponse => ({ deleted: 0, failed: [], after: '', more: false, ...over });

describe('deleteAllPages', () => {
  it('follows `after` until `more` is false and adds up every page', async () => {
    const seen: Array<string | undefined> = [];
    const replies = [
      page({ deleted: 1000, after: 'k1', more: true }),
      page({ deleted: 1000, after: 'k2', more: true, failed: [{ path: 'a', reason: 'x' }] }),
      page({ deleted: 5 }),
    ];
    const total = await deleteAllPages(async (after) => {
      seen.push(after);
      return replies[seen.length - 1]!;
    });
    expect(seen).toEqual([undefined, 'k1', 'k2']);
    expect(total).toEqual({ deleted: 2005, failed: [{ path: 'a', reason: 'x' }] });
  });
});

const miss = () => new RiftApiError(404, null, 'no object');

function fakeClient(removal: TreeRemoval, opts: { file?: boolean; files?: number } = {}) {
  return {
    deleteTree: vi.fn(async () => removal),
    stat: vi.fn(async () => {
      if (opts.file) return {} as never;
      throw miss();
    }),
    tree: vi.fn(async () => Array.from({ length: opts.files ?? 0 }, (_, i) => ({ path: `d/${i}`, type: 'object' as const }))),
  };
}

const target = { ref: 'main', path: 'docs' };
const code = async (run: Promise<number>) => {
  try {
    return await run;
  } catch (err) {
    if (err instanceof CliError) return err.exitCode;
    throw err;
  }
};

describe('rmTree exit codes', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it('is 0 when everything was removed', async () => {
    const c = fakeClient({ deleted: 3, failed: [] });
    expect(await code(rmTree(c as never, 'docs', target, false))).toBe(0);
  });

  it('is 1 when any path failed', async () => {
    const c = fakeClient({ deleted: 2, failed: [{ path: 'docs/a', reason: 'boom' }] });
    expect(await code(rmTree(c as never, 'docs', target, false))).toBe(EXIT_FAILURE);
  });

  it('is 1 for an empty prefix and 2 when the path is a file', async () => {
    expect(await code(rmTree(fakeClient({ deleted: 0, failed: [] }) as never, 'docs', target, false))).toBe(EXIT_FAILURE);
    expect(await code(rmTree(fakeClient({ deleted: 0, failed: [] }, { file: true }) as never, 'docs', target, false))).toBe(EXIT_USAGE);
  });

  it('is 2 for the branch root and calls nothing', async () => {
    const c = fakeClient({ deleted: 0, failed: [] });
    expect(await code(rmTree(c as never, 'main:', { ref: 'main', path: '' }, false))).toBe(EXIT_USAGE);
    expect(c.deleteTree).not.toHaveBeenCalled();
  });

  it('-n counts files and never deletes', async () => {
    const c = fakeClient({ deleted: 0, failed: [] }, { files: 4 });
    expect(await code(rmTree(c as never, 'docs', target, true))).toBe(0);
    expect(c.deleteTree).not.toHaveBeenCalled();
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('4 file(s)'));
  });
});
