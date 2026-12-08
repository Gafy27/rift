import { ACCESS_TOKEN_SECONDS, type RefreshResponse, generateAccessToken, generateRefreshToken, hashKey } from '@rift/shared';
import { type Sql, type Tx } from './db';
import { unauthorized } from './http';

// The tokens of one browser sign-in. The refresh token (rrt_) lives as long as its browser session. The access token
// (rak_) lives 12 hours and is minted from it: at sign-in, and again each time a client refreshes.

const INVALID_REFRESH = 'this sign-in has ended; sign in again with: rift login';

function accessExpiry(): Date {
  return new Date(Date.now() + ACCESS_TOKEN_SECONDS * 1000);
}

/**
 * The sign-in for `principalId` in the browser session `sessionId`: one refresh token and one access token. Nothing
 * is returned when the session is gone, so the caller refuses the sign-in.
 */
export async function issueSignIn(
  tx: Tx,
  args: { principalId: string; sessionId: string },
): Promise<{ refreshToken: string; accessToken: string; expiresAt: Date } | null> {
  const refreshToken = generateRefreshToken();
  const [refresh] = await tx<{ id: string }[]>`
    insert into refresh_tokens (session_id, principal_id, key_hash, expires_at)
    select s.id, ${args.principalId}, ${hashKey(refreshToken)}, s.expires_at
    from browser_sessions s
    where s.id = ${args.sessionId} and s.expires_at > now()
    returning id`;
  if (!refresh) return null;

  const accessToken = generateAccessToken();
  const expiresAt = accessExpiry();
  await tx`
    insert into account_keys (key_hash, principal_id, refresh_token_id, expires_at)
    values (${hashKey(accessToken)}, ${args.principalId}, ${refresh.id}, ${expiresAt})`;
  return { refreshToken, accessToken, expiresAt };
}

/** A new access token for the person who holds this refresh token. Refused once the refresh token has ended. */
export async function refreshAccess(sql: Sql, refreshToken: string): Promise<RefreshResponse> {
  const accessToken = generateAccessToken();
  // One statement: the refresh token is checked and the access token is linked to it in the same step, so a session
  // deleted in between cannot leave an access token pointing at nothing.
  const [row] = await sql<{ id: string }[]>`
    insert into account_keys (key_hash, principal_id, refresh_token_id, expires_at)
    select ${hashKey(accessToken)}, rt.principal_id, rt.id, ${accessExpiry()}
    from refresh_tokens rt
    where rt.key_hash = ${hashKey(refreshToken)} and rt.revoked_at is null and rt.expires_at > now()
    returning id`;
  if (!row) throw unauthorized(INVALID_REFRESH);
  return { access_token: accessToken, expires_in: ACCESS_TOKEN_SECONDS };
}

/**
 * Ends the login that minted this access token: its refresh token, and every access token minted from it, including
 * this one. Works for an access token minted before refresh tokens existed, too: that one is ended by itself.
 */
export async function endLogin(sql: Sql, accessKeyId: string): Promise<void> {
  await sql`
    with mine as (select refresh_token_id as id from account_keys where id = ${accessKeyId}),
         ended as (
           update refresh_tokens set revoked_at = now()
           where id in (select id from mine) and revoked_at is null
         )
    update account_keys set revoked_at = now()
    where revoked_at is null
      and (id = ${accessKeyId} or refresh_token_id in (select id from mine))`;
}
