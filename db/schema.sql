-- Rift app schema (Neon Postgres, `public` schema of the Rift database).
-- Source of truth: vortex-simple-lakefs-spec.md section 5, plus pending_uploads.
-- Idempotent: safe to run on every deploy via `npm run db:migrate -w @rift/api`.

create extension if not exists pgcrypto;

create table if not exists principals (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('human', 'agent')),
  name text not null,
  email text,                                   -- humans only
  owner_id uuid references principals(id),      -- required for agents
  created_at timestamptz not null default now(),
  check ((kind = 'agent') = (owner_id is not null)),
  check (kind = 'human' or email is null)
);

create table if not exists workspaces (
  id uuid primary key default gen_random_uuid(),
  slug text unique not null,                    -- also the lakeFS repo name
  created_by uuid not null references principals(id),
  created_at timestamptz not null default now()
);

-- An agent key belongs to the agent, not to a space. Which spaces it opens, and with which role, is the agent's
-- memberships (checked on every request). Keys made before that had a space and a role: the two drops below end that.
create table if not exists api_keys (
  id uuid primary key default gen_random_uuid(),
  key_hash bytea unique not null,               -- SHA-256 of the rk_ token
  principal_id uuid not null references principals(id),
  expires_at timestamptz,
  revoked_at timestamptz,
  created_by uuid not null references principals(id),
  created_at timestamptz not null default now()
);
create index if not exists api_keys_principal_idx on api_keys (principal_id);
-- The role check moved to memberships (below), so this trigger would read a column that no longer exists.
drop trigger if exists api_keys_agent_role on api_keys;
alter table api_keys drop column if exists workspace_id;
alter table api_keys drop column if exists role;

