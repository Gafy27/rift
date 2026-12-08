// Applies db/schema.sql, then the data steps, to the database in DATABASE_URL. Safe to re-run:
//   1. schema.sql (all `if not exists`)
//   2. merge human principals that share an email into the oldest one
//   3. access tokens from before refresh tokens existed are capped at ACCESS_TOKEN_SECONDS (see capLegacyAccessTokens)
//   4. every agent key gets a lifetime and an expiry, then both columns are not null (see backfillKeyLifetimes)
//   5. agent keys of agents with no membership anywhere are revoked (see revokeMembershiplessAgentKeys)
//   6. agents that share an owner and a name become one agent (see mergeDuplicateAgents)
//   7. the unique indexes: one human per email, one agent per owner and name
//   8. the first administrator, from AUTH_ADMIN_EMAIL if it is set; later changes are made with `rift access`
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ACCESS_TOKEN_SECONDS, agentKeyLifetimeSeconds } from '@rift/shared';
import postgres from 'postgres';
import { z } from 'zod';

type Sql = postgres.Sql;

const migrateConfig = z.object({
  DATABASE_URL: z.string().min(1),
  /** Bootstrap only: the administrator when the access list is still empty. Unset once the list has an admin. */
  AUTH_ADMIN_EMAIL: z
    .email()
    .transform((e) => e.trim().toLowerCase())
    .optional(),
});

async function main(): Promise<void> {
  const config = migrateConfig.parse(process.env);
  const schemaPath = join(process.cwd(), '../../db/schema.sql');
  const sql = postgres(config.DATABASE_URL, { max: 1, prepare: false });
  try {
    await sql.unsafe(readFileSync(schemaPath, 'utf8'));
    console.log(`applied ${schemaPath}`);
    const merged = await mergeDuplicateHumans(sql);
    console.log(`merged ${merged} duplicate human principal(s)`);
    const capped = await capLegacyAccessTokens(sql);
    console.log(`capped ${capped} access token(s) from before refresh tokens to ${ACCESS_TOKEN_SECONDS} seconds`);
    await backfillKeyLifetimes(sql);
    console.log('every api key has a lifetime and an expiry');
    const revoked = await revokeMembershiplessAgentKeys(sql);
    console.log(`revoked ${revoked} agent key(s) whose agent has no membership in any space`);
    const agents = await mergeDuplicateAgents(sql);
    console.log(`merged ${agents} duplicate agent principal(s)`);
    await sql`create unique index if not exists principals_human_email_uq
      on principals (lower(email)) where kind = 'human'`;
    console.log('unique index principals_human_email_uq is in place');
    await sql`create unique index if not exists principals_agent_owner_name_uq
      on principals (owner_id, name) where kind = 'agent'`;
    console.log('unique index principals_agent_owner_name_uq is in place');
    if (config.AUTH_ADMIN_EMAIL) {
      await sql`insert into account_access (email, role) values (${config.AUTH_ADMIN_EMAIL}, 'admin')
        on conflict (email) do nothing`;
      console.log('bootstrap administrator is listed (no change if already listed)');
    }
  } finally {
    await sql.end();
  }
}

/**
 * For each email with several human principals, the oldest survives. Every reference moves to it, the duplicates
 * are deleted, and the old and new ids are written to audit_log.
 */
async function mergeDuplicateHumans(sql: Sql): Promise<number> {
  const groups = await sql<{ email: string; ids: string[] }[]>`
    select lower(email) as email, array_agg(id::text order by created_at, id) as ids
    from principals
    where kind = 'human' and email is not null
    group by lower(email)
    having count(*) > 1`;

  let merged = 0;
  for (const group of groups) {
    const [keep, ...duplicates] = group.ids as [string, ...string[]];
    await sql.begin(async (tx) => {
      for (const dup of duplicates) {
        await tx`update api_keys set principal_id = ${keep} where principal_id = ${dup}`;
        await tx`update api_keys set created_by = ${keep} where created_by = ${dup}`;
        await tx`update principals set owner_id = ${keep} where owner_id = ${dup}`;
        await tx`update workspaces set created_by = ${keep} where created_by = ${dup}`;
        await tx`update pending_uploads set principal_id = ${keep} where principal_id = ${dup}`;
        await tx`update account_keys set principal_id = ${keep} where principal_id = ${dup}`;
        await tx`update refresh_tokens set principal_id = ${keep} where principal_id = ${dup}`;
        await tx`delete from memberships where principal_id = ${dup}
          and workspace_id in (select workspace_id from memberships where principal_id = ${keep})`;
        await tx`update memberships set principal_id = ${keep} where principal_id = ${dup}`;
        await tx`update memberships set created_by = ${keep} where created_by = ${dup}`;
        await tx`delete from principals where id = ${dup}`;
      }
      await tx`
        insert into audit_log (action, result, detail)
        values ('principal_merge', 'ok', ${tx.json({ email: group.email, kept: keep, merged: duplicates })})`;
    });
    merged += duplicates.length;
  }
  return merged;
}

const ROLE_RANK: Record<string, number> = { read: 0, write: 1, admin: 2 };

/**
 * Agents that share an owner and a name were made once per space, before one agent could span spaces. For each such
 * group the oldest survives. Its memberships are kept, at the higher role where two overlap. Its key is the active key
 * that lasts longest; the others are revoked, so the merged agent has one key. Every reference moves to the survivor,
 * the duplicates are deleted, and the merge is written to audit_log.
 */
