// rift clone --lazy and rift materialize (P4.3): no bodies at clone, fetch-by-path, the checksum cache, and lazy paths
// that sync, status and pull leave alone. The API is a fake client; files live in a real temp folder.
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RiftClient } from '../src/client';
import { cachePath } from '../src/cache';
import { CliError, cloneContext, context } from '../src/cli/context';
import { clone, pull, status } from '../src/cli/sync';
import { materialize, materializeFiles } from '../src/cli/materialize';
import { pushBatch } from '../src/cli/watch';
import { readState, writeState, type State } from '../src/state';

vi.mock('../src/cli/context', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/cli/context')>();
  return { ...actual, context: vi.fn(), cloneContext: vi.fn() };
});

const BRANCH = 'main';
const sum = (body: string) => createHash('md5').update(body).digest('hex');

let root: string;
let cacheDir: string;
/** Bodies the fake S3 serves, by object path. */
let blobs: Map<string, string>;

/** A fake client: `remote` is the branch at `head`. Downloads hand out URLs the fake fetch serves from `blobs`. */
function fakeClient(remote: Record<string, string>, head = 'c1') {
  return {
    getBranch: vi.fn(async (name: string) => ({ name, commit_id: head })),
    tree: vi.fn(async () =>
      Object.entries(remote).map(([path, body]) => ({
        path,
        type: 'object',
        checksum: sum(body),
        size_bytes: Buffer.byteLength(body),
      })),
    ),
    downloadUrls: vi.fn(async (_ref: string, paths: string[]) => new Map(paths.map((p) => [p, `https://s3.test/${p}`]))),
    uploadUrls: vi.fn(async (_branch: string, paths: string[]) =>
      new Map(paths.map((p) => [p, { url: `https://up.test/${p}`, uploadId: `up-${p}` }] as const)),
    ),
    linkBatch: vi.fn(async (_b: string, puts: Array<{ path: string }>, deletes: Array<{ path: string }>) => [
      ...puts.map((p) => ({ path: p.path, op: 'put', status: 'ok' })),
      ...deletes.map((d) => ({ path: d.path, op: 'delete', status: 'ok' })),
    ]),
    commit: vi.fn(async () => ({ id: 'c2' })),
    diff: vi.fn(async () => []),
    changes: vi.fn(async () => []),
  };
}

type Client = ReturnType<typeof fakeClient>;

/**
 * A clone on disk. `base` is the snapshot (bodies give the checksums); `lazy` names the entries that are not fetched;
 * `disk` is what is actually on disk (defaults to every non-lazy entry).
 */
async function makeClone(
  base: Record<string, string>,
  opts: { lazy?: string[]; disk?: Record<string, string> } = {},
): Promise<void> {
  const lazy = opts.lazy ?? [];
  const disk = opts.disk ?? Object.fromEntries(Object.entries(base).filter(([p]) => !lazy.includes(p)));
  const files: State['files'] = {};
  for (const [p, body] of Object.entries(base)) {
    files[p] = { checksum: sum(body), size: Buffer.byteLength(body), ...(lazy.includes(p) ? { lazy: true as const } : {}) };
  }
  await writeState(root, { version: 1, api: 'http://rift.test', workspace: 'ws', branch: BRANCH, base_commit: 'c1', files, conflicts: [], linked: [] });
  for (const [p, body] of Object.entries(disk)) {
    await mkdir(dirname(join(root, p)), { recursive: true });
    await writeFile(join(root, p), body);
  }
}

/** Points the commands that read the current clone (status, pull) at `root` and `client`. */
function useClone(client: Client): void {
  vi.mocked(cloneContext).mockImplementation(async () => ({
    api: 'http://rift.test',
    workspace: 'ws',
    client: client as unknown as RiftClient,
    root,
    state: await readState(root),
    branch: BRANCH,
  }));
}

