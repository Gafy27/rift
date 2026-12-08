# Rift (simple) — build spec for an agent

Status: DRAFT. Nothing here is binding until Gabriel approves it.
Audience: a coding agent implementing Rift v0. Read fully before writing code. (Formerly called Vortex.)

## 1. Goal

A git-style versioned file store for humans and AI agents. Every principal (human or agent) has its own identity and API key, works on branches, commits, pulls, and merges. Keep it small: one API, one CLI, lakeFS underneath.

## 2. Stack (decided)

| Piece | Choice | Role |
|---|---|---|
| Versioning engine | lakeFS (open source), self-hosted on AWS | Repos, branches, commits, diff, merge, revert |
| Object storage | AWS S3, same account and region as lakeFS | File bytes. One dedicated bucket. |
| Database | Neon Postgres, same AWS region | lakeFS metadata DB + Rift app tables |
| API | HTTPS + JSON (or Connect RPC) | The only thing clients talk to |
| CLI | `rift`, git-style | Human and agent client |

Region: put lakeFS, S3 bucket and Neon in the same region (e.g. `us-east-1`).
Storage note: S3 only.

Out of scope for v0: sqlauthz, DBOS/Temporal, FUSE mounts, JuiceFS, gRPC at the edge, Google Drive/Notion sync, custom web UI (use the lakeFS UI internally if needed).

## 3. The one security rule

**Clients never get lakeFS credentials, S3 credentials, or database credentials.**

- Clients hold only a Rift API key (`rk_...`).
- Only the API server holds lakeFS admin credentials. lakeFS reaches S3 through an IAM role, with no long-lived keys.
- File bytes move through short-lived presigned S3 URLs that the API creates after checking permissions.
- lakeFS and Neon are not reachable from the internet except by the API (security groups / private networking).

Breaking this rule recreates the JuiceFS prototype bug: any key could read every workspace and revoking a key did nothing.

## 4. Identity and keys

Humans and agents use the same key format and the same checks, with three differences:

1. Every agent has an `owner_id`, the human who created it.
2. Agents cannot create keys, create agents, or have the `admin` role.
3. Only the owner (or a workspace admin) can revoke an agent's key.

Keys:
- Format `rk_<random 32 bytes base62>`. Shown once at creation and stored as a SHA-256 hash.
- Each key is scoped to exactly one workspace with one role: `read`, `write`, or `admin`.
- Optional `expires_at`. Revocation sets `revoked_at` and takes effect on the next request (no auth cache).

## 5. Data model (Neon, app schema)

```sql
create table principals (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('human','agent')),
  name text not null,
  email text,                       -- humans only
  owner_id uuid references principals(id), -- required for agents
  created_at timestamptz not null default now(),
  check ((kind = 'agent') = (owner_id is not null))
);

create table workspaces (
  id uuid primary key default gen_random_uuid(),
  slug text unique not null,        -- also the lakeFS repo name
  created_by uuid not null references principals(id),
  created_at timestamptz not null default now()
);

create table api_keys (
  id uuid primary key default gen_random_uuid(),
  key_hash bytea unique not null,
  principal_id uuid not null references principals(id),
  workspace_id uuid not null references workspaces(id),
  role text not null check (role in ('read','write','admin')),
  expires_at timestamptz,
  revoked_at timestamptz,
  created_by uuid not null references principals(id),
  created_at timestamptz not null default now()
);
-- Enforce in the API layer (and with a trigger): agents never get role 'admin'.

create table audit_log (
  id bigserial primary key,
  at timestamptz not null default now(),
  principal_id uuid,
  key_id uuid,
  workspace_id uuid,
  action text not null,             -- e.g. commit, merge, upload_url
  target text,                      -- branch/path/ref
  result text not null,             -- ok | denied | error
  detail jsonb
);
```

lakeFS uses its own database (a separate Neon database or schema). Turn off Neon scale-to-zero for it, because cold starts make lakeFS calls time out.

## 6. Permissions (no sqlauthz)

Check on every request, with no cache:
1. Hash the key, look it up, and reject if missing, revoked or expired.
2. The workspace in the request must equal the key's workspace.
3. Role needed per action:

| Action | Role |
|---|---|
| list, stat, download URL, log, diff, branch list | read |
| upload URL, delete, create branch, commit, merge into non-protected branch, revert on own branch | write |
| write to `main` directly (upload, commit, merge), delete branch, manage keys, agents | admin (humans only) |

4. Write an `audit_log` row for every request, including denied ones.

## 7. lakeFS layout

- One lakeFS repo per workspace, named after the workspace slug, with storage namespace `s3://<bucket>/<slug>/`.
- `main` is protected by the API policy, not lakeFS branch protection: only a human admin writes to it, directly or by merge. Nobody deletes it.
- Work happens on branches: `<principal-name>/<topic>` for people and `agent/<agent-name>/<topic>` for agents.

## 8. API (HTTPS, JSON)

Auth: `Authorization: Bearer rk_...`. Base: `/v1/ws/{workspace}`.

