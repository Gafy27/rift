import { BRANCH_PROTECTION_ENABLED } from '@rift/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { type Actor, authorize } from '@rift/shared';
import { errorResponse, forbidden } from '../lib/http';

// P2.7 batch routes and P2.9 write integrity, run through the real route code. The DB context and the lakeFS client
// are fakes; the permission check is the real authorize(), and errors map through the real toHttpError().

const h = vi.hoisted(() => ({
  lake: {
    presignDownload: vi.fn(),
    stagingLocation: vi.fn(),
    statObject: vi.fn(),
    linkStaging: vi.fn(),
    deleteObjects: vi.fn(),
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
    // Same as workspaceRoute minus auth and audit: run the handler, map a throw to its HTTP answer.
    workspaceRoute: (handler: (ctx: unknown, req: Request) => Promise<Response>) => async (req: Request) => {
      try {
        return await handler(makeCtx(), req);
      } catch (err) {
        return errorResponse(actual.toHttpError(err));
      }
    },
  };
});

import { POST as downloadUrls } from '../app/v1/ws/[workspace]/download-urls/route';
import { POST as uploadUrls } from '../app/v1/ws/[workspace]/upload-urls/route';
import { POST as linkBatch } from '../app/v1/ws/[workspace]/link-batch/route';
import { POST as link } from '../app/v1/ws/[workspace]/link/route';
import { DELETE as deleteObject } from '../app/v1/ws/[workspace]/object/route';

// --- fakes ----------------------------------------------------------------------

const ID_A = '0b8f3c1e-6d2a-4f7b-9c1e-2a5d8e7f1b30';
const ID_B = '1f0c2a3e-5b7d-4c8e-9a1f-3b6d9e2c4a70';
const ID_C = '2a7e9d4b-8c3f-4e1a-8d5b-6f2c1a9e3b71';

/** The live pending uploads the lookup returns. */
let pendingRows: Array<{ id: string; path: string; physical_address: string }> = [];
/** What the pending_uploads writes and the path locks did. */
const writes = {
  inserted: [] as Array<Array<Record<string, unknown>>>,
  cleared: [] as unknown[][],
  /** The lock keys, in the order they were taken. */
  locks: [] as string[],
  /** The shared staging lock keys (one per staging write). */
  shared: [] as string[],
};

const actor: Actor = { principalId: 'p1', kind: 'agent', name: 'bot', role: 'write' };

/** postgres.js is used as a tagged template for queries and as a helper (`sql(rows)`) for bulk inserts. */
function sqlFn(strings: unknown, ...values: unknown[]): unknown {
  if (!Array.isArray((strings as TemplateStringsArray).raw)) return { helper: strings };
  const text = (strings as TemplateStringsArray).join('?');
  if (text.includes('insert into pending_uploads')) {
    writes.inserted.push((values[0] as { helper: Array<Record<string, unknown>> }).helper);
    return Promise.resolve([]);
  }
  if (text.includes('delete from pending_uploads')) writes.cleared.push(values);
  if (text.includes('select id, path, physical_address')) return Promise.resolve(pendingRows);
  if (text.includes('pg_advisory_xact_lock_shared')) writes.shared.push(values[0] as string);
  else if (text.includes('pg_advisory_xact_lock')) writes.locks.push(values[0] as string);
  return Promise.resolve([]);
}
const sql = Object.assign(sqlFn, { begin: (fn: (tx: typeof sqlFn) => unknown) => fn(sqlFn) });

function makeCtx() {
  return {
    session: { principalId: actor.principalId },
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

const post = (route: (req: Request, seg: never) => Promise<Response>, body: unknown) =>
  route(new Request('http://api.test/v1/ws/ws1/x', { method: 'POST', body: JSON.stringify(body) }), segment);

const del = (query: string) =>
  deleteObject(new Request(`http://api.test/v1/ws/ws1/object?${query}`, { method: 'DELETE' }), segment);

/** The lock key the route takes for one path. Keys are JSON of [workspace, branch, path]. */
const lockKey = (branch: string, path: string) => JSON.stringify(['w1', branch, path]);

const paths = (n: number) => Array.from({ length: n }, (_, i) => `d/f${i}.txt`);
/** A lakeFS stat for `path` with the given checksum. Only the fields the routes read are set. */
const stat = (path: string, checksum: string) => ({ path, path_type: 'object', physical_address: 's3://x', checksum, size_bytes: 1 });

beforeEach(() => {
  vi.clearAllMocks();
  pendingRows = [];
  writes.inserted = [];
  writes.cleared = [];
  writes.locks = [];
  writes.shared = [];
  h.lake.statObject.mockResolvedValue(null);
  h.lake.linkStaging.mockImplementation(async (_repo: string, _branch: string, path: string) => stat(path, 'new'));
});

// --- download-urls --------------------------------------------------------------

describe('POST download-urls', () => {
  it('a path missing at the ref is not_found on its own entry; the batch still answers 200', async () => {
    h.lake.presignDownload.mockImplementation(async (_r: string, _ref: string, path: string) =>
      path === 'a.txt' ? { ...stat(path, 'ca'), size_bytes: 3, physical_address: 'https://s3/a', physical_address_expiry: 999 } : null,
    );

    const res = await post(downloadUrls, { ref: 'main', paths: ['a.txt', 'missing.txt'] });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      results: [
        { path: 'a.txt', url: 'https://s3/a', expires_at: 999, checksum: 'ca', size_bytes: 3 },
        { path: 'missing.txt', error: 'not_found' },
      ],
    });
  });

  it('more than 1,000 paths is a 400, and nothing is signed', async () => {
    const res = await post(downloadUrls, { ref: 'main', paths: paths(1001) });
    expect(res.status).toBe(400);
    expect(h.lake.presignDownload).not.toHaveBeenCalled();
  });

  it('a path listed twice is a 400, and nothing is signed', async () => {
    const res = await post(downloadUrls, { ref: 'main', paths: ['a.txt', 'a.txt'] });
    expect(res.status).toBe(400);
    expect(h.lake.presignDownload).not.toHaveBeenCalled();
  });
});

// --- upload-urls ----------------------------------------------------------------

describe('POST upload-urls', () => {
  it('one PUT URL and one upload_id per path, and one insert whose rows carry those ids', async () => {
    h.lake.stagingLocation.mockImplementation(async (_r: string, _b: string, path: string) => ({
      physical_address: `s3://stage/${path}`,
      presigned_url: `https://up/${path}`,
      presigned_url_expiry: 1_900_000_000,
    }));

    const res = await post(uploadUrls, { branch: 'feat/x', paths: ['a.txt', 'b.txt'] });
    const body = (await res.json()) as { results: Array<{ path: string; url: string; method: string; expires_at: number; upload_id: string }> };

    expect(res.status).toBe(200);
    expect(body.results.map(({ path, url, method, expires_at }) => ({ path, url, method, expires_at }))).toEqual([
      { path: 'a.txt', url: 'https://up/a.txt', method: 'PUT', expires_at: 1_900_000_000 },
      { path: 'b.txt', url: 'https://up/b.txt', method: 'PUT', expires_at: 1_900_000_000 },
    ]);
    expect(writes.inserted).toHaveLength(1);
    const rows = writes.inserted[0]!;
    expect(rows.map((r) => [r.id, r.branch, r.path, r.physical_address])).toEqual(
      body.results.map((r) => [r.upload_id, 'feat/x', r.path, `s3://stage/${r.path}`]),
    );
    expect(new Set(body.results.map((r) => r.upload_id)).size).toBe(2);
  });

  it('a failed staging call is a 502 and no pending row is written', async () => {
    const { LakeFSError } = await import('@/lib/lakefs');
    h.lake.stagingLocation.mockImplementation(async (_r: string, _b: string, path: string) => {
      if (path === 'b.txt') throw new LakeFSError(500, 'boom');
      return { physical_address: 's3://stage/a', presigned_url: 'https://up/a', presigned_url_expiry: 1_900_000_000 };
    });

    const res = await post(uploadUrls, { branch: 'feat/x', paths: ['a.txt', 'b.txt'] });

    expect(res.status).toBe(502);
    expect(writes.inserted).toEqual([]);
  });

  it.skipIf(!BRANCH_PROTECTION_ENABLED)('on a protected branch it is a 403 before any lakeFS call', async () => {
    const res = await post(uploadUrls, { branch: 'main', paths: ['a.txt'] });
    expect(res.status).toBe(403);
    expect(h.lake.stagingLocation).not.toHaveBeenCalled();
  });
});

// --- link (single file) ---------------------------------------------------------

describe('POST link (single file)', () => {
  const body = { branch: 'feat/x', path: 'a.txt', checksum: 'n1', size: 1 };

  it('without upload_id it is a 400, and nothing is linked', async () => {
    const res = await post(link, { ...body, if_match: 'absent' });
    expect(res.status).toBe(400);
    expect(h.lake.linkStaging).not.toHaveBeenCalled();
  });

  it('an upload_id with no live upload is a 404, and nothing is linked', async () => {
    const res = await post(link, { ...body, upload_id: ID_A, if_match: 'absent' });
    expect(res.status).toBe(404);
    expect(h.lake.linkStaging).not.toHaveBeenCalled();
  });

  it('an upload made for another path is a 404: the id names one path, not any path', async () => {
    pendingRows = [{ id: ID_A, path: 'other.txt', physical_address: 's3://stage/other' }];
    const res = await post(link, { ...body, upload_id: ID_A, if_match: 'absent' });
    expect(res.status).toBe(404);
    expect(h.lake.linkStaging).not.toHaveBeenCalled();
    expect(writes.cleared).toEqual([]);
  });

  it('links the bytes of the named upload, and forgets only that row', async () => {
    pendingRows = [{ id: ID_A, path: 'a.txt', physical_address: 's3://stage/a' }];

    const res = await post(link, { ...body, upload_id: ID_A, if_match: 'absent' });

    expect(res.status).toBe(200);
    expect(h.lake.linkStaging).toHaveBeenCalledWith('ws1', 'feat/x', 'a.txt', {
      physicalAddress: 's3://stage/a',
      checksum: 'n1',
      sizeBytes: 1,
      ifNoneMatch: '*',
    });
    expect(writes.cleared).toEqual([[[ID_A]]]);
  });

  it('a checksum precondition is checked under the path lock; a stale one is a 412 and keeps the upload', async () => {
    pendingRows = [{ id: ID_A, path: 'a.txt', physical_address: 's3://stage/a' }];
    h.lake.statObject.mockResolvedValue(stat('a.txt', 'moved-on'));

    const res = await post(link, { ...body, upload_id: ID_A, if_match: 'old' });

    expect(res.status).toBe(412);
    expect(h.lake.linkStaging).not.toHaveBeenCalled();
    expect(writes.cleared).toEqual([]);
    expect(writes.locks).toEqual([lockKey('feat/x', 'a.txt')]);
  });

  it('an unconditional link takes the path lock too, so it cannot slip between another writer\'s check and link', async () => {
    pendingRows = [{ id: ID_A, path: 'a.txt', physical_address: 's3://stage/a' }];

    const res = await post(link, { ...body, upload_id: ID_A });

    expect(res.status).toBe(200);
    expect(writes.locks).toEqual([lockKey('feat/x', 'a.txt')]);
  });
});

// --- link-batch -----------------------------------------------------------------

describe('POST link-batch', () => {
  it('a stale precondition on one put does not stop the others: 200, with a status per item', async () => {
    pendingRows = [
      { id: ID_A, path: 'a.txt', physical_address: 's3://stage/a' },
      { id: ID_B, path: 'b.txt', physical_address: 's3://stage/b' },
      { id: ID_C, path: 'c.txt', physical_address: 's3://stage/c' },
    ];
    h.lake.statObject.mockImplementation(async (_r: string, _b: string, path: string) =>
      path === 'b.txt' ? stat(path, 'moved-on') : null,
    );

    const res = await post(linkBatch, {
      branch: 'feat/x',
      puts: [
        { upload_id: ID_A, path: 'a.txt', checksum: 'n1', size: 1, if_match: 'absent' },
        { upload_id: ID_B, path: 'b.txt', checksum: 'n2', size: 1, if_match: 'old' },
        { upload_id: ID_C, path: 'c.txt', checksum: 'n3', size: 1, if_match: 'absent' },
      ],
    });

    expect(res.status).toBe(200);
    const result = (await res.json()) as { results: Array<{ path: string; status: string }> };
    expect(result.results.map((r) => [r.path, r.status])).toEqual([
      ['a.txt', 'ok'],
      ['b.txt', 'conflict'],
      ['c.txt', 'ok'],
    ]);
    // Only the uploads that linked leave the pending table.
    expect(writes.cleared).toEqual([[[ID_A, ID_C]]]);
  });

  it('a put whose upload_id is not live for its path is no_upload, and the others still link', async () => {
    pendingRows = [{ id: ID_A, path: 'a.txt', physical_address: 's3://stage/a' }];

    const res = await post(linkBatch, {
      branch: 'feat/x',
      puts: [
        { upload_id: ID_A, path: 'a.txt', checksum: 'n1', size: 1, if_match: 'absent' },
        // ID_A is a live upload, but for a.txt: it cannot link never-uploaded.txt.
        { upload_id: ID_A, path: 'never-uploaded.txt', checksum: 'n2', size: 1, if_match: 'absent' },
      ],
    });

    const result = (await res.json()) as { results: Array<{ path: string; status: string }> };
    expect(result.results.map((r) => [r.path, r.status])).toEqual([
      ['a.txt', 'ok'],
      ['never-uploaded.txt', 'no_upload'],
    ]);
    expect(h.lake.linkStaging).toHaveBeenCalledTimes(1);
  });

  it('deletes: a path already gone is ok, a moved one is a conflict, the rest go in one lakeFS call', async () => {
    h.lake.statObject.mockImplementation(async (_r: string, _b: string, path: string) => {
      if (path === 'old.txt') return stat(path, 'x');
      if (path === 'moved.txt') return stat(path, 'changed');
      return null;
    });

    const res = await post(linkBatch, {
      branch: 'feat/x',
      deletes: [
        { path: 'gone.txt', if_match: 'x' },
        { path: 'old.txt', if_match: 'x' },
        { path: 'moved.txt', if_match: 'x' },
      ],
    });

    const result = (await res.json()) as { results: Array<{ path: string; status: string }> };
    expect(result.results.map((r) => [r.path, r.status])).toEqual([
      ['gone.txt', 'ok'],
      ['old.txt', 'ok'],
      ['moved.txt', 'conflict'],
    ]);
    expect(h.lake.deleteObjects).toHaveBeenCalledTimes(1);
    expect(h.lake.deleteObjects).toHaveBeenCalledWith('ws1', 'feat/x', ['old.txt']);
  });

  it('every conditional delete takes its path lock, in one fixed order whatever order the request lists them', async () => {
    h.lake.statObject.mockResolvedValue(null);

    await post(linkBatch, {
      branch: 'feat/x',
      deletes: [
        { path: 'z.txt', if_match: 'x' },
        { path: 'a.txt', if_match: 'x' },
      ],
    });

    expect(writes.locks).toEqual([lockKey('feat/x', 'a.txt'), lockKey('feat/x', 'z.txt')]);
  });

  it.skipIf(!BRANCH_PROTECTION_ENABLED)('a protected branch is a 403 before any lakeFS call', async () => {
    const res = await post(linkBatch, { branch: 'main', puts: [{ upload_id: ID_A, path: 'a.txt', checksum: 'n1', size: 1 }] });
    expect(res.status).toBe(403);
    expect(h.lake.statObject).not.toHaveBeenCalled();
    expect(h.lake.linkStaging).not.toHaveBeenCalled();
  });

  it('more than 1,000 paths across puts and deletes is a 400, and nothing is linked', async () => {
    const puts = paths(600).map((path) => ({ upload_id: ID_A, path, checksum: 'n1', size: 1 }));
    const deletes = paths(600).map((path) => ({ path: `gone/${path}`, if_match: 'x' }));

    const res = await post(linkBatch, { branch: 'feat/x', puts, deletes });

    expect(res.status).toBe(400);
    expect(h.lake.linkStaging).not.toHaveBeenCalled();
    expect(h.lake.deleteObjects).not.toHaveBeenCalled();
  });
});

// --- DELETE /object -------------------------------------------------------------

describe('DELETE object', () => {
  it('without if_match it deletes under the path lock', async () => {
    h.lake.statObject.mockResolvedValue(stat('a.txt', 'x'));

    const res = await del('branch=feat/x&path=a.txt');

    expect(res.status).toBe(200);
    expect(h.lake.deleteObjects).toHaveBeenCalledWith('ws1', 'feat/x', ['a.txt']);
    expect(writes.locks).toEqual([lockKey('feat/x', 'a.txt')]);
  });

  it('with a matching if_match it deletes under the path lock', async () => {
    h.lake.statObject.mockResolvedValue(stat('a.txt', 'x'));

    const res = await del('branch=feat/x&path=a.txt&if_match=x');

    expect(res.status).toBe(200);
    expect(h.lake.deleteObjects).toHaveBeenCalledWith('ws1', 'feat/x', ['a.txt']);
    expect(writes.locks).toEqual([lockKey('feat/x', 'a.txt')]);
  });

  it('with a stale if_match it is a 412, and deletes nothing', async () => {
    h.lake.statObject.mockResolvedValue(stat('a.txt', 'moved-on'));

    const res = await del('branch=feat/x&path=a.txt&if_match=x');

    expect(res.status).toBe(412);
    expect(h.lake.deleteObjects).not.toHaveBeenCalled();
  });

  it('a path that is not there is a 404', async () => {
    const res = await del('branch=feat/x&path=missing.txt');
    expect(res.status).toBe(404);
    expect(h.lake.deleteObjects).not.toHaveBeenCalled();
  });
});