async function mergeDuplicateAgents(sql: Sql): Promise<number> {
  const groups = await sql<{ owner_id: string; name: string; ids: string[] }[]>`
    select owner_id::text as owner_id, name, array_agg(id::text order by created_at, id) as ids
    from principals
    where kind = 'agent'
    group by owner_id, name
    having count(*) > 1`;

  let merged = 0;
  for (const group of groups) {
    const [keep, ...duplicates] = group.ids as [string, ...string[]];
    await sql.begin(async (tx) => {
      const rows = await tx<{ workspace_id: string; role: string }[]>`
        select workspace_id::text, role from memberships where principal_id = any(${duplicates}::uuid[])`;
      for (const row of rows) {
        const [kept] = await tx<{ role: string }[]>`
          select role from memberships where workspace_id = ${row.workspace_id}::uuid and principal_id = ${keep}::uuid`;
        if (!kept) {
          await tx`insert into memberships (workspace_id, principal_id, role, created_by)
            values (${row.workspace_id}::uuid, ${keep}::uuid, ${row.role}, ${keep}::uuid)`;
        } else if ((ROLE_RANK[row.role] ?? -1) > (ROLE_RANK[kept.role] ?? -1)) {
          await tx`update memberships set role = ${row.role}
            where workspace_id = ${row.workspace_id}::uuid and principal_id = ${keep}::uuid`;
        }
      }
      await tx`delete from memberships where principal_id = any(${duplicates}::uuid[])`;

      const [survivor] = await tx<{ id: string }[]>`
        select id::text from api_keys
        where principal_id = any(${[keep, ...duplicates]}::uuid[]) and revoked_at is null and expires_at > now()
        order by expires_at desc, id
        limit 1`;
      await tx`update api_keys set principal_id = ${keep}::uuid where principal_id = any(${duplicates}::uuid[])`;
      await tx`update api_keys set revoked_at = now()
        where principal_id = ${keep}::uuid and revoked_at is null
          and (${survivor?.id ?? null}::uuid is null or id <> ${survivor?.id ?? null}::uuid)`;

      await tx`update api_keys set created_by = ${keep}::uuid where created_by = any(${duplicates}::uuid[])`;
      await tx`update memberships set created_by = ${keep}::uuid where created_by = any(${duplicates}::uuid[])`;
      await tx`update workspaces set created_by = ${keep}::uuid where created_by = any(${duplicates}::uuid[])`;
      await tx`update pending_uploads set principal_id = ${keep}::uuid where principal_id = any(${duplicates}::uuid[])`;
      await tx`delete from principals where id = any(${duplicates}::uuid[])`;
      await tx`
        insert into audit_log (action, result, detail)
        values ('principal_merge', 'ok', ${tx.json({ kind: 'agent', name: group.name, owner_id: group.owner_id, kept: keep, merged: duplicates })})`;
    });
    merged += duplicates.length;
  }
  return merged;
}

/**
 * Access tokens minted before refresh tokens existed have no refresh token, so they cannot be renewed. Each one lives at
 * most ACCESS_TOKEN_SECONDS from now. `least` only ever shortens an expiry, so running this again cannot extend a token,
 * and tokens minted since have a refresh token and are never touched.
 */
async function capLegacyAccessTokens(sql: Sql): Promise<number> {
  const result = await sql`
    update account_keys
    set expires_at = least(coalesce(expires_at, 'infinity'::timestamptz), now() + make_interval(secs => ${ACCESS_TOKEN_SECONDS}))
    where refresh_token_id is null
      and (expires_at is null or expires_at > now() + make_interval(secs => ${ACCESS_TOKEN_SECONDS}))`;
  return result.count;
}

/**
 * Every key has a lifetime. A rotated key copies its family's lifetime (the first key's expiry less its creation). A
 * key with none (an old human rk_) gets the default lifetime from its deploy. Then both columns are required.
 */
async function backfillKeyLifetimes(sql: Sql): Promise<void> {
  await sql`
    update api_keys k
    set lifetime_seconds = greatest(1, extract(epoch from (root.expires_at - root.created_at))::integer)
    from api_keys root
    where root.id = k.family_id and k.lifetime_seconds is null and root.expires_at is not null`;
  const defaultSeconds = agentKeyLifetimeSeconds();
  await sql`
    update api_keys
    set lifetime_seconds = ${defaultSeconds}, expires_at = now() + make_interval(secs => ${defaultSeconds})
    where lifetime_seconds is null`;
  await sql`alter table api_keys alter column lifetime_seconds set not null`;
  await sql`alter table api_keys alter column expires_at set not null`;
}

/**
 * An agent's key opens the spaces the agent is a member of. A key whose agent has none (every membership was removed
 * before keys outlived memberships) opens nothing, so it is revoked here. Running this again finds nothing new.
 */
async function revokeMembershiplessAgentKeys(sql: Sql): Promise<number> {
  const result = await sql`
    update api_keys k
    set revoked_at = now()
    from principals p
    where p.id = k.principal_id and p.kind = 'agent' and k.revoked_at is null
      and not exists (select 1 from memberships m where m.principal_id = k.principal_id)`;
  return result.count;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
