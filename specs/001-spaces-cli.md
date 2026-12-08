# 001: Spaces from the CLI

Status: DRAFT by navier, 2026-11-20, written against `main` at `dcc1f66534fb`. Not reviewed, not implemented, not tested.

## 1. Problem

Today a person can't create a space from the CLI. A space (the API calls it a workspace) is created only in two ways:
- the bootstrap endpoint, with `RIFT_BOOTSTRAP_SECRET`;
- the first email login of `AUTH_ADMIN_EMAIL` to a slug that doesn't exist yet (`lib/login.ts` and `eligibility`).

Every rk_ key is tied to exactly one workspace (`api_keys.workspace_id`). So one person can't sign in once and then create, list and switch between their spaces. They need a separate login for each space, and only one email can create spaces at all.

Code issues found while reading:
- `createWorkspace` inserts a **new** human principal for every workspace it creates, so the same email turns into several unrelated principals.
- `createWorkspace` creates the lakeFS repository inside the Postgres transaction. If the transaction rolls back after lakeFS succeeds, the lakeFS repository is left behind and its slug can't be reused.
- The storage namespace is `s3://bucket/<slug>/`. Deleting a space and creating it again under the same slug would land on the old data.

## 2. Goal

1. A human signs in once (email code) and gets an **account key**.
2. With it, from the CLI, they can:
   - create a space,
   - list their spaces,
   - switch the CLI to a space,
   - and create keys for people and agents in spaces they administer.
