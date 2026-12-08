// rift sync (P4.1, with pull): the watcher batches local edits, pulls commits from other clones, honours the ignore
// rules, and stops on conflicts. The API client is a fake; files live in a real temp folder watched by fs.watch.
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile, unlink, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { LinkResult } from '@rift/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RiftClient } from '../src/client';
import { CliError } from '../src/cli/context';
import type { Pulled, Pushed } from '../src/cli/sync';
import { pushBatch, syncSettings, watchAndSync } from '../src/cli/watch';
import { readState, type State } from '../src/state';

const md5 = (s: string) => createHash('md5').update(s).digest('hex');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(check: () => boolean, ms = 4000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting for the condition');
    await sleep(10);
  }
}

let root: string;
/** Branch heads, by name. */
let branches: Record<string, string>;
/** The files of each commit, by commit id: what the fake server holds and serves. */
let commits: Record<string, Record<string, string>>;
let commitCount: number;
let client: ReturnType<typeof fakeClient>;

function fakeClient() {
  return {
    getBranch: vi.fn(async (name: string) => (branches[name] ? { name, commit_id: branches[name] } : undefined)),
    tree: vi.fn(async (ref: string) =>
      Object.entries(commits[ref] ?? {}).map(([path, body]) => ({
        path,
        type: 'object',
        checksum: md5(body),
        size_bytes: Buffer.byteLength(body),
      })),
    ),
    downloadUrls: vi.fn(async (ref: string, paths: string[]) => new Map(paths.map((p) => [p, `https://dl.test/${ref}/${p}`]))),
    diff: vi.fn(async () => []),
    changes: vi.fn(async () => []),
    uploadUrls: vi.fn(async (_branch: string, paths: string[]) =>
      new Map(paths.map((p) => [p, { url: `https://up.test/${p}`, uploadId: `up-${p}` }] as const)),
    ),
    linkBatch: vi.fn(
      async (_branch: string, puts: Array<{ path: string }>, deletes: Array<{ path: string }>): Promise<LinkResult[]> => [
        ...puts.map((p): LinkResult => ({ path: p.path, op: 'put', status: 'ok' })),
        ...deletes.map((d): LinkResult => ({ path: d.path, op: 'delete', status: 'ok' })),
      ],
    ),
    commit: vi.fn(async () => ({ id: `c${(commitCount += 1)}` })),
  };
}

/** A clone whose base is `base` at commit c1. `local` is written to disk. */
async function makeClone(base: Record<string, string>, local: Record<string, string> = base): Promise<void> {
  const files = Object.fromEntries(Object.entries(base).map(([p, c]) => [p, { checksum: md5(c), size: Buffer.byteLength(c) }]));
  const state: State = { version: 1, api: 'http://rift.test', workspace: 'ws', branch: 'main', base_commit: 'c1', files, conflicts: [], linked: [] };
  await mkdir(join(root, '.rift'), { recursive: true });
  await writeFile(join(root, '.rift', 'state.json'), JSON.stringify(state));
  for (const [p, c] of Object.entries(local)) {
    await mkdir(dirname(join(root, p)), { recursive: true });
    await writeFile(join(root, p), c);
  }
}

const cloneCtx = async () => ({ root, state: await readState(root), client: client as unknown as RiftClient });

/**
 * Starts a sync and waits until its watcher is installed. The poll is slow unless a test asks for a fast one.
 * `stop` aborts it and waits for any job in flight.
 */
async function start(opts: { onPush?: (p: Pushed) => void; onPull?: (p: Pulled) => void; pollMs?: number } = {}) {
  const ac = new AbortController();
  const run = watchAndSync(await cloneCtx(), {
    settleMs: 60,
    pollMs: opts.pollMs ?? 60_000,
    onPush: opts.onPush ?? (() => {}),
    onPull: opts.onPull ?? (() => {}),
    log: () => {},
    signal: ac.signal,
  });
  // A sync that stops early rejects before a test asks for the reason. The test reads it through `run` below.
  run.catch(() => {});
  await sleep(80);
  return { run, stop: async () => (ac.abort(), run) };
}

/** Object paths the daemon asked to upload, in request order. */
const uploaded = () => client.uploadUrls.mock.calls.flatMap((c) => c[1] as string[]);
/** Object paths the daemon asked to remove, in request order. */
const removed = () => client.linkBatch.mock.calls.flatMap((c) => (c[2] as Array<{ path: string }>).map((d) => d.path));

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'rift-watch-'));
  branches = { main: 'c1' };
  commits = { c1: {} };
  commitCount = 1;
  client = fakeClient();
  // A download serves the file of that commit. Any other request (an S3 PUT) gets an empty success.
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const m = /^https:\/\/dl\.test\/([^/]+)\/(.+)$/.exec(url);
      if (m) return new Response(commits[m[1]!]?.[m[2]!] ?? '');
      return new Response(null, { status: 200 });
    }),
  );
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true });
});

