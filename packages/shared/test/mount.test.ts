import { describe, expect, it } from 'vitest';
import { mountLimits } from '../src/mount';
import { changesSinceQuery, commitRequest, copyRequest, errorBody } from '../src/schemas';

describe('mount schemas (P11.1)', () => {
  const sha = 'a'.repeat(64);

  it('copy takes dst_if_match as a checksum or absent, and works without it', () => {
    const base = { src_ref: 'main', src_path: 'a', branch: 'feature', path: 'b' };
    expect(copyRequest.safeParse(base).success).toBe(true);
    expect(copyRequest.safeParse({ ...base, dst_if_match: 'absent' }).success).toBe(true);
    expect(copyRequest.safeParse({ ...base, dst_if_match: 'abc123' }).success).toBe(true);
    expect(copyRequest.safeParse({ ...base, dst_if_match: '' }).success).toBe(false);
  });

  it('commit takes expect as path and checksum or null, and refuses a repeated path', () => {
    const base = { branch: 'feature', message: 'm' };
    expect(commitRequest.safeParse(base).success).toBe(true);
    expect(commitRequest.safeParse({ ...base, expect: [{ path: 'a', checksum: 'c' }, { path: 'b', checksum: null }] }).success).toBe(true);
    expect(commitRequest.safeParse({ ...base, expect: [{ path: 'a', checksum: 'c' }, { path: 'a', checksum: null }] }).success).toBe(false);
    expect(commitRequest.safeParse({ ...base, expect: [{ path: '../a', checksum: 'c' }] }).success).toBe(false);
  });

  it('changes-since needs a commit id, and its limit follows mountLimits', () => {
    const ok = changesSinceQuery.parse({ branch: 'feature', since: sha });
    expect(ok.limit).toBe(mountLimits.pageSize);
    expect(changesSinceQuery.safeParse({ branch: 'feature', since: 'main' }).success).toBe(false);
    expect(changesSinceQuery.safeParse({ branch: 'feature', since: sha, limit: String(mountLimits.pageSize + 1) }).success).toBe(false);
  });

  it('the error body knows resync and foreign_staged and carries the staged paths', () => {
    expect(errorBody.safeParse({ code: 'resync', message: 'm' }).success).toBe(true);
    expect(errorBody.parse({ code: 'foreign_staged', message: 'm', staged: ['a'] }).staged).toEqual(['a']);
  });

  it('a page is never larger than the change cap', () => {
    expect(mountLimits.pageSize).toBeLessThanOrEqual(mountLimits.maxChanges);
  });
});
