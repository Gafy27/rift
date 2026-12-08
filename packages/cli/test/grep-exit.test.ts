import { describe, expect, it } from 'vitest';
import { grepEvent, grepRequest } from '@rift/shared';
import { grepExitCode, resumeFlag } from '../src/cli/search';

// Pure logic only: the exit code is a function of the summary, and --resume is a zod pipe.

describe('grepExitCode (P2.15 D1)', () => {
  it('is 0 when the scan finished and found a hit', () => {
    expect(grepExitCode({ truncated: false, matches: 1 })).toBe(0);
  });

  it('is 1 when the scan finished with no hit', () => {
    expect(grepExitCode({ truncated: false, matches: 0 })).toBe(1);
  });

  it('is 2 when a budget stopped the scan, with hits printed or not', () => {
    expect(grepExitCode({ truncated: true, matches: 3 })).toBe(2);
    expect(grepExitCode({ truncated: true, matches: 0 })).toBe(2);
  });
});

describe('resumeFlag', () => {
  it('splits COMMIT:PATH at the first colon, so the path may contain colons', () => {
    expect(resumeFlag.parse('abc123:dir/a:b.txt')).toEqual({ commit: 'abc123', path: 'dir/a:b.txt' });
  });

  it('refuses a value with no colon, or no path after it', () => {
    expect(() => resumeFlag.parse('abc123')).toThrow();
    expect(() => resumeFlag.parse('abc123:')).toThrow();
  });
});

describe('the resume cursor on the wire', () => {
  const cursor = { commit: 'c1', path: 'a.txt', line: 3 };

  it('a request and a summary carry the cursor with its line', () => {
    expect(grepRequest.parse({ ref: 'main', pattern: 'x', resume: cursor }).resume).toEqual(cursor);
    expect(
      grepEvent.parse({
        type: 'summary',
        files_scanned: 1,
        files_skipped: 0,
        skipped: [],
        matches: 0,
        truncated: true,
        truncated_reason: 'time',
        resume: cursor,
      }),
    ).toMatchObject({ resume: cursor });
  });

  it('a cursor without a commit, or without a line, is refused', () => {
    expect(() => grepRequest.parse({ ref: 'main', pattern: 'x', resume: { path: 'a.txt', line: 0 } })).toThrow();
    expect(() => grepRequest.parse({ ref: 'main', pattern: 'x', resume: { commit: 'c1', path: 'a.txt' } })).toThrow();
  });
});