function captureLog(): string[] {
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.join(' '));
  });
  return lines;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'rift-lazy-'));
  cacheDir = await mkdtemp(join(tmpdir(), 'rift-cache-'));
  blobs = new Map();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => new Response(blobs.get(new URL(url).pathname.slice(1)) ?? 'missing')),
  );
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true });
  await rm(cacheDir, { recursive: true, force: true });
});

describe('rift clone --lazy', () => {
  it('downloads no file bodies except the ignore-rule files, and marks every other path lazy', async () => {
    const remote = { '.riftignore': 'build/\n', 'specs/a.md': 'A', 'specs/b.md': 'B' };
    for (const [p, body] of Object.entries(remote)) blobs.set(p, body);
    const client = fakeClient(remote);
    const dir = join(root, 'clone');
    vi.mocked(context).mockResolvedValue({ api: 'http://rift.test', workspace: 'ws', client: client as unknown as RiftClient, root: null, state: null, branch: undefined });
    captureLog();

    await clone(['--lazy', 'ws/main', dir]);

    const fetched = client.downloadUrls.mock.calls.flatMap(([, paths]) => paths);
    expect(fetched).toEqual(['.riftignore']);
    expect(client.getBranch).toHaveBeenCalledTimes(1);
    expect(client.tree).toHaveBeenCalledTimes(1);
    expect(existsSync(join(dir, 'specs', 'a.md'))).toBe(false);
    expect(await readFile(join(dir, '.riftignore'), 'utf8')).toBe('build/\n');
    const state = await readState(dir);
    expect(state.files['specs/a.md']).toEqual({ checksum: sum('A'), size: 1, lazy: true });
    expect(state.files['.riftignore']?.lazy).toBeUndefined();
  });

  it('leaves ignored paths out of the lazy snapshot, as a full clone does', async () => {
    const remote = { '.riftignore': 'secret/\n', 'secret/key.txt': 'k', 'open.md': 'o' };
    blobs.set('.riftignore', remote['.riftignore']);
    const client = fakeClient(remote);
    const dir = join(root, 'clone');
    vi.mocked(context).mockResolvedValue({ api: 'http://rift.test', workspace: 'ws', client: client as unknown as RiftClient, root: null, state: null, branch: undefined });
    captureLog();

    await clone(['ws/main', dir, '--lazy']);

    const state = await readState(dir);
    expect(Object.keys(state.files).sort()).toEqual(['.riftignore', 'open.md']);
  });

  it('a clone without --lazy still downloads every file and marks none lazy', async () => {
    const remote = { 'a.md': 'A', 'b.md': 'B' };
    for (const [p, body] of Object.entries(remote)) blobs.set(p, body);
    const client = fakeClient(remote);
    const dir = join(root, 'clone');
    vi.mocked(context).mockResolvedValue({ api: 'http://rift.test', workspace: 'ws', client: client as unknown as RiftClient, root: null, state: null, branch: undefined });
    captureLog();

    await clone(['ws/main', dir]);

    expect(await readFile(join(dir, 'a.md'), 'utf8')).toBe('A');
    const state = await readState(dir);
    expect(Object.values(state.files).some((e) => e.lazy)).toBe(false);
  });
});

