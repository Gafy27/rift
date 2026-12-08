# P1.2: Memberships, and one login for every space

Status: draft (2026-11-21). Not reviewed.
Amends: [P1.1](PHASE1_P1.1_SPACES.md) rules 1, 2, 4 and "There is no memberships table". P1.1 stays as written until this is BINDING.
Depends on: P1.1 (`POST /v1/spaces`) and the browser sign-in that is already built (`rift login`, `browser_sessions`).

## Decision

A human has **no long-lived key**. `rift login` gives the CLI two credentials:

- an **access token** (`rak_`), valid **12 hours**, sent on every request, and
- a **refresh token** (`rrt_`), kept in the OS keychain, used only to get a new access token.

The refresh token lives as long as the browser session that confirmed the login (30 days, absolute). When it runs out, `rift login` again: the browser shows "Sign in as X?" and sends no email.

What the person may do in a space comes from a **membership** row: (space, principal, role), checked on every request. The token says who you are. The membership says what you may do.

Removing a membership ends access to that space on the next request. No token is revoked. A stolen access token works for at most 12 hours. Revoking the browser session, or the person's `account_access` grant, revokes the refresh token. The person never copies a key. Scripts that run without a person are agents (P1.3).

## What changes from P1.1

- P1.1 rule 1 (account key refused on `/v1/ws/...`) is **removed**. The access token is accepted on file routes, and the membership decides.
- P1.1 rule 2 (space key refused on account routes) stays for agent keys. Humans have no space keys.
- P1.1 rule 4 ("a space key's role is the role") becomes: a human's role in a space is the membership role.
- Humans stop getting `rk_` keys. `rift space use` no longer mints one; it only sets the current space.

## Data model (`db/schema.sql`, idempotent)

```sql
create table if not exists memberships (
  workspace_id uuid not null references workspaces(id),
  principal_id uuid not null references principals(id),
  role text not null check (role in ('read', 'write', 'admin')),
  created_by uuid not null references principals(id),
  created_at timestamptz not null default now(),
  primary key (workspace_id, principal_id)
);

create table if not exists refresh_tokens (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references browser_sessions(id),
  principal_id uuid not null references principals(id),
  key_hash bytea unique not null,
  expires_at timestamptz not null,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);
```

- Access tokens are rows in `account_keys` with `expires_at = now + 12h`.
- `memberships` has only `kind = 'human'` principals in this phase. P1.3 adds agent rows.
- Backfill, once: for each (workspace, human principal) with an active `api_keys` row, insert a membership with the highest active key role. Existing `rk_` keys keep working until they expire or are revoked.
- Existing `account_keys` rows have no refresh token. Set `expires_at = least(expires_at, now() + interval '12 hours')`. When that token expires, the holder runs `rift login` again.

## Rules

1. A human's role in space S is the role on their membership in S. No membership means no access.
2. A non-member gets `404` on `/v1/ws/{space}/...`.
3. A space's creator gets an `admin` membership in the same transaction that creates the space.
4. Only a member with `admin` may add, change, or remove memberships in that space.
5. A space always keeps at least one `admin`. Removing or demoting the last one returns `409`.
6. Sign-in is allowed for an email when it has a membership in any space, or a row in `account_access`. Adding a member for an email that has never signed in creates the human principal (one per lowercase email).
7. Who may create spaces is unchanged: a row in `account_access` with role `creator` or `admin`.
8. `POST /v1/auth/refresh` returns a new access token. The refresh token stays until it expires, logout, or the browser session / `account_access` grant is revoked.
9. A `401` with `token_expired` makes the CLI refresh once and retry the request once.
10. Access tokens are checked against `expires_at` and `revoked_at` on every request.

## API

| Method | Path | Auth | Does |
|---|---|---|---|
| POST | `/v1/auth/browser/exchange` | none | The browser sign-in already built. Returns `{ access_token: rak_, expires_in: 43200, refresh_token: rrt_ }`. Rule 6 applies. |
| POST | `/v1/auth/refresh` | `refresh_token` in body | Rule 8. Returns a new `rak_` and `expires_in`. |
| POST | `/v1/auth/logout` | `rak_` | Revokes this login's refresh token. |
| GET | `/v1/spaces` | `rak_` | Spaces with a membership: slug, role, created_at. |
| POST | `/v1/spaces` | `rak_` | Creates the space, adds the caller as `admin`. Returns the space. No key. |
| GET | `/v1/spaces/{slug}/members` | `rak_` member | Members: email, role, kind. |
| POST | `/v1/spaces/{slug}/members` | `rak_` admin | `{ email, role }`. Creates the human principal if needed, then the membership. |
| PATCH | `/v1/spaces/{slug}/members/{email}` | `rak_` admin | `{ role }`. Rule 5 applies. |
| DELETE | `/v1/spaces/{slug}/members/{email}` | `rak_` admin | Deletes the row. Rule 5 applies. |
| `/v1/ws/{space}/...` | `rak_` member | Every file route. Role checked from the membership, using the existing role matrix. |

`POST /v1/ws/{space}/keys` with `kind: human` returns `400`. Agent keys are P1.3.

The lakeFS repository and storage path rules from P1.1 are unchanged.

## CLI

```
rift login --email ADDR              # browser sign-in
rift logout
rift space create SLUG
rift space list
rift space use SLUG
rift members list [--space S]
rift members add EMAIL --role R [--space S]
rift members set-role EMAIL --role R [--space S]
rift members remove EMAIL [--space S]
```

Space for a command: `--space`, then `RIFT_SPACE`, then the clone's `.rift/`, then `current_space`.

`rrt_` is stored with the same keychain or 600-mode file rule as `rk_`. It never goes in a clone.

## Out of scope

Groups or teams, per-folder or per-branch roles, deleting or renaming spaces, billing, a web UI, agent keys (P1.3), device-code login (`rift login --device`), a device list with per-device revoke.

## Done when

- One login lists two spaces with `rift space list`, and `rift ls` works in each without a second login.
- An expired access token is refreshed and the command succeeds.
- Revoking the browser session (or the `account_access` grant) makes the next refresh fail, and `rift login` asks for a browser sign-in.
- `rift logout` makes the stored `rrt_` and `rak_` fail on the next request.
- `rift members remove` on space B: the next request to B returns `404`. Space A still works.
- A member with role `read` gets `403` on `upload_url`.
- Removing or demoting the last admin returns `409`.
- A non-member gets `404` on `/v1/ws/{space}/ls`.
- `POST /v1/spaces` by an email without `account_access` returns `403`.
- The backfill leaves every human who had an active `rk_` with exactly one membership per space.
