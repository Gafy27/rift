import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, openAsBlob } from 'node:fs';
import { mkdir, readdir, rename, stat, unlink } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Rules } from './ignore';
import type { Snapshot } from './plan';

/** MD5 of a file path or of bytes already in memory (stdin). */
export async function md5(source: string | Buffer): Promise<string> {
  const hash = createHash('md5');
  if (typeof source === 'string') await pipeline(createReadStream(source), hash);
  else hash.update(source);
  return hash.digest('hex');
}

/** Walks a directory and returns every regular file as a snapshot entry. Symlinks are not followed. */
export async function scanTree(root: string, rules: Rules = new Rules()): Promise<Snapshot> {
  const out: Snapshot = new Map();
  async function walk(dir: string): Promise<void> {
    for (const dirent of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, dirent.name);
      const rel = relative(root, full).split(sep).join('/');
      if (dirent.isDirectory()) {
        if (rules.isIgnored(rel, true)) continue;
        await walk(full);
      } else if (dirent.isFile()) {
        if (rules.isIgnored(rel)) continue;
        const info = await stat(full);
        out.set(rel, { checksum: await md5(full), size: info.size });
      }
    }
  }
  await walk(root);
  return out;
}

/** The snapshot entry of one local file, or an empty snapshot when it does not exist. */
export async function scanFile(root: string, rel: string): Promise<Snapshot> {
  const full = localPath(root, rel);
  const info = await stat(full).catch(() => undefined);
  return info?.isFile() ? new Map([[rel, { checksum: await md5(full), size: info.size }]]) : new Map();
}

/** Maps a Rift object path to a local file path under root. */
export function localPath(root: string, objectPath: string): string {
  return join(root, ...objectPath.split('/'));
}

/** Streams a local file, or bytes already in memory, to a presigned PUT URL. */
export async function uploadFile(url: string, source: string | Buffer): Promise<void> {
  const body = typeof source === 'string' ? await openAsBlob(source) : new Blob([source as Buffer<ArrayBuffer>]);
  const res = await fetch(url, { method: 'PUT', body });
  if (!res.ok) {
    throw new Error(`upload failed with HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
}

/** Downloads a presigned GET URL to a file, through a temp file so a crash never leaves a half-written file. */
export async function downloadFile(url: string, dest: string): Promise<void> {
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`download failed with HTTP ${res.status}`);
  await mkdir(dirname(dest), { recursive: true });
  const tmp = `${dest}.rift-part`;
  await pipeline(Readable.fromWeb(res.body as never), createWriteStream(tmp));
  await rename(tmp, dest);
}

export async function removeFile(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

/** Heuristic used to choose between text conflict markers and a side file. */
export async function looksBinary(path: string): Promise<boolean> {
  const handle = createReadStream(path, { start: 0, end: 8191 });
  for await (const chunk of handle) {
    if ((chunk as Buffer).includes(0)) return true;
  }
  return false;
}
