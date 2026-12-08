import {
  ACCESS_TOKEN_SECONDS,
  BROWSER_SESSION_DAYS,
  DAY_MS,
  LOGIN_CODE_TTL_MINUTES,
  LOGIN_HANDOFF_TTL_SECONDS,
  LOGIN_REQUESTS_PER_WINDOW,
  LOGIN_WINDOW_MINUTES,
  type SignInResponse,
  generateLoginToken,
  generateSignInCode,
  hashLoginToken,
} from '@rift/shared';
import { mayStartSignIn } from './access';
import { db, type Sql, type Tx } from './db';
import { googleAuthorizeUrl, googleEmailFromCode } from './google';
import { unauthorized } from './http';
import { sendSignInCode } from './mail';
import { issueSignIn } from './tokens';
import { displayName, findOrCreateHuman } from './workspaces';

// Browser sign-in for the CLI:
//   Google is the primary path (beginGoogleLogin, completeGoogleLogin).
//   An address with no Google account can ask for a 6-digit code (startBrowserLogin, completeBrowserLogin).
//   Either path starts the browser session and hands the CLI a one-time code. exchangeHandoff trades that for tokens.
// The email page answers the same whether or not the address may sign in.

const OAUTH_TTL_MS = 10 * 60_000;
const INVALID_STATE = 'this sign-in has expired or was already used; start the sign-in again from the terminal';
const INVALID_CODE = 'this sign-in code has expired or was already used; start the sign-in again from the terminal';
const NO_ACCESS = 'this address cannot sign in to Rift';
const INVALID_SESSION = 'this browser is no longer signed in; sign in again';
const INVALID_HANDOFF = 'this sign-in has expired or was already used; start the sign-in again from the terminal';

export interface EmailLoginStart {
  email: string;
  state: string;
  callback: string;
}

/** Mails a 6-digit code when the address may sign in and has not asked too often. The page looks the same either way. */
export async function startBrowserLogin(start: EmailLoginStart): Promise<void> {
  const sql = db();
  const since = new Date(Date.now() - LOGIN_WINDOW_MINUTES * 60_000);
  const [recent] = await sql<{ n: number }[]>`
    select count(*)::int as n from browser_logins
    where email = ${start.email} and link_hash is not null and created_at > ${since}`;
  if ((recent?.n ?? 0) >= LOGIN_REQUESTS_PER_WINDOW) return;
  if (!(await mayStartSignIn(sql, start.email))) return;

  const expiresAt = new Date(Date.now() + LOGIN_CODE_TTL_MINUTES * 60_000);
  for (let attempt = 0; attempt < 3; attempt++) {
    const digits = generateSignInCode();
    try {
      await sql`
        insert into browser_logins (email, state, callback, link_hash, link_expires_at, expires_at)
        values (${start.email}, ${start.state}, ${start.callback}, ${hashLoginToken(digits)}, ${expiresAt}, ${expiresAt})`;
      await sendSignInCode(start.email, digits);
      return;
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
    }
  }
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && (err as { code: unknown }).code === '23505';
}

/**
 * The emailed code is spent here. A wrong code counts against the address, and too many wrong codes kill the live
 * ones. Returns where to send the browser, with a one-time handoff for the CLI, and the session token for the cookie.
 */
export async function completeBrowserLogin(
  email: string,
  digits: string,
): Promise<{ email: string; callback: string; state: string; code: string; sessionToken: string }> {
  const handoff = generateLoginToken();
  const sessionToken = generateLoginToken();
  const handoffExpires = new Date(Date.now() + LOGIN_HANDOFF_TTL_SECONDS * 1000);
  const done = await db().begin(async (tx) => {
    const [row] = await tx<{ id: string; email: string; state: string; callback: string }[]>`
      update browser_logins
      set link_used_at = now(), handoff_hash = ${hashLoginToken(handoff)}, handoff_expires_at = ${handoffExpires}
      where email = ${email} and link_hash = ${hashLoginToken(digits)}
        and link_used_at is null and link_expires_at > now() and code_failures < ${LOGIN_REQUESTS_PER_WINDOW}
      returning id, email, state, callback`;
    if (!row) return null;
    const sessionId = await startSession(tx, row.email, sessionToken);
    await tx`update browser_logins set session_id = ${sessionId} where id = ${row.id}`;
    return { email: row.email, callback: row.callback, state: row.state, code: handoff, sessionToken };
  });
  if (done) return done;
  await db()`
    update browser_logins set code_failures = code_failures + 1
    where email = ${email} and link_hash is not null and link_used_at is null and link_expires_at > now()
      and code_failures < ${LOGIN_REQUESTS_PER_WINDOW}`;
  throw unauthorized(INVALID_CODE);
}

export interface BrowserLoginStart {
  state: string;
  callback: string;
}

/** Stores the CLI state, callback and a 10-minute OAuth nonce. Returns Google's authorization URL. */
export async function beginGoogleLogin(start: BrowserLoginStart): Promise<string> {
  const nonce = generateLoginToken();
  const expiresAt = new Date(Date.now() + OAUTH_TTL_MS);
  await db()`
    insert into browser_logins (state, callback, nonce, expires_at)
    values (${start.state}, ${start.callback}, ${nonce}, ${expiresAt})`;
  return googleAuthorizeUrl(nonce);
}

