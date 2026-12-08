// Command-level checks for phase 2 P2.1 decisions D1–D4 and invariant L3, and P2.2 D1–D5.
// The API client is replaced by a fake; files live in a real temp folder.
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { BRANCH_PROTECTION_ENABLED, type LinkResult } from '@rift/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({ client: undefined as unknown }));

vi.mock('../src/client', () => ({
  RiftApiError: class RiftApiError extends Error {
    readonly conflicts: string[];
    constructor(
      readonly status: number,
      body: { message: string; conflicts?: string[] } | null,
      fallback: string,
    ) {
      super(body?.message ?? fallback);
      this.conflicts = body?.conflicts ?? [];
    }
  },
  RiftClient: function RiftClient() {
    return fake.client;
  },
}));

vi.mock('../src/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/config')>()),
  readConfig: async () => ({}),
  loadSecret: async () => 'rk_test',
  storeSecret: async () => 'file',
  ACCOUNT_SLOT: '@account',
  REFRESH_SLOT: '@refresh',
}));

import { RiftApiError } from '../src/client';
import { merge } from '../src/cli/remote';
import { checkout, clone, diff, init, pull, push, status as statusCmd } from '../src/cli/sync';

const md5 = (s: string) => createHash('md5').update(s).digest('hex');
const remoteEntry = (s: string) => ({ checksum: md5(s), size_bytes: Buffer.byteLength(s) });
const snap = (files: Record<string, string>) =>
  Object.fromEntries(Object.entries(files).map(([p, c]) => [p, { checksum: md5(c), size: Buffer.byteLength(c) }]));

let root: string;
let originalCwd: string;
let branches: Record<string, string>;
/** Paths the branch changed since the base, as the diff reports them (P2.7 clash check). */
let movedOnBranch: string[];
/** Uncommitted paths on the branch, as GET /changes reports them. */
let stagedOnBranch: string[];
let treeEntries: Array<{ type: string; path: string; checksum: string; size_bytes: number }>;
/** Bodies the fake server returns for a download, by object path. Anything else gets a placeholder. */
let bodies: Record<string, string>;
/** Lines printed by console.log. */
let out: string[];
/** The role of the key this clone pushes with. Only a human admin may push to main. */
let myRole: 'read' | 'write' | 'admin';

function makeClient() {
  const client = {
    getBranch: vi.fn(async (name: string) => (branches[name] ? { name, commit_id: branches[name] } : undefined)),
    createBranch: vi.fn(async (name: string, from: string) => {
      branches[name] = from;
      return { name, commit_id: from };
    }),
    tree: vi.fn(async () => treeEntries),
    downloadUrls: vi.fn(async (_ref: string, paths: string[]) => new Map(paths.map((p) => [p, `https://dl.test/${p}`] as const))),
    diff: vi.fn(async () => movedOnBranch.map((path) => ({ type: 'changed', path, path_type: 'object', size_bytes: null }))),
    changes: vi.fn(async () => stagedOnBranch.map((path) => ({ type: 'added', path, path_type: 'object', size_bytes: null }))),
    uploadUrls: vi.fn(async (_branch: string, paths: string[]) => new Map(paths.map((p) => [p, { url: `https://up.test/${p}`, uploadId: `up-${p}` }] as const))),
    linkBatch: vi.fn(async (_branch: string, puts: Array<{ path: string }>, deletes: Array<{ path: string }>): Promise<LinkResult[]> => [
      ...puts.map((p): LinkResult => ({ path: p.path, op: 'put', status: 'ok' })),
      ...deletes.map((d): LinkResult => ({ path: d.path, op: 'delete', status: 'ok' })),
    ]),
    commit: vi.fn(async () => ({ id: 'c2' })),
    merge: vi.fn(async () => ({ reference: 'm1' })),
    whoami: vi.fn(async () => ({
      workspace: 'ws',
      principal: { id: '00000000-0000-4000-8000-000000000001', kind: 'human', name: 'gabriel', owner_id: null },
      key: { id: '00000000-0000-4000-8000-000000000002', role: myRole, expires_at: null },
    })),
  };
  fake.client = client;
  return client;
}

