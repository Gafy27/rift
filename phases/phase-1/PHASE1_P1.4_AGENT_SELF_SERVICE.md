# P1.4: Agents without an admin

Status: draft (2026-11-21). Not reviewed.
Amends: [P1.3](PHASE1_P1.3_AGENT_ALLOW_LIST.md) rules 3, 7, 8 and 9, the agents API table, and the done-when lines on rotation expiry and membership removal.
Depends on: P1.3 (deployed as `rift-api:6`).

## Problem

Under P1.3, only a space admin can create an agent, and no agent key lives longer than 30 days.

- `POST /v1/spaces/{slug}/agents` calls `requireMember(..., 'admin')`.
- A key lasts 1 to 30 days (`keyPolicy.agentKeyDefaultDays`, `agentKeyMaxDays`).
- `rotateKey` copies the old `expires_at` into the new row. Rotation replaces the secret but never moves the deadline.

So every agent stops working within 30 days (1 day by default), and only an admin can bring it back, by running `rift agent create` again.

## Decision

1. **Any member with `write` can create an agent, and they own it.** `principals.owner_id` already records the owner. Admins can still create agents.
2. **Rotation renews the lifetime.** The new key expires at `now() + lifetime_seconds`. `lifetime_seconds` is chosen at create time and copied on each rotation. An expired key cannot be rotated, so the holder rotates before it expires. After expiry, the owner renews the agent: it gets a new key with a fresh expiry, and keeps its name and membership.
3. **A removed agent cannot come back.** Removing an agent's membership revokes its keys in that space. Removing a person revokes the keys of agents they own in that space. Demotion does not revoke keys.
4. **An agent never has more access than its owner.** Effective role is the lower of the agent's membership role and the owner's membership role in the same space. If the owner has no membership, the request is `404`.

An admin can still list every agent in the space and remove any agent's membership.

## Rules (replace P1.3 rules 3, 7, 8, 9; add 11)

3. The caller needs role `write` or `admin`. The agent's role can be `read` or `write` and cannot be higher than the caller's. The caller becomes the owner. The call creates the membership if it is missing, then creates the key.
7. **Removing a membership revokes keys.** If an agent's membership is removed, its keys in that space are revoked. If a person's membership is removed, the keys of every agent they own in that space are revoked too. Demotion does not revoke anything. Rule 11 caps the agent's role.
8. Only the owner can revoke an agent's keys directly. The owner or a space admin can remove the agent's membership, and that also revokes its keys (rule 7). Whoever holds a key can rotate it.
9. **Lifetime.** Default 1 day, maximum 30 days, chosen at create time and stored as `api_keys.lifetime_seconds`. Rotation copies `lifetime_seconds` and sets `expires_at = now() + lifetime_seconds`.
11. **Owner bound.** On session mint, on rotation, and on every file request: `effective_role = least(agent_membership.role, owner_membership.role)`, with `read < write < admin`. If the owner has no membership in the space, the request gets `404` (`NOT_A_MEMBER`). If the owner has only `read`, a `write` agent is treated as `read`. Rotation runs this check before it closes the old key. A refusal rotates nothing and revokes nothing.

Rule 10 (reuse detection) is unchanged.

## Data model (`db/schema.sql`, idempotent)

```sql
alter table api_keys add column if not exists lifetime_seconds integer;

update api_keys k
set lifetime_seconds = greatest(1, extract(epoch from (root.expires_at - root.created_at))::integer)
from api_keys root
where root.id = k.family_id
  and k.lifetime_seconds is null
  and root.expires_at is not null;

-- Legacy keys with no expiry (old human rk_): one default lifetime from the deploy.
update api_keys
set expires_at = now() + make_interval(days => 1),
    lifetime_seconds = 86400
where lifetime_seconds is null;

alter table api_keys alter column lifetime_seconds set not null;
alter table api_keys alter column expires_at set not null;
```

After the migration, every key has an expiry and a lifetime, so the `coalesce(k.expires_at <= now(), false)` guards in `keyByToken` and `sessionOf`, and the `?? 'never'` in the CLI, become dead code. Delete them.

No new table. `principals.owner_id` is already required for agents.

## API

