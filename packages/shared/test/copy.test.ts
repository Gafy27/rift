import { describe, expect, it } from 'vitest';
import { copyRequest } from '../src/schemas';

describe('copyRequest', () => {
  const ok = { src_ref: 'main', src_path: 'notes/a.md', branch: 'feature', path: 'notes/b.md' };

  it('accepts a branch-to-branch copy', () => {
    expect(copyRequest.safeParse(ok).success).toBe(true);
  });

  it('rejects a destination path that escapes the branch', () => {
    expect(copyRequest.safeParse({ ...ok, path: '../b.md' }).success).toBe(false);
  });

  it('rejects a branch name that lakeFS cannot store', () => {
    expect(copyRequest.safeParse({ ...ok, branch: 'bad--name' }).success).toBe(false);
  });
});