-- A rotation makes a key that shares its family_id (the first key's id).
-- replaced_at marks the key a rotation replaced: it still opens sessions for a few minutes, after which presenting
-- it again revokes the whole family.
-- lifetime_seconds is how long each key of the family lives from when it is made (P1.4). scripts/migrate.ts fills it
-- in and makes both it and expires_at not null, since it needs the default lifetime from keyPolicy.
alter table api_keys add column if not exists family_id uuid;
alter table api_keys add column if not exists replaced_at timestamptz;
alter table api_keys add column if not exists lifetime_seconds integer;
update api_keys set family_id = id where family_id is null;

-- A session token (rst_) is what every file request sends. It is minted from an agent key and lasts minutes, not days.
create table if not exists session_tokens (
  id uuid primary key default gen_random_uuid(),
  key_id uuid not null references api_keys(id),
  key_hash bytea unique not null,               -- SHA-256 of the rst_ token
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index if not exists session_tokens_key_idx on session_tokens (key_id);

-- Defence in depth: the API also refuses this, but the database must never
-- hold an agent membership with the admin role.
create or replace function enforce_agent_role() returns trigger
language plpgsql as $$
begin
  if new.role = 'admin' and exists (
    select 1 from principals p where p.id = new.principal_id and p.kind = 'agent'
  ) then
    raise exception 'agents cannot hold the admin role';
  end if;
  return new;
end;
$$;


create table if not exists audit_log (
  id bigserial primary key,
  at timestamptz not null default now(),
  principal_id uuid,
  key_id uuid,
  workspace_id uuid,
  action text not null,                         -- e.g. commit, merge, upload_url
  target text,                                  -- branch/path/ref
  result text not null check (result in ('ok', 'denied', 'error')),
  detail jsonb
);
create index if not exists audit_log_workspace_idx on audit_log (workspace_id, at desc);

-- Server-side memory of presigned uploads. The client never supplies the S3
-- physical address on /link; it names an upload_id (this row's id), and the API
-- looks the address up here for that row only.
create table if not exists pending_uploads (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id),
  principal_id uuid not null references principals(id),
  branch text not null,
  path text not null,
  physical_address text not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
-- Uploads are found by id now, not by path. The by-path index is no longer used.
drop index if exists pending_uploads_lookup_idx;

-- Browser sign-in (rift login). The CLI picks `state` and listens on a loopback `callback`. Google's OAuth
-- state is `nonce`, kept for 10 minutes and accepted once. An address with no Google account gets a 6-digit
-- code instead: only its hash is stored, and it expires. A one-time handoff is then sent to the callback.
create table if not exists browser_logins (
  id uuid primary key default gen_random_uuid(),
  email text,                                    -- lowercased; null until Google verifies the address
  state text not null,
  callback text not null,                        -- loopback URL of the CLI, see isLoopbackCallback
  nonce text,                                    -- OAuth state; null for an emailed code or a remembered confirm
  expires_at timestamptz not null,               -- Google's state expires 10 minutes after the button
  link_hash text,                                -- SHA-256 of the emailed code; null for Google
  link_expires_at timestamptz,                   -- the emailed code expires; null for Google
  code_failures int not null default 0,          -- wrong codes typed for this row
  link_used_at timestamptz,                      -- set when the callback or the code is claimed
  handoff_hash text unique,
  handoff_expires_at timestamptz,
  handoff_used_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists browser_logins_email_idx on browser_logins (email, created_at desc);
alter table browser_logins add column if not exists nonce text;
alter table browser_logins add column if not exists expires_at timestamptz;
update browser_logins set expires_at = now() where expires_at is null;
alter table browser_logins alter column expires_at set not null;
alter table browser_logins alter column email drop not null;
alter table browser_logins add column if not exists link_hash text;
alter table browser_logins add column if not exists link_expires_at timestamptz;
alter table browser_logins alter column link_expires_at drop not null;
alter table browser_logins add column if not exists code_failures int not null default 0;
create unique index if not exists browser_logins_nonce_uq on browser_logins (nonce);
create unique index if not exists browser_logins_link_hash_uq on browser_logins (link_hash);

-- A browser that finished Google sign-in keeps this session, so later sign-ins need one click. Only a SHA-256 digest is stored.
create table if not exists browser_sessions (
  id uuid primary key default gen_random_uuid(),
  email text not null,                          -- lowercased
  token_hash text unique not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index if not exists browser_sessions_email_idx on browser_sessions (email);

-- Who may create spaces ('creator') and who may manage this list ('admin'). Granted with `rift access grant`.
create table if not exists account_access (
  email text primary key,                       -- lowercased
  role text not null check (role in ('admin', 'creator')),
  granted_by text,                              -- email of the admin who granted it; null for the bootstrap admin
  created_at timestamptz not null default now()
);

-- Email login codes are gone: the browser sign-in replaces them.
drop table if exists login_codes;

-- Who may use a space, and with which role. What a person may do in a space comes from this row, checked on every
-- request. Removing the row ends access at once; no token is revoked. Agents are members too: an agent's key opens the spaces it is a member of.
create table if not exists memberships (
  workspace_id uuid not null references workspaces(id),
  principal_id uuid not null references principals(id),
  role text not null check (role in ('read', 'write', 'admin')),
  created_by uuid not null references principals(id),
  created_at timestamptz not null default now(),
  primary key (workspace_id, principal_id)
);
create index if not exists memberships_principal_idx on memberships (principal_id);

-- An agent's role is read or write, in its membership too (P1.3 rule 1).
drop trigger if exists memberships_agent_role on memberships;
create trigger memberships_agent_role
  before insert or update on memberships
  for each row execute function enforce_agent_role();

-- The refresh token (rrt_) of one browser sign-in. It lasts as long as the browser session that confirmed the
-- sign-in: deleting the session deletes this row (cascade), which ends every access token minted from it.
create table if not exists refresh_tokens (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references browser_sessions(id) on delete cascade,
  principal_id uuid not null references principals(id),
  key_hash bytea unique not null,               -- SHA-256 of the rrt_ token
  expires_at timestamptz not null,
  revoked_at timestamptz,                       -- set by logout
  created_at timestamptz not null default now()
);

-- Account keys are access tokens (rak_), valid for 12 hours. They reach the account routes and, through
-- memberships, the file routes. A token minted from a refresh token points at it, so logout can end them.
create table if not exists account_keys (
  id uuid primary key default gen_random_uuid(),
  key_hash bytea unique not null,               -- SHA-256 of the rak_ token
  principal_id uuid not null references principals(id),
  expires_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists account_keys_principal_idx on account_keys (principal_id);
alter table account_keys add column if not exists
  refresh_token_id uuid references refresh_tokens(id) on delete cascade;

-- The browser session behind each handoff, so the CLI's exchange can mint its refresh token. Deleting the session
-- clears session_id, and the exchange then refuses.
alter table browser_logins add column if not exists
  session_id uuid references browser_sessions(id) on delete set null;

-- One human per email. Created by apps/api/scripts/migrate.ts after duplicates are merged.
