import { afterEach, describe, expect, it, vi } from 'vitest';
import { RiftApiError } from '../src/client';
import { context } from '../src/cli/context';
import { grep } from '../src/cli/search';

// grep reads the latest commit, so uncommitted files are not searched. The warning names their count on stderr.

vi.mock('../src/cli/context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/cli/context')>()),
  context: vi.fn(),
}));

const SUMMARY = { type: 'summary', files_scanned: 1, files_skipped: 0, skipped: [], matches: 1, truncated: false, truncated_reason: null };

/** Runs `rift grep needle` on `main` with a fake client whose changes() gives `changes`. Returns the output and the search. */
async function runWith(changes: () => Promise<unknown>) {
  const searched = vi.fn();
  const client = {
    changes: vi.fn(changes),
    grep: (body: unknown) => {
      searched(body);
      return (async function* () {
        yield { type: 'match', path: 'a.txt', line: 1, text: 'needle' };
        yield SUMMARY;
      })();
    },
  };
  vi.mocked(context).mockResolvedValue({ client, branch: 'main' } as unknown as Awaited<ReturnType<typeof context>>);
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line: string) => void out.push(String(line)));
  vi.spyOn(console, 'error').mockImplementation((line: string) => void err.push(String(line)));
  const code = await grep(['needle']);
  return { code, out, err, searched, client };
}

afterEach(() => vi.restoreAllMocks());

describe('the uncommitted-files warning', () => {
  it('prints the count on stderr only when changes lists files, and a 404 from changes still runs the search', async () => {
    const listed = await runWith(async () => [{ path: 'a.txt' }, { path: 'b.txt' }]);
    expect(listed.client.changes).toHaveBeenCalledWith('main');
    expect(listed.err).toEqual(['rift: 2 uncommitted file(s) not searched']);
    expect(listed.out).toEqual(['a.txt:1:needle']);
    expect(listed.searched).toHaveBeenCalledOnce();
    expect(listed.code).toBe(0);

    const clean = await runWith(async () => []);
    expect(clean.err).toEqual([]);
    expect(clean.searched).toHaveBeenCalledOnce();

    // A commit id can match the branch grammar; the API answers 404 for it, and the search still runs.
    const notBranch = await runWith(async () => {
      throw new RiftApiError(404, null, 'no ref');
    });
    expect(notBranch.err).toEqual([]);
    expect(notBranch.out).toEqual(['a.txt:1:needle']);
    expect(notBranch.searched).toHaveBeenCalledOnce();
    expect(notBranch.code).toBe(0);
  });
});
