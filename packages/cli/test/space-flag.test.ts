import { beforeEach, describe, expect, it } from 'vitest';
import { selected, takeSpace } from '../src/cli/context';

describe('takeSpace', () => {
  beforeEach(() => {
    selected.space = undefined;
  });

  it.each([
    [['--space', 'B', 'ls', '-r'], ['ls', '-r']],
    [['ls', '-r', '--space', 'B'], ['ls', '-r']],
    [['ls', '--space=B', '-r'], ['ls', '-r']],
  ])('%j picks B and leaves %j', (args, rest) => {
    expect(takeSpace(args)).toEqual(rest);
    expect(selected.space).toBe('B');
  });

  it('leaves everything after a bare -- alone', () => {
    expect(takeSpace(['grep', '--', '--space'])).toEqual(['grep', '--', '--space']);
    expect(selected.space).toBeUndefined();
  });

  it.each([[['ls', '--space']], [['ls', '--space', '-x']], [['ls', '--space=']], [['ls', '--space=-x']], [['ls', '--space', '']]])(
    '%j is a usage error',
    (args) => {
      expect(() => takeSpace(args)).toThrow();
      expect(selected.space).toBeUndefined();
    },
  );
});
