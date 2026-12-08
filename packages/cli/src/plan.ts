// Pure sync planning. No I/O here, so every rule in the 3-way merge can be unit-tested.
//
// Three snapshots of a tree, each path mapped to its content checksum (MD5 hex):
//   base   what the local copy was last synced with (stored in .rift/state.json)
//   local  what is on disk now
//   remote the branch head at the time of the pull
//
// A path changed locally if local differs from base. It changed remotely if remote differs from base.

export interface Entry {
  checksum: string;
  size: number;
  /**
   * Lazy (P4.3): the branch has this file, but this clone has not fetched it. A lazy path missing from disk is
   * not a deletion or a modification; `rift materialize` fetches it and drops the mark.
   */
  lazy?: true;
}
export type Snapshot = Map<string, Entry>;

export interface LocalChanges {
  added: string[];
  modified: string[];
  deleted: string[];
}

export function localChanges(base: Snapshot, local: Snapshot): LocalChanges {
  const added: string[] = [];
  const modified: string[] = [];
  const deleted: string[] = [];
  for (const [path, entry] of local) {
    const b = base.get(path);
    if (!b) added.push(path);
    else if (b.checksum !== entry.checksum) modified.push(path);
  }
  for (const path of base.keys()) {
    if (!local.has(path)) deleted.push(path);
  }
  return { added: added.sort(), modified: modified.sort(), deleted: deleted.sort() };
}

export type ConflictReason = 'both-changed' | 'deleted-locally' | 'deleted-remotely';

export type PullAction =
  | { kind: 'download'; path: string; entry: Entry }
  | { kind: 'delete-local'; path: string }
  | { kind: 'adopt'; path: string }
  | { kind: 'conflict'; path: string; reason: ConflictReason; remote: Entry | null };

/**
 * 3-way decision for every path that appears in any of the three snapshots.
 * After applying the actions, the new base is exactly the remote snapshot.
 */
export function planPull(base: Snapshot, local: Snapshot, remote: Snapshot): PullAction[] {
  const actions: PullAction[] = [];
  for (const path of allPaths(base, local, remote)) {
    const b = base.get(path)?.checksum;
    const l = local.get(path)?.checksum;
    const r = remote.get(path);
    const rc = r?.checksum;

    const remoteChanged = b !== rc;
    if (!remoteChanged) continue; // remote did not move; local changes (if any) stay as they are

    const localChanged = b !== l;
    if (!localChanged) {
      if (r) actions.push({ kind: 'download', path, entry: r });
      else actions.push({ kind: 'delete-local', path });
      continue;
    }

    // Both sides changed.
    if (l === rc) {
      actions.push({ kind: 'adopt', path }); // identical content on both sides
      continue;
    }
    const reason: ConflictReason = l === undefined ? 'deleted-locally' : rc === undefined ? 'deleted-remotely' : 'both-changed';
    actions.push({ kind: 'conflict', path, reason, remote: r ?? null });
  }
  return actions;
}

/**
 * Push-time check (P2.7). `moved` is the set of paths the branch changed between our base and its head (one diff).
 * A path we touch that is in it is a clash. The caller skips the diff when the head has not moved.
 */
export function remoteConflicts(touched: string[], moved: ReadonlySet<string>): string[] {
  return touched.filter((p) => moved.has(p)).sort();
}

function allPaths(...snapshots: Snapshot[]): string[] {
  const set = new Set<string>();
  for (const s of snapshots) for (const p of s.keys()) set.add(p);
  return [...set].sort();
}

/** Human-readable reason for a conflict, shown to the user. */
export function describeConflict(path: string, reason: ConflictReason): string {
  switch (reason) {
    case 'both-changed':
      return `${path}: changed both locally and on the branch`;
    case 'deleted-locally':
      return `${path}: deleted locally but changed on the branch`;
    case 'deleted-remotely':
      return `${path}: changed locally but deleted on the branch`;
  }
}
