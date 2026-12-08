import { describe, expect, it } from 'vitest';
import { renderHit } from '../src/cli/search';

describe('renderHit', () => {
  it('prints path:line:text, or the path alone for -l', () => {
    expect(renderHit({ type: 'match', path: 'src/a.ts', line: 7, text: 'const x = 1' }, false)).toBe('src/a.ts:7:const x = 1');
    expect(renderHit({ type: 'match', path: 'src/a.ts' }, true)).toBe('src/a.ts');
  });
});
