import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Spaces, memberships and the request path, through the real route handlers against a real Postgres. lakeFS is a
// fake. Runs only when RIFT_TEST_DATABASE_URL is set; the database name must contain "test".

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

suite('spaces, memberships and the request path', () => {
  const API = 'https://api.example.test';
  const STATE = 'f'.repeat(32);
  const CALLBACK = 'http://127.0.0.1:50001/callback';
  const ADMIN = 'admin@example.com';
  const ANA = 'ana@example.com';
  const JUAN = 'juan@example.com';

  let sql: postgres.Sql;
  let login: typeof import('../lib/login');
  let access: typeof import('../lib/access');
  let lakeErrors: typeof import('../lib/lakefs');
  let spacesRoute: typeof import('../app/v1/spaces/route');
  let membersRoute: typeof import('../app/v1/spaces/[slug]/members/route');
  let memberRoute: typeof import('../app/v1/spaces/[slug]/members/[email]/route');
  let whoamiRoute: typeof import('../app/v1/ws/[workspace]/whoami/route');
  let keysRoute: typeof import('../app/v1/ws/[workspace]/keys/route');
  let agentsRoute: typeof import('../app/v1/spaces/[slug]/agents/route');
  let uploadRoute: typeof import('../app/v1/ws/[workspace]/upload-url/route');
  let refreshRoute: typeof import('../app/v1/auth/refresh/route');
  let logoutRoute: typeof import('../app/v1/auth/logout/route');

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
    lakeErrors = await import('../lib/lakefs');
      spacesRoute = await import('../app/v1/spaces/route');
    membersRoute = await import('../app/v1/spaces/[slug]/members/route');
    memberRoute = await import('../app/v1/spaces/[slug]/members/[email]/route');
    whoamiRoute = await import('../app/v1/ws/[workspace]/whoami/route');
    keysRoute = await import('../app/v1/ws/[workspace]/keys/route');
    agentsRoute = await import('../app/v1/spaces/[slug]/agents/route');
    uploadRoute = await import('../app/v1/ws/[workspace]/upload-url/route');
    refreshRoute = await import('../app/v1/auth/refresh/route');
    logoutRoute = await import('../app/v1/auth/logout/route');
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

  /** A full browser sign-in for `email`: Google, then the CLI's exchange. */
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

  const whoami = (token: string, space: string) =>
    whoamiRoute.GET(req('GET', `/v1/ws/${space}/whoami`, token), seg({ workspace: space }));

  async function addMember(token: string, space: string, email: string, role: string) {
    return membersRoute.POST(req('POST', `/v1/spaces/${space}/members`, token, { email, role }), seg({ slug: space }));
  }

  async function removeMember(token: string, space: string, email: string) {
    return memberRoute.DELETE(req('DELETE', `/v1/spaces/${space}/members/${email}`, token), seg({ slug: space, email }));
  }

  /** Ana creates a space as creator; returns her sign-in. */
  async function anaWithSpace(slug = 'demo-1') {
    await grant(ANA, 'creator');
    const ana = await signIn(ANA);
    const res = await createSpace(ana.access_token, slug);
    expect(res.status).toBe(201);
    return ana;
  }

  // --- creating a space -----------------------------------------------------

  it('creating a space makes the creator its admin, with no key', async () => {
    await grant(ANA, 'creator');
    const ana = await signIn(ANA);
    const res = await createSpace(ana.access_token, 'demo-1');
    expect(res.status).toBe(201);
    const body = (await res.json()) as { space: { slug: string; role: string }; token?: string };
    expect(body.space).toMatchObject({ slug: 'demo-1', role: 'admin' });
    expect(body).not.toHaveProperty('token');
    const [keys] = await sql<{ n: number }[]>`select count(*)::int as n from api_keys`;
    expect(keys?.n).toBe(0);
  });

  it('a member with no creator grant cannot create a space, though they can sign in and use their space', async () => {
    const ana = await anaWithSpace();
    await addMember(ana.access_token, 'demo-1', JUAN, 'write');
    const juan = await signIn(JUAN);
    const res = await createSpace(juan.access_token, 'demo-juan');
    expect(res.status).toBe(403);
    expect((await whoami(juan.access_token, 'demo-1')).status).toBe(200);
  });

  it('a space whose repository cannot be made leaves no space row and no membership', async () => {
    const ana = await anaWithSpace('demo-keep');
    lake.createRepository.mockRejectedValueOnce(new lakeErrors.LakeFSError(500, 'boom'));
    const res = await createSpace(ana.access_token, 'demo-lost');
    expect(res.status).toBe(502);
    const [rows] = await sql<{ n: number }[]>`select count(*)::int as n from workspaces where slug = 'demo-lost'`;
    expect(rows?.n).toBe(0);
    const [members] = await sql<{ n: number }[]>`select count(*)::int as n from memberships m join workspaces w on w.id = m.workspace_id where w.slug = 'demo-lost'`;
    expect(members?.n).toBe(0);
  });

  it('one sign-in lists both spaces with the role in each, and works in each without a second login', async () => {
    const ana = await anaWithSpace('demo-1');
    expect((await createSpace(ana.access_token, 'demo-2')).status).toBe(201);

    const list = (await (await spacesRoute.GET(req('GET', '/v1/spaces', ana.access_token), undefined)).json()) as {
      results: { slug: string; role: string }[];
    };
    expect(list.results.map((r) => [r.slug, r.role]).sort()).toEqual([
      ['demo-1', 'admin'],
      ['demo-2', 'admin'],
    ]);
    expect((await whoami(ana.access_token, 'demo-1')).status).toBe(200);
    expect((await whoami(ana.access_token, 'demo-2')).status).toBe(200);
  });

  // --- the request path ----------------------------------------------------

  it('a non-member gets 404 on a file route, the same as for a space that does not exist', async () => {
    const ana = await anaWithSpace();
    await grant(JUAN, 'creator');
    const juan = await signIn(JUAN);
    const notMember = await whoami(juan.access_token, 'demo-1');
    const noSuchSpace = await whoami(juan.access_token, 'no-such-space');
    expect(notMember.status).toBe(404);
    expect(noSuchSpace.status).toBe(404);
    expect(await notMember.text()).toBe(await noSuchSpace.text());
    expect((await whoami(ana.access_token, 'demo-1')).status).toBe(200);
  });

  it('removing a membership ends access to that space on the next request; the other space still works', async () => {
    const ana = await anaWithSpace('demo-a');
    expect((await createSpace(ana.access_token, 'demo-b')).status).toBe(201);
    await grant(JUAN, 'creator');
    const juan = await signIn(JUAN);
    expect((await addMember(ana.access_token, 'demo-a', JUAN, 'write')).status).toBe(201);
    expect((await addMember(ana.access_token, 'demo-b', JUAN, 'write')).status).toBe(201);
    expect((await whoami(juan.access_token, 'demo-b')).status).toBe(200);

    expect((await removeMember(ana.access_token, 'demo-b', JUAN)).status).toBe(200);

    expect((await whoami(juan.access_token, 'demo-b')).status).toBe(404);
    expect((await whoami(juan.access_token, 'demo-a')).status).toBe(200);
  });

  it('a read member gets 403 on upload_url, and cannot make keys', async () => {
    const ana = await anaWithSpace();
    await grant(JUAN, 'creator');
    const juan = await signIn(JUAN);
    await addMember(ana.access_token, 'demo-1', JUAN, 'read');

    const upload = await uploadRoute.POST(
      req('POST', '/v1/ws/demo-1/upload-url', juan.access_token, { branch: 'work', path: 'a.txt' }),
      seg({ workspace: 'demo-1' }),
    );
    expect(upload.status).toBe(403);

    const key = await agentsRoute.POST(
      req('POST', '/v1/spaces/demo-1/agents', juan.access_token, { name: 'bot', role: 'read' }),
      seg({ slug: 'demo-1' }),
    );
    expect(key.status).toBe(403);
  });

  it('only an admin member changes memberships; any member may list them', async () => {
    const ana = await anaWithSpace();
    await grant(JUAN, 'creator');
    const juan = await signIn(JUAN);
    await addMember(ana.access_token, 'demo-1', JUAN, 'write');

    expect((await addMember(juan.access_token, 'demo-1', 'new@example.com', 'read')).status).toBe(403);
    expect((await removeMember(juan.access_token, 'demo-1', ANA)).status).toBe(403);

    const list = await membersRoute.GET(req('GET', '/v1/spaces/demo-1/members', juan.access_token), seg({ slug: 'demo-1' }));
    expect(list.status).toBe(200);
    const body = (await list.json()) as { results: { email: string; role: string }[] };
    expect(body.results.map((r) => [r.email, r.role])).toEqual([
      [ANA, 'admin'],
      [JUAN, 'write'],
    ]);
  });

  it('the last admin cannot be removed or demoted; with a second admin, one may step down', async () => {
    const ana = await anaWithSpace();
    expect((await removeMember(ana.access_token, 'demo-1', ANA)).status).toBe(409);
    const demote = await memberRoute.PATCH(
      req('PATCH', '/v1/spaces/demo-1/members/' + ANA, ana.access_token, { role: 'read' }),
      seg({ slug: 'demo-1', email: ANA }),
    );
    expect(demote.status).toBe(409);

    expect((await addMember(ana.access_token, 'demo-1', JUAN, 'admin')).status).toBe(201);
    const juanAdmin = await signIn(JUAN);
    const stepDown = await memberRoute.PATCH(
      req('PATCH', '/v1/spaces/demo-1/members/' + ANA, juanAdmin.access_token, { role: 'write' }),
      seg({ slug: 'demo-1', email: ANA }),
    );
    expect(stepDown.status).toBe(200);
    expect((await whoami(ana.access_token, 'demo-1')).status).toBe(200);
  });

  it('adding a person who has never signed in creates them, and they can then sign in', async () => {
    const ana = await anaWithSpace();
    const res = await addMember(ana.access_token, 'demo-1', 'New.Person@Example.com', 'read');
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ email: 'new.person@example.com', role: 'read', kind: 'human' });
    const [people] = await sql<{ n: number }[]>`select count(*)::int as n from principals where lower(email) = 'new.person@example.com'`;
    expect(people?.n).toBe(1);

    const signedIn = await signIn('new.person@example.com');
    expect(signedIn.account.email).toBe('new.person@example.com');
  });

  it('adding a member who is already in the space is 409', async () => {
    const ana = await anaWithSpace();
    await addMember(ana.access_token, 'demo-1', JUAN, 'read');
    expect((await addMember(ana.access_token, 'demo-1', JUAN, 'write')).status).toBe(409);
  });

  it('an access token past its lifetime gets token_expired; refresh gives one that works', async () => {
    const ana = await anaWithSpace();
    await sql`update account_keys set expires_at = now() - interval '1 second'`;
    const expired = await whoami(ana.access_token, 'demo-1');
    expect(expired.status).toBe(401);
    expect(await expired.json()).toMatchObject({ code: 'token_expired' });

    const refreshed = await refreshRoute.POST(req('POST', '/v1/auth/refresh', null, { refresh_token: ana.refresh_token }));
    expect(refreshed.status).toBe(200);
    const { access_token } = (await refreshed.json()) as { access_token: string };
    expect((await whoami(access_token, 'demo-1')).status).toBe(200);
  });

  it('logout makes the access token and the refresh token fail on the next request', async () => {
    const ana = await anaWithSpace();
    const out = await logoutRoute.POST(req('POST', '/v1/auth/logout', ana.access_token), undefined);
    expect(out.status).toBe(200);
    expect((await whoami(ana.access_token, 'demo-1')).status).toBe(401);
    const refreshed = await refreshRoute.POST(req('POST', '/v1/auth/refresh', null, { refresh_token: ana.refresh_token }));
    expect(refreshed.status).toBe(401);
  });

  it('an agent key is refused on the file routes: only its session token works there', async () => {
    await anaWithSpace('demo-1');
    const [owner] = await sql<{ id: string }[]>`select id from principals where lower(email) = ${ANA}`;
    const { hashKey, agentKeyLifetimeSeconds } = await import('@rift/shared');
    const key = 'rk_' + 'k'.repeat(43);
    const lifetime = agentKeyLifetimeSeconds();
    await sql`insert into api_keys (id, family_id, key_hash, principal_id, created_by, lifetime_seconds, expires_at)
      values (gen_random_uuid(), gen_random_uuid(), ${hashKey(key)}, ${owner!.id}, ${owner!.id},
              ${lifetime}, now() + make_interval(secs => ${lifetime}))`;

    expect((await whoami(key, 'demo-1')).status).toBe(401);
  });

  it('keys for people are refused with the reason', async () => {
    const ana = await anaWithSpace();
    const res = await keysRoute.POST(
      req('POST', '/v1/ws/demo-1/keys', ana.access_token, { kind: 'human', name: 'Juan', role: 'read' }),
      seg({ workspace: 'demo-1' }),
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toMatch(/rift agent create/);
  });
});
