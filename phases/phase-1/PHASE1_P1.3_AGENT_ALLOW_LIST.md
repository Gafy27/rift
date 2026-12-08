# P1.3: Agent keys, one space each

Status: draft (2026-11-21). Not reviewed.
Amends: [P1.1](PHASE1_P1.1_SPACES.md) rules 3 and 4 for agents. Builds on [P1.2](PHASE1_P1.2_MEMBERSHIPS.md).
Depends on: P1.2 (memberships, and the access token a person uses to create agents).

## Decision

An agent that works in three spaces holds three keys. Each key is one space.

The key (`rk_`) is used only to get a session token. It is never sent on a file route. It lasts **1 day** by default and **30 days** at most, counted from the moment a person mints it. Rotation replaces the secret and keeps that same deadline. It adds no time.

The session token (`rst_`) lasts **30 minutes**. It is sent on every file request. The CLI renews the session before it expires. It does not rotate the key. Rotation is `rift key rotate`, called by whoever can store the new secret. A sandbox that only holds the key in memory does not rotate.

The role is the membership role. Writes are allowed only under `agent/<name>/`. Reads are allowed anywhere in the space that the membership allows. Writes to `main` are refused, as for every non-admin.

A person creates and revokes agent keys with a normal sign-in (P1.2). Automation never holds a human credential.

## Rules

1. An agent's role is `read` or `write`. `admin` is refused. The `enforce_agent_role` trigger applies to agent memberships too.
2. An agent never creates spaces, mints keys, or manages memberships.
3. The caller must be `admin` of the space. The call creates the membership if it is missing, then the key.
4. An agent's name is unique within a space, because the name is in its branch names (`agent/<name>/`).
5. The agent key is accepted only on `POST /v1/agent/session` and `POST /v1/agent/rotate`.
6. The session token is accepted only on `/v1/ws/{space}/...` for that key's space.
7. Each file request checks the session, the key, and the membership. A revoked or expired key fails the request. A replaced key is still accepted for 5 minutes. Removing the membership ends access on the next request.
8. Only the owner revokes the chain. A space admin removes the membership. The holder of the key may rotate it.
9. Lifetime: default 1 day, max 30 days (`KEY_LIFETIME_DAYS.agent`). The new key copies the old key's `expires_at`.
10. **Reuse.** During the 5 minutes, the old key can still open a session. A second rotate in that window returns `409` and revokes nothing. After the 5 minutes, presenting the replaced key revokes every key in its chain and writes an `agent_key_reuse` audit row.

## Sync-policy integration gate

The retired P5.3 proposal (`phases/phase-5/history/`) allowed any-branch-except-main writes, which conflicts with the `agent/<name>/` prefix rule above. The P7 sync revision neither chooses nor widens. Canonical gate: P7.2 open gate 1. Verify deployed enforcement and owner intent before changing authorization. Do not present no-main protection as per-agent isolation.

## Data model (`db/schema.sql`, idempotent)

```sql
alter table api_keys add column if not exists family_id uuid;
alter table api_keys add column if not exists replaced_at timestamptz;

create table if not exists session_tokens (
  id uuid primary key default gen_random_uuid(),
  key_id uuid not null references api_keys(id),
  key_hash bytea unique not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
```

The agent key is an `api_keys` row. It already has one `workspace_id`. `family_id` is the first key's id, copied on rotation. `api_keys.role` is set from the create request so the existing trigger still rejects `admin`. Access checks do not read it.

## API

| Method | Path | Auth | Does |
|---|---|---|---|
| POST | `/v1/spaces/{slug}/agents` | `rak_`, space admin | `{ name, role, expires_in? }`. Creates the agent if needed, the membership, and the key. Returns `rk_` once. |
| GET | `/v1/spaces/{slug}/agents` | `rak_`, space admin | Agent keys in the space: name, role, expiry. |
| POST | `/v1/agent/session` | `rk_` | Returns `{ session_token: rst_, expires_in: 1800 }`. Rule 7. |
| POST | `/v1/agent/rotate` | `rk_` | Returns a new `rk_` with the same `expires_at` and `family_id`. Sets `replaced_at` on the old key. Rules 9 and 10. |
| DELETE | `/v1/spaces/{slug}/agents/{key_id}` | `rak_`, key owner | Revokes every key in the chain. |
| DELETE | `/v1/spaces/{slug}/agents/{key_id}/membership` | `rak_`, space admin | Removes the agent's membership in the space. Its keys and sessions there fail on the next request. Keys are not revoked. Rule 8. |
| `/v1/ws/{space}/...` | `rst_` | File routes. Rule 7. |

## CLI

```
rift agent create --space S --name N --role read|write [--expires-in 7d]
rift agent login --space S --key-stdin
rift agent login --space S --key-file PATH
rift key rotate
rift agent list
rift agent remove KEY_ID
rift key revoke KEY_ID
rift whoami
```

The CLI stores the agent key in the keychain or a 600-mode file when `rift key rotate` is run, and only then. Login and session renewal do not rotate. The session token stays in memory. `--key-stdin` and `--key-file` keep the key out of argv and shell history. `rift whoami` shows the principal, space, role, branch prefix, key expiry, and session expiry.

## Delete

`rift keys create --kind` is removed. An agent is created with `rift agent create`. A human has no `rk_` key (P1.2).

Delete the flag and the field it sends:

- `--kind` in `packages/cli/src/cli/auth.ts` (`keysCreate`) and the usage line in `packages/cli/src/main.ts`
- `kind` on `createKeyRequest` (`newPrincipalKey` in `packages/shared/src/schemas.ts`)
- the `body.kind` branch in `apps/api/app/v1/ws/[workspace]/keys/route.ts`

`principals.kind` stays. A human and an agent are still different.

## Out of scope

One key across several spaces, per-path scopes below `agent/<name>/`, agent-to-agent delegation, agents that create spaces, a web UI.

## Done when

- An agent key for space A writes under `agent/<name>/`. A write to `main` returns `403`. The same session on space B returns `404`.
- A session token works for 30 minutes. The CLI renews it while the key is valid.
- `rift key rotate` returns a new key with the same expiry as the old one. The old key works for 5 minutes. A second rotate in that window returns `409`, and the new key still works.
- Presenting the replaced key after those 5 minutes revokes the chain. The new key then fails. An `agent_key_reuse` audit row exists.
- `rift agent login` does not rotate the key.
- The agent key on a file route returns `401`. A session token on `/v1/spaces` returns `401`.
- Revoking the key, or removing the membership, makes the next file request fail.
- `rift agent login --key-stdin` stores the key, and the key never appears in process arguments or shell history.
- `rift keys create --kind` is not a command. `POST /v1/ws/{space}/keys` with `kind` returns `400`.
- Creating an agent with role `admin` returns `400`.
- A second agent named `research-bot` in a space that already has one returns `409`.