| Method | Path | Does |
|---|---|---|
| GET | `/branches` | list branches |
| POST | `/branches` | create `{name, from}` |
| GET | `/tree?ref=&path=` | list objects |
| GET | `/stat?ref=&path=` | object metadata (size, checksum) |
| POST | `/download-url` | `{ref, path}` returns presigned GET (5 minute TTL) |
| POST | `/upload-url` | `{branch, path}` returns presigned PUT, then client calls `/link` |
| POST | `/link` | `{branch, path, checksum, size, if_match?}` registers the uploaded object in the branch. If `if_match` (the checksum last seen, or `"absent"` for create-only) does not equal the current object, return 412 |
| DELETE | `/object?branch=&path=` | delete (uncommitted) |
| GET | `/changes?branch=` | uncommitted changes |
| POST | `/commit` | `{branch, message}` |
| GET | `/log?ref=` | commit history |
| GET | `/diff?left=&right=` | diff |
| POST | `/merge` | `{source, destination}` returns 409 with a conflict list on conflict |
| POST | `/revert` | `{branch, commit}` |
| POST | `/keys`, DELETE `/keys/{id}` | humans only |

Use lakeFS's presigned-URL support (`presign=true` / the staging upload flow), so bytes never pass through the API.
Errors are JSON `{code, message}`: 401 bad key, 403 wrong role or workspace, 404, 409 conflict, 412 precondition failed (stale write).

### 8.1 Two ways to work

Rift supports two modes on the same API. Both write to the same lakeFS branches.

1. **Direct read and write (no clone).** Read any file at any ref through a download URL. Write a file to a branch with upload URL plus `/link`; it is immediately visible on that branch as an uncommitted change. Commit whenever a version point is wanted. Best for agents touching a few files.
2. **Git-style (clone, commit, pull).** Local copy, offline work, conflict checks at commit and merge time. Best for many files.

Concurrency rules for direct writes:
- By default, last write wins on the same path and branch.
- To avoid that, pass `if_match` with the checksum from your last read (or `"absent"` to only create). The API compares it with the current object's checksum, inside the request, before linking, and returns 412 if it changed. Note that this check-then-link is not atomic inside lakeFS, so a tiny race window remains; acceptable for v0, document it.
- Recommended default: one branch per agent (`agent/<name>/<topic>`), merge into shared branches. Use `if_match` when several principals must write the same branch.

## 9. CLI (`rift`)

Config lives in `~/.config/rift/config.json` (API URL, workspace). The key comes from `RIFT_KEY` or the OS keychain, never a plain file in the repo.

```
rift login                      # store key, verify with GET /branches
rift clone <ws>[/<ref>] [dir]   # download a tree into dir, write .rift/ state
rift status                     # local changes vs last synced commit
rift diff                       # local diff
rift checkout [-b] <branch>
rift commit -m "msg"            # upload changed files, link, commit
rift pull                       # fetch the branch head, 3-way merge into the local copy
rift merge <src> <dst>          # server-side merge, print conflicts on 409
rift log [ref]
rift revert <commit>

# direct mode (no clone needed)
rift ls <ref>[:<path>]            # list
rift cat <ref>:<path>             # print file to stdout
rift get <ref>:<path> [file]      # download
rift put <file> <branch>:<path> [--if-match <checksum>|--create-only]
rift rm <branch>:<path>
rift stat <ref>:<path>            # size, checksum, last modified
```

Local state in `.rift/`: workspace, branch, base commit ID, and a per-file checksum index (like `lakectl local`).

Concurrency is optimistic, like git. Commit fails if the branch head moved since your base commit and the same paths changed; the CLI tells the user to `rift pull` and retry. Merges into `main` use lakeFS conflict detection.

## 10. Deployment

- lakeFS runs on ECS Fargate or one EC2 instance in a private subnet, with an IAM role scoped to the bucket and a Postgres connection to Neon.
- The S3 bucket is dedicated, with Block Public Access on, S3 versioning off (lakeFS does versioning), CORS allowing PUT and GET from your web origin, and SSE-S3 encryption.
- The API (any host: Vercel, Fly, or the same AWS VPC) can reach lakeFS privately or over mTLS/allowlisted HTTPS.
- Secrets (lakeFS admin key, Neon URL) live in the host's secret store, never in the CLI or the client.

## 11. Acceptance tests (must pass before v0 ships)

1. A key for workspace A gets 403 on every workspace B endpoint.
2. A revoked key fails on its very next request.
3. A `read` key cannot get an upload URL, commit, or merge.
4. An agent cannot create keys or get the `admin` role, even through a direct API call.
5. Presigned URLs expire after their TTL and only cover the requested path.
6. Two principals commit to the same branch from stale bases on the same path: the second commit is rejected and succeeds after `pull`.
7. Merge conflicts return 409 with the conflicting paths.
8. Every request, including denied ones, creates an audit row.
9. No client binary, config or response ever contains lakeFS, S3 or Neon credentials (grep the CLI build and API responses).
10. `put --if-match` with a stale checksum returns 412 and does not change the file; `--create-only` on an existing path returns 412.
11. The lakeFS presigned upload and download round trip works against the real S3 bucket. Test this first, since everything depends on it.
