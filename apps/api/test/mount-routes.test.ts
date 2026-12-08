import { mountLimits } from '@rift/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { type Actor, authorize } from '@rift/shared';
import { errorResponse, forbidden } from '../lib/http';

// P11.1 server routes: /changes-since (S1), dst_if_match on /copy (S2), expect on /commit and the shared staging lock (S3).
// `expect` commits only the paths it names and leaves other writers' staged paths staged (spec 028).
// The DB context and the lakeFS client are fakes; the permission check and the error mapping are the real ones.

const h = vi.hoisted(() => ({
  lake: {
    statObject: vi.fn(),
    copyObject: vi.fn(),
    commit: vi.fn(),
    uncommittedChanges: vi.fn(),
    getBranch: vi.fn(),
    isAncestor: vi.fn(),
    diffRefs: vi.fn(),
    deleteObjects: vi.fn(),
    listObjects: vi.fn(),
    revert: vi.fn(),
    resetObject: vi.fn(),
    linkStaging: vi.fn(),
  },
}));

vi.mock('@/lib/lakefs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/lakefs')>()),
  lakefs: h.lake,
}));

vi.mock('@/lib/guard', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/guard')>();
  return {
    ...actual,
    workspaceRoute: (handler: (ctx: unknown, req: Request) => Promise<Response>) => async (req: Request) => {
      try {
        return await handler(makeCtx(), req);
      } catch (err) {
        return errorResponse(actual.toHttpError(err));
      }
    },
  };
});

import { GET as changesSince } from '../app/v1/ws/[workspace]/changes-since/route';
import { POST as commit } from '../app/v1/ws/[workspace]/commit/route';
import { POST as copy } from '../app/v1/ws/[workspace]/copy/route';
import { POST as deleteTree } from '../app/v1/ws/[workspace]/delete-tree/route';
import { DELETE as deleteObject } from '../app/v1/ws/[workspace]/object/route';
import { POST as revert } from '../app/v1/ws/[workspace]/revert/route';

// --- fakes ----------------------------------------------------------------------

/** Every lock the routes took and the lakeFS calls made under them, in order. */
let events: string[] = [];

const actor: Actor = { principalId: 'p1', kind: 'agent', name: 'bot', role: 'write' };

function sqlFn(strings: unknown, ...values: unknown[]): unknown {
  const text = (strings as TemplateStringsArray).join('?');
  if (text.includes('pg_advisory_xact_lock_shared')) events.push(`shared ${values[0]}`);
  else if (text.includes('pg_advisory_xact_lock')) events.push(`exclusive ${values[0]}`);
  return Promise.resolve([]);
}
const sql = Object.assign(sqlFn, { begin: (fn: (tx: typeof sqlFn) => unknown) => fn(sqlFn) });

function makeCtx() {
  return {
    session: { principalId: 'p1', principalName: 'bot', principalKind: 'agent', keyId: 'k1' },
    actor,
    workspace: { id: 'w1', slug: 'ws1' },
    repo: 'ws1',
    params: {},
    sql,
    require(action: string, target: { branch?: string; label?: string } = {}) {
      const decision = authorize(actor, action as never, target);
      if (!decision.allowed) throw forbidden(decision.reason);
    },
    note() {},
    holdAudit() {},
  };
}

const segment = { params: Promise.resolve({ workspace: 'ws1' }) } as never;
const BRANCH = 'agent/bot/topic';
const stagingLock = (branch = BRANCH) => `shared ${JSON.stringify(['w1', branch])}`;
const commitLock = (branch = BRANCH) => `exclusive ${JSON.stringify(['w1', branch])}`;
const pathLock = (path: string, branch = BRANCH) => `exclusive ${JSON.stringify(['w1', branch, path])}`;

const post = (route: (req: Request, seg: never) => Promise<Response>, body: unknown) =>
  route(new Request('http://api.test/v1/ws/ws1/x', { method: 'POST', body: JSON.stringify(body) }), segment);
const get = (query: string) =>
  changesSince(new Request(`http://api.test/v1/ws/ws1/changes-since?${query}`), segment);