/** Writes a clone: `base` is what .rift/state.json records, `local` is what is on disk. */
async function makeClone(opts: {
  branch?: string;
  base: Record<string, string>;
  local: Record<string, string>;
  conflicts?: string[];
  headCommit?: string;
}) {
  await mkdir(join(root, '.rift'), { recursive: true });
  await writeFile(
    join(root, '.rift', 'state.json'),
    JSON.stringify({
      version: 1,
      api: 'http://rift.test',
      workspace: 'ws',
      branch: opts.branch ?? 'main',
      base_commit: 'c1',
      files: snap(opts.base),
      conflicts: opts.conflicts ?? [],
    }),
  );
  branches = { main: opts.headCommit ?? 'c1', [opts.branch ?? 'main']: opts.headCommit ?? 'c1' };
  for (const [p, c] of Object.entries(opts.local)) {
    await mkdir(dirname(join(root, p)), { recursive: true });
    await writeFile(join(root, p), c);
  }
}

async function readState() {
  return JSON.parse(await readFile(join(root, '.rift', 'state.json'), 'utf8'));
}

let client: ReturnType<typeof makeClient>;
/** Object paths the push asked to upload, in request order. */
const uploaded = () => client.uploadUrls.mock.calls.flatMap((c) => c[1]);
/** Object paths the push asked to remove, in request order. */
const deleted = () => client.linkBatch.mock.calls.flatMap((c) => c[2].map((d) => d.path));
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  originalCwd = process.cwd();
  root = await mkdtemp(join(tmpdir(), 'rift-sync-'));
  process.chdir(root);
  vi.stubEnv('RIFT_API_URL', 'http://rift.test');
  branches = { main: 'c1' };
  movedOnBranch = [];
  stagedOnBranch = [];
  treeEntries = [];
  bodies = {};
  out = [];
  myRole = 'admin';
  client = makeClient();
  fetchMock = vi.fn(async (url: string, init?: RequestInit) =>
    init?.method === 'PUT'
      ? new Response(null, { status: 200 })
      : new Response(bodies[url.replace('https://dl.test/', '')] ?? `content of ${url}`, { status: 200 }),
  );
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'log').mockImplementation((line: string) => void out.push(String(line)));
  vi.spyOn(console, 'error').mockImplementation((line: string) => void out.push(String(line)));
});

