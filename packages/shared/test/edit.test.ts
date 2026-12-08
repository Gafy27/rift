import { describe, expect, it } from 'vitest';
import { applyEdits, editConflictMessage, EDIT_CONFLICT_INDEX, editLimits, editRequest, looksBinary } from '../src';

const bytes = (s: string) => new TextEncoder().encode(s);
const text = (b: Uint8Array) => new TextDecoder('utf-8', { fatal: true }).decode(b);
const edit = (old: string, neu: string) => ({ old, new: neu });

describe('applyEdits (P2.8)', () => {
  it('replaces one exact match', () => {
    const out = applyEdits(bytes('x = foo()\n'), [edit('foo()', 'bar()')]);
    expect(out.ok && text(out.bytes)).toBe('x = bar()\n');
  });

  it('refuses zero matches, and names the edit', () => {
    expect(applyEdits(bytes('abc'), [edit('zzz', 'y')])).toEqual({ ok: false, index: 0, count: 0 });
  });

  it('refuses two matches, and counts them', () => {
    expect(applyEdits(bytes('foo foo'), [edit('foo', 'bar')])).toEqual({ ok: false, index: 0, count: 2 });
  });

  it('counts overlapping matches, so "aa" in "aaa" is two matches', () => {
    expect(applyEdits(bytes('aaa'), [edit('aa', 'b')])).toEqual({ ok: false, index: 0, count: 2 });
  });

  it('later edits see the result of earlier ones', () => {
    const out = applyEdits(bytes('a'), [edit('a', 'b'), edit('b', 'c')]);
    expect(out.ok && text(out.bytes)).toBe('c');
  });

  it('stops at the first failing edit and reports its index', () => {
    expect(applyEdits(bytes('one two'), [edit('one', 'uno'), edit('three', 'x'), edit('two', 'dos')])).toEqual({
      ok: false,
      index: 1,
      count: 0,
    });
  });

  it('keeps CRLF, a BOM, a missing trailing newline and non-UTF-8 bytes outside the replaced span', () => {
    const file = new Uint8Array([0xef, 0xbb, 0xbf, ...bytes('a\r\nfoo\r\nb'), 0xff, 0xfe]);
    const out = applyEdits(file, [edit('foo', 'bar')]);
    expect(out.ok && Array.from(out.bytes)).toEqual(Array.from([0xef, 0xbb, 0xbf, ...bytes('a\r\nbar\r\nb'), 0xff, 0xfe]));
  });

  it('matches bytes exactly: case and whitespace differences do not match', () => {
    expect(applyEdits(bytes('Foo  bar'), [edit('foo bar', 'x')])).toEqual({ ok: false, index: 0, count: 0 });
  });

  it('an edit that changes nothing returns the same bytes', () => {
    const out = applyEdits(bytes('same'), [edit('same', 'same')]);
    expect(out.ok && text(out.bytes)).toBe('same');
  });

  it('an empty old matches nothing, so it cannot loop', () => {
    expect(applyEdits(bytes('abc'), [edit('', 'x')])).toEqual({ ok: false, index: 0, count: 0 });
  });

  it('a multi-byte character is matched as its UTF-8 bytes', () => {
    const out = applyEdits(bytes('café ok'), [edit('é', 'e')]);
    expect(out.ok && text(out.bytes)).toBe('cafe ok');
  });
});

describe('edit conflict message', () => {
  it('names the index and, for several matches, the count, and nothing else', () => {
    expect(editConflictMessage(2, 0)).toBe('edits[2] matched nothing');
    expect(editConflictMessage(0, 3)).toBe('edits[0] matched 3 times');
    expect(EDIT_CONFLICT_INDEX.exec(editConflictMessage(4, 0))?.[1]).toBe('4');
  });
});

describe('looksBinary', () => {
  it('is true only when a NUL is in the probe window', () => {
    const file = new Uint8Array([...bytes('ab'), 0, ...bytes('cd')]);
    expect(looksBinary(file, 8192)).toBe(true);
    expect(looksBinary(file, 2)).toBe(false);
  });
});

describe('editLimits and editRequest (P2.8)', () => {
  it('defaults: 16 edits, 256 KiB body, 4 MiB file, 8 KiB binary probe', () => {
    expect(editLimits).toEqual({ maxEdits: 16, maxRequestBytes: 256 * 1024, maxFileBytes: 4 * 1024 * 1024, binaryProbeBytes: 8192 });
  });

  const base = { branch: 'me/topic', path: 'docs/a.md' };

  it('accepts 1 to 16 edits', () => {
    expect(editRequest.safeParse({ ...base, edits: [edit('a', '')] }).success).toBe(true);
    const sixteen = Array.from({ length: 16 }, () => edit('a', 'b'));
    expect(editRequest.safeParse({ ...base, edits: sixteen }).success).toBe(true);
    expect(editRequest.safeParse({ ...base, edits: [] }).success).toBe(false);
    expect(editRequest.safeParse({ ...base, edits: [...sixteen, edit('a', 'b')] }).success).toBe(false);
  });

  it('refuses an empty old but allows an empty new', () => {
    expect(editRequest.safeParse({ ...base, edits: [edit('', 'x')] }).success).toBe(false);
    expect(editRequest.safeParse({ ...base, edits: [edit('x', '')] }).success).toBe(true);
  });

  it('refuses a lone surrogate, which has no UTF-8 form', () => {
    expect(editRequest.safeParse({ ...base, edits: [edit('\ud800', 'x')] }).success).toBe(false);
  });

  it('if_match is a checksum, never the create-only word', () => {
    expect(editRequest.safeParse({ ...base, edits: [edit('a', 'b')], if_match: 'd41d8cd98f00b204e9800998ecf8427e' }).success).toBe(true);
    expect(editRequest.safeParse({ ...base, edits: [edit('a', 'b')], if_match: 'absent' }).success).toBe(false);
  });
});
