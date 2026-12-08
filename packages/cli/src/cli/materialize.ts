import { constants, existsSync } from 'node:fs';
import { copyFile, mkdir, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { chunks, mapLimit, transferLimits } from '@rift/shared';
import { z } from 'zod';
import { cachePath, cacheSettings } from '../cache';
import { downloadFile, localPath, md5, scanFile } from '../files';
import { writeState } from '../state';
import { argv, cloneContext, fail, only1 } from './context';
import type { CloneCtx } from './sync';

// rift materialize PATH (P4.3): fetches the lazy files at or under PATH. Bytes come from the content cache when it has
// them, else from the branch at the clone's base commit; a fetched body is cached by checksum before it is placed.

const materializeArg = z
  .string()
  .transform((p) => p.replace(/^\/+|\/+$/g, '').replace(/\/{2,}/g, '/'))
  .refine((p) => p !== '' && p !== '.', 'name a file or folder to materialize; the whole tree is not fetched');

const under = (path: string, prefix: string): boolean => path === prefix || path.startsWith(`${prefix}/`);

/**
 * Fetches every lazy file at or under `prefix`. A file already on disk with the snapshot's checksum is unmarked and
 * left alone. A lazy path whose disk copy differs is refused before anything is fetched.
 */
export async function materializeFiles(
  ctx: CloneCtx,
  prefix: string,
  cacheDir: string = cacheSettings.dir,
): Promise<{ materialized: number; downloaded: number }> {
  const { root, state, client } = ctx;
  const inTree = Object.keys(state.files).filter((p) => under(p, prefix));
  if (inTree.length === 0) fail(`${prefix} is not in this clone`);
  const lazy = inTree.filter((p) => state.files[p]!.lazy);
  if (lazy.length === 0) return { materialized: 0, downloaded: 0 };

  // Classify each lazy path against the disk before any download starts.
  const unfetched: string[] = [];
  const changed: string[] = [];
  for (const path of lazy) {
    const here = (await scanFile(root, path)).get(path);
    if (!here) unfetched.push(path);
    else if (here.checksum !== state.files[path]!.checksum) changed.push(path);
  }
  if (changed.length) {
    fail(`${changed.join(', ')} changed on disk; nothing was fetched. Move or push them, then materialize again.`);
  }
  // Identical files share one body: group the unfetched paths by checksum.
  const byChecksum = new Map<string, string[]>();
  for (const path of unfetched) {
    const checksum = state.files[path]!.checksum;
    byChecksum.set(checksum, [...(byChecksum.get(checksum) ?? []), path]);
  }
  const missing = [...byChecksum.keys()].filter((c) => !existsSync(cachePath(c, cacheDir)));

  // One path per missing body is signed at the base commit. The body is cached and checked before it is used.
  const wanted = missing.map((checksum) => ({ checksum, path: byChecksum.get(checksum)![0]! }));
  for (const batch of chunks(wanted, transferLimits.chunk)) {
    const urls = await client.downloadUrls(state.base_commit, batch.map((w) => w.path));
    await mapLimit(batch, transferLimits.transfers, async ({ checksum, path }) => {
      const cache = cachePath(checksum, cacheDir);
      await mkdir(cacheDir, { recursive: true });
      await downloadFile(urls.get(path)!, cache);
      if ((await md5(cache)) !== checksum) {
        await rm(cache, { force: true });
        throw new Error(`${path}: the downloaded bytes do not match the snapshot checksum`);
      }
    });
  }

  // Copy, not hard-link: a link would let an edit in one clone change the cache that every clone shares.
  for (const [checksum, paths] of byChecksum) {
    for (const path of paths) {
      await mkdir(dirname(localPath(root, path)), { recursive: true });
      await copyFile(cachePath(checksum, cacheDir), localPath(root, path), constants.COPYFILE_FICLONE);
    }
  }

  for (const path of lazy) delete state.files[path]!.lazy;
  await writeState(root, state);
  return { materialized: lazy.length, downloaded: missing.length };
}

export async function materialize(args: string[]): Promise<number> {
  const usageText = 'usage: rift materialize PATH';
  const { _: [spec] } = argv(args, { _: only1(usageText) });
  const path = materializeArg.parse(spec);

  const ctx = await cloneContext();
  const { materialized, downloaded } = await materializeFiles(ctx, path);
  if (materialized === 0) console.log(`Nothing to materialize under ${path}.`);
  else console.log(`Materialized ${materialized} file(s), ${downloaded} fetched from the branch.`);
  return 0;
}