describe('rift materialize', () => {
  it('fetches exactly the lazy files under specs/ and nothing else', async () => {
    const all = { 'specs/a.md': 'A', 'specs/sub/b.md': 'B', 'specs-old/c.md': 'C', 'root.md': 'R' };
    for (const [p, body] of Object.entries(all)) blobs.set(p, body);
    await makeClone(all, { lazy: Object.keys(all) });
    const client = fakeClient(all);
    const ctx = { root, state: await readState(root), client: client as unknown as RiftClient };

    const result = await materializeFiles(ctx, 'specs', cacheDir);

    expect(result).toEqual({ materialized: 2, downloaded: 2 });
    expect(client.downloadUrls).toHaveBeenCalledTimes(1);
    expect(client.downloadUrls.mock.calls[0]?.[1].sort()).toEqual(['specs/a.md', 'specs/sub/b.md']);
    expect(await readFile(join(root, 'specs', 'sub', 'b.md'), 'utf8')).toBe('B');
    expect(existsSync(join(root, 'specs-old', 'c.md'))).toBe(false);
    expect(existsSync(join(root, 'root.md'))).toBe(false);
    const state = await readState(root);
    expect(state.files['specs-old/c.md']?.lazy).toBe(true);
    expect(state.files['specs/a.md']?.lazy).toBeUndefined();
  });

  it('a body already in the cache is copied into place with no download', async () => {
    await makeClone({ 'a.md': 'A' }, { lazy: ['a.md'] });
    await mkdir(cacheDir, { recursive: true });
    await writeFile(cachePath(sum('A'), cacheDir), 'A');
    const client = fakeClient({ 'a.md': 'A' });

    const result = await materializeFiles({ root, state: await readState(root), client: client as unknown as RiftClient }, 'a.md', cacheDir);

    expect(result.downloaded).toBe(0);
    expect(client.downloadUrls).not.toHaveBeenCalled();
    expect(await readFile(join(root, 'a.md'), 'utf8')).toBe('A');
    expect((await readState(root)).files['a.md']?.lazy).toBeUndefined();
  });

  it('two paths with identical bytes need one download, and both are placed', async () => {
    const same = { 'dup/one.txt': 'SAME', 'dup/two.txt': 'SAME' };
    blobs.set('dup/one.txt', 'SAME');
    await makeClone(same, { lazy: Object.keys(same) });
    const client = fakeClient(same);

    const result = await materializeFiles({ root, state: await readState(root), client: client as unknown as RiftClient }, 'dup', cacheDir);

    expect(result).toEqual({ materialized: 2, downloaded: 1 });
    expect(client.downloadUrls.mock.calls.flatMap(([, p]) => p)).toEqual(['dup/one.txt']);
    expect(await readFile(join(root, 'dup', 'two.txt'), 'utf8')).toBe('SAME');
  });

  it('a file already on disk with the snapshot checksum is left alone and unmarked, with no download', async () => {
    await makeClone({ 'a.md': 'A' }, { lazy: ['a.md'], disk: { 'a.md': 'A' } });
    const client = fakeClient({ 'a.md': 'A' });

    await materializeFiles({ root, state: await readState(root), client: client as unknown as RiftClient }, 'a.md', cacheDir);

    expect(client.downloadUrls).not.toHaveBeenCalled();
    expect(await readFile(join(root, 'a.md'), 'utf8')).toBe('A');
    expect((await readState(root)).files['a.md']?.lazy).toBeUndefined();
  });

  it('a lazy path whose disk copy differs is refused before any fetch, and nothing changes', async () => {
    const base = { 'dir/a.md': 'A', 'dir/b.md': 'B' };
    await makeClone(base, { lazy: Object.keys(base), disk: { 'dir/a.md': 'edited locally' } });
    const client = fakeClient(base);

    await expect(
      materializeFiles({ root, state: await readState(root), client: client as unknown as RiftClient }, 'dir', cacheDir),
    ).rejects.toThrow(/dir\/a\.md changed on disk/);
    expect(client.downloadUrls).not.toHaveBeenCalled();
    const state = await readState(root);
    expect(state.files['dir/b.md']?.lazy).toBe(true);
    expect(await readFile(join(root, 'dir', 'a.md'), 'utf8')).toBe('edited locally');
  });

  it('a body that does not match its checksum fails, is not cached, and is not placed', async () => {
    await makeClone({ 'a.md': 'GOOD' }, { lazy: ['a.md'] });
    blobs.set('a.md', 'TAMPERED');
    const client = fakeClient({ 'a.md': 'GOOD' });

    await expect(
      materializeFiles({ root, state: await readState(root), client: client as unknown as RiftClient }, 'a.md', cacheDir),
    ).rejects.toThrow(/do not match/);
    expect(existsSync(cachePath(sum('GOOD'), cacheDir))).toBe(false);
    expect(existsSync(join(root, 'a.md'))).toBe(false);
    expect((await readState(root)).files['a.md']?.lazy).toBe(true);
  });

  it('with no PATH it is a usage error and fetches nothing', async () => {
    const err = await materialize([]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).exitCode).toBe(2);
    expect(cloneContext).not.toHaveBeenCalled();
  });

  it('refuses the whole tree as a path', async () => {
    await expect(materialize(['.'])).rejects.toThrow(/whole tree/);
  });
});

