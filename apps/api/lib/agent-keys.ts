import { randomUUID } from 'node:crypto';
import { type AgentRole, type SessionResponse, generateKey, generateSessionToken, hashKey, keyPolicy } from '@rift/shared';
import { type KeyRouteContext, writeAudit } from './guard';
import { type Sql } from './db';
import { HttpError, unauthorized } from './http';
import { type AgentKeyRow } from './views';

// Agent keys. A key (rk_) belongs to one agent, whatever spaces it works in. It mints session tokens (rst_), rotates
// itself, and renews its own expiry. Rotation gives the new key a fresh lifetime of the same length. Renewal moves this
// key's expiry and keeps its id and secret. Which spaces the agent may use, and with which role, is its memberships,
// checked on every file request (auth.ts): the agent works in a space only while it and its owner are both members there.

/** An agent key as the server holds it, with what the routes that use it need. */
export interface KeyRow {
  id: string;
  family_id: string;
  principal_id: string;
  created_by: string;
  lifetime_seconds: number;
  expires_at: Date;
  revoked_at: Date | null;
  replaced_at: Date | null;
  expired: boolean;
  /** Replaced, and still inside the overlap window. */
  replaced_recently: boolean;
}

export async function keyByToken(sql: Sql, token: string): Promise<KeyRow | null> {
  const [row] = await sql<KeyRow[]>`
    select k.id, k.family_id, k.principal_id, k.created_by,
           k.lifetime_seconds, k.expires_at, k.revoked_at, k.replaced_at,
           k.expires_at <= now() as expired,
           coalesce(k.replaced_at > now() - make_interval(secs => ${keyPolicy.rotationOverlapSeconds}), false) as replaced_recently
    from api_keys k
    where k.key_hash = ${hashKey(token)}
    limit 1`;
  return row ?? null;
}

/**
 * The key a route was given, if it still works. A key that was replaced more than the overlap ago is presented again:
 * that is reuse, so every key of its family is revoked and the attempt is audited. Membership is not checked here: a key
 * with no space still rotates and renews, and opens sessions that reach nothing (auth.ts checks every request).
 */
export async function liveKey(ctx: KeyRouteContext): Promise<KeyRow> {
  const key = await keyByToken(ctx.sql, ctx.token);
  if (!key) throw unauthorized('agent key is unknown');
  ctx.signedIn({ principalId: key.principal_id, keyId: key.id });
  if (key.revoked_at) throw unauthorized('agent key is revoked');
  if (key.expired) throw unauthorized('agent key has expired; the agent\'s owner renews it with: rift agent renew KEY_ID');
  if (key.replaced_at && !key.replaced_recently) await revokeReuse(ctx.sql, key);
  return key;
}

async function revokeReuse(sql: Sql, key: KeyRow): Promise<never> {
  await revokeFamily(sql, key.family_id);
  await writeAudit({
    session: { principalId: key.principal_id, keyId: key.id },
    workspaceId: null,
    action: 'agent_key_reuse',
    audit: { target: null, detail: { family_id: key.family_id, key_id: key.id } },
    result: 'denied',
  });
  throw unauthorized('this key was rotated and then used again; every key made from it is revoked. Sign in to the agent again');
}

/** Ends every key of one family at once. Sessions made from them fail on their next request. */
export async function revokeFamily(sql: Sql, familyId: string): Promise<void> {
  await sql`update api_keys set revoked_at = now() where family_id = ${familyId} and revoked_at is null`;
}

/** A session token (rst_). It works in every space the agent is a member of. */
export async function startSession(sql: Sql, key: KeyRow): Promise<SessionResponse> {
  const token = generateSessionToken();
  await sql`
    insert into session_tokens (key_id, key_hash, expires_at)
    values (${key.id}, ${hashKey(token)}, now() + make_interval(secs => ${keyPolicy.sessionSeconds}))`;
  return { session_token: token, expires_in: keyPolicy.sessionSeconds };
}

/**
 * Replaces the key: the old one is closed (replaced_at) and a new one of the same family and lifetime is made,
 * expiring one lifetime from now. Only one rotation of a key can close it, so a second one finds it closed and gets
 * 409, revoking nothing.
 */
export async function rotateKey(sql: Sql, key: KeyRow): Promise<{ id: string; token: string; expires_at: Date }> {
  const id = randomUUID();
  const token = generateKey();
  return sql.begin(async (tx) => {
    const [closed] = await tx<{ id: string }[]>`
      update api_keys set replaced_at = now()
      where id = ${key.id} and replaced_at is null and revoked_at is null
      returning id`;
    if (!closed) throw new HttpError(409, 'conflict', 'this key was already rotated; use the new key');
    const [created] = await tx<{ expires_at: Date }[]>`
      insert into api_keys (id, family_id, key_hash, principal_id, lifetime_seconds, expires_at, created_by)
      values (${id}, ${key.family_id}, ${hashKey(token)}, ${key.principal_id},
              ${key.lifetime_seconds}, now() + make_interval(secs => ${key.lifetime_seconds}), ${key.created_by})
      returning expires_at`;
    return { id, token, expires_at: created!.expires_at };
  });
}

