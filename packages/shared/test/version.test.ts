import { describe, expect, it } from 'vitest';
import { buildCommit } from '../src';

describe('buildCommit', () => {
  it('returns the commit it was given', () => {
    expect(buildCommit(' 1a2b3c4 ')).toBe('1a2b3c4');
  });
  it('is "dev" for a local build with nothing set', () => {
    expect(buildCommit(undefined)).toBe('dev');
  });
  it('rejects a blank value from a broken deploy', () => {
    expect(() => buildCommit('  ')).toThrow();
  });
});