describe('sync, status and pull leave lazy paths alone', () => {
  it('status lists lazy paths as L, shows no modified entries, and says nothing is pending', async () => {
    await makeClone({ 'specs/a.md': 'A', 'specs/b.md': 'B' }, { lazy: ['specs/a.md', 'specs/b.md'] });
    const client = fakeClient({ 'specs/a.md': 'A', 'specs/b.md': 'B' });
    useClone(client);
    const lines = captureLog();

    await status([]);

    expect(lines).toContain('  L specs/a.md');
    expect(lines).toContain('  L specs/b.md');
    expect(lines.some((l) => l.startsWith('  M '))).toBe(false);
    expect(lines).toContain('Nothing to push.');
  });

  it('sync --once pushes a local edit, never pushes or deletes a lazy path, and downloads nothing', async () => {
    await makeClone({ 'notes.md': 'old', 'specs/a.md': 'A' }, { lazy: ['specs/a.md'] });
    await writeFile(join(root, 'notes.md'), 'new');
    const client = fakeClient({ 'notes.md': 'old', 'specs/a.md': 'A' });
    captureLog();

    const state = await readState(root);
    const pushed = await pushBatch({ root, state, client: client as unknown as RiftClient });

    expect(pushed?.files).toBe(1);
    expect(client.uploadUrls.mock.calls.flatMap(([, p]) => p)).toEqual(['notes.md']);
    const [, puts, deletes] = client.linkBatch.mock.calls[0]!;
    expect(puts.map((p) => p.path)).toEqual(['notes.md']);
    expect(deletes).toEqual([]);
    expect(client.downloadUrls).not.toHaveBeenCalled();
  });

  it('a file that was fetched and then removed locally is still a deletion on sync (only lazy paths are protected)', async () => {
    await makeClone({ 'gone.md': 'G', 'specs/a.md': 'A' }, { lazy: ['specs/a.md'], disk: {} });
    const client = fakeClient({ 'gone.md': 'G', 'specs/a.md': 'A' });

    await pushBatch({ root, state: await readState(root), client: client as unknown as RiftClient });

    const [, , deletes] = client.linkBatch.mock.calls[0]!;
    expect(deletes.map((d) => d.path)).toEqual(['gone.md']);
  });

  it('pull keeps a lazy path lazy at the branch checksum, downloads nothing, and drops a path the branch deleted', async () => {
    await makeClone({ 'specs/a.md': 'A', 'specs/b.md': 'B' }, { lazy: ['specs/a.md', 'specs/b.md'] });
    // The branch moved to c2: a.md changed, b.md is gone.
    const client = fakeClient({ 'specs/a.md': 'A2' }, 'c2');
    useClone(client);
    const lines = captureLog();

    await pull([]);

    expect(client.downloadUrls).not.toHaveBeenCalled();
    expect(lines.some((l) => l.startsWith('CONFLICT'))).toBe(false);
    const state = await readState(root);
    expect(state.files['specs/a.md']).toEqual({ checksum: sum('A2'), size: 2, lazy: true });
    expect(state.files['specs/b.md']).toBeUndefined();
    expect(state.base_commit).toBe('c2');
  });
});