/**
 * Google's callback. The nonce is spent here, before the code is exchanged, so a second request cannot use it.
 * A verified address with no grant and no membership gets no session, no handoff and no principal.
 * Returns where to send the browser, with a one-time code for the CLI, and the session token for the cookie.
 */
export async function completeGoogleLogin(
  code: string,
  nonce: string,
): Promise<{ email: string; callback: string; state: string; code: string; sessionToken: string }> {
  const sql = db();
  const [row] = await sql<{ id: string; state: string; callback: string }[]>`
    update browser_logins set link_used_at = now()
    where nonce = ${nonce} and link_used_at is null and expires_at > now()
    returning id, state, callback`;
  if (!row) throw unauthorized(INVALID_STATE);

  const email = await googleEmailFromCode(code);
  if (!(await mayStartSignIn(sql, email))) throw unauthorized(NO_ACCESS);

  const handoff = generateLoginToken();
  const sessionToken = generateLoginToken();
  const handoffExpires = new Date(Date.now() + LOGIN_HANDOFF_TTL_SECONDS * 1000);
  await sql.begin(async (tx) => {
    const sessionId = await startSession(tx, email, sessionToken);
    const updated = await tx`
      update browser_logins
      set email = ${email}, handoff_hash = ${hashLoginToken(handoff)}, handoff_expires_at = ${handoffExpires},
          session_id = ${sessionId}
      where id = ${row.id} and handoff_hash is null`;
    if (updated.count !== 1) throw unauthorized(INVALID_STATE);
  });
  return { email, callback: row.callback, state: row.state, code: handoff, sessionToken };
}

/** Keeps the browser signed in to `email` for BROWSER_SESSION_DAYS. Only a digest of the token is stored. */
async function startSession(sql: Sql | Tx, email: string, token: string): Promise<string> {
  const expiresAt = new Date(Date.now() + BROWSER_SESSION_DAYS * DAY_MS);
  const [row] = await sql<{ id: string }[]>`
    insert into browser_sessions (email, token_hash, expires_at)
    values (${email}, ${hashLoginToken(token)}, ${expiresAt})
    returning id`;
  return row!.id;
}

/**
 * The browser session the cookie names, if it is live and its address may still sign in. Nothing is sent to the
 * address.
 */
export async function rememberedSession(sessionToken: string | null): Promise<{ id: string; email: string } | null> {
  if (!sessionToken) return null;
  const sql = db();
  const [row] = await sql<{ id: string; email: string }[]>`
    select id, email from browser_sessions
    where token_hash = ${hashLoginToken(sessionToken)} and expires_at > now()
    limit 1`;
  if (!row || !(await mayStartSignIn(sql, row.email))) return null;
  return row;
}

/**
 * A remembered browser confirms the sign-in itself: no Google prompt. Returns where to send the browser, with a
 * one-time code for the CLI. The state binds the code to this terminal.
 */
export async function confirmRememberedLogin(
  sessionToken: string | null,
  start: { state: string; callback: string },
): Promise<{ callback: string; state: string; code: string }> {
  const session = await rememberedSession(sessionToken);
  if (!session) throw unauthorized(INVALID_SESSION);
  const code = generateLoginToken();
  const handoffExpires = new Date(Date.now() + LOGIN_HANDOFF_TTL_SECONDS * 1000);
  await db()`
    insert into browser_logins (email, state, callback, expires_at, link_used_at, handoff_hash, handoff_expires_at, session_id)
    values (${session.email}, ${start.state}, ${start.callback}, now(), now(), ${hashLoginToken(code)}, ${handoffExpires}, ${session.id})`;
  return { callback: start.callback, state: start.state, code };
}

/**
 * The CLI's exchange. The code works once, and only with the state the CLI chose at the start. Returns the person's
 * account, an access token and a refresh token.
 */
export async function exchangeHandoff(code: string, state: string): Promise<SignInResponse> {
  return db().begin(async (tx) => {
    const [row] = await tx<{ email: string; session_id: string | null }[]>`
      update browser_logins set handoff_used_at = now()
      where handoff_hash = ${hashLoginToken(code)} and state = ${state}
        and handoff_used_at is null and handoff_expires_at > now()
      returning email, session_id`;
    // A null session means the browser session ended (grant revoked, or session expired) after the callback.
    if (!row?.session_id) throw unauthorized(INVALID_HANDOFF);

    const person = await findOrCreateHuman(tx, { name: displayName(row.email), email: row.email });
    const issued = await issueSignIn(tx, { principalId: person.id, sessionId: row.session_id });
    if (!issued) throw unauthorized(INVALID_HANDOFF);
    return {
      account: { id: person.id, name: person.name, email: person.email },
      access_token: issued.accessToken,
      expires_in: ACCESS_TOKEN_SECONDS,
      refresh_token: issued.refreshToken,
    };
  });
}
