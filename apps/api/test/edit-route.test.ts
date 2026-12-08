import { BRANCH_PROTECTION_ENABLED } from '@rift/shared';
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { type Actor, authorize } from '@rift/shared';
import { errorResponse, forbidden } from '../lib/http';

// P2.8 POST /edit, run through the real route code. lakeFS is a fake; the permission check is the real authorize(),
// and errors map through the real toHttpError(). The order of the calls is what the tests pin down.

const h = vi.hoisted(() => ({
  lake: {
    statObject: vi.fn(),
    readObject: vi.fn(),
    stageBytes: vi.fn(),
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

import { POST as edit } from '../app/v1/ws/[workspace]/edit/route';

const actor: Actor = { principalId: 'p1', kind: 'agent', name: 'bot', role: 'write' };
// A tagged-template fake. sql.begin runs its body on the same fake: the path lock is a no-op here.
const sqlFn = () => Promise.resolve([]);
const lock = { busy: false, timeouts: [] as unknown[] };
const sqlTag = (_s: unknown, ...values: unknown[]) => {
  // set_config('lock_timeout', '<n>ms', true) is the only statement that carries the timeout.
  if (typeof values[0] === 'string' && values[0].endsWith('ms')) lock.timeouts.push(values[0]);
  return Promise.resolve([]);
};
const sql = Object.assign(sqlFn, {
  begin: async (fn: (tx: typeof sqlTag) => unknown) => {
    if (lock.busy) throw Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' });
    return fn(sqlTag);
  },
});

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

const md5 = (s: string) => createHash('md5').update(s).digest('hex');

const stat = (checksum: string, size = 64) => ({
  path: 'docs/a.md',
  path_type: 'object',
  physical_address: 's3://b/k',
  checksum,
  size_bytes: size,
});

function post(body: unknown): Request {
  return new Request('http://localhost/v1/ws/ws1/edit', { method: 'POST', body: JSON.stringify(body) });
}

const base = { branch: 'agent/bot/topic', path: 'docs/a.md' };

beforeEach(() => {
  vi.clearAllMocks();
  lock.busy = false;
  lock.timeouts = [];
  h.lake.statObject.mockResolvedValue(stat('c0ffee'));
  h.lake.readObject.mockResolvedValue(new TextEncoder().encode('foo()\n'));
  h.lake.stageBytes.mockResolvedValue('s3://b/staged');
  h.lake.linkStaging.mockResolvedValue(stat('x'));
});

describe('POST /edit (P2.8)', () => {
  it('replaces the text, stages the result, and links it with the checksum it read', async () => {
    const res = await edit(post({ ...base, edits: [{ old: 'foo()', new: 'bar()' }] }) as never, {} as never);
    expect(res.status).toBe(200);
    const after = new TextEncoder().encode('bar()\n');
    expect(h.lake.stageBytes).toHaveBeenCalledWith('ws1', base.branch, base.path, Buffer.from(after));
    expect(h.lake.linkStaging).toHaveBeenCalledWith(
      'ws1',
      base.branch,
      base.path,
      expect.objectContaining({ physicalAddress: 's3://b/staged', checksum: md5('bar()\n'), sizeBytes: after.length }),
    );
    expect(await res.json()).toEqual({ path: base.path, checksum: md5('bar()\n'), size_bytes: after.length });
  });

  it.skipIf(!BRANCH_PROTECTION_ENABLED)('403 on main, for a write key', async () => {
    const res = await edit(post({ ...base, branch: 'main', edits: [{ old: 'foo()', new: 'x' }] }) as never, {} as never);
    expect(res.status).toBe(403);
    expect(h.lake.readObject).not.toHaveBeenCalled();
  });

  it('404 when the path is missing, and reads nothing', async () => {
    h.lake.statObject.mockResolvedValue(null);
    const res = await edit(post({ ...base, edits: [{ old: 'a', new: 'b' }] }) as never, {} as never);
    expect(res.status).toBe(404);
    expect(h.lake.readObject).not.toHaveBeenCalled();
  });

  it('412 when if_match does not match, and reads nothing', async () => {
    const res = await edit(post({ ...base, edits: [{ old: 'a', new: 'b' }], if_match: 'deadbeef' }) as never, {} as never);
    expect(res.status).toBe(412);
    expect(h.lake.readObject).not.toHaveBeenCalled();
    expect(h.lake.linkStaging).not.toHaveBeenCalled();
  });

  it('413 for a file over the size limit, from the stat, with no read', async () => {
    h.lake.statObject.mockResolvedValue(stat('c0ffee', 4 * 1024 * 1024 + 1));
    const res = await edit(post({ ...base, edits: [{ old: 'a', new: 'b' }] }) as never, {} as never);
    expect(res.status).toBe(413);
    expect(h.lake.readObject).not.toHaveBeenCalled();
  });

  it('415 for a binary file, and writes nothing', async () => {
    h.lake.readObject.mockResolvedValue(new Uint8Array([0x61, 0x00, 0x62]));
    const res = await edit(post({ ...base, edits: [{ old: 'a', new: 'b' }] }) as never, {} as never);
    expect(res.status).toBe(415);
    expect(h.lake.stageBytes).not.toHaveBeenCalled();
  });

  it('409 when an old matches nothing, and writes nothing', async () => {
    const res = await edit(post({ ...base, edits: [{ old: 'nope', new: 'b' }] }) as never, {} as never);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ code: 'conflict', message: 'edits[0] matched nothing' });
    expect(h.lake.stageBytes).not.toHaveBeenCalled();
    expect(h.lake.linkStaging).not.toHaveBeenCalled();
  });

  it('a change that alters nothing returns the current checksum and writes nothing', async () => {
    const res = await edit(post({ ...base, edits: [{ old: 'foo()', new: 'foo()' }] }) as never, {} as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ path: base.path, checksum: 'c0ffee', size_bytes: 64 });
    expect(h.lake.stageBytes).not.toHaveBeenCalled();
    expect(h.lake.linkStaging).not.toHaveBeenCalled();
  });

  it('412 when the file changed between the read and the link, and links nothing', async () => {
    h.lake.statObject.mockResolvedValueOnce(stat('c0ffee')).mockResolvedValueOnce(stat('changed'));
    const res = await edit(post({ ...base, edits: [{ old: 'foo()', new: 'bar()' }] }) as never, {} as never);
    expect(res.status).toBe(412);
    expect(h.lake.linkStaging).not.toHaveBeenCalled();
  });

  it('an upload that fails links nothing', async () => {
    h.lake.stageBytes.mockRejectedValue(new Error('storage down'));
    const res = await edit(post({ ...base, edits: [{ old: 'foo()', new: 'bar()' }] }) as never, {} as never);
    expect(res.status).toBe(500);
    expect(h.lake.linkStaging).not.toHaveBeenCalled();
  });

  it('413 for a body over 256 KiB, before anything is read', async () => {
    const big = 'x'.repeat(256 * 1024 + 1);
    const res = await edit(post({ ...base, edits: [{ old: big, new: 'y' }] }) as never, {} as never);
    expect(res.status).toBe(413);
    expect(h.lake.statObject).not.toHaveBeenCalled();
  });
});

describe('POST /edit queueing', () => {
  it('without if_match, runs under a path lock with a lock timeout', async () => {
    const res = await edit(post({ ...base, edits: [{ old: 'foo()', new: 'bar()' }] }) as never, {} as never);
    expect(res.status).toBe(200);
    expect(lock.timeouts).toEqual(['8000ms']);
  });

  it('with if_match, does not queue: no lock timeout is set', async () => {
    const res = await edit(post({ ...base, edits: [{ old: 'foo()', new: 'bar()' }], if_match: 'c0ffee' }) as never, {} as never);
    expect(res.status).toBe(200);
    expect(lock.timeouts).toEqual([]);
  });

  it('a lock that is not granted in time is a 409 and nothing is read or written', async () => {
    lock.busy = true;
    const res = await edit(post({ ...base, edits: [{ old: 'foo()', new: 'bar()' }] }) as never, {} as never);
    expect(res.status).toBe(409);
    expect(h.lake.readObject).not.toHaveBeenCalled();
    expect(h.lake.linkStaging).not.toHaveBeenCalled();
  });
});

