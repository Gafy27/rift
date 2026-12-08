import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RouteContext } from '../lib/guard';
import { HttpError } from '../lib/http';

// Database and lakeFS deadlines against a real Postgres. Runs only when RIFT_TEST_DATABASE_URL is set; the database
// name must contain "test". The only fake is lakeFS's HTTP layer, and it never answers, so the real deadline in
// lib/lakefs.ts is what ends the call.

const TEST_DB = process.env.RIFT_TEST_DATABASE_URL;
const stall = vi.hoisted(() => ({ onCall: undefined as undefined | (() => void) }));

vi.mock('undici', async (importOriginal) => ({
  ...(await importOriginal<typeof import('undici')>()),
  fetch: (_url: string, init: { signal?: AbortSignal }) =>
    new Promise((_resolve, reject) => {
      stall.onCall?.();
      init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
    }),
}));

const suite = TEST_DB ? describe : describe.skip;

suite('database and lakeFS deadlines', () => {
  let sql: ReturnType<typeof postgres>;
  let db: typeof import('../lib/db').db;
  let workspaces: typeof import('../lib/workspaces');
  let transfer: typeof import('../lib/transfer');
  let creatorId: string;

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
      RIFT_LAKEFS_TIMEOUT_MS: '200',
      RIFT_DB_STATEMENT_TIMEOUT_MS: '300',
    });
    // The pool is created on first use, so drop any left by an earlier file in this worker: it would keep its limits.
    delete (globalThis as { __riftSql?: unknown }).__riftSql;
    db = (await import('../lib/db')).db;
    workspaces = await import('../lib/workspaces');
    transfer = await import('../lib/transfer');
    sql = postgres(TEST_DB!, { max: 1, prepare: false });
  });

  afterAll(async () => {
    await (globalThis as { __riftSql?: postgres.Sql }).__riftSql?.end();
    await sql.end();
  });

  beforeEach(async () => {
    stall.onCall = undefined;
    await sql`truncate browser_logins, browser_sessions, account_access, account_keys, refresh_tokens, memberships, api_keys, workspaces, principals, audit_log, pending_uploads cascade`;
    const [ana] = await sql<{ id: string }[]>`insert into principals (kind, name, email) values ('human', 'ana', 'ana@example.com') returning id`;
    creatorId = ana!.id;
  });

  it('a runaway statement is cancelled by the server at the statement timeout', async () => {
    const started = Date.now();
    const err = (await db()`select pg_sleep(10)`.catch((e: unknown) => e)) as { code?: string };
    expect(err.code).toBe('57014'); // query_canceled
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('path locks are held without an open transaction, and a commit still waits for them', async () => {
    const ctx = { sql: db(), workspace: { id: randomUUID() } } as unknown as RouteContext;
    const branch = 'agent/bot/topic';
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => (enter = resolve));
    let release!: () => void;
    const holding = transfer.withPathLocks(ctx, branch, ['a.txt'], async () => {
      enter();
      await new Promise<void>((resolve) => (release = resolve));
    });
    await entered;

    // While the lakeFS work runs, no connection sits idle inside a transaction.
    const [idle] = await sql<{ n: number }[]>`
      select count(*)::int as n from pg_stat_activity
      where datname = current_database() and state like 'idle in transaction%'`;
    expect(idle?.n).toBe(0);

    let commitRan = false;
    const commit = transfer.withCommitLock(ctx, branch, async () => {
      commitRan = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(commitRan).toBe(false);

    release();
    await holding;
    await commit;
    expect(commitRan).toBe(true);
  });

  it('a space create commits its rows before lakeFS is called, and removes them when lakeFS never answers', async () => {
    const called = new Promise<void>((resolve) => (stall.onCall = resolve));
    const started = Date.now();
    const attempt = workspaces.createWorkspace({ slug: 'stuck-space', creatorId }).then(
      () => null,
      (err: unknown) => err,
    );
    await called;
    stall.onCall = undefined;

    // Another connection sees the rows: they were committed before the storage call, so no transaction waits on it.
    const [during] = await sql<{ n: number }[]>`select count(*)::int as n from workspaces where slug = 'stuck-space'`;
    expect(during?.n).toBe(1);

    const err = await attempt;
    expect(err).toBeInstanceOf(HttpError);
    expect(err).toMatchObject({ status: 502 });
    expect(Date.now() - started).toBeLessThan(5000);

    const [after] = await sql<{ n: number }[]>`select count(*)::int as n from workspaces where slug = 'stuck-space'`;
    expect(after?.n).toBe(0);
    const [members] = await sql<{ n: number }[]>`
      select count(*)::int as n from memberships m join workspaces w on w.id = m.workspace_id where w.slug = 'stuck-space'`;
    expect(members?.n).toBe(0);
  });
});