const stat = (path: string, checksum: string, size = 1, mtime = 100) => ({
  path,
  path_type: 'object',
  physical_address: 's3://x',
  checksum,
  size_bytes: size,
  mtime,
});
const diff = (path: string, type: 'added' | 'changed' | 'removed') => ({ type, path, path_type: 'object' as const, size_bytes: 1 });

/** lakeFS answers for the given staged files: the diff, and the stat of each one that is not a delete. */
function stage(files: Record<string, string | null>): void {
  h.lake.uncommittedChanges.mockResolvedValue(
    Object.entries(files).map(([path, checksum]) => diff(path, checksum === null ? 'removed' : 'added')),
  );
  h.lake.statObject.mockImplementation(async (_r: string, _ref: string, path: string) => {
    const checksum = files[path];
    return checksum ? stat(path, checksum) : null;
  });
}

const HEAD = 'a'.repeat(40);
const SINCE = 'b'.repeat(40);

beforeEach(() => {
  vi.clearAllMocks();
  events = [];
  h.lake.commit.mockImplementation(async () => {
    events.push('commit');
    return { id: 'c1', message: 'm', committer: 'svc', creation_date: 1, parents: [], metadata: { rift_principal: 'bot' } };
  });
  h.lake.copyObject.mockImplementation(async (_r: string, _b: string, path: string) => {
    events.push('copyObject');
    return stat(path, 'copied');
  });
  h.lake.deleteObjects.mockResolvedValue([]);
  h.lake.listObjects.mockResolvedValue({ results: [stat('d/a', 'x')], pagination: { has_more: false, next_offset: '' } });
  h.lake.revert.mockResolvedValue(undefined);
  h.lake.resetObject.mockImplementation(async (_r: string, _b: string, path: string) => void events.push(`reset ${path}`));
  h.lake.linkStaging.mockImplementation(async (_r: string, _b: string, path: string) => {
    events.push(`link ${path}`);
    return stat(path, 'relinked');
  });
  h.lake.uncommittedChanges.mockResolvedValue([]);
  h.lake.diffRefs.mockResolvedValue([]);
  h.lake.getBranch.mockResolvedValue({ id: BRANCH, commit_id: HEAD });
  h.lake.isAncestor.mockResolvedValue(true);
});

// --- S2: dst_if_match on /copy --------------------------------------------------

describe('POST copy with dst_if_match', () => {
  const body = { src_ref: 'main', src_path: 'a.txt', branch: BRANCH, path: 'b.txt' };
  const statDst = (checksum: string | null) =>
    h.lake.statObject.mockImplementation(async (_r: string, ref: string, path: string) =>
      ref === 'main' ? stat(path, 'src') : checksum === null ? null : stat(path, checksum),
    );

  it('absent and the destination is free: copies under the staging lock and the path lock', async () => {
    statDst(null);
    const res = await post(copy, { ...body, dst_if_match: 'absent' });
    expect(res.status).toBe(200);
    expect(events).toEqual([stagingLock(), pathLock('b.txt'), 'copyObject']);
  });

  it('absent and the destination exists: 412, nothing copied', async () => {
    statDst('theirs');
    const res = await post(copy, { ...body, dst_if_match: 'absent' });
    expect(res.status).toBe(412);
    expect((await res.json()).code).toBe('precondition_failed');
    expect(h.lake.copyObject).not.toHaveBeenCalled();
  });

  it('a checksum that matches copies; one that does not is a 412', async () => {
    statDst('mine');
    expect((await post(copy, { ...body, dst_if_match: 'mine' })).status).toBe(200);
    h.lake.copyObject.mockClear();
    expect((await post(copy, { ...body, dst_if_match: 'old' })).status).toBe(412);
    expect(h.lake.copyObject).not.toHaveBeenCalled();
  });

  it('a checksum and a destination that is gone is a 412', async () => {
    statDst(null);
    const res = await post(copy, { ...body, dst_if_match: 'mine' });
    expect(res.status).toBe(412);
    expect(h.lake.copyObject).not.toHaveBeenCalled();
  });

  it('without dst_if_match it overwrites committed bytes under both locks and never reads the destination\'s checksum', async () => {
    statDst('theirs');
    const res = await post(copy, body);
    expect(res.status).toBe(200);
    expect(events).toEqual([stagingLock(), pathLock('b.txt'), 'copyObject']);
    expect(h.lake.statObject).toHaveBeenCalledTimes(1);
  });
});

