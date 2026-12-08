import ignore, { type Ignore as Matcher } from 'ignore';
import { readFile, readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { z } from 'zod';
import type { Snapshot } from './plan';

// One gitignore matcher for the local scan, the base and the remote snapshot (P2.2 D3).
//
// A directory's rules come from its `.riftignore`, or from its `.gitignore` when there is no `.riftignore`.
// Rules apply to that directory and below. Deeper files are applied later, so the last match wins across files,
// as in git. The pattern syntax itself is the `ignore` package's (the gitignore spec), not ours.

/** Rule file names in precedence order: in one directory the first one that exists is used. */
export const RULE_FILES = ['.riftignore', '.gitignore'] as const;
/** Never scanned, uploaded, downloaded or deleted, whatever the rules say. */
const ALWAYS_SKIPPED = ['.rift', '.git'] as const;

const ruleFileName = z.enum(RULE_FILES);
const skippedName = z.enum(ALWAYS_SKIPPED);

export const isRuleFile = (path: string): boolean => ruleFileName.safeParse(basename(path)).success;

const dirOf = (path: string): string => path.slice(0, Math.max(path.lastIndexOf('/'), 0));

export class Rules {
  /** Compiled rules per directory ("" is the root). A directory with an empty rule file still has an entry. */
  private readonly dirs = new Map<string, Matcher>();

  /** Re-reads one directory's rule file from disk. */
  async reload(root: string, dir: string): Promise<void> {
    for (const name of RULE_FILES) {
      const text = await readFile(join(root, dir, name), 'utf8').catch(() => undefined);
      if (text !== undefined) {
        this.dirs.set(dir, ignore().add(text));
        return;
      }
    }
    this.dirs.delete(dir);
  }

  /**
   * True when the path, or any directory above it, is ignored. Rule files are never ignored by their own
   * directory's rules (so `.*` cannot hide them), only by a directory above.
   */
  isIgnored(path: string, isDir = false): boolean {
    const parts = path.split('/');
    return parts.some((name, i) => {
      if (skippedName.safeParse(name).success) return true;
      const entry = parts.slice(0, i + 1).join('/');
      const entryIsDir = i < parts.length - 1 || isDir;
      if (!entryIsDir && isRuleFile(entry)) return false;
      return this.matches(entry, entryIsDir);
    });
  }

  /** The rule files from the root down to the entry's directory, last match wins. */
  private matches(entry: string, isDir: boolean): boolean {
    let ignored = false;
    // Directories above one entry are prefixes of each other, so sorting by length sorts them shallow to deep.
    for (const [dir, matcher] of [...this.dirs].sort(([a], [b]) => a.length - b.length)) {
      if (dir !== '' && !entry.startsWith(`${dir}/`)) continue;
      const rel = dir === '' ? entry : entry.slice(dir.length + 1);
      const verdict = matcher.test(isDir ? `${rel}/` : rel);
      if (verdict.ignored) ignored = true;
      else if (verdict.unignored) ignored = false;
    }
    return ignored;
  }
}

/** Loads every rule file under root. Directories that an earlier rule ignores are not entered. */
export async function loadRules(root: string): Promise<Rules> {
  const rules = new Rules();
  async function walk(dir: string): Promise<void> {
    await rules.reload(root, dir);
    for (const entry of await readdir(join(root, dir), { withFileTypes: true })) {
      const rel = dir === '' ? entry.name : `${dir}/${entry.name}`;
      if (entry.isDirectory() && !rules.isIgnored(rel, true)) await walk(rel);
    }
  }
  await walk('');
  return rules;
}

/** Reloads the rule file of the directory that holds `path`. */
export function reloadFor(rules: Rules, root: string, path: string): Promise<void> {
  return rules.reload(root, dirOf(path));
}

/** The entries of a snapshot that the rules do not ignore. */
export function visible(rules: Rules, snapshot: Snapshot): Snapshot {
  return new Map([...snapshot].filter(([path]) => !rules.isIgnored(path)));
}
