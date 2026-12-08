import type { Change } from './schemas';

// The merge planner. It takes the two diffs from the merge base and decides which paths would conflict and which
// a 3-way merge would delete silently. Pure: no I/O, so it is unit-tested without lakeFS.

export type PathChange = Pick<Change, 'path' | 'type' | 'path_type'>;

export interface MergePlan {
  /** Paths both sides changed. lakeFS refuses the merge on these. */
  conflicts: string[];
  /**
   * Paths the source removed while the destination still has them unchanged. A 3-way merge would delete them
   * without saying so, so they need an explicit allow_deletes.
   */
  deletes: string[];
}

/**
 * `fromSource` is base -> source and `fromDestination` is base -> destination.
 * A path both sides removed is neither a conflict nor a delete: the merge already gives the same result.
 */
export function planMerge(fromSource: PathChange[], fromDestination: PathChange[]): MergePlan {
  const destination = objectTypes(fromDestination);
  const conflicts: string[] = [];
  const deletes: string[] = [];

  for (const [path, sourceType] of objectTypes(fromSource)) {
    const destinationType = destination.get(path);
    if (destinationType === undefined) {
      if (sourceType === 'removed') deletes.push(path);
    } else if (!(sourceType === 'removed' && destinationType === 'removed')) {
      conflicts.push(path);
    }
  }
  return { conflicts: conflicts.sort(), deletes: deletes.sort() };
}

function objectTypes(changes: PathChange[]): Map<string, PathChange['type']> {
  return new Map(changes.filter((c) => c.path_type === 'object').map((c) => [c.path, c.type]));
}