afterEach(async () => {
  process.chdir(originalCwd);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

// --- D1: clone only into a missing or empty folder ----------------------------

describe('D1 clone', () => {
  it('refuses a folder that already has files and writes nothing', async () => {
    await mkdir(join(root, 'proj'));
    await writeFile(join(root, 'proj', 'mine.txt'), 'keep me');

    await expect(clone(['ws', 'proj'])).rejects.toThrow('exists and is not empty');
    expect(await readdir(join(root, 'proj'))).toEqual(['mine.txt']);
    expect(client.getBranch).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('downloads into an empty folder and records the branch tip as the base', async () => {
    await mkdir(join(root, 'proj'));
    treeEntries = [{ type: 'object', path: 'a.txt', ...remoteEntry('content of https://dl.test/a.txt') }];

    expect(await clone(['ws/main', 'proj'])).toBe(0);

    expect(await readFile(join(root, 'proj', 'a.txt'), 'utf8')).toBe('content of https://dl.test/a.txt');
    const state = JSON.parse(await readFile(join(root, 'proj', '.rift', 'state.json'), 'utf8'));
    expect(state.base_commit).toBe('c1');
    expect(Object.keys(state.files)).toEqual(['a.txt']);
  });
});

describe('init', () => {
  it('points this folder at a branch and does not change or download files', async () => {
    await writeFile(join(root, 'mine.txt'), 'keep me');
    await writeFile(join(root, 'a.txt'), 'mine');
    const remoteBody = 'theirs';
    treeEntries = [
      { type: 'object', path: 'a.txt', ...remoteEntry(remoteBody) },
      { type: 'object', path: 'only-remote.txt', ...remoteEntry('remote') },
    ];

    expect(await init(['ws/main'])).toBe(0);

    expect(await readFile(join(root, 'a.txt'), 'utf8')).toBe('mine');
    expect(await readFile(join(root, 'mine.txt'), 'utf8')).toBe('keep me');
    expect(fetchMock).not.toHaveBeenCalled();
    const state = JSON.parse(await readFile(join(root, '.rift', 'state.json'), 'utf8'));
    expect(state.workspace).toBe('ws');
    expect(state.branch).toBe('main');
    expect(state.base_commit).toBe('c1');
    expect(state.files['a.txt']).toEqual({ checksum: md5(remoteBody), size: Buffer.byteLength(remoteBody) });
    expect(state.files['mine.txt']).toBeUndefined();
    expect(state.files['only-remote.txt']).toBeUndefined();

    await expect(init(['ws/main'])).rejects.toThrow('already a rift checkout');
  });
});

// --- D3: checkout -b keeps local files when at the tip -----------------------

describe('D3 checkout -b', () => {
  it('creates the branch at base_commit and keeps local edits', async () => {
    await makeClone({ base: { 'a.txt': 'old' }, local: { 'a.txt': 'edited' } });

    expect(await checkout(['-b', 'feat/x'])).toBe(0);

    expect(client.createBranch).toHaveBeenCalledWith('feat/x', 'c1');
    expect((await readState()).branch).toBe('feat/x');
    expect(await readFile(join(root, 'a.txt'), 'utf8')).toBe('edited');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('P2.2 D4: branches from base_commit when the head has moved, keeps edits, and points at the merge', async () => {
    await makeClone({ base: { 'a.txt': 'old' }, local: { 'a.txt': 'edited' }, headCommit: 'c9' });

    expect(await checkout(['-b', 'feat/x'])).toBe(0);

    expect(client.createBranch).toHaveBeenCalledWith('feat/x', 'c1');
    expect((await readState()).branch).toBe('feat/x');
    expect((await readState()).base_commit).toBe('c1');
    expect(await readFile(join(root, 'a.txt'), 'utf8')).toBe('edited');
    expect(out.join('\n')).toContain('rift merge main feat/x, then rift pull');
  });

  it('refuses a name that already exists', async () => {
    await makeClone({ base: { 'a.txt': 'old' }, local: { 'a.txt': 'old' } });
    branches['feat/x'] = 'c0';

    await expect(checkout(['-b', 'feat/x'])).rejects.toThrow('already exists');
    expect(client.createBranch).not.toHaveBeenCalled();
  });
});

// --- D4: push to a protected branch fails before any upload ------------------

describe('D4 push to a protected branch', () => {
  it.skipIf(!BRANCH_PROTECTION_ENABLED)('a non-admin stops on main before the conflict check and before any upload', async () => {
    myRole = 'write';
    await makeClone({
      base: { 'a.txt': 'old' },
      local: { 'a.txt': 'new' },
      conflicts: ['x.txt'],
    });

    await expect(push(['-m', 'fix'])).rejects.toThrow(
      'main is protected: only a human admin pushes to it. Run: rift checkout -b <name>, then rift push -m "…". ' +
        'Then a human admin runs: rift merge <name> main',
    );
    expect(client.uploadUrls).not.toHaveBeenCalled();
    expect(client.commit).not.toHaveBeenCalled();
  });

  it('a human admin pushes straight to main', async () => {
    await makeClone({ base: { 'a.txt': 'old' }, local: { 'a.txt': 'new' } });

    expect(await push(['-m', 'direct'])).toBe(0);
    expect(uploaded()).toEqual(['a.txt']);
    expect(client.commit).toHaveBeenCalledTimes(1);
  });
});

// --- D2 + L3: ignored paths are never pushed or removed ----------------------

describe('push with .riftignore (D2, L3)', () => {
  it('uploads and deletes only tracked, non-ignored changes, and keeps ignored paths in the base', async () => {
    const ignore = 'node_modules/\n.env\n';
    await makeClone({
      branch: 'feat/x',
      base: { '.riftignore': ignore, 'a.txt': 'old', '.env': 'secret', 'node_modules/x.js': 'lib' },
      local: { '.riftignore': ignore, 'a.txt': 'new', 'node_modules/new.js': 'junk' },
    });

    expect(await push(['-m', 'edit'])).toBe(0);

    expect(uploaded()).toEqual(['a.txt']);
    expect(deleted()).toEqual([]);
    const state = await readState();
    expect(Object.keys(state.files).sort()).toEqual(['.env', '.riftignore', 'a.txt', 'node_modules/x.js']);
  });

  it('pushes a tracked, non-ignored deletion with --prune', async () => {
    await makeClone({
      branch: 'feat/x',
      base: { 'a.txt': 'old', 'gone.txt': 'bye' },
      local: { 'a.txt': 'old' },
    });

    expect(await push(['--prune', '-m', 'remove'])).toBe(0);

    expect(deleted()).toEqual(['gone.txt']);
    expect(Object.keys((await readState()).files)).toEqual(['a.txt']);
  });
});

// --- P2.2 D1: push deletes only with --prune ----------------------------------

describe('P2.2 D1 push --prune', () => {
  const setup = () =>
    makeClone({
      branch: 'feat/x',
      base: { '.riftignore': '', 'a.txt': 'old', 'gone.txt': 'bye', 'gone2.txt': 'bye' },
      local: { '.riftignore': '', 'a.txt': 'new' },
    });

  it('keeps missing paths on the branch and lists them', async () => {
    await setup();

    expect(await push(['-m', 'edit'])).toBe(0);

    expect(deleted()).toEqual([]);
    expect(out.join('\n')).toContain('Keeping 2 path(s) missing from disk');
    expect(out).toContain('  kept gone.txt');
    expect(Object.keys((await readState()).files).sort()).toEqual(['.riftignore', 'a.txt', 'gone.txt', 'gone2.txt']);
  });

  it('deletes exactly those paths with --prune', async () => {
    await setup();

    expect(await push(['--prune', '-m', 'edit'])).toBe(0);

    expect(deleted()).toEqual(['gone.txt', 'gone2.txt']);
    expect(Object.keys((await readState()).files).sort()).toEqual(['.riftignore', 'a.txt']);
  });

  it('with only missing paths and no --prune, uploads and commits nothing', async () => {
    await makeClone({ branch: 'feat/x', base: { 'a.txt': 'x', 'gone.txt': 'bye' }, local: { 'a.txt': 'x' } });

    expect(await push(['-m', 'noop'])).toBe(0);

    expect(client.commit).not.toHaveBeenCalled();
    expect(out).toContain('Nothing to push.');
  });
});

// --- P2.2 D2: landing on main is rift merge -----------------------------------

describe('P2.2 D2 merge hints', () => {
  it.skipIf(!BRANCH_PROTECTION_ENABLED)('a successful branch push names the protected destination', async () => {
    await makeClone({ branch: 'feat/x', base: { '.riftignore': '' }, local: { '.riftignore': '', 'n.txt': '1' } });

    expect(await push(['-m', 'add'])).toBe(0);

    expect(out.join('\n')).toContain('A human admin lands it with: rift merge feat/x main');
  });

  it('403 says to ask an admin', async () => {
    await makeClone({ branch: 'feat/x', base: {}, local: {} });
    client.merge.mockRejectedValueOnce(new RiftApiError(403, { code: 'forbidden', message: 'merging into main requires a human with role admin' }, 'HTTP 403'));

    expect(await merge(['feat/x', 'main'])).toBe(1);

    expect(out.join('\n')).toContain('Ask a human admin of this space to run: rift merge feat/x main');
  });

  it('409 lists conflicts and says to merge the other way, pull, resolve, push, retry', async () => {
    await makeClone({ branch: 'feat/x', base: {}, local: {} });
    client.merge.mockRejectedValueOnce(new RiftApiError(409, { code: 'conflict', message: 'merge conflict', conflicts: ['a.txt'] }, 'HTTP 409'));

    expect(await merge(['feat/x', 'main'])).toBe(1);

    const text = out.join('\n');
    expect(text).toContain('  a.txt');
    expect(text).toContain('rift merge main feat/x (the other way), then rift pull');
    expect(text).toContain('retry: rift merge feat/x main');
  });
});

// --- P2.2 D3: ignore on push, pull, clone -------------------------------------

describe('P2.2 D3 ignore', () => {
  it('no rule file and a new path: push uploads it (the ignore file is optional)', async () => {
    await makeClone({ branch: 'feat/x', base: { 'a.txt': 'old' }, local: { 'a.txt': 'new', 'new.txt': '1' } });

    expect(await push(['-m', 'add'])).toBe(0);
    expect(uploaded().sort()).toEqual(['a.txt', 'new.txt']);
  });

  it('no rule file but only modified paths: push goes through', async () => {
    await makeClone({ branch: 'feat/x', base: { 'a.txt': 'old' }, local: { 'a.txt': 'new' } });

    expect(await push(['-m', 'edit'])).toBe(0);
    expect(uploaded()).toEqual(['a.txt']);
  });

  it('an empty .riftignore allows new paths; a nested .gitignore filters its own directory', async () => {
    await makeClone({
      branch: 'feat/x',
      base: {},
      local: { '.riftignore': '', 'sub/.gitignore': '*.tmp\n', 'sub/a.txt': '1', 'sub/a.tmp': '1', 'a.tmp': '1' },
    });

    expect(await push(['-m', 'add'])).toBe(0);
    expect(uploaded().sort()).toEqual(['.riftignore', 'a.tmp', 'sub/.gitignore', 'sub/a.txt']);
  });

  it('push --prune never deletes an ignored path', async () => {
    await makeClone({
      branch: 'feat/x',
      base: { '.gitignore': 'secret.txt\n', 'secret.txt': 's', 'gone.txt': 'g' },
      local: { '.gitignore': 'secret.txt\n' },
    });

    expect(await push(['--prune', '-m', 'prune'])).toBe(0);
    expect(deleted()).toEqual(['gone.txt']);
  });

  it('status-style filtering: ignored files are not changes', async () => {
    await makeClone({
      branch: 'feat/x',
      base: { '.gitignore': 'build/\n', 'a.txt': 'x' },
      local: { '.gitignore': 'build/\n', 'a.txt': 'x', 'build/out.js': '1' },
    });

    expect(await push(['-m', 'noop'])).toBe(0);
    expect(out).toContain('Nothing to push.');
  });

  it('clone loads the rule files first and never downloads ignored paths', async () => {
    bodies['.gitignore'] = 'build/\n';
    treeEntries = [
      { type: 'object', path: 'a.txt', ...remoteEntry('A') },
      { type: 'object', path: 'build/out.js', ...remoteEntry('B') },
      { type: 'object', path: '.gitignore', ...remoteEntry('build/\n') },
    ];
    await mkdir(join(root, 'proj'));

    expect(await clone(['ws/main', 'proj'])).toBe(0);

    const urls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(urls[0]).toBe('https://dl.test/.gitignore');
    expect(urls).not.toContain('https://dl.test/build/out.js');
    const state = JSON.parse(await readFile(join(root, 'proj', '.rift', 'state.json'), 'utf8'));
    expect(Object.keys(state.files).sort()).toEqual(['.gitignore', 'a.txt']);
  });

  it('removing a pattern is picked up by pull even when the head has not moved', async () => {
    // secret.txt is on the branch but was ignored at the last sync, so it is not in the recorded base.
    await makeClone({ base: { '.gitignore': '', 'a.txt': 'A' }, local: { '.gitignore': '', 'a.txt': 'A' } });
    treeEntries = [
      { type: 'object', path: '.gitignore', ...remoteEntry('') },
      { type: 'object', path: 'a.txt', ...remoteEntry('A') },
      { type: 'object', path: 'secret.txt', ...remoteEntry('S') },
    ];
    bodies['secret.txt'] = 'S';

    expect(await pull([])).toBe(0);

    expect(await readFile(join(root, 'secret.txt'), 'utf8')).toBe('S');
    expect(Object.keys((await readState()).files).sort()).toEqual(['.gitignore', 'a.txt', 'secret.txt']);
  });

  it('adding a pattern on the branch stops tracking the path: no conflict, local file kept', async () => {
    await makeClone({
      base: { 'secret.txt': 'old' },
      local: { 'secret.txt': 'mine' },
      headCommit: 'c2',
    });
    treeEntries = [
      { type: 'object', path: '.gitignore', ...remoteEntry('secret.txt\n') },
      { type: 'object', path: 'secret.txt', ...remoteEntry('theirs') },
    ];
    bodies['.gitignore'] = 'secret.txt\n';

    expect(await pull([])).toBe(0);

    expect(await readFile(join(root, 'secret.txt'), 'utf8')).toBe('mine');
    const state = await readState();
    expect(state.conflicts).toEqual([]);
    expect(Object.keys(state.files)).toEqual(['.gitignore']);
  });
});

// --- P2.2 D5: pull refuses unresolved conflicts -------------------------------

describe('P2.2 D5 pull with unresolved conflicts', () => {
  it('writes nothing, asks to resolve first, and does not touch the server tree', async () => {
    await makeClone({
      base: { 'a.txt': 'old' },
      local: { 'a.txt': '<<<<<<< local (yours)\nx\n' },
      conflicts: ['a.txt'],
      headCommit: 'c2',
    });
    treeEntries = [{ type: 'object', path: 'a.txt', ...remoteEntry('new') }];
    const before = await readFile(join(root, '.rift', 'state.json'), 'utf8');

    await expect(pull([])).rejects.toThrow('resolve conflicts first: a.txt');

    expect(client.tree).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await readFile(join(root, 'a.txt'), 'utf8')).toBe('<<<<<<< local (yours)\nx\n');
    expect(await readFile(join(root, '.rift', 'state.json'), 'utf8')).toBe(before);
  });
});

// --- P2.7: batched push ----------------------------------------------------------

describe('P2.7 batched push', () => {
  it('sends at most 128 paths per request, and links each chunk before the next', async () => {
    const files = Object.fromEntries(Array.from({ length: 130 }, (_, i) => [`f${i}.txt`, `body ${i}`]));
    await makeClone({ branch: 'feat/x', base: { '.riftignore': '' }, local: { '.riftignore': '', ...files } });

    expect(await push(['-m', 'many'])).toBe(0);

    expect(client.uploadUrls.mock.calls.map((c) => c[1].length)).toEqual([128, 2]);
    expect(client.linkBatch.mock.calls.map((c) => c[1].length)).toEqual([128, 2]);
    expect(client.commit).toHaveBeenCalledTimes(1);
  });

  it('a path the branch moved since our base is refused before any upload', async () => {
    await makeClone({
      branch: 'feat/x',
      base: { 'a.txt': 'old', 'b.txt': 'b' },
      local: { 'a.txt': 'new', 'b.txt': 'b' },
      headCommit: 'c2',
    });
    movedOnBranch = ['a.txt'];

    await expect(push(['-m', 'edit'])).rejects.toThrow('the branch changed these paths since your last pull: a.txt');
    expect(client.diff).toHaveBeenCalledWith('c1', 'feat/x');
    expect(client.uploadUrls).not.toHaveBeenCalled();
    expect(client.commit).not.toHaveBeenCalled();
  });

  it('an unmoved head costs no diff', async () => {
    await makeClone({ branch: 'feat/x', base: { 'a.txt': 'old' }, local: { 'a.txt': 'new' } });

    expect(await push(['-m', 'edit'])).toBe(0);
    expect(client.diff).not.toHaveBeenCalled();
  });

  it('a refused link stops the push: the files that landed are saved and nothing is committed', async () => {
    await makeClone({ branch: 'feat/x', base: { '.riftignore': '' }, local: { '.riftignore': '', 'x.txt': '1', 'y.txt': '2' } });
    client.linkBatch.mockResolvedValueOnce([
      { path: 'x.txt', op: 'put', status: 'conflict', message: 'stale write' },
      { path: 'y.txt', op: 'put', status: 'ok' },
    ]);

    await expect(push(['-m', 'add'])).rejects.toThrow('x.txt (put conflict: stale write)');
    expect(client.commit).not.toHaveBeenCalled();
    const saved = await readState();
    expect(Object.keys(saved.files)).toEqual(['.riftignore']);
    expect(saved.linked).toEqual([{ path: 'y.txt', op: 'put', checksum: md5('2'), size: 1 }]);
  });

  it('a stopped push keeps the landed file, and the next push commits it without uploading it again', async () => {
    await makeClone({
      branch: 'feat/x',
      base: { '.riftignore': '' },
      local: { '.riftignore': '', 'batch/n1.txt': 'n', 'batch/f21.txt': 'f' },
    });
    client.linkBatch.mockResolvedValueOnce([
      { path: 'batch/n1.txt', op: 'put', status: 'ok' },
      { path: 'batch/f21.txt', op: 'put', status: 'conflict', message: 'stale write' },
    ]);

    await expect(push(['-m', 'add'])).rejects.toThrow('batch/f21.txt');
    expect(client.commit).not.toHaveBeenCalled();

    treeEntries = [{ type: 'object', path: '.riftignore', ...remoteEntry('') }];
    expect(await pull([])).toBe(0);
    expect(await readFile(join(root, 'batch/n1.txt'), 'utf8')).toBe('n');
    expect(out.join('\n')).not.toContain('removed');

    client.uploadUrls.mockClear();
    expect(await push(['-m', 'add'])).toBe(0);
    expect(uploaded()).toEqual(['batch/f21.txt']);
    expect(client.commit).toHaveBeenCalledTimes(1);
    const saved = await readState();
    expect(saved.linked).toEqual([]);
    expect(Object.keys(saved.files).sort()).toEqual(['.riftignore', 'batch/f21.txt', 'batch/n1.txt']);
  });

  it('a file that fails to upload is not linked, and the push stops', async () => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) =>
      init?.method === 'PUT' && url.endsWith('/x.txt')
        ? new Response('denied', { status: 500 })
        : new Response(null, { status: 200 }),
    );
    await makeClone({ branch: 'feat/x', base: { '.riftignore': '' }, local: { '.riftignore': '', 'x.txt': '1', 'y.txt': '2' } });

    await expect(push(['-m', 'add'])).rejects.toThrow('x.txt (upload failed');
    expect(client.linkBatch.mock.calls.map((c) => c[1].map((p) => p.path))).toEqual([['y.txt']]);
    // Each put names the upload its own bytes went to.
    expect(client.linkBatch.mock.calls[0]![1][0]).toMatchObject({ path: 'y.txt', upload_id: 'up-y.txt' });
    expect(client.commit).not.toHaveBeenCalled();
  });
});

// --- review fixes: staging owned by someone else, linked paths, pull ----------

async function setLinked(linked: unknown[]) {
  const file = join(root, '.rift', 'state.json');
  const state = JSON.parse(await readFile(file, 'utf8'));
  state.linked = linked;
  await writeFile(file, JSON.stringify(state));
}

describe('push with staging on the branch', () => {
  it('refuses when another writer has staged a path, before any upload', async () => {
    await makeClone({ branch: 'feat/x', base: { '.riftignore': '', 'a.txt': 'old' }, local: { '.riftignore': '', 'a.txt': 'new' } });
    stagedOnBranch = ['theirs.txt'];

    await expect(push(['-m', 'edit'])).rejects.toThrow('feat/x has uncommitted changes this clone did not make: theirs.txt');
    expect(client.uploadUrls).not.toHaveBeenCalled();
    expect(client.commit).not.toHaveBeenCalled();
  });

  it('commits its own linked paths without uploading again, and counts them', async () => {
    await makeClone({ branch: 'feat/x', base: { 'a.txt': 'old' }, local: { 'a.txt': 'new' } });
    await setLinked([{ path: 'a.txt', op: 'put', checksum: md5('new'), size: 3 }]);
    stagedOnBranch = ['a.txt'];

    expect(await push(['-m', 'finish'])).toBe(0);

    expect(client.uploadUrls).not.toHaveBeenCalled();
    expect(client.linkBatch).not.toHaveBeenCalled();
    expect(client.commit).toHaveBeenCalledTimes(1);
    expect(out.join('\n')).toContain('Pushed 1 change(s) to feat/x');
  });

  it('a linked file deleted locally is taken off the branch with its staged checksum', async () => {
    await makeClone({ branch: 'feat/x', base: { '.riftignore': '' }, local: { '.riftignore': '' } });
    await setLinked([{ path: 'n.txt', op: 'put', checksum: md5('n'), size: 1 }]);
    stagedOnBranch = ['n.txt'];

    expect(await push(['-m', 'drop n'])).toBe(0);

    expect(client.linkBatch.mock.calls.map((c) => c[2])).toEqual([[{ path: 'n.txt', if_match: md5('n') }]]);
    expect(client.commit).toHaveBeenCalledTimes(1);
  });

  it('the clash check covers linked paths too', async () => {
    await makeClone({
      branch: 'feat/x',
      base: { 'a.txt': 'old' },
      local: { 'a.txt': 'new' },
      headCommit: 'c2',
    });
    await setLinked([{ path: 'a.txt', op: 'put', checksum: md5('new'), size: 3 }]);
    movedOnBranch = ['a.txt'];

    await expect(push(['-m', 'finish'])).rejects.toThrow('the branch changed these paths since your last pull: a.txt');
    expect(client.commit).not.toHaveBeenCalled();
  });

  it('pull keeps a file that is linked but not yet committed', async () => {
    await makeClone({ branch: 'feat/x', base: { '.riftignore': '' }, local: { '.riftignore': '', 'n.txt': 'n' } });
    await setLinked([{ path: 'n.txt', op: 'put', checksum: md5('n'), size: 1 }]);
    treeEntries = [{ type: 'object', path: '.riftignore', ...remoteEntry('') }];

    expect(await pull([])).toBe(0);

    expect(await readFile(join(root, 'n.txt'), 'utf8')).toBe('n');
    expect(Object.keys((await readState()).files)).toEqual(['.riftignore']);
  });
});

// --- P7.1: --json for the desktop app ----------------------------------------

describe('P7.1 --json for the desktop app', () => {
  const json = () => JSON.parse(out.at(-1)!);

  it('status --json reports nothing for a clean clone', async () => {
    await makeClone({ base: { 'a.txt': 'A' }, local: { 'a.txt': 'A' } });

    expect(await statusCmd(['--json'])).toBe(0);
    expect(json()).toEqual({
      workspace: 'ws',
      branch: 'main',
      base_commit: 'c1',
      head_commit: 'c1',
      online: true,
      ahead: [],
      behind: [],
      conflict: [],
    });
  });

  it('status --json splits local edits, remote changes and clashes', async () => {
    await makeClone({
      base: { 'a.txt': 'A', 'b.txt': 'B', 'c.txt': 'C' },
      local: { 'a.txt': 'A2', 'b.txt': 'B', 'c.txt': 'C2' },
      headCommit: 'c2',
    });
    movedOnBranch = ['b.txt', 'c.txt'];

    expect(await statusCmd(['--json'])).toBe(0);
    expect(json()).toMatchObject({ head_commit: 'c2', ahead: ['a.txt'], behind: ['b.txt'], conflict: ['c.txt'] });
  });

  it('status --json still answers with the API unreachable', async () => {
    await makeClone({ base: { 'a.txt': 'A' }, local: { 'a.txt': 'A2' } });
    client.getBranch.mockRejectedValueOnce(new Error('offline'));

    expect(await statusCmd(['--json'])).toBe(0);
    expect(json()).toMatchObject({ online: false, head_commit: null, ahead: ['a.txt'], behind: [] });
  });

  it('diff --json: an ahead file has the same diff text as rift diff', async () => {
    await makeClone({ base: { 'a.txt': 'one\ntwo\n' }, local: { 'a.txt': 'one\nTWO\n' } });
    bodies = { 'a.txt': 'one\ntwo\n' };
    const writes: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    });

    expect(await diff(['a.txt'])).toBe(0);
    const text = writes.join('');
    expect(text).toContain('-two');

    expect(await diff(['a.txt', '--json'])).toBe(0);
    expect(json()).toEqual([{ path: 'a.txt', state: 'ahead', text }]);
  });

  it('diff --json: a behind file is local against the remote head, and the local file stays', async () => {
    await makeClone({ base: { 'b.txt': 'local\n' }, local: { 'b.txt': 'local\n' }, headCommit: 'c2' });
    movedOnBranch = ['b.txt'];
    bodies = { 'b.txt': 'remote\n' };

    expect(await diff(['--json'])).toBe(0);
    const [row] = json();
    expect(row).toMatchObject({ path: 'b.txt', state: 'behind' });
    expect(row.text).toContain('-local');
    expect(row.text).toContain('+remote');
    expect(await readFile(join(root, 'b.txt'), 'utf8')).toBe('local\n');
  });

  it('push --json prints one result line and no progress lines', async () => {
    await makeClone({ base: { 'a.txt': 'A' }, local: { 'a.txt': 'A2' } });

    expect(await push(['-m', 'edit', '--json'])).toBe(0);
    expect(out).toHaveLength(1);
    expect(json()).toEqual({ files: 1, bytes: expect.any(Number), commit: 'c2' });
  });

  it('push --json with nothing to push says so as data', async () => {
    await makeClone({ base: { 'a.txt': 'A' }, local: { 'a.txt': 'A' } });

    expect(await push(['-m', 'noop', '--json'])).toBe(0);
    expect(json()).toEqual({ files: 0, bytes: 0, commit: null });
  });
});
