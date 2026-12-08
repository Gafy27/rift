import { describe, expect, it } from 'vitest';
import { resolveBranch, resolveSpace } from '../src/resolve';
import { hasConflictMarker } from '../src/cli/sync';

describe('resolveSpace (--space, RIFT_SPACE, clone, current_space)', () => {
  it('prefers --space over everything outside a clone', () => {
    expect(resolveSpace({ flag: 'a', env: 'b', configured: 'c' })).toEqual({ ok: true, space: 'a', source: 'flag' });
  });

  it('then RIFT_SPACE', () => {
    expect(resolveSpace({ env: 'b', configured: 'c' })).toEqual({ ok: true, space: 'b', source: 'env' });
  });

  it('then the clone, which beats current_space', () => {
    expect(resolveSpace({ clone: 'demo', configured: 'other' })).toEqual({ ok: true, space: 'demo', source: 'clone' });
  });

  it('then current_space', () => {
    expect(resolveSpace({ configured: 'c' })).toEqual({ ok: true, space: 'c', source: 'config' });
  });

  it('resolves to nothing when no source is set', () => {
    expect(resolveSpace({})).toEqual({ ok: true, space: undefined, source: undefined });
  });

  it('refuses --space that names a different space than the clone', () => {
    const r = resolveSpace({ flag: 'other', clone: 'demo' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('"demo"');
  });

  it('accepts --space that names the clone own space', () => {
    expect(resolveSpace({ flag: 'demo', clone: 'demo' })).toEqual({ ok: true, space: 'demo', source: 'flag' });
  });

  it('refuses RIFT_SPACE that names a different space than the clone', () => {
    const r = resolveSpace({ env: 'other', clone: 'demo' });
    expect(r.ok).toBe(false);
  });

  it('treats an empty --space as not given', () => {
    expect(resolveSpace({ flag: '', configured: 'c' })).toEqual({ ok: true, space: 'c', source: 'config' });
  });
});

describe('resolveBranch (clone, RIFT_BRANCH, rift use)', () => {
  it('uses the clone branch over everything', () => {
    expect(resolveBranch({ clone: 'c', env: 'e', stored: 's' })).toBe('c');
  });

  it('then RIFT_BRANCH over the stored branch', () => {
    expect(resolveBranch({ env: 'e', stored: 's' })).toBe('e');
  });

  it('then the branch rift use stored', () => {
    expect(resolveBranch({ stored: 's' })).toBe('s');
  });

  it('is undefined when none is set, and an empty RIFT_BRANCH is not set', () => {
    expect(resolveBranch({})).toBeUndefined();
    expect(resolveBranch({ env: '' })).toBeUndefined();
  });
});

describe('hasConflictMarker (rift resolve)', () => {
  it('finds a marker line left by a conflicted merge', () => {
    expect(hasConflictMarker('a\n<<<<<<< local (yours)\nb\n=======\nc\n>>>>>>> branch\n')).toBe(true);
  });

  it('does not treat the marker text inside a line as a conflict', () => {
    expect(hasConflictMarker("const LOCAL_MARK = '<<<<<<< local';\n")).toBe(false);
  });
});
