import { describe, expect, it } from 'vitest';
import { planMerge, type PathChange } from '../src/index.js';

const obj = (type: PathChange['type'], path: string): PathChange => ({ type, path, path_type: 'object' });

describe('planMerge', () => {
  it('a file the source removed and the destination left alone is a silent delete', () => {
    const plan = planMerge([obj('removed', 'docs/agent-experience-problems.md')], []);
    expect(plan).toEqual({ conflicts: [], deletes: ['docs/agent-experience-problems.md'] });
  });

  it('a path both sides removed is neither a delete nor a conflict', () => {
    const plan = planMerge([obj('removed', 'a.txt')], [obj('removed', 'a.txt')]);
    expect(plan).toEqual({ conflicts: [], deletes: [] });
  });

  it('a path the destination changed while the source removed it is a conflict, not a delete', () => {
    const plan = planMerge([obj('removed', 'a.txt')], [obj('changed', 'a.txt')]);
    expect(plan).toEqual({ conflicts: ['a.txt'], deletes: [] });
  });

  it('a path both sides changed is a conflict', () => {
    expect(planMerge([obj('changed', 'a.txt')], [obj('changed', 'a.txt')]).conflicts).toEqual(['a.txt']);
  });

  it('ignores common prefixes and changes the source only made', () => {
    const plan = planMerge(
      [{ type: 'removed', path: 'old/', path_type: 'common_prefix' }, obj('added', 'new.txt'), obj('changed', 'b.txt')],
      [obj('changed', 'c.txt')],
    );
    expect(plan).toEqual({ conflicts: [], deletes: [] });
  });

  it('sorts both lists', () => {
    const plan = planMerge([obj('removed', 'z.txt'), obj('removed', 'a.txt')], []);
    expect(plan.deletes).toEqual(['a.txt', 'z.txt']);
  });
});
