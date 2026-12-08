import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { z } from 'zod';
import type { Entry, Snapshot } from './plan';

// Local clone state, in <clone>/.rift/state.json. It holds no secrets: the key is never written here.

export const STATE_DIR = '.rift';
const STATE_FILE = 'state.json';

const entrySchema = z.object({ checksum: z.string(), size: z.number(), lazy: z.literal(true).optional() });

export const stateSchema = z.object({
  version: z.literal(1),
  api: z.string(),
  workspace: z.string(),
  /** The branch this clone tracks. Pushes go here. */
  branch: z.string(),
  /** The branch-head commit this copy was last synced with. */
  base_commit: z.string(),
  /** Checksums at base_commit of the paths the rules do not ignore, keyed by object path. */
  files: z.record(z.string(), entrySchema),
  /** Paths with unresolved merge conflicts. Push and pull are refused until each is resolved. */
  conflicts: z.array(z.string()),
  /**
   * Paths linked on the branch and not yet committed. They are not part of `files`, so pull
   * does not treat them as remote deletions. The next push commits them.
   */
  linked: z
    .array(
      z.object({
        path: z.string(),
        op: z.enum(['put', 'delete']),
        checksum: z.string().optional(),
        size: z.number().optional(),
      }),
    )
    .default([]),
});
export type State = z.infer<typeof stateSchema>;

/** Walks up from `start` to find the clone root (the directory that contains .rift/state.json). */
export function findRoot(start: string = process.cwd()): string | null {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, STATE_DIR, STATE_FILE))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export async function readState(root: string): Promise<State> {
  const raw = await readFile(join(root, STATE_DIR, STATE_FILE), 'utf8');
  const parsed = stateSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(`.rift/state.json is not valid (${issue?.path.join('.') || 'file'}: ${issue?.message})`);
  }
  return parsed.data;
}

/** Writes atomically: a temp file, then rename, so an interrupted write never corrupts the state. */
export async function writeState(root: string, state: State): Promise<void> {
  const dir = join(root, STATE_DIR);
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, `${STATE_FILE}.tmp`);
  await writeFile(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  await rename(tmp, join(dir, STATE_FILE));
}

export function baseSnapshot(state: State): Snapshot {
  return new Map(Object.entries(state.files));
}

export function snapshotToRecord(snapshot: Snapshot): Record<string, Entry> {
  return Object.fromEntries([...snapshot.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}