// --- S3: expect on /commit ------------------------------------------------------

describe('POST commit with expect', () => {
  const msg = { branch: BRANCH, message: 'rift mount: 2 change(s)' };

  it('commits the named paths when they are staged as expected, under the exclusive staging lock', async () => {
    stage({ 'a.txt': 'ca', 'gone.txt': null });
    const res = await post(commit, {
      ...msg,
      expect: [{ path: 'a.txt', checksum: 'ca' }, { path: 'gone.txt', checksum: null }],
    });
    expect(res.status).toBe(201);
    expect(events).toEqual([commitLock(), 'commit']);
    expect(h.lake.commit).toHaveBeenCalledWith('ws1', BRANCH, msg.message, expect.objectContaining({ rift_principal: 'bot' }));
  });

  it('commits only the named paths and leaves another writer\'s staged path staged (spec 028)', async () => {
    stage({ 'a.txt': 'ca', 'theirs.txt': 'ct', 'theirs-gone.txt': null });
    const res = await post(commit, { ...msg, expect: [{ path: 'a.txt', checksum: 'ca' }] });
    expect(res.status).toBe(201);
    // Set aside under the exclusive lock, committed, then put back exactly as they were.
    expect(events).toEqual([commitLock(), 'reset theirs-gone.txt', 'reset theirs.txt', 'commit', 'link theirs.txt']);
    expect(h.lake.linkStaging).toHaveBeenCalledWith('ws1', BRANCH, 'theirs.txt', { physicalAddress: 's3://x', checksum: 'ct', sizeBytes: 1 });
    expect(h.lake.deleteObjects).toHaveBeenCalledWith('ws1', BRANCH, ['theirs-gone.txt']);
    expect(h.lake.resetObject).not.toHaveBeenCalledWith('ws1', BRANCH, 'a.txt');
  });

  it('two mounts that staged different files each commit their own, one after the other', async () => {
    stage({ 'a.txt': 'ca', 'b.txt': 'cb' });
    expect((await post(commit, { ...msg, expect: [{ path: 'a.txt', checksum: 'ca' }] })).status).toBe(201);
    expect(h.lake.resetObject.mock.calls.map((c) => c[2])).toEqual(['b.txt']);
    h.lake.resetObject.mockClear();
    stage({ 'b.txt': 'cb' });
    expect((await post(commit, { ...msg, expect: [{ path: 'b.txt', checksum: 'cb' }] })).status).toBe(201);
    expect(h.lake.resetObject).not.toHaveBeenCalled();
    expect(h.lake.commit).toHaveBeenCalledTimes(2);
  });

  it('puts the other paths back when the commit fails', async () => {
    stage({ 'a.txt': 'ca', 'theirs.txt': 'ct' });
    h.lake.commit.mockRejectedValue(new Error('lakeFS down'));
    const res = await post(commit, { ...msg, expect: [{ path: 'a.txt', checksum: 'ca' }] });
    expect(res.status).toBe(500);
    expect(h.lake.linkStaging).toHaveBeenCalledWith('ws1', BRANCH, 'theirs.txt', expect.anything());
  });

  it('502 restage_failed names the paths that could not be put back', async () => {
    stage({ 'a.txt': 'ca', 'theirs.txt': 'ct' });
    h.lake.linkStaging.mockRejectedValue(new Error('lakeFS down'));
    const res = await post(commit, { ...msg, expect: [{ path: 'a.txt', checksum: 'ca' }] });
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ code: 'restage_failed', staged: ['theirs.txt'] });
  });

  it('409 when a named path has a different checksum than expected, and commits nothing', async () => {
    stage({ 'a.txt': 'someone-else', 'theirs.txt': 'ct' });
    const res = await post(commit, { ...msg, expect: [{ path: 'a.txt', checksum: 'ca' }] });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'foreign_staged', staged: ['a.txt'] });
    expect(h.lake.commit).not.toHaveBeenCalled();
    expect(h.lake.resetObject).not.toHaveBeenCalled();
  });

  it('409 when an expected delete is staged as a put, or an expected put is not staged', async () => {
    stage({ 'a.txt': 'ca' });
    const res = await post(commit, {
      ...msg,
      expect: [{ path: 'a.txt', checksum: null }, { path: 'missing.txt', checksum: 'cm' }],
    });
    expect(res.status).toBe(409);
    expect((await res.json()).staged).toEqual(['a.txt', 'missing.txt']);
    expect(h.lake.commit).not.toHaveBeenCalled();
  });

  it('names at most mountLimits.reportPaths paths and counts the rest', async () => {
    const extra = mountLimits.reportPaths + 5;
    const names = Array.from({ length: extra }, (_, i) => `f${String(i).padStart(4, '0')}.txt`);
    stage({});
    const res = await post(commit, { ...msg, expect: names.map((path) => ({ path, checksum: 'c' })) });
    const out = await res.json();
    expect(res.status).toBe(409);
    expect(out.staged).toHaveLength(mountLimits.reportPaths);
    expect(out.message).toContain('and 5 more');
  });

  it('an empty expect is a 400', async () => {
    const res = await post(commit, { ...msg, expect: [] });
    expect(res.status).toBe(400);
    expect(h.lake.commit).not.toHaveBeenCalled();
  });

  it('an expect that names a path twice is a 400', async () => {
    const res = await post(commit, { ...msg, expect: [{ path: 'a.txt', checksum: 'x' }, { path: 'a.txt', checksum: 'y' }] });
    expect(res.status).toBe(400);
    expect(h.lake.commit).not.toHaveBeenCalled();
  });

  it('without expect it commits everything staged, under the commit lock but with no read of the staged set', async () => {
    const res = await post(commit, msg);
    expect(res.status).toBe(201);
    expect(events).toEqual([commitLock(), 'commit']);
    expect(h.lake.uncommittedChanges).not.toHaveBeenCalled();
  });
});

