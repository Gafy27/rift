import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';

// Content cache for `rift materialize` (P4.3). A file's bytes are kept under their checksum, so a second clone on the
// same machine, or a second path with the same bytes, needs no download. Nothing is evicted.

export const cacheSettings = z
  .object({
    /** Where cached file bodies live, one file per checksum. */
    dir: z.string().default(join(homedir(), '.rift', 'cache')),
  })
  .parse({});

/** The cache file for a checksum (MD5 hex). */
export function cachePath(checksum: string, dir: string = cacheSettings.dir): string {
  return join(dir, checksum);
}
