import { BRANCH_PROTECTION_ENABLED, hashKey } from '@rift/shared';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Agent keys (P1.3) through the real route handlers, against a real Postgres: the key, its session, the agent's role,
// rotation with its overlap, reuse, revocation and membership. A key belongs to the agent and opens every space the
// agent is a member of (one name per owner, one role per space). lakeFS is a fake. Runs only when RIFT_TEST_DATABASE_URL
// is set; the database name must contain "test".

const TEST_DB = process.env.RIFT_TEST_DATABASE_URL;
const googleEmail = vi.hoisted(() => ({ byCode: new Map<string, string>() }));
const lake = vi.hoisted(() => ({
  createRepository: vi.fn(async () => undefined),
  deleteRepository: vi.fn(async () => undefined),
}));

vi.mock('../lib/google', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/google')>();
  return {
    ...actual,
    googleEmailFromCode: async (code: string) => {
      const email = googleEmail.byCode.get(code);
      if (!email) {
        const { unauthorized } = await import('../lib/http');
        throw unauthorized('Google did not complete the sign-in; start the sign-in again from the terminal');
      }
      return email;
    },
  };
});

vi.mock('../lib/lakefs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/lakefs')>()),
  lakefs: lake,
}));

// next/server's after() runs only inside a request, and these tests call the route handlers directly. The audit writes
// the guard schedules with after() are collected here and drained before the next check.
const audits = vi.hoisted(() => [] as Promise<unknown>[]);
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (task: () => unknown) => {
    audits.push(Promise.resolve().then(task));
  },
}));
const drainAudits = async () => {
  await Promise.all(audits.splice(0));
};

const suite = TEST_DB ? describe : describe.skip;