describe('rift sync: one batch per burst of edits', () => {
  it('pushes a tracked file edited on disk, with no command run in the folder', async () => {
    await makeClone({ 'a.txt': 'one' });
    const pushes: Pushed[] = [];
    const watch = await start({ onPush: (p) => pushes.push(p) });

    await writeFile(join(root, 'a.txt'), 'two');
    await waitFor(() => pushes.length === 1);

    expect(uploaded()).toEqual(['a.txt']);
    expect(client.linkBatch.mock.calls[0]![1]).toEqual([expect.objectContaining({ path: 'a.txt', size: 3 })]);
    expect(client.commit).toHaveBeenCalledTimes(1);
    expect(pushes[0]).toMatchObject({ files: 1, bytes: 3, commit: 'c2' });
    await watch.stop();
  });

  it('turns 50 edits inside one second into at most 2 batches', async () => {
    await makeClone({});
    const watch = await start();
    for (let i = 0; i < 50; i++) {
      await writeFile(join(root, `f${i}.txt`), `body ${i}`);
      await sleep(2);
    }
    await waitFor(() => uploaded().length === 50);

    expect(client.commit.mock.calls.length).toBeLessThanOrEqual(2);
    expect(new Set(uploaded()).size).toBe(50);
    await watch.stop();
  });

  it('never pushes an ignored path, however often it changes', async () => {
    await makeClone({ '.riftignore': '.env\nnode_modules/\n', 'a.txt': 'one' });
    await mkdir(join(root, 'node_modules'), { recursive: true });
    const watch = await start();
    for (let i = 0; i < 5; i++) {
      await writeFile(join(root, '.env'), `SECRET=${i}`);
      await writeFile(join(root, 'node_modules', 'pkg.js'), `${i}`);
      await sleep(20);
    }
    await writeFile(join(root, 'a.txt'), 'two');
    await waitFor(() => uploaded().includes('a.txt'));
    await sleep(150);

    expect(uploaded()).toEqual(['a.txt']);
    await watch.stop();
  });

  it('deletes a base file remotely, and a file that was never pushed costs nothing', async () => {
    await makeClone({ 'gone.txt': 'bye', 'keep.txt': 'stay' });
    const watch = await start();
    await unlink(join(root, 'gone.txt'));
    await writeFile(join(root, 'scratch.txt'), 'temp');
    await unlink(join(root, 'scratch.txt'));
    await writeFile(join(root, 'keep.txt'), 'stay!');
    await waitFor(() => uploaded().includes('keep.txt'));
    await sleep(150);

    expect(removed()).toEqual(['gone.txt']);
    expect(uploaded()).toEqual(['keep.txt']);
    await watch.stop();
  });

  it('resolves when the signal aborts', async () => {
    await makeClone({ 'a.txt': 'one' });
    const watch = await start();
    await expect(watch.stop()).resolves.toBeUndefined();
  });
});

describe('rift sync: pulls commits from other clones', () => {
  it('pulls a commit another clone made, on the poll, with no local edit', async () => {
    await makeClone({ 'a.txt': 'one' });
    const pulls: Pulled[] = [];
    const watch = await start({ pollMs: 40, onPull: (p) => pulls.push(p) });

    commits.c2 = { 'a.txt': 'uno', 'b.txt': 'new' };
    branches.main = 'c2';
    await waitFor(() => pulls.length === 1);

    expect(await readFile(join(root, 'a.txt'), 'utf8')).toBe('uno');
    expect(await readFile(join(root, 'b.txt'), 'utf8')).toBe('new');
    expect(pulls[0]).toMatchObject({ commit: 'c2', downloaded: 2, conflicts: [] });
    expect((await readState(root)).base_commit).toBe('c2');
    expect(client.commit).not.toHaveBeenCalled();
    expect(uploaded()).toEqual([]);
    await watch.stop();
  });

  it('pulls a moved branch first, then pushes only the local edit', async () => {
    await makeClone({ 'a.txt': 'one', 'b.txt': 'two' }, { 'a.txt': 'one', 'b.txt': 'TWO' });
    commits.c2 = { 'a.txt': 'uno', 'b.txt': 'two' };
    branches.main = 'c2'; // moved before the start pass, so the pass pulls first
    const pushes: Pushed[] = [];
    const watch = await start({ onPush: (p) => pushes.push(p) });
    await waitFor(() => pushes.length === 1);

    expect(await readFile(join(root, 'a.txt'), 'utf8')).toBe('uno');
    expect(await readFile(join(root, 'b.txt'), 'utf8')).toBe('TWO');
    expect(uploaded()).toEqual(['b.txt']);
    expect(client.commit).toHaveBeenCalledTimes(1);
    await watch.stop();
  });

  it('stops with the conflict named, and pushes nothing, when a pull meets a local edit', async () => {
    await makeClone({ 'a.txt': 'one' }, { 'a.txt': 'mine' });
    commits.c2 = { 'a.txt': 'theirs' };
    branches.main = 'c2';
    const watch = await start();

    const err = await watch.run.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(CliError);
    expect((err as Error).message).toContain('conflicts in a.txt');
    expect(uploaded()).toEqual([]);
    expect(client.commit).not.toHaveBeenCalled();
    expect(await readFile(join(root, 'a.txt'), 'utf8')).toContain('<<<<<<< local');
  });
});

describe('rift sync --once: the everything-is-pushed check', () => {
  it('pushes nothing when the tree is clean', async () => {
    await makeClone({ 'a.txt': 'one' });
    expect(await pushBatch(await cloneCtx())).toBeUndefined();
    expect(client.commit).not.toHaveBeenCalled();
    expect(client.uploadUrls).not.toHaveBeenCalled();
  });

  it('pushes what differs as exactly one commit', async () => {
    await makeClone({ 'a.txt': 'one', 'b.txt': 'two' }, { 'a.txt': 'uno', 'b.txt': 'dos', 'c.txt': 'tres' });
    const pushed = await pushBatch(await cloneCtx());
    expect(pushed).toMatchObject({ files: 3, commit: 'c2' });
    expect(client.commit).toHaveBeenCalledTimes(1);
    expect(uploaded().sort()).toEqual(['a.txt', 'b.txt', 'c.txt']);
  });
});

it('the settle time and the poll interval are parsed settings with defaults', () => {
  expect(syncSettings.settleMs).toBe(200);
  expect(syncSettings.pollMs).toBe(5000);
});
