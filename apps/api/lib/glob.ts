import { basename } from 'node:path';
import { minimatch } from 'minimatch';

/**
 * Whether a glob matches a path under `prefix` (P2.6 D1). A glob without "/" matches the file name at any depth;
 * a glob with "/" is anchored at the prefix. Used by GET /tree (find) and POST /grep (grep --glob).
 */
export function nameMatches(glob: string, path: string, prefix: string): boolean {
  const relative = path.slice(prefix.length);
  return minimatch(glob.includes('/') ? relative : basename(relative), glob, { dot: true });
}