| Method | Path | Auth | Change |
|---|---|---|---|
| POST | `/v1/spaces/{slug}/agents` | `rak_`, space `write`+ | Was admin-only. The caller becomes the owner. `expires_in` is checked against `agentKeyMaxSeconds` as before and saved as `lifetime_seconds`. |
| GET | `/v1/spaces/{slug}/agents` | `rak_`, space `write`+ | An admin sees every agent. A write member sees only the agents they own. Each row gets `owner` (email). |
| POST | `/v1/spaces/{slug}/agents/{id}/renew` | `rak_`, space `write`+, the agent's owner | New. Gives an existing agent a new key (same name, same membership, role from the membership). `expires_in` as on create. The agent's other keys are left alone. A removed agent gets 404. |
| POST | `/v1/agent/rotate` | `rk_` | Checks membership and the owner bound first (rule 11). Returns a new `rk_` with `expires_at = now() + lifetime_seconds`. Rule 10 is unchanged. |
| DELETE | `/v1/spaces/{slug}/agents/{key_id}/membership` | `rak_`, space admin **or the agent's owner** | Was admin-only. Now also revokes the agent's keys in the space (rule 7). |
| DELETE | `/v1/spaces/{slug}/members/{email}` | `rak_`, space admin | Unchanged auth. Also revokes the keys of agents the removed person owns in that space (rule 7). |

`POST /v1/agent/session` and the file routes apply rule 11.

## Code

- `apps/api/app/v1/spaces/[slug]/agents/route.ts`: `requireMember(..., 'write')` on both POST and GET. On GET, add `and (${isAdmin} or p.owner_id = ${caller})`. Check the requested role against the caller's role with `roleAtLeast`.
- `apps/api/lib/agent-keys.ts`
  - `createAgent`: store `lifetime_seconds`. It takes `lifetimeSeconds` instead of `expiresAt`, and computes `expires_at` in the insert.
  - `rotateKey`: copy `lifetime_seconds`, set `expires_at = now() + make_interval(secs => lifetime_seconds)`. Add the column to `KeyRow` and `keyByToken`.
  - One `agentAccess(sql, key)` helper does the membership check plus rule 11, and returns the effective role or throws `404`. `startSession` and the rotate route both call it. The rotate route calls it before `rotateKey`.
- `apps/api/lib/members.ts`: `removeAgentMembership` revokes the agent's keys in the space, in the same transaction as the delete. Removing a member does the same for the agents that person owns in the space.
- `apps/api/lib/auth.ts` `sessionOf`: left join the owner's membership. If `p.owner_id` is set and the owner has no role, return 404. Otherwise `role = minRole(agent role, owner role)`, next to `roleAtLeast`.
- `apps/api/app/v1/spaces/[slug]/agents/[id]/membership/route.ts`: allow an admin, or the agent's owner.
- `packages/shared`: the GET agents view gains `owner`. `agentKeyExpiresAt` becomes `agentKeyLifetimeSeconds` where it is used, so expiry is computed in the SQL insert.
- **Delete:** the null-expiry guards, and the comment and error text that say rotation keeps the deadline.

## CLI

No new commands.

- `rift agent create` works for write members. The error when the caller has `read` says so.
- `rift agent list` shows the owner. A write member sees only their own agents.
- `rift key rotate` prints the new expiry.
- `rift agent renew KEY_ID [--expires-in 7d]` (owner only) prints a new key for the same agent, shown once.

## Deploy

Run the migration before the API image. The migration also revokes keys of agents that already have no membership in that space. Rebuild the bundled CLI (`apps/api/public/cli/rift.mjs`) with `RIFT_BUILD_COMMIT` set.

## Done when

- A member with `write` creates an agent. `principals.owner_id` is that member. A member with `read` gets `403`.
- A write member's `rift agent list` shows only their own agents. An admin's shows every agent, with owners.
- `rift key rotate` on a 1-day key returns a key that expires 1 day after the rotation. A key created with `--expires-in 7d` keeps a 7-day lifetime on every rotation. The old key works for 5 minutes. The reuse rules from P1.3 still pass.
- An expired key cannot rotate (`401`). The owner, without being admin, renews the agent with a new key; `rift agent create` with the same name stays `409`.
- Removing the agent's membership revokes its keys. The next rotate and session return `401`. Made again under the same name, the old key still fails.
- Removing the owner revokes the keys of agents they own in that space. Demoting the owner to `read` makes their `write` agent read-only on the next request (`403` on a write). Removing the owner without going through that revoke still returns `404` on the next request, and rotation changes nothing.
- The owner can remove their own agent's membership. Another write member gets `403`.
- An agent with role `admin` is still refused.
- After the migration, every key has `expires_at` and `lifetime_seconds`. No live key belongs to an agent with no membership.
