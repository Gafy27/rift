import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { CliError, NO_BRANCH, issueLine, parseRefPath } from '../src/cli/context';
import { expiresInSeconds } from '../src/cli/agent';

describe('parseRefPath', () => {
  it('splits on the first colon, so slash-named branches work', () => {
    expect(parseRefPath('agent/bot/topic:notes/plan.md', undefined, 'file')).toEqual({ ref: 'agent/bot/topic', path: 'notes/plan.md' });
  });

  it('keeps colons inside the path', () => {
    expect(parseRefPath('main:a:b.txt', undefined, 'file')).toEqual({ ref: 'main', path: 'a:b.txt' });
  });

  it('puts a path without REF: on the current branch', () => {
    expect(parseRefPath('README.md', 'agent/x/y', 'file')).toEqual({ ref: 'agent/x/y', path: 'README.md' });
  });

  it('fails with the hint when a bare path has no branch to use', () => {
    expect(() => parseRefPath('README.md', undefined, 'file')).toThrow(new CliError(NO_BRANCH));
    expect(() => parseRefPath('', undefined, 'dir')).toThrow(NO_BRANCH);
  });

  it('drops one leading slash and collapses //', () => {
    expect(parseRefPath('main:/a//b/c.md', undefined, 'file').path).toBe('a/b/c.md');
    expect(parseRefPath('/a.md', 'main', 'file').path).toBe('a.md');
  });

  it('refuses .. and an empty file path with one line', () => {
    for (const spec of ['main:../a', 'main:a/../b', 'main:', 'main:/', 'main:a/']) {
      try {
        parseRefPath(spec, undefined, 'file');
        throw new Error(`${spec} was accepted`);
      } catch (err) {
        expect(err).toBeInstanceOf(z.ZodError);
        expect(issueLine(err as z.ZodError)).toMatch(/^path: [^\n[{]+$/);
      }
    }
  });

  it('lets a dir path be the root, and drops a trailing slash', () => {
    expect(parseRefPath('main:', undefined, 'dir')).toEqual({ ref: 'main', path: '' });
    expect(parseRefPath('', 'main', 'dir')).toEqual({ ref: 'main', path: '' });
    expect(parseRefPath('main:docs/', undefined, 'dir')).toEqual({ ref: 'main', path: 'docs' });
    expect(() => parseRefPath('main:docs/../x', undefined, 'dir')).toThrow(z.ZodError);
  });

  it('checks the ref too', () => {
    expect(() => parseRefPath(':a.md', undefined, 'file')).toThrow(z.ZodError);
  });
});

describe('issueLine', () => {
  it('prints field: message, never the JSON issue array', () => {
    const line = issueLine(z.object({ path: z.string().min(1, 'path must not be empty') }).safeParse({ path: '' }).error!);
    expect(line).toBe('path: path must not be empty');
  });
});

describe('expiresInSeconds', () => {
  it('accepts 30d and 90d', () => {
    expect(expiresInSeconds('30d')).toBe(30 * 24 * 60 * 60);
    expect(expiresInSeconds('90d')).toBe(90 * 24 * 60 * 60);
  });

  it('refuses anything else', () => {
    expect(() => expiresInSeconds('7d')).toThrow();
    expect(() => expiresInSeconds('12h')).toThrow();
    expect(() => expiresInSeconds('90m')).toThrow();
    expect(() => expiresInSeconds('tomorrow')).toThrow();
  });
});
