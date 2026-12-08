import { type PrincipalKind, type Role, hashKey, isWellFormedAccessToken, isWellFormedSessionToken, keyPolicy, minRole } from '@rift/shared';
import { db, type Sql } from './db';
import { notFound, tokenExpired, unauthorized } from './http';
import { NOT_A_MEMBER, membershipOf } from './members';

// Who is calling, from `Authorization: Bearer <token>`. Two kinds of token reach the file routes:
//   rak_  an access token, a person's sign-in.
//   rst_  a session token, minted from an agent's key (rk_) by POST /v1/agent/session. It works in every space the agent
//         is a member of, and in none other.
// Either way the principal's membership in the space gives the role. Each request reads the database, so a revoked
// key, a removed membership or an expired token fails on the next call. An agent key (rk_) is never accepted here.

/** The verified identity behind a file-route request. */
export interface Session {
  /** The id of the access token row (rak_) or of the agent key row behind an rst_. */
  keyId: string;
  role: Role;
  /** When the key stops working: the access token's expiry, or the agent key's. Null when it never expires. */
  keyExpiresAt: Date | null;
  /** When this session token stops working. Only for rst_. */
  sessionExpiresAt: Date | null;
  principalId: string;
  principalKind: PrincipalKind;
  principalName: string;
  ownerId: string | null;
  workspaceId: string;
  workspaceSlug: string;
}

/** The verified identity behind an account-route request. Always a human. */
export interface AccountSession {
  keyId: string;
  principalId: string;
  principalName: string;
  email: string;
}

export function bearerToken(req: Request): string {
  const header = req.headers.get('authorization') ?? '';
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  if (!match) throw unauthorized();
  return match[1]!;
}

interface AccessTokenRow {
  id: string;
  principal_id: string;
  principal_name: string;
  email: string;
  expires_at: Date | null;
  expired: boolean;
}

/** The live access token row for this token, or null. A row that has expired is returned, marked `expired`. */
async function liveAccessToken(sql: Sql, token: string): Promise<AccessTokenRow | null> {
  const [row] = await sql<AccessTokenRow[]>`
    select k.id, k.principal_id, p.name as principal_name, p.email, k.expires_at,
           coalesce(k.expires_at <= now(), false) as expired
    from account_keys k
    join principals p on p.id = k.principal_id
    where k.key_hash = ${hashKey(token)} and k.revoked_at is null and p.kind = 'human'
    limit 1`;
  return row ?? null;
}

function liveAccessOrThrow(row: AccessTokenRow | null): AccessTokenRow {
  if (!row) throw unauthorized('access token is unknown or revoked; sign in again with: rift login');
  if (row.expired) throw tokenExpired();
  return row;
}

/** Checks the token on a file route for the space `slug`. A caller with no membership there gets 404. */
export async function authenticate(req: Request, slug: string): Promise<Session> {
  const token = bearerToken(req);
  if (isWellFormedAccessToken(token)) return personSession(db(), token, slug);
  if (isWellFormedSessionToken(token)) return sessionOf(db(), token, slug);
  throw unauthorized();
}

async function personSession(sql: Sql, token: string, slug: string): Promise<Session> {
  const row = liveAccessOrThrow(await liveAccessToken(sql, token));
  const member = await membershipOf(sql, slug, row.principal_id);
  if (!member) throw notFound(NOT_A_MEMBER);
  return {
    keyId: row.id,
    role: member.role,
    keyExpiresAt: row.expires_at,
    sessionExpiresAt: null,
    principalId: row.principal_id,
    principalKind: 'human',
    principalName: row.principal_name,
    ownerId: null,
    workspaceId: member.workspaceId,
    workspaceSlug: slug,
  };
}

interface SessionRow {
  key_id: string;
  key_expires_at: Date;
  session_expires_at: Date;
  key_revoked: boolean;
  key_expired: boolean;
  /** The key was replaced more than the overlap ago: it no longer opens anything. */
  replaced_for_good: boolean;
  session_expired: boolean;
  principal_id: string;
  principal_kind: PrincipalKind;
  principal_name: string;
  owner_id: string | null;
  /** Null when no space has this slug. */
  workspace_id: string | null;
  role: Role | null;
  owner_role: Role | null;
}

/**
 * A session token (rst_) for the space `slug`. The key it came from must still be live, and the agent must be a member
 * of that space. An agent's role is the lower of its own and its owner's (P1.4 rule 11): an owner who is no longer a
 * member gets 404. An expired session gets token_expired, so the CLI mints a new one from its key.
 */
async function sessionOf(sql: Sql, token: string, slug: string): Promise<Session> {
  const [row] = await sql<SessionRow[]>`
    select k.id as key_id, k.expires_at as key_expires_at, s.expires_at as session_expires_at,
           k.revoked_at is not null as key_revoked,
           k.expires_at <= now() as key_expired,
           coalesce(k.replaced_at <= now() - make_interval(secs => ${keyPolicy.rotationOverlapSeconds}), false) as replaced_for_good,
           s.expires_at <= now() as session_expired,
           p.id as principal_id, p.kind as principal_kind, p.name as principal_name, p.owner_id,
           w.id as workspace_id, m.role, om.role as owner_role
    from session_tokens s
    join api_keys k on k.id = s.key_id
    join principals p on p.id = k.principal_id
    left join workspaces w on w.slug = ${slug}
    left join memberships m on m.workspace_id = w.id and m.principal_id = k.principal_id
    left join memberships om on om.workspace_id = w.id and om.principal_id = p.owner_id
    where s.key_hash = ${hashKey(token)}
    limit 1`;
  if (!row) throw unauthorized('session token is unknown; get a new one with: rift agent login');
  if (row.key_revoked || row.key_expired || row.replaced_for_good) {
    throw unauthorized('the key this session came from is revoked, expired or replaced; sign in to the agent again');
  }
  if (row.session_expired) throw tokenExpired();
  // The same answer for "no such space" and "not a member there".
  if (!row.workspace_id || !row.role || (row.owner_id && !row.owner_role)) throw notFound(NOT_A_MEMBER);
  return {
    keyId: row.key_id,
    role: row.owner_role ? minRole(row.role, row.owner_role) : row.role,
    keyExpiresAt: row.key_expires_at,
    sessionExpiresAt: row.session_expires_at,
    principalId: row.principal_id,
    principalKind: row.principal_kind,
    principalName: row.principal_name,
    ownerId: row.owner_id,
    workspaceId: row.workspace_id,
    workspaceSlug: slug,
  };
}

/** Checks `Authorization: Bearer rak_...` on an account route. Space keys and session tokens are refused here. */
export async function authenticateAccount(req: Request): Promise<AccountSession> {
  const token = bearerToken(req);
  if (!isWellFormedAccessToken(token)) throw unauthorized('account routes take an access token (rak_); see: rift login');
  const row = liveAccessOrThrow(await liveAccessToken(db(), token));
  return { keyId: row.id, principalId: row.principal_id, principalName: row.principal_name, email: row.email };
}