suite('agent keys, sessions and rotation', () => {
  const API = 'https://api.example.test';
  const STATE = 'e'.repeat(32);
  const CALLBACK = 'http://127.0.0.1:50002/callback';
  const ADMIN = 'admin@example.com';
  const ANA = 'ana@example.com';
  const JUAN = 'juan@example.com';
  const DAY_MS = 24 * 60 * 60 * 1000;
  /** A key made without a lifetime lives 30 days. `--expires-in 90d` is the other accepted lifetime. */
  const DEFAULT_MS = 30 * DAY_MS;
  const MAX_MS = 90 * DAY_MS;

  let sql: postgres.Sql;
  let login: typeof import('../lib/login');
  let access: typeof import('../lib/access');
  let spacesRoute: typeof import('../app/v1/spaces/route');
  let agentsRoute: typeof import('../app/v1/spaces/[slug]/agents/route');
  let agentRoute: typeof import('../app/v1/spaces/[slug]/agents/[id]/route');
  let agentMembershipRoute: typeof import('../app/v1/spaces/[slug]/agents/[id]/membership/route');
  let membersRoute: typeof import('../app/v1/spaces/[slug]/members/route');
  let memberRoute: typeof import('../app/v1/spaces/[slug]/members/[email]/route');
  let renewRoute: typeof import('../app/v1/spaces/[slug]/agents/[id]/renew/route');
  let selfRenewRoute: typeof import('../app/v1/agent/renew/route');
  let sessionRoute: typeof import('../app/v1/agent/session/route');
  let rotateRoute: typeof import('../app/v1/agent/rotate/route');
  let whoamiRoute: typeof import('../app/v1/ws/[workspace]/whoami/route');
  let uploadRoute: typeof import('../app/v1/ws/[workspace]/upload-url/route');

  beforeAll(async () => {
    if (!/test/.test(new URL(TEST_DB!).pathname)) throw new Error('refusing to run: the database name must contain "test"');
    Object.assign(process.env, {
      DATABASE_URL: TEST_DB,
      LAKEFS_ENDPOINT: 'http://lakefs.invalid:8000',
      LAKEFS_ACCESS_KEY_ID: 'unused',
      LAKEFS_SECRET_ACCESS_KEY: 'unused',
      RIFT_PUBLIC_URL: 'https://api.example.test',
      GOOGLE_CLIENT_ID: 'test-client-id',
      GOOGLE_CLIENT_SECRET: 'test-client-secret',
      SMTP_HOST: 'smtp.invalid',
      SMTP_PORT: '465',
      SMTP_USER: 'unused',
      SMTP_PASS: 'unused',
      MAIL_FROM: 'onboarding@example.test',
      RIFT_S3_BUCKET: 'rift-test-bucket',
    });
    login = await import('../lib/login');
    access = await import('../lib/access');
    spacesRoute = await import('../app/v1/spaces/route');
    agentsRoute = await import('../app/v1/spaces/[slug]/agents/route');
    agentRoute = await import('../app/v1/spaces/[slug]/agents/[id]/route');
    agentMembershipRoute = await import('../app/v1/spaces/[slug]/agents/[id]/membership/route');
    membersRoute = await import('../app/v1/spaces/[slug]/members/route');
    memberRoute = await import('../app/v1/spaces/[slug]/members/[email]/route');
    renewRoute = await import('../app/v1/spaces/[slug]/agents/[id]/renew/route');
    selfRenewRoute = await import('../app/v1/agent/renew/route');
    sessionRoute = await import('../app/v1/agent/session/route');
    rotateRoute = await import('../app/v1/agent/rotate/route');
    whoamiRoute = await import('../app/v1/ws/[workspace]/whoami/route');
    uploadRoute = await import('../app/v1/ws/[workspace]/upload-url/route');
    sql = postgres(TEST_DB!, { max: 1, prepare: false });
  });

  beforeEach(async () => {
    await drainAudits();
    googleEmail.byCode.clear();
    lake.createRepository.mockReset().mockResolvedValue(undefined);
    lake.deleteRepository.mockReset().mockResolvedValue(undefined);
    await sql`truncate browser_logins, browser_sessions, account_access, account_keys, refresh_tokens, memberships, api_keys, workspaces, principals, audit_log, pending_uploads cascade`;
    await sql`insert into account_access (email, role) values (${ADMIN}, 'admin')`;
  });

  afterAll(async () => {
    await sql?.end();
  });

  // --- helpers ----------------------------------------------------------------

  const req = (method: string, path: string, token: string | null, body?: unknown) =>
    new Request(API + path, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const seg = (params: Record<string, string>) => ({ params: Promise.resolve(params) });

  async function signIn(email: string) {
    const url = new URL(await login.beginGoogleLogin({ state: STATE, callback: CALLBACK }));
    const code = 'google-auth-code';
    googleEmail.byCode.set(code, email);
    const done = await login.completeGoogleLogin(code, url.searchParams.get('state')!);
    return login.exchangeHandoff(done.code, STATE);
  }

  async function grant(email: string, role: 'creator' | 'admin' = 'creator') {
    await access.grantAccess(sql as never, { email, role, grantedBy: ADMIN });
  }

  async function createSpace(token: string, slug: string) {
    return spacesRoute.POST(req('POST', '/v1/spaces', token, { slug }), undefined);
  }

  /** Ana creates a space as creator; returns her sign-in. */
  async function anaWithSpace(slug = 'demo-1') {
    await grant(ANA, 'creator');
    const ana = await signIn(ANA);
    expect((await createSpace(ana.access_token, slug)).status).toBe(201);
    return ana;
  }

  /** Adds a person to demo-1 with a role, as the admin; returns the person's sign-in. */
  async function addPerson(admin: string, email: string, role: 'read' | 'write' | 'admin') {
    await grant(email, 'creator');
    const person = await signIn(email);
    const res = await membersRoute.POST(req('POST', '/v1/spaces/demo-1/members', admin, { email, role }), seg({ slug: 'demo-1' }));
    expect(res.status).toBe(201);
    return person;
  }

  const makeAgent = (token: string, space: string, name: string, role: string, expires_in?: number) =>
    agentsRoute.POST(
      req('POST', `/v1/spaces/${space}/agents`, token, { name, role, ...(expires_in ? { expires_in } : {}) }),
      seg({ slug: space }),
    );

  type Made = { key: { id: string; principal_id: string; expires_at: string }; token: string };
  async function madeAgent(token: string, space: string, name: string, role = 'write'): Promise<Made> {
    const res = await makeAgent(token, space, name, role);
    expect(res.status).toBe(201);
    return (await res.json()) as Made;
  }

  /** Mints a session for a space key. Returns the response body. */
  const session = (key: string) => sessionRoute.POST(req('POST', '/v1/agent/session', key), undefined);
  async function mintSession(key: string): Promise<string> {
    const res = await session(key);
    expect(res.status).toBe(201);
    return ((await res.json()) as { session_token: string }).session_token;
  }

  const rotate = (key: string) => rotateRoute.POST(req('POST', '/v1/agent/rotate', key), undefined);
  const whoami = (token: string, space: string) =>
    whoamiRoute.GET(req('GET', `/v1/ws/${space}/whoami`, token), seg({ workspace: space }));

  const revoke = (token: string, space: string, id: string) =>
    agentRoute.DELETE(req('DELETE', `/v1/spaces/${space}/agents/${id}`, token), seg({ slug: space, id }));

  const removeMembership = (token: string, space: string, id: string) =>
    agentMembershipRoute.DELETE(
      req('DELETE', `/v1/spaces/${space}/agents/${id}/membership`, token),
      seg({ slug: space, id }),
    );

  // --- making an agent -------------------------------------------------------

  it('an admin makes an agent: the key is shown once, lasts 30 days by default, and carries the role', async () => {
    const ana = await anaWithSpace();
    const made = await madeAgent(ana.access_token, 'demo-1', 'bot', 'write');
    expect(made.token).toMatch(/^rk_/);
    expect(made.key).toMatchObject({ revoked_at: null });
    const lifetime = Date.parse(made.key.expires_at!) - Date.now();
    expect(lifetime).toBeGreaterThan(DEFAULT_MS - 60_000);
    expect(lifetime).toBeLessThanOrEqual(DEFAULT_MS);

    const listed = await agentsRoute.GET(req('GET', '/v1/spaces/demo-1/agents', ana.access_token), seg({ slug: 'demo-1' }));
    const body = (await listed.json()) as { results: { name: string; role: string; owner: string }[] };
    expect(body.results).toMatchObject([{ name: 'bot', role: 'write', owner: ANA }]);
    expect(JSON.stringify(body)).not.toContain(made.token);
  });

  it('a request names 90 days, and anything else, including an admin role, is refused with 400', async () => {
    const ana = await anaWithSpace();
    const ninety = await makeAgent(ana.access_token, 'demo-1', 'quarterly', 'read', 90 * 24 * 60 * 60);
    const body = (await ninety.json()) as Made;
    expect(Math.abs(Date.parse(body.key.expires_at!) - (Date.now() + MAX_MS))).toBeLessThan(60_000);
    expect((await makeAgent(ana.access_token, 'demo-1', 'weekly', 'read', 7 * 24 * 60 * 60)).status).toBe(400);
    expect((await makeAgent(ana.access_token, 'demo-1', 'too-long', 'read', 31 * 24 * 60 * 60)).status).toBe(400);
    expect((await makeAgent(ana.access_token, 'demo-1', 'boss', 'admin')).status).toBe(400);
  });

  it('a name is the owner\'s: the same agent joins a second space (200, no new secret); another owner\'s agent cannot take the name in a space that has it', async () => {
    const ana = await anaWithSpace('demo-1');
    expect((await createSpace(ana.access_token, 'demo-2')).status).toBe(201);
    expect((await createSpace(ana.access_token, 'demo-3')).status).toBe(201);
    const juan = await addPerson(ana.access_token, JUAN, 'write');
    const made = await madeAgent(ana.access_token, 'demo-1', 'research-bot');
    expect((await makeAgent(ana.access_token, 'demo-1', 'research-bot', 'read')).status).toBe(409);

    const joined = await makeAgent(ana.access_token, 'demo-2', 'research-bot', 'read');
    expect(joined.status).toBe(200);
    expect(await joined.json()).toMatchObject({ token: null, key: { id: made.key.id, principal_id: made.key.principal_id, role: 'read' } });
    const [counted] = await sql<{ n: number }[]>`select count(*)::int as n from api_keys where principal_id = ${made.key.principal_id}`;
    expect(counted!.n).toBe(1);

    // The name is Ana's in spaces that have her agent. Juan's own agent of that name is a different agent with its own key.
    expect((await makeAgent(juan.access_token, 'demo-1', 'research-bot', 'write')).status).toBe(409);
    expect((await createSpace(juan.access_token, 'juan-space')).status).toBe(201);
    const juans = await makeAgent(juan.access_token, 'juan-space', 'research-bot', 'write');
    expect(juans.status).toBe(201);
    expect(((await juans.json()) as Made).key.principal_id).not.toBe(made.key.principal_id);
    const [named] = await sql<{ agents: number }[]>`
      select count(*)::int as agents from principals where kind = 'agent' and name = 'research-bot'`;
    expect(named!.agents).toBe(2);
  });

  it('one key, two spaces: each space gives the agent its own role, and a space it is not in answers 404', async () => {
    const ana = await anaWithSpace('demo-1');
    expect((await createSpace(ana.access_token, 'demo-2')).status).toBe(201);
    expect((await createSpace(ana.access_token, 'demo-3')).status).toBe(201);
    const made = await madeAgent(ana.access_token, 'demo-1', 'bot', 'write');
    expect((await makeAgent(ana.access_token, 'demo-2', 'bot', 'read')).status).toBe(200);

    const token = await mintSession(made.token);
    const role = async (space: string) => ((await (await whoami(token, space)).json()) as { key: { role: string } }).key.role;
    expect(await role('demo-1')).toBe('write');
    expect(await role('demo-2')).toBe('read');
    const elsewhere = await whoami(token, 'demo-3');
    expect(elsewhere.status).toBe(404);
    expect(await elsewhere.text()).toBe(await (await whoami(token, 'no-such-space')).text());

    const listed = async (space: string) =>
      ((await (await agentsRoute.GET(req('GET', `/v1/spaces/${space}/agents`, ana.access_token), seg({ slug: space }))).json()) as {
        results: { name: string; role: string }[];
      }).results;
    expect(await listed('demo-1')).toMatchObject([{ name: 'bot', role: 'write' }]);
    expect(await listed('demo-2')).toMatchObject([{ name: 'bot', role: 'read' }]);
    expect(await listed('demo-3')).toEqual([]);
  });

  it('a read member gets 403 on making agents and on listing them', async () => {
    const ana = await anaWithSpace();
    await grant(JUAN, 'creator');
    const juan = await signIn(JUAN);
    await membersRoute.POST(
      req('POST', '/v1/spaces/demo-1/members', ana.access_token, { email: JUAN, role: 'read' }),
      seg({ slug: 'demo-1' }),
    );
    expect((await makeAgent(juan.access_token, 'demo-1', 'bot', 'read')).status).toBe(403);
    const list = await agentsRoute.GET(req('GET', '/v1/spaces/demo-1/agents', juan.access_token), seg({ slug: 'demo-1' }));
    expect(list.status).toBe(403);
  });

  // --- the session -----------------------------------------------------------

  it('the key opens a session for its own space, which works on the file routes with the agent role and branch prefix', async () => {
    const ana = await anaWithSpace();
    const made = await madeAgent(ana.access_token, 'demo-1', 'bot', 'write');
    const res = await session(made.token);
    expect(res.status).toBe(201);
    const body = (await res.json()) as { session_token: string; expires_in: number };
    expect(body.session_token).toMatch(/^rst_/);
    expect(body.expires_in).toBe(30 * 60);

    const me = (await (await whoami(body.session_token, 'demo-1')).json()) as {
      principal: { kind: string; name: string };
      key: { role: string };
      session: { expires_at: string } | null;
      branch_prefix: string | null;
    };
    expect(me).toMatchObject({ principal: { kind: 'agent', name: 'bot' }, key: { role: 'write' }, branch_prefix: 'agent/bot/' });
    expect(me.session).not.toBeNull();
  });

  it('the agent key is refused on file routes; a session is refused on account routes; a bad key gets no session', async () => {
    const ana = await anaWithSpace();
    const made = await madeAgent(ana.access_token, 'demo-1', 'bot');
    const token = await mintSession(made.token);
    expect((await whoami(made.token, 'demo-1')).status).toBe(401);
    expect((await spacesRoute.GET(req('GET', '/v1/spaces', token), undefined)).status).toBe(401);
    expect((await session(ana.access_token)).status).toBe(401);
    expect((await session('rk_' + 'z'.repeat(43))).status).toBe(401);
  });

  it('a session works in the agent\'s spaces only: another space answers 404, the same as a space that does not exist', async () => {
    const ana = await anaWithSpace('demo-1');
    expect((await createSpace(ana.access_token, 'demo-2')).status).toBe(201);
    const made = await madeAgent(ana.access_token, 'demo-1', 'bot');
    const token = await mintSession(made.token);
    expect((await whoami(token, 'demo-1')).status).toBe(200);
    const elsewhere = await whoami(token, 'demo-2');
    expect(elsewhere.status).toBe(404);
    expect(await elsewhere.text()).toBe(await (await whoami(token, 'no-such-space')).text());
  });

  it('a read agent may not write anywhere, and an agent may not write to main while it is protected', async () => {
    const ana = await anaWithSpace();
    const writer = await mintSession((await madeAgent(ana.access_token, 'demo-1', 'writer', 'write')).token);
    const reader = await mintSession((await madeAgent(ana.access_token, 'demo-1', 'reader', 'read')).token);
    const upload = (token: string, branch: string) =>
      uploadRoute.POST(req('POST', '/v1/ws/demo-1/upload-url', token, { branch, path: 'a.txt' }), seg({ workspace: 'demo-1' }));
    if (BRANCH_PROTECTION_ENABLED) expect((await upload(writer, 'main')).status).toBe(403);
    expect((await upload(reader, 'agent/reader/notes')).status).toBe(403);
  });

  it('a session past its 30 minutes gets token_expired; a new session from the key works again', async () => {
    const ana = await anaWithSpace();
    const made = await madeAgent(ana.access_token, 'demo-1', 'bot');
    const token = await mintSession(made.token);
    await sql`update session_tokens set expires_at = now() - interval '1 second' where key_hash = ${hashKey(token)}`;
    const expired = await whoami(token, 'demo-1');
    expect(expired.status).toBe(401);
    expect(((await expired.json()) as { code: string }).code).toBe('token_expired');
    expect((await whoami(await mintSession(made.token), 'demo-1')).status).toBe(200);
  });

  it('minting a session never rotates the key', async () => {
    const ana = await anaWithSpace();
    const made = await madeAgent(ana.access_token, 'demo-1', 'bot');
    await mintSession(made.token);
    await mintSession(made.token);
    const [row] = await sql<{ replaced_at: Date | null }[]>`select replaced_at from api_keys where key_hash = ${hashKey(made.token)}`;
    expect(row?.replaced_at).toBeNull();
  });

  // --- rotation --------------------------------------------------------------

  it('rotation keeps the lifetime: a key made with 90d expires 90 days after each rotation', async () => {
    const ana = await anaWithSpace();
    const quarterly = await makeAgent(ana.access_token, 'demo-1', 'quarterly', 'read', 90 * 24 * 60 * 60);
    const { token: first } = (await quarterly.json()) as Made;
    const once = (await (await rotate(first)).json()) as { token: string; expires_at: string };
    const twice = (await (await rotate(once.token)).json()) as { expires_at: string };
    const ninetyFromNow = Date.now() + MAX_MS;
    expect(Math.abs(Date.parse(once.expires_at) - ninetyFromNow)).toBeLessThan(60_000);
    expect(Math.abs(Date.parse(twice.expires_at) - ninetyFromNow)).toBeLessThan(60_000);
  });

  it('rotation of a default key gives a key that expires 30 days after the rotation', async () => {
    const ana = await anaWithSpace();
    const made = await madeAgent(ana.access_token, 'demo-1', 'bot');
    const next = (await (await rotate(made.token)).json()) as { expires_at: string };
    expect(Math.abs(Date.parse(next.expires_at) - (Date.now() + DEFAULT_MS))).toBeLessThan(60_000);
  });

  it('the old key opens sessions for 5 minutes; a second rotate in that window is 409 and revokes nothing', async () => {
    const ana = await anaWithSpace();
    const made = await madeAgent(ana.access_token, 'demo-1', 'bot');
    const first = await rotate(made.token);
    expect(first.status).toBe(201);
    const next = (await first.json()) as { token: string };
    expect(next.token).toMatch(/^rk_/);
    expect(next.token).not.toBe(made.token);

    expect((await rotate(made.token)).status).toBe(409);
    expect((await session(made.token)).status).toBe(201);
    expect((await session(next.token)).status).toBe(201);
  });

  it('an expired key cannot rotate (401), and gets no session', async () => {
    const ana = await anaWithSpace();
    const made = await madeAgent(ana.access_token, 'demo-1', 'bot');
    await sql`update api_keys set expires_at = now() - interval '1 second' where key_hash = ${hashKey(made.token)}`;
    expect((await rotate(made.token)).status).toBe(401);
    expect((await session(made.token)).status).toBe(401);
  });

  it('presenting a replaced key after the overlap revokes every key of its family, and audits the reuse', async () => {
    const ana = await anaWithSpace();
    const made = await madeAgent(ana.access_token, 'demo-1', 'bot');
    const next = ((await (await rotate(made.token)).json()) as { token: string }).token;
    await sql`update api_keys set replaced_at = now() - make_interval(secs => 600) where key_hash = ${hashKey(made.token)}`;

    expect((await session(made.token)).status).toBe(401);
    expect((await session(next)).status).toBe(401);
    await drainAudits();
    const [audit] = await sql<{ n: number }[]>`select count(*)::int as n from audit_log where action = 'agent_key_reuse'`;
    expect(audit?.n).toBe(1);
  });

  it('a rotated key keeps working on sessions it already has until their own deadline', async () => {
    const ana = await anaWithSpace();
    const made = await madeAgent(ana.access_token, 'demo-1', 'bot');
    const token = await mintSession(made.token);
    await rotate(made.token);
    expect((await whoami(token, 'demo-1')).status).toBe(200);
  });

  // --- revocation and membership --------------------------------------------

  it('only the person who made the agent may revoke it; the revoke ends the key, its rotations and their sessions at once', async () => {
    const ana = await anaWithSpace();
    await grant(JUAN, 'creator');
    const juan = await signIn(JUAN);
    await membersRoute.POST(
      req('POST', '/v1/spaces/demo-1/members', ana.access_token, { email: JUAN, role: 'admin' }),
      seg({ slug: 'demo-1' }),
    );
    const made = await madeAgent(ana.access_token, 'demo-1', 'bot');
    const next = ((await (await rotate(made.token)).json()) as { token: string }).token;
    const token = await mintSession(next);

    expect((await revoke(juan.access_token, 'demo-1', made.key.id)).status).toBe(403);
    expect((await revoke(ana.access_token, 'demo-1', made.key.id)).status).toBe(200);
    expect((await whoami(token, 'demo-1')).status).toBe(401);
    expect((await session(next)).status).toBe(401);
  });

  it('removing the agent from its last space revokes its keys: its sessions and keys fail on the next request, rotation included', async () => {
    const ana = await anaWithSpace();
    const made = await madeAgent(ana.access_token, 'demo-1', 'bot');
    const token = await mintSession(made.token);

    const res = await removeMembership(ana.access_token, 'demo-1', made.key.id);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: made.key.id, removed: true });
    expect((await whoami(token, 'demo-1')).status).toBe(401);
    expect((await session(made.token)).status).toBe(401);
    expect((await rotate(made.token)).status).toBe(401);

    const [key] = await sql<{ revoked_at: Date | null }[]>`select revoked_at from api_keys where id = ${made.key.id}`;
    expect(key!.revoked_at).not.toBeNull();
  });

  it('removing the agent from one of two spaces ends access there only: the key, the session and the other space keep working', async () => {
    const ana = await anaWithSpace('demo-1');
    expect((await createSpace(ana.access_token, 'demo-2')).status).toBe(201);
    const made = await madeAgent(ana.access_token, 'demo-1', 'bot');
    expect((await makeAgent(ana.access_token, 'demo-2', 'bot', 'write')).status).toBe(200);
    const token = await mintSession(made.token);

    expect((await removeMembership(ana.access_token, 'demo-1', made.key.id)).status).toBe(200);
    expect((await whoami(token, 'demo-1')).status).toBe(404);
    expect((await whoami(token, 'demo-2')).status).toBe(200);
    expect((await rotate(made.token)).status).toBe(201);
    // The name is free in the space it left, and the same agent can come back to it.
    expect((await makeAgent(ana.access_token, 'demo-1', 'bot', 'read')).status).toBe(200);
    expect((await whoami(token, 'demo-1')).status).toBe(200);
  });

  it('removing a person takes the agents they made out of that space, revokes those left with no space, and leaves the admin\'s agents alone', async () => {
    const ana = await anaWithSpace();
    await addPerson(ana.access_token, JUAN, 'write');
    const juan = await signIn(JUAN);
    const juanBot = await madeAgent(juan.access_token, 'demo-1', 'juan-bot');
    const anaBot = await madeAgent(ana.access_token, 'demo-1', 'ana-bot');

    const res = await memberRoute.DELETE(req('DELETE', `/v1/spaces/demo-1/members/${JUAN}`, ana.access_token), seg({ slug: 'demo-1', email: JUAN }));
    expect(res.status).toBe(200);
    expect((await session(juanBot.token)).status).toBe(401);
    expect((await rotate(juanBot.token)).status).toBe(401);
    expect((await session(anaBot.token)).status).toBe(201);
  });

  it('demoting the owner to read makes the agent read-only on the next request; the agent keeps rotating', async () => {
    const ana = await anaWithSpace();
    const juan = await addPerson(ana.access_token, JUAN, 'write');
    const juanBot = await madeAgent(juan.access_token, 'demo-1', 'juan-bot', 'write');
    const token = await mintSession(juanBot.token);
    const upload = () =>
      uploadRoute.POST(req('POST', '/v1/ws/demo-1/upload-url', token, { branch: 'agent/juan-bot/notes', path: 'a.txt' }), seg({ workspace: 'demo-1' }));
    // Before the demotion the write passes its role check. (The lakeFS stub does not answer the presign, so the status
    // is not checked for success here; only that the role let it through.)
    expect((await upload()).status).not.toBe(403);

    const demoted = await memberRoute.PATCH(req('PATCH', `/v1/spaces/demo-1/members/${JUAN}`, ana.access_token, { role: 'read' }), seg({ slug: 'demo-1', email: JUAN }));
    expect(demoted.status).toBe(200);
    expect((await upload()).status).toBe(403);
    expect(((await (await whoami(token, 'demo-1')).json()) as { key: { role: string } }).key.role).toBe('read');
    expect((await rotate(juanBot.token)).status).toBe(201);
  });

  it('if the owner\'s membership is gone while the agent keeps its own, the agent gets 404 there; its key is untouched', async () => {
    const ana = await anaWithSpace();
    const juan = await addPerson(ana.access_token, JUAN, 'write');
    const juanBot = await madeAgent(juan.access_token, 'demo-1', 'juan-bot');
    const token = await mintSession(juanBot.token);
    await sql`delete from memberships where principal_id = (select id from principals where email = ${JUAN})`;

    expect((await whoami(token, 'demo-1')).status).toBe(404);
    const [key] = await sql<{ keys: number; replaced: number; revoked: number }[]>`
      select count(*)::int as keys, count(replaced_at)::int as replaced, count(revoked_at)::int as revoked
      from api_keys where principal_id = ${juanBot.key.principal_id}`;
    expect(key).toEqual({ keys: 1, replaced: 0, revoked: 0 });
  });

  it('a write member makes an agent and owns it; each member lists only what they may see; an admin sees every agent with its owner', async () => {
    const ana = await anaWithSpace();
    const juan = await addPerson(ana.access_token, JUAN, 'write');
    const kim = await addPerson(ana.access_token, 'kim@example.com', 'read');
    await madeAgent(ana.access_token, 'demo-1', 'ana-bot', 'read');
    const juanBot = await madeAgent(juan.access_token, 'demo-1', 'juan-bot');
    expect(juanBot.key).toMatchObject({ name: 'juan-bot', role: 'write' });

    const list = async (token: string) =>
      ((await (await agentsRoute.GET(req('GET', '/v1/spaces/demo-1/agents', token), seg({ slug: 'demo-1' }))).json()) as {
        results: { name: string; owner: string }[];
      }).results;
    expect((await list(juan.access_token)).map((a) => [a.name, a.owner])).toEqual([['juan-bot', JUAN]]);
    expect((await list(ana.access_token)).map((a) => a.name).sort()).toEqual(['ana-bot', 'juan-bot']);
    expect((await agentsRoute.GET(req('GET', '/v1/spaces/demo-1/agents', kim.access_token), seg({ slug: 'demo-1' }))).status).toBe(403);
  });

  it('the owner removes their own agent\'s membership; another write member gets 403', async () => {
    const ana = await anaWithSpace();
    const juan = await addPerson(ana.access_token, JUAN, 'write');
    const kim = await addPerson(ana.access_token, 'kim@example.com', 'write');
    const juanBot = await madeAgent(juan.access_token, 'demo-1', 'juan-bot');

    expect((await removeMembership(kim.access_token, 'demo-1', juanBot.key.id)).status).toBe(403);
    expect((await removeMembership(juan.access_token, 'demo-1', juanBot.key.id)).status).toBe(200);
    expect((await session(juanBot.token)).status).toBe(401);
  });

  it('an agent removed from a space and made again there gets a new key; the old key stays revoked', async () => {
    const ana = await anaWithSpace();
    const old = await madeAgent(ana.access_token, 'demo-1', 'bot');
    const oldSession = await mintSession(old.token);
    expect((await removeMembership(ana.access_token, 'demo-1', old.key.id)).status).toBe(200);

    const again = await madeAgent(ana.access_token, 'demo-1', 'bot');
    expect(again.key.id).not.toBe(old.key.id);
    expect((await session(old.token)).status).toBe(401);
    expect((await whoami(oldSession, 'demo-1')).status).toBe(401);
    expect((await whoami(await mintSession(again.token), 'demo-1')).status).toBe(200);
  });

  it('removing an agent membership is refused to a member who did not make the agent; once done it is 404, and unknown keys are 404', async () => {
    const ana = await anaWithSpace();
    await grant(JUAN, 'creator');
    const juan = await signIn(JUAN);
    await membersRoute.POST(
      req('POST', '/v1/spaces/demo-1/members', ana.access_token, { email: JUAN, role: 'write' }),
      seg({ slug: 'demo-1' }),
    );
    const made = await madeAgent(ana.access_token, 'demo-1', 'bot');

    expect((await removeMembership(juan.access_token, 'demo-1', made.key.id)).status).toBe(403);
    expect((await removeMembership(ana.access_token, 'demo-1', crypto.randomUUID())).status).toBe(404);
    expect((await removeMembership(ana.access_token, 'demo-1', made.key.id)).status).toBe(200);
    expect((await removeMembership(ana.access_token, 'demo-1', made.key.id)).status).toBe(404);
  });
  // --- renewal: the same key, a later expiry ---------------------------------

  const renew = (token: string, id: string, body: unknown = {}) =>
    renewRoute.POST(req('POST', `/v1/spaces/demo-1/agents/${id}/renew`, token, body), seg({ slug: 'demo-1', id }));
  const selfRenew = (key: string, body: unknown = {}) => selfRenewRoute.POST(req('POST', '/v1/agent/renew', key, body), undefined);

  it('the owner renews a key that expired an hour ago: same id, same secret, no token in the answer', async () => {
    const ana = await anaWithSpace();
    const made = await madeAgent(ana.access_token, 'demo-1', 'bot');
    await sql`update api_keys set expires_at = now() - interval '1 hour' where id = ${made.key.id}`;

    const res = await renew(ana.access_token, made.key.id);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { expires_at: string; token?: string };
    expect(body.token).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain(made.token);
    expect(Math.abs(Date.parse(body.expires_at) - (Date.now() + DEFAULT_MS))).toBeLessThan(60_000);

    const [row] = await sql<{ id: string }[]>`select id from api_keys where key_hash = ${hashKey(made.token)}`;
    expect(row?.id).toBe(made.key.id);
    expect(((await (await whoami(await mintSession(made.token), 'demo-1')).json()) as { principal: { name: string } }).principal.name).toBe('bot');

    const [audit] = await sql<{ detail: { key_id?: string; expires_at?: string } }[]>`
      select detail from audit_log where action = ${`POST /v1/spaces/demo-1/agents/${made.key.id}/renew`}`;
    expect(audit?.detail.key_id).toBe(made.key.id);
    expect(audit?.detail.expires_at).toBe(body.expires_at);
  });

  it('renewal without a lifetime keeps the key\'s current one; 90d stores 90 days; 7d is refused', async () => {
    const ana = await anaWithSpace();
    const made = await madeAgent(ana.access_token, 'demo-1', 'bot');
    const twoDays = 2 * 24 * 60 * 60;
    await sql`update api_keys set lifetime_seconds = ${twoDays} where id = ${made.key.id}`;

    const kept = (await (await renew(ana.access_token, made.key.id)).json()) as { expires_at: string };
    expect(Math.abs(Date.parse(kept.expires_at) - (Date.now() + twoDays * 1000))).toBeLessThan(60_000);
    const [keptRow] = await sql<{ lifetime_seconds: number }[]>`select lifetime_seconds from api_keys where id = ${made.key.id}`;
    expect(keptRow?.lifetime_seconds).toBe(twoDays);

    const ninety = (await (await renew(ana.access_token, made.key.id, { expires_in: 90 * 24 * 60 * 60 })).json()) as { expires_at: string };
    expect(Math.abs(Date.parse(ninety.expires_at) - (Date.now() + MAX_MS))).toBeLessThan(60_000);
    const [row] = await sql<{ lifetime_seconds: number }[]>`select lifetime_seconds from api_keys where id = ${made.key.id}`;
    expect(row?.lifetime_seconds).toBe(90 * 24 * 60 * 60);
    expect((await renew(ana.access_token, made.key.id, { expires_in: 7 * 24 * 60 * 60 })).status).toBe(400);
  });

  it('a space admin renews; another write member gets 403; a read owner still renews', async () => {
    const ana = await anaWithSpace();
    const juan = await addPerson(ana.access_token, JUAN, 'write');
    const kim = await addPerson(ana.access_token, 'kim@example.com', 'write');
    const juanBot = await madeAgent(juan.access_token, 'demo-1', 'juan-bot');

    expect((await renew(kim.access_token, juanBot.key.id)).status).toBe(403);
    expect((await renew(ana.access_token, juanBot.key.id)).status).toBe(200);
    await memberRoute.PATCH(req('PATCH', `/v1/spaces/demo-1/members/${JUAN}`, ana.access_token, { role: 'read' }), seg({ slug: 'demo-1', email: JUAN }));
    expect((await renew(juan.access_token, juanBot.key.id)).status).toBe(200);
  });

  it('a revoked key is refused, and a replaced key is 409 with the live key id', async () => {
    const ana = await anaWithSpace();
    const revoked = await madeAgent(ana.access_token, 'demo-1', 'dead');
    expect((await revoke(ana.access_token, 'demo-1', revoked.key.id)).status).toBe(200);
    expect((await renew(ana.access_token, revoked.key.id)).status).toBe(409);

    const made = await madeAgent(ana.access_token, 'demo-1', 'bot');
    const rotated = (await (await rotate(made.token)).json()) as { id: string; token: string };
    const res = await renew(ana.access_token, made.key.id);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { message: string }).message).toContain(rotated.id);
    expect((await session(rotated.token)).status).toBe(201);
    expect((await session(made.token)).status).toBe(201);
  });

  it('the key renews itself: expiry moves, the id and secret stay, and file routes keep working', async () => {
    const ana = await anaWithSpace();
    const made = await madeAgent(ana.access_token, 'demo-1', 'bot');
    const res = await selfRenew(made.token, { expires_in: 90 * 24 * 60 * 60 });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { expires_at: string; token?: string };
    expect(body.token).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain(made.token);
    expect(Math.abs(Date.parse(body.expires_at) - (Date.now() + MAX_MS))).toBeLessThan(60_000);
    const [row] = await sql<{ id: string }[]>`select id from api_keys where key_hash = ${hashKey(made.token)}`;
    expect(row?.id).toBe(made.key.id);
    expect((await whoami(await mintSession(made.token), 'demo-1')).status).toBe(200);

    const [audit] = await sql<{ detail: { key_id?: string; expires_at?: string } }[]>`
      select detail from audit_log where action = 'POST /v1/agent/renew'`;
    expect(audit?.detail.key_id).toBe(made.key.id);
    expect(audit?.detail.expires_at).toBe(body.expires_at);
  });

  it('an expired key cannot renew itself, and a replaced key is 409 with the live key id', async () => {
    const ana = await anaWithSpace();
    const expired = await madeAgent(ana.access_token, 'demo-1', 'old');
    await sql`update api_keys set expires_at = now() - interval '1 hour' where id = ${expired.key.id}`;
    expect((await selfRenew(expired.token)).status).toBe(401);

    const made = await madeAgent(ana.access_token, 'demo-1', 'bot');
    const rotated = (await (await rotate(made.token)).json()) as { id: string; token: string };
    const res = await selfRenew(made.token);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { message: string }).message).toContain(rotated.id);
    expect((await session(rotated.token)).status).toBe(201);
  });

  it('an agent removed from the space cannot be renewed (404), and its name is free for a new agent (201)', async () => {
    const ana = await anaWithSpace();
    const made = await madeAgent(ana.access_token, 'demo-1', 'bot');
    expect((await removeMembership(ana.access_token, 'demo-1', made.key.id)).status).toBe(200);
    expect((await renew(ana.access_token, made.key.id)).status).toBe(404);
    expect((await makeAgent(ana.access_token, 'demo-1', 'bot', 'read')).status).toBe(201);
  });

  it('an unknown key id is 404, and creating an agent under an existing name stays 409', async () => {
    const ana = await anaWithSpace();
    await madeAgent(ana.access_token, 'demo-1', 'bot');
    expect((await renew(ana.access_token, crypto.randomUUID())).status).toBe(404);
    expect((await makeAgent(ana.access_token, 'demo-1', 'bot', 'write')).status).toBe(409);
  });
});
