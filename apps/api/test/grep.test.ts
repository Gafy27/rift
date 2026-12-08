import { describe, expect, it } from 'vitest';
import { type GrepEvent, transferLimits } from '@rift/shared';
import { nameMatches } from '../lib/glob';
import { type Cursor, type FileEntry, type GrepBudgets, atOrAfter, compilePattern, listAfter, PatternError, runGrep } from '../lib/grep';

// Pure logic only: the file list and the reader are fakes, so no lakeFS or S3 is needed.

const budgets: GrepBudgets = {
  scanBytes: 1024 * 1024,
  fileBytes: 4096,
  maxMatches: 1000,
  timeoutMs: 20_000,
  binaryProbeBytes: 8192,
};

function fakeRepo(files: Record<string, string | Uint8Array>) {
  const entries: FileEntry[] = Object.entries(files).map(([path, body]) => ({
    path,
    size: typeof body === 'string' ? Buffer.byteLength(body) : body.byteLength,
  }));
  const bytesOf = (body: string | Uint8Array) => (typeof body === 'string' ? new TextEncoder().encode(body) : body);
  return {
    async *files() {
      for (const e of entries) yield e;
    },
    read: async (path: string) => bytesOf(files[path] ?? ''),
  };
}

async function collect(events: AsyncIterable<GrepEvent>): Promise<GrepEvent[]> {
  const out: GrepEvent[] = [];
  for await (const e of events) out.push(e);
  return out;
}

const summaryOf = (events: GrepEvent[]) => {
  const last = events.at(-1);
  if (last?.type !== 'summary') throw new Error('no summary');
  return last;
};

function scan(
  files: Record<string, string | Uint8Array>,
  pattern: string,
  opts: { ignoreCase?: boolean; fixed?: boolean; filesOnly?: boolean; maxCount?: number; glob?: string; prefix?: string; budgets?: Partial<GrepBudgets>; now?: () => number } = {},
) {
  const repo = fakeRepo(files);
  return collect(
    runGrep({
      commit: 'c1',
      files: repo.files(),
      read: repo.read,
      re: compilePattern(pattern, { ignoreCase: opts.ignoreCase ?? false, fixed: opts.fixed ?? false }),
      options: { prefix: opts.prefix ?? '', glob: opts.glob, filesOnly: opts.filesOnly ?? false, maxCount: opts.maxCount },
      budgets: { ...budgets, ...opts.budgets },
      now: opts.now,
    }),
  );
}

