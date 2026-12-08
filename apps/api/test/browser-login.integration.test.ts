import { ACCESS_TOKEN_SECONDS, isWellFormedAccessToken, isWellFormedRefreshToken } from '@rift/shared';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Browser sign-in, tokens and access grants against a real Postgres. Runs only when RIFT_TEST_DATABASE_URL is set.
// The database name must contain "test": the tables are truncated before each case.

const TEST_DB = process.env.RIFT_TEST_DATABASE_URL;
const googleEmail = vi.hoisted(() => ({ byCode: new Map<string, string>() }));
const mails = vi.hoisted(() => [] as { to: string; code: string }[]);

vi.mock('../lib/mail', () => ({
  sendSignInCode: async (to: string, code: string) => {
    mails.push({ to, code });
  },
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

const suite = TEST_DB ? describe : describe.skip;

suite('browser sign-in, tokens and access', () => {
  const STATE = 'd'.repeat(32);
  const CALLBACK = 'http://127.0.0.1:50000/callback';
  const ADMIN = 'admin@example.com';
  const JUAN = 'juan@example.com';

  let sql: postgres.Sql;
  let login: typeof import('../lib/login');
  let access: typeof import('../lib/access');
  let auth: typeof import('../lib/auth');
  let tokens: typeof import('../lib/tokens');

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
    auth = await import('../lib/auth');
    tokens = await import('../lib/tokens');
    sql = postgres(TEST_DB!, { max: 1, prepare: false });
  });

  beforeEach(async () => {
    googleEmail.byCode.clear();
    mails.length = 0;
    await sql`truncate browser_logins, browser_sessions, account_access, account_keys, refresh_tokens, memberships, api_keys, workspaces, principals, audit_log, pending_uploads cascade`;
    await sql`insert into account_access (email, role) values (${ADMIN}, 'admin')`;
  });

  afterAll(async () => {
    await sql?.end();
  });

  const CODE = 'google-auth-code';
  const grant = (email = JUAN, role: 'creator' | 'admin' = 'creator') =>
    access.grantAccess(sql as never, { email, role, grantedBy: ADMIN });
  const bearer = (token: string) => new Request('https://api.example.test/v1/account', { headers: { authorization: `Bearer ${token}` } });

  /** The Continue with Google step. Returns the OAuth nonce stored for the callback. */
  async function start() {
    const url = new URL(await login.beginGoogleLogin({ state: STATE, callback: CALLBACK }));
    return url.searchParams.get('state')!;
  }

  /** Google's callback for `email`, then the one-time code for the CLI. */
  async function confirm(email = JUAN) {
    const nonce = await start();
    googleEmail.byCode.set(CODE, email);
    const done = await login.completeGoogleLogin(CODE, nonce);
    return { ...done, nonce };
  }

  /** A full sign-in: Google, then the CLI's exchange. */
  async function signIn(email = JUAN) {
    const done = await confirm(email);
    return login.exchangeHandoff(done.code, STATE);
  }

  it('sends the browser to Google with the code flow and this API as the redirect', async () => {
    const url = new URL(await login.beginGoogleLogin({ state: STATE, callback: CALLBACK }));
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('scope')).toBe('openid email');
    expect(url.searchParams.get('client_id')).toBe('test-client-id');
    expect(url.searchParams.get('client_secret')).toBeNull();
    expect(url.searchParams.get('redirect_uri')).toBe('https://api.example.test/v1/auth/browser/google/callback');
    expect(url.searchParams.get('state')).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('mails a 6-digit code to a granted address, and the code signs in once', async () => {
    await grant();
    await login.startBrowserLogin({ email: JUAN, state: STATE, callback: CALLBACK });
    expect(mails).toHaveLength(1);
    expect(mails[0]!.to).toBe(JUAN);
    expect(mails[0]!.code).toMatch(/^\d{6}$/);

    const done = await login.completeBrowserLogin(JUAN, mails[0]!.code);
    expect(done.callback).toBe(CALLBACK);
    const signedIn = await login.exchangeHandoff(done.code, STATE);
    expect(signedIn.account.email).toBe(JUAN);
    await expect(login.completeBrowserLogin(JUAN, mails[0]!.code)).rejects.toMatchObject({ status: 401 });
  });

  it('mails nothing and records no code when the address cannot sign in', async () => {
    await login.startBrowserLogin({ email: JUAN, state: STATE, callback: CALLBACK });
    expect(mails).toHaveLength(0);
    const [codes] = await sql<{ n: number }[]>`select count(*)::int as n from browser_logins where link_hash is not null`;
    expect(codes?.n).toBe(0);
  });

  it('a wrong code does not sign in, and five wrong codes use the real one up', async () => {
    await grant();
    await login.startBrowserLogin({ email: JUAN, state: STATE, callback: CALLBACK });
    const digits = mails[0]!.code;
    const wrong = digits === '000000' ? '000001' : '000000';
    for (let i = 0; i < 5; i++) await expect(login.completeBrowserLogin(JUAN, wrong)).rejects.toMatchObject({ status: 401 });
    await expect(login.completeBrowserLogin(JUAN, digits)).rejects.toMatchObject({ status: 401 });
    const [sessions] = await sql<{ n: number }[]>`select count(*)::int as n from browser_sessions`;
    expect(sessions?.n).toBe(0);
  });

  it('answers at most five code requests per address per window', async () => {
    await grant();
    for (let i = 0; i < 7; i++) await login.startBrowserLogin({ email: JUAN, state: STATE, callback: CALLBACK });
    expect(mails).toHaveLength(5);
  });

  it('an address with no grant and no membership fails at the callback, with no principal, session or handoff', async () => {
    const nonce = await start();
    googleEmail.byCode.set(CODE, JUAN);
    await expect(login.completeGoogleLogin(CODE, nonce)).rejects.toMatchObject({ status: 401 });
    const [people] = await sql<{ n: number }[]>`select count(*)::int as n from principals`;
    const [sessions] = await sql<{ n: number }[]>`select count(*)::int as n from browser_sessions`;
    const [handoffs] = await sql<{ n: number }[]>`select count(*)::int as n from browser_logins where handoff_hash is not null`;
    expect(people?.n).toBe(0);
    expect(sessions?.n).toBe(0);
    expect(handoffs?.n).toBe(0);
  });

  it('a member of a space can sign in, with no grant', async () => {
    const [admin] = await sql<{ id: string }[]>`insert into principals (kind, name, email) values ('human', 'admin', ${ADMIN}) returning id`;
    const [ws] = await sql<{ id: string }[]>`insert into workspaces (slug, created_by) values ('demo-1', ${admin!.id}) returning id`;
    const [person] = await sql<{ id: string }[]>`insert into principals (kind, name, email) values ('human', 'juan', ${JUAN}) returning id`;
    await sql`insert into memberships (workspace_id, principal_id, role, created_by) values (${ws!.id}, ${person!.id}, 'read', ${admin!.id})`;
    const done = await confirm();
    expect((await login.exchangeHandoff(done.code, STATE)).account.email).toBe(JUAN);
  });

  it('completes the sign-in: Google, then the CLI exchange gives an access token and a refresh token, once', async () => {
    await grant();
    const done = await confirm();
    expect(done.callback).toBe(CALLBACK);
    expect(done.state).toBe(STATE);

    const signedIn = await login.exchangeHandoff(done.code, STATE);
    expect(signedIn.account.email).toBe(JUAN);
    expect(isWellFormedAccessToken(signedIn.access_token)).toBe(true);
    expect(isWellFormedRefreshToken(signedIn.refresh_token)).toBe(true);
    expect(signedIn.expires_in).toBe(ACCESS_TOKEN_SECONDS);

    await expect(login.exchangeHandoff(done.code, STATE)).rejects.toMatchObject({ status: 401 });
  });

  it('the access token reaches account routes, and it expires after its lifetime with token_expired', async () => {
    await grant();
    const { access_token } = await signIn();
    await expect(auth.authenticateAccount(bearer(access_token))).resolves.toMatchObject({ email: JUAN });

    await sql`update account_keys set expires_at = now() - interval '1 second'`;
    await expect(auth.authenticateAccount(bearer(access_token))).rejects.toMatchObject({ status: 401, code: 'token_expired' });
  });

  it('refresh gives a new access token, and the refresh token stays usable', async () => {
    await grant();
    const signedIn = await signIn();
    const first = await tokens.refreshAccess(sql as never, signedIn.refresh_token);
    expect(isWellFormedAccessToken(first.access_token)).toBe(true);
    expect(first.expires_in).toBe(ACCESS_TOKEN_SECONDS);
    await expect(auth.authenticateAccount(bearer(first.access_token))).resolves.toMatchObject({ email: JUAN });

    await expect(tokens.refreshAccess(sql as never, signedIn.refresh_token)).resolves.toMatchObject({ expires_in: ACCESS_TOKEN_SECONDS });
  });

  it('refresh refuses an unknown token and one past its expiry', async () => {
    await grant();
    const signedIn = await signIn();
    await expect(tokens.refreshAccess(sql as never, 'rrt_' + 'x'.repeat(43))).rejects.toMatchObject({ status: 401 });
    await sql`update refresh_tokens set expires_at = now() - interval '1 second'`;
    await expect(tokens.refreshAccess(sql as never, signedIn.refresh_token)).rejects.toMatchObject({ status: 401 });
  });

  it('logout ends the access token and the refresh token at once', async () => {
    await grant();
    const signedIn = await signIn();
    const { keyId } = await auth.authenticateAccount(bearer(signedIn.access_token));

    await tokens.endLogin(sql as never, keyId);

    await expect(auth.authenticateAccount(bearer(signedIn.access_token))).rejects.toMatchObject({ status: 401 });
    await expect(tokens.refreshAccess(sql as never, signedIn.refresh_token)).rejects.toMatchObject({ status: 401 });
  });

  it('logout also ends access tokens minted from the same refresh token', async () => {
    await grant();
    const signedIn = await signIn();
    const refreshed = await tokens.refreshAccess(sql as never, signedIn.refresh_token);
    const { keyId } = await auth.authenticateAccount(bearer(refreshed.access_token));

    await tokens.endLogin(sql as never, keyId);

    await expect(auth.authenticateAccount(bearer(signedIn.access_token))).rejects.toMatchObject({ status: 401 });
    await expect(auth.authenticateAccount(bearer(refreshed.access_token))).rejects.toMatchObject({ status: 401 });
  });

  it('refuses a second use of the OAuth state', async () => {
    await grant();
    const { nonce } = await confirm();
    await expect(login.completeGoogleLogin(CODE, nonce)).rejects.toMatchObject({ status: 401 });
  });

  it('binds the code to the state: another state does not spend it', async () => {
    await grant();
    const done = await confirm();
    await expect(login.exchangeHandoff(done.code, 'e'.repeat(32))).rejects.toMatchObject({ status: 401 });
    expect((await login.exchangeHandoff(done.code, STATE)).account.email).toBe(JUAN);
  });

  it('a bad or expired OAuth state fails, and an expired handoff fails', async () => {
    await expect(login.completeGoogleLogin(CODE, 'no-such-nonce')).rejects.toMatchObject({ status: 401 });

    await grant();
    const nonce = await start();
    await sql`update browser_logins set expires_at = now() - interval '1 second' where nonce = ${nonce}`;
    googleEmail.byCode.set(CODE, JUAN);
    await expect(login.completeGoogleLogin(CODE, nonce)).rejects.toMatchObject({ status: 401 });
    const [sessions] = await sql<{ n: number }[]>`select count(*)::int as n from browser_sessions`;
    expect(sessions?.n).toBe(0);

    const done = await confirm();
    await sql`update browser_logins set handoff_expires_at = now() - interval '1 second' where handoff_hash is not null`;
    await expect(login.exchangeHandoff(done.code, STATE)).rejects.toMatchObject({ status: 401 });
  });

  it('lets only creators and admins create spaces', async () => {
    await expect(access.assertCanCreateSpaces(sql as never, JUAN)).rejects.toMatchObject({ status: 403 });
    await grant(JUAN, 'creator');
    await expect(access.assertCanCreateSpaces(sql as never, JUAN)).resolves.toBeUndefined();
  });

  it('lets only admins change access', async () => {
    await grant();
    await expect(access.assertAdmin(sql as never, JUAN)).rejects.toMatchObject({ status: 403 });
    await expect(access.assertAdmin(sql as never, ADMIN)).resolves.toBeUndefined();
  });

  it('changes the role of an address that already has one', async () => {
    await grant();
    const changed = await grant(JUAN, 'admin');
    expect(changed.role).toBe('admin');
    expect(changed.granted_by).toBe(ADMIN);
    expect(await access.listAccess(sql as never)).toHaveLength(2);
  });

  it('revoking an address ends its access token and its refresh token at once', async () => {
    await grant();
    const signedIn = await signIn();
    await expect(auth.authenticateAccount(bearer(signedIn.access_token))).resolves.toMatchObject({ email: JUAN });

    await access.revokeAccess(sql as never, JUAN);
    await expect(auth.authenticateAccount(bearer(signedIn.access_token))).rejects.toMatchObject({ status: 401 });
    await expect(tokens.refreshAccess(sql as never, signedIn.refresh_token)).rejects.toMatchObject({ status: 401 });
    await expect(access.revokeAccess(sql as never, JUAN)).rejects.toMatchObject({ status: 404 });
  });

  it('never removes the last administrator', async () => {
    await expect(access.revokeAccess(sql as never, ADMIN)).rejects.toMatchObject({ status: 409 });
    await grant(JUAN, 'admin');
    await access.revokeAccess(sql as never, ADMIN);
    expect((await access.listAccess(sql as never)).map((r) => r.email)).toEqual([JUAN]);
  });

  it('a remembered browser signs in again with one confirm', async () => {
    await grant();
    const { sessionToken } = await confirm();

    expect((await login.rememberedSession(sessionToken))?.email).toBe(JUAN);
    const again = await login.confirmRememberedLogin(sessionToken, { state: STATE, callback: CALLBACK });
    expect((await login.exchangeHandoff(again.code, STATE)).account.email).toBe(JUAN);
  });

  it('a missing, unknown or expired session is not remembered', async () => {
    await grant();
    const { sessionToken } = await confirm();
    expect(await login.rememberedSession(null)).toBeNull();
    expect(await login.rememberedSession('x'.repeat(43))).toBeNull();
    await sql`update browser_sessions set expires_at = now() - interval '1 second'`;
    expect(await login.rememberedSession(sessionToken)).toBeNull();
    await expect(login.confirmRememberedLogin(sessionToken, { state: STATE, callback: CALLBACK })).rejects.toMatchObject({
      status: 401,
    });
  });

  it('removing the grant deletes the browser session, and the refresh tokens made from it', async () => {
    await grant();
    const signedIn = await signIn();
    await access.revokeAccess(sql as never, JUAN);
    const [sessions] = await sql<{ n: number }[]>`select count(*)::int as n from browser_sessions`;
    const [refresh] = await sql<{ n: number }[]>`select count(*)::int as n from refresh_tokens`;
    expect(sessions?.n).toBe(0);
    expect(refresh?.n).toBe(0);
    await expect(tokens.refreshAccess(sql as never, signedIn.refresh_token)).rejects.toMatchObject({ status: 401 });
  });

  it('a sign-in whose browser session ended after the callback is refused at the exchange', async () => {
    await grant();
    const done = await confirm();
    await sql`delete from browser_sessions`;
    await expect(login.exchangeHandoff(done.code, STATE)).rejects.toMatchObject({ status: 401 });
  });
});