3. All file work still uses **space keys** (today's rk_ keys), each scoped to exactly one space. That keeps least privilege: a leaked space key or agent key reaches one space only.
4. Agents never get account keys and can't create spaces.

Out of scope: billing, quotas beyond a simple per-account limit, deleting spaces (see Q4), renaming spaces, a web UI.

## 3. Concepts

| Term | Meaning |
|---|---|
| Account | A human principal, unique by lowercase email. One per person, shared across spaces. |
| Space | Today's `workspaces` row plus its lakeFS repository. |
| Membership | (space, principal, role). The source of truth for what someone may do in a space. |
| Account key | `rak_...`. Human only. Can manage spaces and mint space keys. **Can't read or write files.** |
| Space key | `rk_...` (unchanged). One space, one role, used for all file operations. |

Role rule: a space key's role can never be higher than the principal's membership role in that space. Downgrading or removing a membership limits or kills that member's existing space keys on the next request (no cache).

## 4. Data model changes (`db/schema.sql`, idempotent)

```sql
-- One human per email.
create unique index if not exists principals_human_email_uq
  on principals (lower(email)) where kind = 'human';

-- Spaces get a lifecycle state and an immutable storage id.
alter table workspaces add column if not exists status text not null default 'ready'
  check (status in ('creating','ready','failed','deleted'));
alter table workspaces add column if not exists storage_id uuid not null default gen_random_uuid();

create table if not exists memberships (
  workspace_id uuid not null references workspaces(id),
  principal_id uuid not null references principals(id),
  role text not null check (role in ('read','write','admin')),
  created_by uuid not null references principals(id),
  created_at timestamptz not null default now(),
  removed_at timestamptz,
  primary key (workspace_id, principal_id)
);
-- Trigger: agents never get membership role 'admin' (same as enforce_agent_role on api_keys).

-- Account keys: humans only, no workspace.
create table if not exists account_keys (
  id uuid primary key default gen_random_uuid(),
  key_hash bytea unique not null,
  principal_id uuid not null references principals(id),
  expires_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);
-- Trigger: principal must be kind 'human'.

-- Agent names must be unique within a space, because they appear in branch names (agent/<name>/...).
-- Enforce in the API: no two agent members of one space share a name.
```

Migration of existing data (one-time script, `apps/api/scripts/migrate-memberships.ts`):
1. For each (workspace, principal) that has active api_keys, insert a membership with the highest active key role.
2. Merge duplicate human principals that share an email:
   - keep the oldest,
   - repoint `api_keys`, `memberships`, `principals.owner_id`, `workspaces.created_by` and `api_keys.created_by`,
   - leave `audit_log` unchanged and record the old-to-new id map in it.
3. Set `storage_id` for existing spaces, but keep their current namespace `s3://bucket/<slug>/`, since data already lives there. Only new spaces use the new layout in section 6.

Authentication change in `lib/auth.ts` for space keys: join `memberships` and reject if the membership is missing or removed. The effective role is `least(key.role, membership.role)`.

## 5. API

New routes, outside `/v1/ws/{workspace}`:

| Method | Path | Auth | Does |
|---|---|---|---|
| POST | `/v1/auth/email/start` | none | Changed: `workspace` becomes optional. Without it, the code signs in to the account. |
| POST | `/v1/auth/email/verify` | none | Changed: without `workspace`, returns an account key `rak_` (account must exist, or self-signup allowed, see 7). With `workspace`, behaves as today. |
| GET | `/v1/account` | account key | Who am I: id, name, email, limits. |
| GET | `/v1/spaces` | account key | Spaces where I have an active membership: slug, role, status, created_at. |
| POST | `/v1/spaces` | account key | Create a space `{ slug }`, see 6. Returns the space plus a new admin space key (shown once). |
| POST | `/v1/spaces/{slug}/keys` | account key | Mint a space key for **myself** `{ role?, expires_in? }`. Role defaults to my membership role and can't exceed it. |
| POST | `/v1/account/keys/revoke` | account key | Revoke my account key (logout everywhere is a later item). |

Existing routes inside `/v1/ws/{workspace}` change:
- `POST /keys` (admin space key or account key with admin membership): creates the principal if needed, **creates the membership**, then the key.
  - Humans are found by email. If one already exists, the membership is added to that account instead of creating a duplicate.
  - Agents get `owner_id` set to the caller and need an agent name that's unique in the space.
- `DELETE /keys/{id}` is unchanged.
- New `PATCH /members/{principal_id}` `{ role }` and `DELETE /members/{principal_id}` (human admin only). Removing a membership revokes that member's space keys in the same transaction.
- New `GET /members` (admin).

The existing `require()` and the policy decide permissions. Account-key routes use a new `accountRoute()` wrapper (like `workspaceRoute`) that writes `audit_log` rows with `workspace_id` set when the route targets a space.

Account keys are refused on every `/v1/ws/...` file route with `401 "use a space key"`. Space keys are refused on `/v1/spaces` and `/v1/account` with 401.

## 6. Creating a space (server)

`POST /v1/spaces { slug }`:
1. Validate the slug with the existing `workspaceSlug` schema. It's also the lakeFS repository name, so 3 to 63 characters of lowercase letters, digits and `-`. Reject reserved names: `admin`, `api`, `www`, `s3`, `rift`, `system`, `internal`.
2. Check the caller may create spaces (7) and is under their limit (default 10 spaces owned).
3. **Transaction A:** insert `workspaces(status='creating', created_by=caller)` and a membership with role admin. A unique conflict on the slug returns `409 "that space name is taken"`, the same answer even for deleted spaces.
4. **Outside any transaction:**
   - `lakefs.createRepository(slug, 's3://<bucket>/spaces/<storage_id>/', 'main')`
5. **Transaction B:** set `status='ready'` and insert the admin space key.
6. If step 4 fails: set `status='failed'`, try to delete the lakeFS repository, and return 502 with a retry hint. A later `POST /v1/spaces { slug }` by the same caller on a `failed` space retries steps 4 and 5.
7. Requests to a space whose status isn't `ready` return `409 "space is not ready"`.

Because the storage namespace uses `storage_id` instead of the slug, a slug can later be freed (Q4) without reusing old data.

## 7. Who can create spaces

Configured with `RIFT_SPACE_CREATORS`, a comma-separated list of emails and `@domain` entries. Examples are `gabriel@...` and `@rift.gripe`.
- An account email matching the list may create spaces.
- `AUTH_ADMIN_EMAIL` keeps working and is treated as part of the list, for backwards compatibility.
- Self-signup: if `RIFT_ALLOW_SIGNUP=true`, any email that verifies a code gets an account. It still can't create spaces unless it's on the list. With signup off (the default), an account-only login works only for an email that already has a membership somewhere or is on the creators list.
- Agents can never create spaces. Account keys are humans only, enforced by both the trigger and the API.

## 8. CLI

Words: the CLI says **space**. `--workspace` stays as a hidden alias of `--space`.

```
rift login --email ADDR                 # account login: emails a code, stores rak_ key for this API
rift login --email ADDR --space SLUG    # as today: space key only
rift login [--space SLUG]               # paste a key: rak_ goes to account slot, rk_ to the space slot
rift whoami                             # account (if signed in) + current space, role, key expiry

rift space create SLUG                  # create, store the admin space key, make it current
rift space list                         # slug, my role, status, * marks current
rift space use SLUG                     # make current; mint a space key with the account key if none stored
rift space members                      # admin: list members and roles
rift space set-role PRINCIPAL ROLE      # admin
rift space remove PRINCIPAL             # admin; revokes their keys

rift keys create --kind human --email E --role R [--space S] [--expires-in 30d]
rift keys create --kind agent --name N --role read|write [--space S] [--expires-in 30d]
rift keys list [--space S]
rift keys revoke KEY_ID [--space S]
```

Space selection order for every command: `--space`, then `RIFT_SPACE`, then the clone's `.rift/` state, then `current_space` in `~/.config/rift/config.json`. Inside a clone, the clone's space wins over `current_space`, so `rift space use` never retargets an existing clone. If `--space` points at a different space than the clone, the command exits with an error.

Key storage, extending `config.ts`:
- account key in the keychain account `<api>|@account`, or the 0600 file entry;
- space keys stay under `<api>|<slug>`;
- `RIFT_KEY` still wins over everything. If it's an `rk_` key, it fixes the space to that key's space, and `--space` naming another space fails.

`rift keys create` uses the space key if it's an admin key. Otherwise it uses the account key with the caller's admin membership. It prints the new key once, with the same warning as today about not committing it.

Agents: an agent only ever has `rk_` space keys. `rift space create` and `rift space list` with only an `rk_` key print "space management needs a human account; sign in with rift login --email".

## 9. Security rules (checked by tests)

1. An account key can't call any file route (tree, stat, download-url, upload-url, link, commit, merge and the rest).
2. A space key works only in its own space, unchanged.
3. Effective role is `min(key role, membership role)`, checked on every request with no cache. Removing a membership kills that member's keys on the next request.
4. Agents never get `rak_` keys, `admin` memberships or the ability to create spaces.
5. Minting a space key for yourself never raises your role above your membership.
6. `POST /keys` for a human with an existing account adds a membership and never creates a duplicate principal.
7. All new routes write audit rows, including denied requests.
8. Rate limits: `POST /v1/spaces` at 5 per hour per account, plus the existing login-code limits.

## 10. Implementation order

1. Schema plus migration script (memberships, unique human email, `account_keys`, workspace status and `storage_id`), with tests on a copy of the production data shape.
2. Auth changes: membership join and effective role in `authenticate()`, plus a new `authenticateAccount()`.
3. `createSpace()` replacing `createWorkspace()` with the two-transaction flow, used by `/v1/spaces`, the email first-login path and bootstrap.
4. Account routes, then member routes, then the `/keys` membership changes.
5. CLI: config slots, `login` variants, `space *` commands, `--space` resolution, `keys` changes.
6. Acceptance script additions (section 11), run locally against MinIO and then the deployed stack.

## 11. Acceptance tests

- A1. `rift login --email` without a space, followed by `rift space create demo-1`, creates the lakeFS repository. `main` is protected by the API policy. `rift space list` shows `demo-1 admin ready`, and `rift ls main:` works.
- A2. Creating a slug that's taken or reserved returns 409 or 400. The 11th space over the limit returns 403.
- A3. If lakeFS fails during create (stop it), the space is `failed` and the slug isn't usable. A retry after restarting lakeFS succeeds. There are no orphan repositories.
- A4. An email not on `RIFT_SPACE_CREATORS` gets 403 from `POST /v1/spaces`, and signup is off by default.
- A5. Calling `/v1/ws/demo-1/tree` with an account key returns 401. Calling `/v1/spaces` with a space key returns 401.
- A6. The admin creates an agent key with `rift keys create --kind agent --name bot --role write --space demo-1`. The agent can push to `agent/bot/x`, and gets 403 in any other space.
- A7. The admin adds an existing human by email to a second space. Only one principal row exists for that email, with two memberships.
- A8. A key minted by a member whose role was then lowered to read gets 403 on the next upload-url request.
- A9. Removing a member revokes their keys in the same transaction, and their next request returns 401.
- A10. An agent principal can't get an account key, even by inserting directly into the database (the trigger rejects it).
- A11. After the migration, existing keys (including `navier` and `instinct` in `rift-code`) keep working with the same roles.
- A12. Every new route leaves an audit row, including denied ones.

## 12. Open questions for Gabriel

- Q1. Who may create spaces: only the `RIFT_SPACE_CREATORS` list, or anyone who signs up? The draft is the list only, with signup off.
- Q2. The account-key lifetime: never expires (like space keys today), or 90 days with `rift login` renewing it?
- Q3. Can the same agent principal hold keys in several spaces, or is each agent tied to one space? The draft allows several (the owner must be admin in each), with agent names unique within each space.
- Q4. Deleting spaces: out of scope here. With `storage_id` it can be added later without slug or data reuse problems.
- Q5. Rename `workspace` to `space` in the API and database too, or keep the CLI-only rename? The draft is CLI only for now.