describe('compilePattern', () => {
  it('names the unsupported construct for a backreference or lookaround, without echoing the pattern', () => {
    expect(() => compilePattern('(a)\\1', { ignoreCase: false, fixed: false })).toThrow(PatternError);
    expect(() => compilePattern('(a)\\1', { ignoreCase: false, fixed: false })).toThrow('RE2 does not support \\1');
    expect(() => compilePattern('foo(?=bar)', { ignoreCase: false, fixed: false })).toThrow('RE2 does not support (?=');
  });

  it('does not echo a pattern that is not valid syntax', () => {
    let message = '';
    try {
      compilePattern('secret(', { ignoreCase: false, fixed: false });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toBe('pattern is not valid RE2 syntax');
    expect(message).not.toContain('secret');
  });

  it('escapes the pattern with -F', () => {
    expect(compilePattern('a.b(c)', { ignoreCase: false, fixed: true }).test('a.b(c)')).toBe(true);
    expect(compilePattern('a.b(c)', { ignoreCase: false, fixed: true }).test('axb(c)')).toBe(false);
  });

  it('matches case-insensitively with -i', () => {
    expect(compilePattern('HELLO', { ignoreCase: true, fixed: false }).test('say hello')).toBe(true);
    expect(compilePattern('HELLO', { ignoreCase: false, fixed: false }).test('say hello')).toBe(false);
  });
});

describe('runGrep', () => {
  it('prints path, line and text for each hit, in path order', async () => {
    const events = await scan({ 'a.txt': 'x\nneedle here\n', 'b/c.txt': 'needle\nno\n' }, 'needle');
    expect(events.slice(0, -1)).toEqual([
      { type: 'match', path: 'a.txt', line: 2, text: 'needle here' },
      { type: 'match', path: 'b/c.txt', line: 1, text: 'needle' },
    ]);
    expect(summaryOf(events)).toMatchObject({ files_scanned: 2, files_skipped: 0, matches: 2, truncated: false, truncated_reason: null });
  });

  it('counts lines as grep does: a final newline does not add a line', async () => {
    const events = await scan({ 'f.txt': 'a\nb' }, 'b');
    expect(events[0]).toEqual({ type: 'match', path: 'f.txt', line: 2, text: 'b' });
  });

  it('with filesOnly prints each matching file once, with the path only', async () => {
    const events = await scan({ 'f.txt': 'hit\nhit\n', 'g.txt': 'no\n' }, 'hit', { filesOnly: true });
    expect(events.slice(0, -1)).toEqual([{ type: 'match', path: 'f.txt' }]);
    expect(summaryOf(events).matches).toBe(1);
  });

  it('skips a binary file (NUL in the probe) and counts it, never printing its text', async () => {
    const bin = new Uint8Array([...new TextEncoder().encode('needle'), 0, 1, 2]);
    const events = await scan({ 'bin.dat': bin, 'ok.txt': 'needle\n' }, 'needle');
    expect(events.slice(0, -1)).toEqual([{ type: 'match', path: 'ok.txt', line: 1, text: 'needle' }]);
    expect(summaryOf(events)).toMatchObject({ files_scanned: 1, files_skipped: 1, skipped: [{ path: 'bin.dat', reason: 'binary' }] });
  });

  it('skips a file over the per-file budget and counts it, without reading it', async () => {
    let reads = 0;
    const repo = fakeRepo({ 'big.txt': 'needle' });
    const events = await collect(
      runGrep({
        commit: 'c1',
        files: (async function* () {
          yield { path: 'big.txt', size: 5000 };
        })(),
        read: async (path) => {
          reads++;
          return repo.read(path);
        },
        re: compilePattern('needle', { ignoreCase: false, fixed: false }),
        options: { prefix: '', filesOnly: false },
        budgets,
      }),
    );
    expect(reads).toBe(0);
    expect(summaryOf(events)).toMatchObject({ files_skipped: 1, skipped: [{ path: 'big.txt', reason: 'too_large' }], matches: 0 });
  });

  it('skips a file that grows past the budget when it is read', async () => {
    const events = await collect(
      runGrep({
        commit: 'c1',
        files: (async function* () {
          yield { path: 'grew.txt', size: 10 };
        })(),
        read: async () => null,
        re: compilePattern('x', { ignoreCase: false, fixed: false }),
        options: { prefix: '', filesOnly: false },
        budgets,
      }),
    );
    expect(summaryOf(events)).toMatchObject({ files_skipped: 1, skipped: [{ reason: 'too_large' }] });
  });

  it('stops at the match budget with exactly that many hits and truncated set', async () => {
    const body = 'hit\n'.repeat(1500);
    const events = await scan({ 'many.txt': body }, 'hit', { budgets: { fileBytes: 1024 * 1024, maxMatches: 1000 } });
    expect(events.filter((e) => e.type === 'match')).toHaveLength(1000);
    expect(summaryOf(events)).toMatchObject({ matches: 1000, truncated: true, truncated_reason: 'matches' });
  });

  it('is not truncated when the hits fill the budget exactly and there are no more', async () => {
    const body = 'hit\n'.repeat(1000);
    const events = await scan({ 'exact.txt': body }, 'hit', { budgets: { fileBytes: 1024 * 1024, maxMatches: 1000 } });
    expect(summaryOf(events)).toMatchObject({ matches: 1000, truncated: false });
  });

  it('stops at -m without marking the result truncated', async () => {
    const events = await scan({ 'f.txt': 'hit\nhit\nhit\n' }, 'hit', { maxCount: 2 });
    expect(events.filter((e) => e.type === 'match')).toHaveLength(2);
    expect(summaryOf(events)).toMatchObject({ matches: 2, truncated: false });
  });

  it('stops when the bytes-scanned budget would be passed', async () => {
    const events = await scan({ 'a.txt': 'hit\n', 'b.txt': 'hit\n' }, 'hit', { budgets: { scanBytes: 5 } });
    expect(summaryOf(events)).toMatchObject({ files_scanned: 1, truncated: true, truncated_reason: 'bytes' });
  });

  it('stops when the time budget runs out', async () => {
    let t = 0;
    const now = () => (t += 10_000);
    const events = await scan({ 'a.txt': 'hit\n' }, 'hit', { budgets: { timeoutMs: 15_000 }, now });
    expect(summaryOf(events)).toMatchObject({ truncated: true, truncated_reason: 'time' });
  });

  it('a backtracking-hostile pattern on a long line returns quickly (RE2 is linear)', async () => {
    const line = `${'a'.repeat(100_000)}b\n`;
    const started = performance.now();
    const events = await scan({ 'long.txt': line }, '(a+)+$', { budgets: { fileBytes: 1024 * 1024 } });
    expect(performance.now() - started).toBeLessThan(2000);
    // The line ends in "b", so `$` after the a's never matches: zero hits, and the scan still completes.
    expect(summaryOf(events)).toMatchObject({ matches: 0, files_scanned: 1, truncated: false });
  });

  it('only scans files whose name matches --glob, and does not match the pattern against names', async () => {
    const events = await scan({ 'src/a.ts': 'needle\n', 'src/a.md': 'needle\n', 'src/needle.md': 'nothing\n' }, 'needle', { glob: '*.ts' });
    expect(events.slice(0, -1)).toEqual([{ type: 'match', path: 'src/a.ts', line: 1, text: 'needle' }]);
    expect(summaryOf(events).files_scanned).toBe(1);
  });
});

describe('nameMatches (find and grep --glob)', () => {
  it('a glob without "/" matches the file name at any depth under the prefix', () => {
    expect(nameMatches('*.ts', 'src/lib/a.ts', 'src/')).toBe(true);
    expect(nameMatches('*.ts', 'src/a.md', 'src/')).toBe(false);
  });

  it('a glob with "/" is anchored at the prefix', () => {
    expect(nameMatches('lib/*.ts', 'src/lib/a.ts', 'src/')).toBe(true);
    expect(nameMatches('lib/*.ts', 'src/deep/lib/a.ts', 'src/')).toBe(false);
  });

  it('matches hidden names', () => {
    expect(nameMatches('.env*', 'config/.env.local', '')).toBe(true);
  });
});

describe('the inclusive resume start (P2.15 D2)', () => {
  const byBytes = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

  it('listAfter starts below the cursor, and atOrAfter keeps the cursor itself', () => {
    expect(listAfter('a/b.txt')).toBe('a/b.tx');
    expect(listAfter('c😀')).toBe('c');
    expect(listAfter('b')).toBeUndefined();
    expect(listAfter('')).toBeUndefined();
    expect(atOrAfter('a/b.txt', 'a/b.txt')).toBe(true);
    expect(atOrAfter('a/b.txt', 'a/c')).toBe(false);
  });

  it('compares in lakeFS (UTF-8 byte) order, which differs from JS order past U+FFFF', () => {
    // U+E000 is EE 80 80 and U+1F600 is F0 9F 98 80, so the bytes put U+E000 first; JS string order does not.
    expect(atOrAfter('c', 'c😀')).toBe(false);
    expect(atOrAfter('c😀', 'c')).toBe(true);
  });

  it('a listing that starts just below the cursor never skips a path at or after it', () => {
    const paths = ['a', 'a/b.txt', 'a/z', 'a0', 'b', 'bé/x', 'c😀', 'c', 'd'].sort(byBytes);
    for (const from of paths) {
      const after = listAfter(from);
      for (const p of paths) {
        if (atOrAfter(p, from)) {
          expect(after === undefined || byBytes(p, after) > 0).toBe(true);
        }
      }
    }
  });

  it('a stopped run names the commit and the first file it did not fully scan', async () => {
    const events = await resumable(THREE_FILES, { scanBytes: 5 });
    expect(summaryOf(events)).toMatchObject({ truncated: true, truncated_reason: 'bytes', resume: { commit: 'c1', path: 'b.txt', line: 0 } });
  });

  it('a run that finishes has no resume', async () => {
    const events = await resumable(THREE_FILES, {});
    expect(summaryOf(events).resume).toBeUndefined();
  });

  it('resuming from the cursor reaches the end, with the last file hit included', async () => {
    const events = await resumable(THREE_FILES, { scanBytes: 20 }, { path: 'b.txt', line: 0 });
    expect(events.filter((e) => e.type === 'match').map((e) => e.path)).toEqual(['b.txt', 'b.txt', 'c.txt']);
    expect(summaryOf(events)).toMatchObject({ truncated: false, resume: undefined });
  });

  it('following resume cursors visits every file, and each call makes progress', async () => {
    const hits: string[] = [];
    let cursor: Cursor | undefined;
    for (let call = 0; call < 10; call++) {
      const events = await resumable(THREE_FILES, { scanBytes: 5 }, cursor);
      hits.push(...events.filter((e) => e.type === 'match').map((e) => e.path));
      const last = summaryOf(events);
      if (!last.resume) break;
      cursor = { path: last.resume.path, line: last.resume.line };
    }
    expect(hits).toEqual(['a.txt', 'b.txt', 'b.txt', 'c.txt']);
  });
});

describe('the line cursor (P2.15 D2, pass 3)', () => {
  // 1500 lines, each a hit, in one file. The match budget is 1000, so the first call stops inside it.
  const MANY = { 'big.txt': 'hit\n'.repeat(1500) };
  const capped = { fileBytes: 1024 * 1024, maxMatches: 1000 };

  it('a stop on the match budget names the line of the hit that did not fit', async () => {
    const events = await resumable(MANY, capped);
    expect(events.filter((e) => e.type === 'match')).toHaveLength(1000);
    expect(summaryOf(events)).toMatchObject({ truncated: true, truncated_reason: 'matches', resume: { commit: 'c1', path: 'big.txt', line: 1000 } });
  });

  it('the next call does not repeat the hits already returned, and returns the one that did not fit', async () => {
    const events = await resumable(MANY, capped, { path: 'big.txt', line: 1000 });
    const hits = events.filter((e) => e.type === 'match');
    expect(hits).toHaveLength(500);
    expect(hits[0]).toEqual({ type: 'match', path: 'big.txt', line: 1001, text: 'hit' });
    expect(summaryOf(events)).toMatchObject({ truncated: false });
    expect(summaryOf(events).resume).toBeUndefined();
  });

  it('following the cursor across the budget reads every line exactly once', async () => {
    const seen: number[] = [];
    let cursor: Cursor | undefined;
    for (let call = 0; call < 5; call++) {
      const events = await resumable(MANY, capped, cursor);
      for (const e of events) if (e.type === 'match' && e.line !== undefined) seen.push(e.line);
      const last = summaryOf(events);
      if (!last.resume) break;
      cursor = { path: last.resume.path, line: last.resume.line };
    }
    expect(seen).toEqual(Array.from({ length: 1500 }, (_, i) => i + 1));
  });
});

// Three files, one hit in each of a and c and two in b. Sizes are 4, 8 and 12 bytes.
const THREE_FILES: Record<string, string> = { 'a.txt': 'hit\n', 'b.txt': 'hit\nhit\n', 'c.txt': 'nothing\nhit\n' };

/** Runs one call of a resumable scan. The listing starts at the cursor's file, as the route does. */
function resumable(files: Record<string, string>, budgets: Partial<GrepBudgets>, cursor?: Cursor) {
  const from = cursor?.path ?? '';
  const entries = Object.entries(files)
    .map(([path, body]) => ({ path, size: Buffer.byteLength(body) }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const after = listAfter(from);
  const listing = entries.filter((e) => (after === undefined || e.path > after) && atOrAfter(e.path, from));
  return collect(
    runGrep({
      commit: 'c1',
      resume: cursor,
      files: (async function* () {
        yield* listing;
      })(),
      read: async (path) => new TextEncoder().encode(files[path] ?? ''),
      re: compilePattern('hit', { ignoreCase: false, fixed: false }),
      options: { prefix: '', filesOnly: false },
      budgets: { ...budget, ...budgets },
    }),
  );
}

const budget: GrepBudgets = {
  scanBytes: 1024 * 1024,
  fileBytes: 4096,
  maxMatches: 1000,
  timeoutMs: 20_000,
  binaryProbeBytes: 8192,
};

describe('batched reads (P2.15 D2, lakeFS calls in flight)', () => {
  // Ten files of two hits each. Earlier files take longer to read, so the reads finish out of path order. The match
  // budget is 17, so the first call stops on the first line of the ninth file, which is in the second batch.
  const names = Array.from({ length: 10 }, (_, i) => `f${i}.txt`);
  const body = 'hit\nhit\n';

  it('keeps more than one read in flight, and matches and resumes as a file-by-file scan would', async () => {
    let inFlight = 0;
    let peak = 0;
    const read = async (path: string) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, (names.length - names.indexOf(path)) * 5));
      inFlight--;
      return new TextEncoder().encode(body);
    };
    const listing = (from: string[]) =>
      (async function* () {
        for (const path of from) yield { path, size: Buffer.byteLength(body) };
      })();
    const run = (files: string[], resume?: Cursor) =>
      collect(
        runGrep({
          commit: 'c1',
          resume,
          files: listing(files),
          read,
          re: compilePattern('hit', { ignoreCase: false, fixed: false }),
          options: { prefix: '', filesOnly: false },
          budgets: { ...budget, maxMatches: 17 },
        }),
      );

    const first = await run(names);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(transferLimits.lakefsCalls);
    const firstHits = names.slice(0, 8).flatMap((path) => [1, 2].map((line) => ({ type: 'match', path, line, text: 'hit' })));
    expect(first.slice(0, -1)).toEqual([...firstHits, { type: 'match', path: 'f8.txt', line: 1, text: 'hit' }]);
    expect(summaryOf(first)).toMatchObject({
      files_scanned: 9,
      matches: 17,
      truncated: true,
      truncated_reason: 'matches',
      resume: { commit: 'c1', path: 'f8.txt', line: 1 },
    });

    // The next call starts at the cursor: the second hit of f8, then the last file.
    const second = await run(names.slice(8), { path: 'f8.txt', line: 1 });
    expect(second.slice(0, -1)).toEqual([
      { type: 'match', path: 'f8.txt', line: 2, text: 'hit' },
      { type: 'match', path: 'f9.txt', line: 1, text: 'hit' },
      { type: 'match', path: 'f9.txt', line: 2, text: 'hit' },
    ]);
    expect(summaryOf(second)).toMatchObject({ matches: 3, truncated: false, resume: undefined });
  });
});
