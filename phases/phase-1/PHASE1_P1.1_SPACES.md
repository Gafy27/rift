# Spaces from the CLI

Status: draft (2026-11-21). Not reviewed.
Depends on: [v0 spec](../../vortex-simple-lakefs-spec.md), code at `main` `dcc1f66534fb`.

## What is wrong today

A space is created only by the bootstrap secret, or by the first email login of `AUTH_ADMIN_EMAIL`. Every `rk_` key belongs to one space, and the role lives on that key. One person cannot sign in once and then create or switch spaces.

Two bugs in `createWorkspace`:
- It inserts a new human principal for every space, so one email becomes several principals.
- It creates the lakeFS repository inside the Postgres transaction. A rollback after lakeFS succeeds leaves an orphan repository.

## What we build

One human principal per email. Signing in with an email code returns an **account key** (`rak_`). That key cannot touch files. It can create spaces, list the spaces that principal created, and mint **space keys** (`rk_`) for those spaces.

A space key is unchanged: one space, one role (`read`, `write`, or `admin`) stored on the key. File routes accept only space keys. Account routes accept only account keys.

There is no memberships table and no role apart from the key's role. To take access away, revoke the key.

## Rules

1. An account key is refused on `/v1/ws/...`.
2. A space key is refused on `/v1/spaces` and `/v1/account`.
3. Only a human gets an account key. An agent never creates a space.
4. A space key's role is the role. Nothing else caps or overrides it.
5. Creating a human key for an email that already exists reuses that principal.

## API

| Method | Path | Auth | Does |
|---|---|---|---|
| POST | `/v1/auth/email/start` | none | `workspace` is optional. Without it, the code is for the account. |
| POST | `/v1/auth/email/verify` | none | Without `workspace`, returns `rak_` if this email may sign in. With `workspace`, same as today. |
| GET | `/v1/account` | account key | id, name, email. |
| GET | `/v1/spaces` | account key | Spaces this principal created: slug, created_at. |
| POST | `/v1/spaces` | account key | `{ slug }`. Creates the space and returns an admin `rk_` once. |
| POST | `/v1/spaces/{slug}/keys` | account key | Mint an `rk_` for myself in a space I created. `{ role }`. |

`POST /v1/ws/{space}/keys` stays as it is, except a human email reuses the existing principal. `DELETE /keys/{id}` stays as it is.

Who may create spaces: the email is `AUTH_ADMIN_EMAIL`, or it is in `RIFT_SPACE_CREATORS` (comma-separated emails). No domain wildcards, no signup flag, no hourly limit.

## Creating a space

1. Check the slug (existing rules) and that this account may create spaces.
2. Insert the workspace with `created_by` set to the caller. Unique slug conflict is `409`.
3. Create the lakeFS repository and protect `main`.
4. Insert the admin space key and return it.
5. If step 3 fails, delete the workspace row and try to delete the repository. The caller retries the same request.

Storage path stays `s3://<bucket>/<slug>/`.

## CLI

```
rift login --email ADDR
rift space create SLUG
rift space list
rift space use SLUG
rift keys create --kind human --email E --role R [--space S]
rift keys create --kind agent --name N --role read|write|admin [--space S]
```

Space for a command: `--space`, then `RIFT_SPACE`, then the clone's `.rift/`, then `current_space`. Inside a clone, `--space` for a different space is an error.

Account key is stored as `<api>|@account`. Space keys stay `<api>|<slug>`. `rift space use` mints a space key with the account key when none is stored, and only if this account created the space.

## Out of scope

Deleting or renaming spaces, members, roles separate from keys, billing, quotas, a web UI, per-folder sharing.

## Done when

- Login without a space, then `rift space create demo-1`, then `rift ls` on that space works.
- An account key on a file route is 401. A space key on `/v1/spaces` is 401.
- A second space for the same email reuses the same principal.
- lakeFS down during create leaves no workspace row and no repository.
- An email that is not allowed to create spaces gets 403.