/** The agent's key as `createAgent` returns it. `token` is the secret, present only when this call made the key. */
export type NewAgent = Omit<AgentKeyRow, 'owner'> & { token: string | null };

/**
 * Puts an agent in a space. The name is the owner's: when the owner already has an agent of that name, it gains a
 * membership here and keeps the key it has (no secret is returned); otherwise the agent and its first key are made.
 * An owner whose agent has no key left (all revoked) gets a fresh one. The name must be free in the space whoever owns
 * it, 409: agents of one name would share the branch prefix agent/<name>/. The lock serialises two creates, so neither
 * can take the same name.
 */
export async function createAgent(
  sql: Sql,
  args: { workspaceId: string; ownerId: string; name: string; role: AgentRole; lifetimeSeconds: number },
): Promise<NewAgent> {
  return sql.begin(async (tx) => {
    await tx`lock table memberships in share row exclusive mode`;
    const [taken] = await tx`
      select 1 from memberships m join principals p on p.id = m.principal_id
      where m.workspace_id = ${args.workspaceId} and p.kind = 'agent' and p.name = ${args.name}
      limit 1`;
    if (taken) throw new HttpError(409, 'conflict', `an agent named ${args.name} already works in this space`);

    const [existing] = await tx<{ id: string }[]>`
      select id from principals where kind = 'agent' and owner_id = ${args.ownerId} and name = ${args.name}`;
    const agentId =
      existing?.id ??
      (await tx<{ id: string }[]>`insert into principals (kind, name, owner_id) values ('agent', ${args.name}, ${args.ownerId}) returning id`)[0]!.id;
    await tx`
      insert into memberships (workspace_id, principal_id, role, created_by)
      values (${args.workspaceId}, ${agentId}, ${args.role}, ${args.ownerId})`;

    const [kept] = await tx<{ id: string; expires_at: Date; revoked_at: null; created_at: Date }[]>`
      select id, expires_at, revoked_at, created_at from api_keys
      where principal_id = ${agentId} and revoked_at is null and replaced_at is null
      order by created_at desc limit 1`;
    if (kept) return { ...kept, principal_id: agentId, name: args.name, role: args.role, token: null };

    const id = randomUUID();
    const token = generateKey();
    const [key] = await tx<{ created_at: Date; expires_at: Date }[]>`
      insert into api_keys (id, family_id, key_hash, principal_id, lifetime_seconds, expires_at, created_by)
      values (${id}, ${id}, ${hashKey(token)}, ${agentId}, ${args.lifetimeSeconds},
              now() + make_interval(secs => ${args.lifetimeSeconds}), ${args.ownerId})
      returning created_at, expires_at`;
    return {
      id,
      principal_id: agentId,
      name: args.name,
      role: args.role,
      expires_at: key!.expires_at,
      revoked_at: null,
      created_at: key!.created_at,
      token,
    };
  });
}

/**
 * Moves a key's expiry to now plus a lifetime. The id and the secret stay. A requested lifetime is stored; otherwise
 * the key keeps its current `lifetime_seconds`. A revoked or replaced row is not updated.
 */
export async function extendKey(sql: Sql, id: string, requested?: number): Promise<Date> {
  const rows =
    requested === undefined
      ? await sql<{ expires_at: Date }[]>`
          update api_keys
          set expires_at = now() + make_interval(secs => lifetime_seconds)
          where id = ${id} and revoked_at is null and replaced_at is null
          returning expires_at`
      : await sql<{ expires_at: Date }[]>`
          update api_keys
          set lifetime_seconds = ${requested},
              expires_at = now() + make_interval(secs => ${requested})
          where id = ${id} and revoked_at is null and replaced_at is null
          returning expires_at`;
  const row = rows[0];
  if (!row) throw new HttpError(409, 'conflict', 'this key cannot be renewed');
  return row.expires_at;
}

/** A replaced key is never renewed. The caller renews the family's live key instead. */
export async function refuseReplaced(sql: Sql, familyId: string): Promise<never> {
  const [live] = await sql<{ id: string }[]>`
    select id from api_keys
    where family_id = ${familyId} and replaced_at is null and revoked_at is null
    limit 1`;
  throw new HttpError(409, 'conflict', live ? `this key was replaced; renew ${live.id}` : 'this key was replaced');
}

