import type postgres from 'postgres';
import { type MemberView, type Role, roleAtLeast } from '@rift/shared';
import { type Sql } from './db';
import { HttpError, forbidden, notFound } from './http';
import { displayName, findOrCreateHuman } from './workspaces';

// Memberships: which person may use which space, and with which role. Checked on every request by auth.ts.
// Only an admin member changes them.

/** The same answer for "no such space" and "not a member": a caller learns nothing about spaces it is not in. */
export const NOT_A_MEMBER = 'no such space, or you are not a member of it';

export interface Membership {
  workspaceId: string;
  role: Role;
}

/** The person's membership in the space named `slug`, or null when there is none (or no such space). */
export async function membershipOf(sql: Sql, slug: string, principalId: string): Promise<Membership | null> {
  const [row] = await sql<{ workspace_id: string; role: Role }[]>`
    select m.workspace_id, m.role
    from memberships m
    join workspaces w on w.id = m.workspace_id
    where w.slug = ${slug} and m.principal_id = ${principalId}
    limit 1`;
  return row ? { workspaceId: row.workspace_id, role: row.role } : null;
}

/** The membership, if it carries at least `need`. Not a member is 404; a member with too low a role is 403. */
export async function requireMember(sql: Sql, slug: string, principalId: string, need: Role): Promise<Membership> {
  const member = await membershipOf(sql, slug, principalId);
  if (!member) throw notFound(NOT_A_MEMBER);
  if (!roleAtLeast(member.role, need)) throw forbidden(`this needs role ${need} in ${slug}`);
  return member;
}

export async function listMembers(sql: Sql, workspaceId: string): Promise<MemberView[]> {
  const rows = await sql<{ email: string | null; role: Role; kind: MemberView['kind'] }[]>`
    select p.email, m.role, p.kind
    from memberships m
    join principals p on p.id = m.principal_id
    where m.workspace_id = ${workspaceId}
    order by p.email`;
  return rows.map((r) => ({ email: r.email, role: r.role, kind: r.kind }));
}

/** Makes the email a member, creating its person if it has never signed in. A second add is refused: change the role instead. */
export async function addMember(
  sql: Sql,
  args: { workspaceId: string; email: string; role: Role; createdBy: string },
): Promise<MemberView> {
  return sql.begin(async (tx) => {
    const person = await findOrCreateHuman(tx, { name: displayName(args.email), email: args.email });
    const [row] = await tx<{ role: Role }[]>`
      insert into memberships (workspace_id, principal_id, role, created_by)
      values (${args.workspaceId}, ${person.id}, ${args.role}, ${args.createdBy})
      on conflict (workspace_id, principal_id) do nothing
      returning role`;
    if (!row) throw new HttpError(409, 'conflict', `${args.email} is already a member; change the role with rift members set-role`);
    return { email: person.email, role: row.role, kind: 'human' };
  });
}

/**
 * Revokes the keys of these agents that have no space left. An agent's key is its own, not a space's, so a key stays
 * live while the agent still has a membership anywhere; a key that opens nothing is ended, not left lying around.
 */
async function revokeKeysOfSpacelessAgents(tx: postgres.TransactionSql, principalIds: string[]): Promise<void> {
  if (principalIds.length === 0) return;
  await tx`
    update api_keys k set revoked_at = now()
    where k.principal_id in ${tx(principalIds)} and k.revoked_at is null
      and not exists (select 1 from memberships m where m.principal_id = k.principal_id)`;
}

/**
 * Removes an agent's membership in one space (P1.4 rule 7). Its other spaces are unaffected, and so is its key,
 * unless this was its last space: then its keys are revoked.
 */
export async function removeAgentMembership(sql: Sql, args: { workspaceId: string; principalId: string }): Promise<void> {
  await sql.begin(async (tx) => {
    const removed = await tx`
      delete from memberships
      where workspace_id = ${args.workspaceId} and principal_id = ${args.principalId}
      returning principal_id`;
    if (removed.length === 0) throw notFound('this agent is not a member of the space');
    await revokeKeysOfSpacelessAgents(tx, [args.principalId]);
  });
}

/**
 * Sets a member's role, or removes the member when `role` is null. A space keeps at least one admin, so a change
 * that would leave none is refused with 409. The table lock makes two admins demoting each other one at a time.
 * Removing a person also removes the agents they own from the space (P1.4 rule 7), so none comes back if the person
 * is added again. Demoting does not.
 */
export async function changeMember(sql: Sql, args: { workspaceId: string; email: string; role: Role | null }): Promise<void> {
  await sql.begin(async (tx) => {
    await tx`lock table memberships in share row exclusive mode`;
    const [target] = await tx<{ principal_id: string; role: Role }[]>`
      select m.principal_id, m.role
      from memberships m
      join principals p on p.id = m.principal_id
      where m.workspace_id = ${args.workspaceId} and p.kind = 'human' and lower(p.email) = ${args.email}
      limit 1`;
    if (!target) throw notFound(`${args.email} is not a member of this space`);

    if (target.role === 'admin' && args.role !== 'admin') {
      const [admins] = await tx<{ n: number }[]>`
        select count(*)::int as n from memberships where workspace_id = ${args.workspaceId} and role = 'admin'`;
      if ((admins?.n ?? 0) <= 1) {
        throw new HttpError(409, 'conflict', 'a space keeps at least one admin; make someone else an admin first');
      }
    }

    if (args.role === null) {
      await tx`delete from memberships where workspace_id = ${args.workspaceId} and principal_id = ${target.principal_id}`;
      const agents = await tx<{ principal_id: string }[]>`
        delete from memberships m
        using principals p
        where p.id = m.principal_id and p.owner_id = ${target.principal_id} and m.workspace_id = ${args.workspaceId}
        returning m.principal_id`;
      await revokeKeysOfSpacelessAgents(tx, agents.map((a) => a.principal_id));
    } else {
      await tx`update memberships set role = ${args.role}
        where workspace_id = ${args.workspaceId} and principal_id = ${target.principal_id}`;
    }
  });
}
