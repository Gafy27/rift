import { describe, expect, it } from 'vitest';
import { authorize, dirPrefix, grepEvent, grepRequest, treeQuery } from '../src/index.js';

describe('dirPrefix', () => {
  it('empty stays empty, and a path gets one trailing slash', () => {
    expect(dirPrefix('')).toBe('');
    expect(dirPrefix('src')).toBe('src/');
    expect(dirPrefix('src/')).toBe('src/');
  });
});

describe('grepRequest', () => {
  it('fills the flag defaults when flags are missing', () => {
    const parsed = grepRequest.parse({ ref: 'main', pattern: 'x' });
    expect(parsed.path).toBe('');
    expect(parsed.flags).toEqual({ ignore_case: false, fixed: false, files_only: false, max_count: undefined });
  });

  it('rejects an empty pattern and a non-integer max_count', () => {
    expect(grepRequest.safeParse({ ref: 'main', pattern: '' }).success).toBe(false);
    expect(grepRequest.safeParse({ ref: 'main', pattern: 'x', flags: { max_count: 1.5 } }).success).toBe(false);
  });

  it('rejects a path that escapes the branch', () => {
    expect(grepRequest.safeParse({ ref: 'main', pattern: 'x', path: '../etc' }).success).toBe(false);
  });
});

describe('grepEvent', () => {
  it('accepts a hit with a line, a path-only hit (-l), and a summary', () => {
    expect(grepEvent.safeParse({ type: 'match', path: 'a.txt', line: 3, text: 'x' }).success).toBe(true);
    expect(grepEvent.safeParse({ type: 'match', path: 'a.txt' }).success).toBe(true);
    expect(
      grepEvent.safeParse({
        type: 'summary',
        files_scanned: 2,
        files_skipped: 1,
        skipped: [{ path: 'b.bin', reason: 'binary' }],
        matches: 4,
        truncated: true,
        truncated_reason: 'matches',
      }).success,
    ).toBe(true);
  });

  it('rejects an unknown event type and an unknown skip reason', () => {
    expect(grepEvent.safeParse({ type: 'error', message: 'x' }).success).toBe(false);
    expect(
      grepEvent.safeParse({
        type: 'summary',
        files_scanned: 0,
        files_skipped: 1,
        skipped: [{ path: 'x', reason: 'huge' }],
        matches: 0,
        truncated: false,
        truncated_reason: null,
      }).success,
    ).toBe(false);
  });
});

describe('treeQuery glob (find)', () => {
  it('accepts a glob and rejects an empty one', () => {
    expect(treeQuery.parse({ ref: 'main', glob: '*.ts' }).glob).toBe('*.ts');
    expect(treeQuery.safeParse({ ref: 'main', glob: '' }).success).toBe(false);
  });
});

describe('grep policy', () => {
  it('a read-only actor may grep', () => {
    const reader = { principalId: 'h1', kind: 'human' as const, name: 'h1', role: 'read' as const };
    expect(authorize(reader, 'grep', { branch: 'main' }).allowed).toBe(true);
  });
});
