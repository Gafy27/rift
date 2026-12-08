import { BRANCH_PROTECTION_ENABLED } from '@rift/shared';
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { type Actor, authorize, inlineLimits } from '@rift/shared';
import { errorResponse, forbidden } from '../lib/http';

// P2.12: POST /put and the inline mode of POST /download-url, run through the real route code. lakeFS and storage are
// fakes; permission is the real authorize(), and errors map through the real toHttpError().

const h = vi.hoisted(() => ({
  lake: {
    statObject: vi.fn(),
    stageBytes: vi.fn(),
    linkStaging: vi.fn(),
    presignDownload: vi.fn(),
    readPresigned: vi.fn(),
  },
  reserve: vi.fn(),
  note: vi.fn(),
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

import { POST as put } from '../app/v1/ws/[workspace]/put/route';
import { POST as downloadUrl } from '../app/v1/ws/[workspace]/download-url/route';

const actor: Actor = { principalId: 'p1', kind: 'agent', name: 'bot', role: 'write' };
const sqlFn = () => Promise.resolve([]);
// The locks run on a reserved connection: reserve is a spy, so the tests can see whether a lock was taken.
const sql = Object.assign(sqlFn, { reserve: () => h.reserve() });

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
    note: h.note,
    holdAudit() {},
  };
}

const md5 = (b: Buffer) => createHash('md5').update(b).digest('hex');
const b64 = (s: string | Buffer) => Buffer.from(s).toString('base64');

const stat = (checksum: string, size = 5) => ({
  path: 'docs/a.txt',
  path_type: 'object',
  physical_address: 's3://b/k',
  checksum,
  size_bytes: size,
});

function post(path: string, body: unknown): Request {
  return new Request(`http://localhost/v1/ws/ws1/${path}`, { method: 'POST', body: JSON.stringify(body) });
}

const base = { branch: 'agent/bot/topic', path: 'docs/a.txt' };

beforeEach(() => {
  vi.clearAllMocks();
  h.reserve.mockImplementation(async () => Object.assign(sqlFn, { release: () => undefined }));
  h.lake.statObject.mockResolvedValue(stat('c0ffee'));
  h.lake.stageBytes.mockResolvedValue('s3://b/staged');
  h.lake.linkStaging.mockResolvedValue(stat(md5(Buffer.from('hello'))));
});

describe('POST /put (P2.12)', () => {
  it('stages the bytes, links them with the checksum the server computed, and takes only the shared staging lock without if_match', async () => {
    const res = await put(post('put', { ...base, content_base64: b64('hello') }) as never, {} as never);
    expect(res.status).toBe(200);
    expect(h.lake.stageBytes).toHaveBeenCalledWith('ws1', base.branch, base.path, Buffer.from('hello'));
    expect(h.lake.linkStaging).toHaveBeenCalledWith(
      'ws1',
      base.branch,
      base.path,
      expect.objectContaining({ physicalAddress: 's3://b/staged', checksum: md5(Buffer.from('hello')), sizeBytes: 5 }),
    );
    // One reserved connection for the shared staging lock, and no check of the path.
    expect(h.reserve).toHaveBeenCalledTimes(1);
    expect(h.lake.statObject).not.toHaveBeenCalled();
  });

  it('never puts the content in the audit note: only the size', async () => {
    await put(post('put', { ...base, content_base64: b64('hello') }) as never, {} as never);
    expect(h.note).toHaveBeenCalledWith({ size_bytes: 5 });
    expect(JSON.stringify(h.note.mock.calls)).not.toContain(b64('hello'));
  });

  it('with if_match, checks the checksum under the path lock before linking', async () => {
    const res = await put(post('put', { ...base, content_base64: b64('hello'), if_match: 'c0ffee' }) as never, {} as never);
    expect(res.status).toBe(200);
    expect(h.reserve).toHaveBeenCalledTimes(1);
    expect(h.lake.statObject).toHaveBeenCalledWith('ws1', base.branch, base.path);
    expect(h.lake.linkStaging).toHaveBeenCalledWith('ws1', base.branch, base.path, expect.objectContaining({ ifNoneMatch: undefined }));
  });

  it('with if_match absent, links only when the path does not exist (If-None-Match)', async () => {
    const res = await put(post('put', { ...base, content_base64: b64('hello'), if_match: 'absent' }) as never, {} as never);
    expect(res.status).toBe(200);
    expect(h.reserve).toHaveBeenCalledTimes(1);
    expect(h.lake.linkStaging).toHaveBeenCalledWith('ws1', base.branch, base.path, expect.objectContaining({ ifNoneMatch: '*' }));
  });

  it('412 when if_match is stale, and links nothing', async () => {
    h.lake.statObject.mockResolvedValue(stat('someone-else'));
    const res = await put(post('put', { ...base, content_base64: b64('hello'), if_match: 'c0ffee' }) as never, {} as never);
    expect(res.status).toBe(412);
    expect(h.lake.linkStaging).not.toHaveBeenCalled();
  });

  it('413 when the decoded content is over putMaxBytes, and stages nothing', async () => {
    const big = Buffer.alloc(inlineLimits.putMaxBytes + 1, 'a');
    const res = await put(post('put', { ...base, content_base64: b64(big) }) as never, {} as never);
    expect(res.status).toBe(413);
    expect(h.lake.stageBytes).not.toHaveBeenCalled();
  });

  it('413 when the body is over putMaxRequestBytes, before it is parsed', async () => {
    const res = await put(
      post('put', { ...base, content_base64: 'A'.repeat(inlineLimits.putMaxRequestBytes + 1) }) as never,
      {} as never,
    );
    expect(res.status).toBe(413);
    expect(h.lake.stageBytes).not.toHaveBeenCalled();
  });

  it.skipIf(!BRANCH_PROTECTION_ENABLED)('403 on main for a write key, and stages nothing', async () => {
    const res = await put(post('put', { ...base, branch: 'main', content_base64: b64('hello') }) as never, {} as never);
    expect(res.status).toBe(403);
    expect(h.lake.stageBytes).not.toHaveBeenCalled();
  });

  it('400 when content_base64 is not base64', async () => {
    const res = await put(post('put', { ...base, content_base64: 'not base64!' }) as never, {} as never);
    expect(res.status).toBe(400);
    expect(h.lake.stageBytes).not.toHaveBeenCalled();
  });
});

describe('POST /download-url with inline (P2.12)', () => {
  const object = (size: number) => ({
    path: 'docs/a.txt',
    path_type: 'object',
    physical_address: 'https://s3.example/presigned',
    physical_address_expiry: 1_900_000_000,
    checksum: 'c0ffee',
    size_bytes: size,
  });
  const ask = (body: unknown) => downloadUrl(post('download-url', body) as never, {} as never);

  beforeEach(() => {
    h.lake.presignDownload.mockResolvedValue(object(11));
    h.lake.readPresigned.mockResolvedValue(Buffer.from('hello world'));
  });

  it('a small object comes back as its bytes, with no URL', async () => {
    const res = await ask({ ref: 'main', path: 'docs/a.txt', inline: true });
    expect(await res.json()).toEqual({ content_base64: b64('hello world') });
    expect(h.lake.readPresigned).toHaveBeenCalledWith('https://s3.example/presigned', inlineLimits.catMaxBytes);
  });

  it('an object over catMaxBytes comes back as a URL, and nothing is read', async () => {
    h.lake.presignDownload.mockResolvedValue(object(inlineLimits.catMaxBytes + 1));
    const body = await (await ask({ ref: 'main', path: 'docs/a.txt', inline: true })).json();
    expect(body).toEqual({ url: 'https://s3.example/presigned', expires_at: 1_900_000_000 });
    expect(h.lake.readPresigned).not.toHaveBeenCalled();
  });

  it('without inline, a small object still comes back as a URL', async () => {
    const body = await (await ask({ ref: 'main', path: 'docs/a.txt' })).json();
    expect(body).toEqual({ url: 'https://s3.example/presigned', expires_at: 1_900_000_000 });
    expect(h.lake.readPresigned).not.toHaveBeenCalled();
  });

  it('an object that grew past the limit after the stat falls back to a URL', async () => {
    h.lake.readPresigned.mockResolvedValue(null);
    const body = await (await ask({ ref: 'main', path: 'docs/a.txt', inline: true })).json();
    expect(body).toEqual({ url: 'https://s3.example/presigned', expires_at: 1_900_000_000 });
  });
});