describe('the shared staging lock', () => {
  it('an unconditional delete (with its path lock), a delete-tree and a revert each take it around the lakeFS call', async () => {
    h.lake.statObject.mockResolvedValue(stat('a.txt', 'x'));
    h.lake.deleteObjects.mockImplementation(async () => {
      events.push('delete');
      return [];
    });
    h.lake.revert.mockImplementation(async () => {
      events.push('revert');
    });

    await deleteObject(new Request(`http://api.test/x?branch=${BRANCH}&path=a.txt`, { method: 'DELETE' }), segment);
    await post(deleteTree, { branch: BRANCH, prefix: 'd' });
    await post(revert, { branch: BRANCH, commit: 'c0ffee' });

    expect(events).toEqual([stagingLock(), pathLock('a.txt'), 'delete', stagingLock(), 'delete', stagingLock(), 'revert']);
  });
});

// --- S1: /changes-since ---------------------------------------------------------

describe('GET changes-since', () => {
  const q = (extra = '') => `branch=${BRANCH}&since=${SINCE}${extra}`;

  it('merges the committed diff and the staged set; a staged entry wins; paths come sorted', async () => {
    h.lake.diffRefs.mockResolvedValue([diff('b.txt', 'added'), diff('c.txt', 'removed'), diff('d.txt', 'changed')]);
    h.lake.uncommittedChanges.mockResolvedValue([diff('a.txt', 'added'), diff('d.txt', 'removed')]);
    h.lake.statObject.mockImplementation(async (_r: string, ref: string, path: string) =>
      stat(path, `${ref === HEAD ? 'head' : 'staged'}-${path}`, 7, 42),
    );

    const res = await get(q());

    expect(res.status).toBe(200);
    expect(h.lake.diffRefs).toHaveBeenCalledWith('ws1', SINCE, HEAD);
    expect(await res.json()).toEqual({
      head: HEAD,
      results: [
        { path: 'a.txt', op: 'put', checksum: 'staged-a.txt', size_bytes: 7, mtime: 42 },
        { path: 'b.txt', op: 'put', checksum: 'head-b.txt', size_bytes: 7, mtime: 42 },
        { path: 'c.txt', op: 'delete' },
        { path: 'd.txt', op: 'delete' },
      ],
      next_cursor: null,
    });
    // Deletes are never statted.
    expect(h.lake.statObject).toHaveBeenCalledTimes(2);
  });

  it('a put whose object is gone by the time it is read comes back as a delete', async () => {
    h.lake.uncommittedChanges.mockResolvedValue([diff('a.txt', 'added')]);
    h.lake.statObject.mockResolvedValue(null);
    expect((await (await get(q())).json()).results).toEqual([{ path: 'a.txt', op: 'delete' }]);
  });

  it('with since at the head there is no committed diff, only the staged set', async () => {
    h.lake.getBranch.mockResolvedValue({ id: BRANCH, commit_id: SINCE });
    stage({ 'a.txt': 'ca' });
    const out = await (await get(q())).json();
    expect(h.lake.diffRefs).not.toHaveBeenCalled();
    expect(out.results).toEqual([{ path: 'a.txt', op: 'put', checksum: 'ca', size_bytes: 1, mtime: 100 }]);
  });

  it('410 resync when since is not in the history of the branch', async () => {
    h.lake.isAncestor.mockResolvedValue(false);
    const res = await get(q());
    expect(res.status).toBe(410);
    expect((await res.json()).code).toBe('resync');
    expect(h.lake.diffRefs).not.toHaveBeenCalled();
  });

  it('410 resync when there are more than mountLimits.maxChanges changes', async () => {
    h.lake.diffRefs.mockResolvedValue(Array.from({ length: mountLimits.maxChanges + 1 }, (_, i) => diff(`f${i}`, 'added')));
    const res = await get(q());
    expect(res.status).toBe(410);
    expect((await res.json()).code).toBe('resync');
  });

  it('pages in path order and every page reads the head of the first one', async () => {
    h.lake.diffRefs.mockResolvedValue(['a', 'b', 'c', 'd', 'e'].map((p) => diff(p, 'added')));
    h.lake.statObject.mockImplementation(async (_r: string, _ref: string, path: string) => stat(path, `c-${path}`));

    const first = await (await get(q('&limit=2'))).json();
    expect(first.results.map((r: { path: string }) => r.path)).toEqual(['a', 'b']);
    expect(first.next_cursor).toEqual(expect.any(String));

    // The branch moves on between the pages. The cursor still pins the first head.
    h.lake.getBranch.mockResolvedValue({ id: BRANCH, commit_id: 'f'.repeat(40) });
    const second = await (await get(q(`&limit=2&cursor=${first.next_cursor}`))).json();
    expect(second.head).toBe(HEAD);
    expect(second.results.map((r: { path: string }) => r.path)).toEqual(['c', 'd']);

    const third = await (await get(q(`&limit=2&cursor=${second.next_cursor}`))).json();
    expect(third.results.map((r: { path: string }) => r.path)).toEqual(['e']);
    expect(third.next_cursor).toBeNull();
    expect(h.lake.getBranch).toHaveBeenCalledTimes(1);
  });

  it('only the page is statted', async () => {
    h.lake.diffRefs.mockResolvedValue(['a', 'b', 'c'].map((p) => diff(p, 'added')));
    h.lake.statObject.mockImplementation(async (_r: string, _ref: string, path: string) => stat(path, 'c'));
    await get(q('&limit=2'));
    expect(h.lake.statObject).toHaveBeenCalledTimes(2);
  });

  it('404 for a branch that is not there', async () => {
    h.lake.getBranch.mockResolvedValue(null);
    expect((await get(q())).status).toBe(404);
  });

  it('400 for a cursor that is not ours, a since that is not a commit id, and a limit over the page size', async () => {
    expect((await get(q('&cursor=not-a-cursor'))).status).toBe(400);
    expect((await get(`branch=${BRANCH}&since=main`)).status).toBe(400);
    expect((await get(q(`&limit=${mountLimits.pageSize + 1}`))).status).toBe(400);
  });
});
