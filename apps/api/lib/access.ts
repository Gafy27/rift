import { type AccessEntry, type AccessRole } from '@rift/shared';
import { type Sql } from './db';
import { forbidden, HttpError, notFound } from './http';

// Two lists decide who may get into Rift. A grant (account_access) lets an address sign in and sets what it may do
// across spaces: create spaces (creator), or also manage the grants (admin). A membership (memberships) lets an
// address sign in and use one space. Who may create spaces is the grant alone.

/** An address may start a sign-in when it holds a grant or is a member of at least one space. */
export async function mayStartSignIn(sql: Sql, email: string): Promise<boolean> {
  const [row] = await sql<{ ok: boolean }[]>`
    select exists (select 1 from account_access where email = ${email})
        or exists (
          select 1 from memberships m join principals p on p.id = m.principal_id
          where p.kind = 'human' and lower(p.email) = ${email}
        ) as ok`;
  return row?.ok === true;
}

/** The grant held by this address, or null when it holds none. */
export async function accessRoleOf(sql: Sql, email: string): Promise<AccessRole | null> {
  const [row] = await sql<{ role: AccessRole }[]>`select role from account_access where email = ${email} limit 1`;
  return row?.role ?? null;
}

export async function assertCanCreateSpaces(sql: Sql, email: string): Promise<void> {
  if ((await accessRoleOf(sql, email)) === null) {
    throw forbidden('this account may not create spaces; an administrator can grant it with: rift access grant <email> --role creator');
  }
}

export async function assertAdmin(sql: Sql, email: string): Promise<void> {
  if ((await accessRoleOf(sql, email)) !== 'admin') throw forbidden('only an administrator may change access');
}

export async function listAccess(sql: Sql): Promise<AccessEntry[]> {
  const rows = await sql<{ email: string; role: AccessRole; granted_by: string | null; created_at: Date }[]>`
    select email, role, granted_by, created_at from account_access order by created_at, email`;
  return rows.map((r) => ({ email: r.email, role: r.role, granted_by: r.granted_by, created_at: r.created_at.toISOString() }));
}

/** Grants a role, or changes the role of an address that already holds one. */
export async function grantAccess(
  sql: Sql,
  args: { email: string; role: AccessRole; grantedBy: string },
): Promise<AccessEntry> {
  const [row] = await sql<{ email: string; role: AccessRole; granted_by: string | null; created_at: Date }[]>`
    insert into account_access (email, role, granted_by) values (${args.email}, ${args.role}, ${args.grantedBy})
    on conflict (email) do update set role = excluded.role, granted_by = excluded.granted_by
    returning email, role, granted_by, created_at`;
  return { email: row!.email, role: row!.role, granted_by: row!.granted_by, created_at: row!.created_at.toISOString() };
}

/**
 * Removes the grant. Its browser sessions go too, and with them the refresh tokens and every access token minted from
 * them. The address's remaining access tokens are revoked. The last administrator cannot be removed, so the list
 * always has someone who can change it.
 */
export async function revokeAccess(sql: Sql, email: string): Promise<void> {
  await sql.begin(async (tx) => {
    // Serialises concurrent revokes, so two administrators cannot each remove the other.
    await tx`lock table account_access in share row exclusive mode`;
    const [row] = await tx<{ role: AccessRole }[]>`select role from account_access where email = ${email} limit 1`;
    if (!row) throw notFound('no access is granted to that address');
    if (row.role === 'admin') {
      const [admins] = await tx<{ n: number }[]>`select count(*)::int as n from account_access where role = 'admin'`;
      if ((admins?.n ?? 0) <= 1) throw new HttpError(409, 'conflict', 'the last administrator cannot be removed');
    }
    await tx`delete from account_access where email = ${email}`;
    await tx`delete from browser_sessions where email = ${email}`;
    await tx`
      update account_keys set revoked_at = now()
      where revoked_at is null
        and principal_id in (select id from principals where kind = 'human' and lower(email) = ${email})`;
  });
}
