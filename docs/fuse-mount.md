# FUSE mounts for Rift (v1 plan)

**Status:** proposal, not implemented. Written 2026-11-20 against the local repo at `/home/gaby/bitbucket/rift`. It replaces the draft `docs/fuse-mount.md` on branch `agent/navier/smoke-test`; section 13 lists what changed. The defaults in section 2 are my choices for the open questions. Change any of them before implementation starts.

**Audience:** whoever implements this. Read the whole document first.

## 1. Goal and scope

`rift mount DIR` exposes one Rift branch as a local directory through FUSE, so any program can read and write it as ordinary files.

- Writes land on the branch as uncommitted changes, the same as `rift put`. A version exists only after `rift commit`.
- Read mounts work for any branch. Write mounts work only where the rules in section 3 allow.
- Linux only in v1. macOS is out of scope.
- Spec section 12 lists FUSE as "later, not v0". This plan starts after v0 ships, and after the prerequisites in section 4.

Out of scope: a custom FUSE driver (the other option in spec section 12), write mounts of `main`, and coordination between hosts writing the same branch beyond the rules in section 9.

## 2. Decisions

| # | Question | Default in this plan | Why |
|---|---|---|---|
| Q1 | Which branches may a human with write role write-mount? | Any non-protected branch. Agents only `agent/<own name>/`. | Matches `packages/shared/src/policy.ts` today: humans with write can commit to any non-protected branch. |
| Q2 | Aggregate mount reads in the audit log? | Yes. Each write and each denial gets its own row. Reads are counted per session per minute. | A mount makes thousands of reads. **This changes spec section 6, step 4 ("audit every request"), so it needs your approval.** |
| Q3 | Credential lifetime and renewal | 12 hours, capped at the key's `expires_at`. No background supervisor in v1. An expired mount fails; remount to continue. | The supervisor is the most complex part of the draft and is not needed for a first version. GeeseFS hot reload of credentials is not assumed. |
| Q4 | Proxy host and TLS | `s3.<domain>` behind an HTTPS load balancer, the same pattern `infra/aws/README.md` describes for the API. TLS is required before any mount ships. | Plain HTTP would expose file contents. |
| Q5 | Redirect reads to presigned S3 URLs later? | Deferred. Bytes go through the proxy in v1. | Simpler. Revisit only if proxy bandwidth becomes a cost. |
| N1 | Read rules for mounts | Mount reads follow the API read rules: any branch, including other agents' branches and `main`. Only write mounts get new rules. | The API already lets agents read any branch (`tree_list`, `download_url`). Two different read rules would confuse people. This replaces the draft's stricter read rule. |
| N2 | Agent names | Unique per workspace, enforced when the key is created (P0 in section 4). | Ownership is checked by name, and `principals.name` is not unique today. |

## 3. Who can mount what

Read mounts follow the API read rules. Write mounts follow the API write rules plus the agent ownership rule.

| Actor | `ro` mount of any branch, including `main` | `rw` mount of `agent/<self>/...` | `rw` mount of another non-protected branch | `rw` mount of `main` |
|---|---|---|---|---|
| agent, role read | yes | no (no write role) | no | no |
| agent, role write | yes | yes | no | no |
| human, role read | yes | no | no | no |
| human, role write | yes | yes | yes | no |
| human, role admin | yes | yes | yes | no |

Agents never hold the admin role (spec section 4). The policy and the database trigger already enforce that.

`main` changes only through merges (spec section 7). A `ro` mount of `main` is how anyone sees its current state.

### 3.1 Policy changes (`packages/shared/src/policy.ts`)

- `Actor` gains `name: string`. `apps/api/lib/guard.ts` fills it from `session.principalName`. The `agent()` and `human()` helpers in `packages/shared/test/policy.test.ts` must pass a name too.
- `ActionRule` gains `ownBranch?: boolean`. When it is set and the actor is an agent, the target branch must start with `agent/${actor.name}/`. The trailing slash matters: `agent/navier-2/x` must not match `agent/navier`. Humans are not restricted by this rule.
- New actions:
  ```ts
  mount_ro:     { role: 'read' },
  mount_rw:     { role: 'write', ownBranch: true, protectedBranch: 'deny' },
  mount_revoke: { role: 'read', ownerOrAdmin: true },
  ```
  For `mount_revoke`, `targetOwnerId` is the session creator's owner: the principal's own id if it is a human, or its `owner_id` if it is an agent. This matches the rule for revoking agent keys (spec section 4, item 3).
- Fix for the existing write actions (P1 in section 4): add `ownBranch: true` to `branch_create`, `upload_url`, `link`, `object_delete`, `commit`, `revert`, and to `merge` (the destination only). `branch_create` currently passes only a label to `ctx.require` (`apps/api/app/v1/ws/[workspace]/branches/route.ts`), so it must also pass `branch: body.name`.

## 4. Prerequisites (separate changes, shipped first)

- **P0. Unique agent names per workspace.** `principals.name` has no uniqueness constraint, and `apps/api/app/v1/ws/[workspace]/keys/route.ts` inserts an agent without checking. Two agents named `navier` in one workspace would share a branch prefix. Fix: inside the same transaction, take `pg_advisory_xact_lock(hashtext(<workspace_id> || ':agent:' || <name>))`, then reject the request with 409 if an agent with that name already has a key in this workspace. Do not add a unique index: `principals` is global, not per workspace.
- **P1. Ownership on existing agent writes** (section 3.1). This fixes the bug found in the smoke test, where agent `navier` could create `agent/instinct/navier-probe`.
- **P2. TLS on the API host** (`infra/aws/README.md`, option 1). Not needed for local development. Required before any real mount.

## 5. Architecture

```mermaid
flowchart LR
  A[app or agent] -->|POSIX| G[GeeseFS on client]
  G -->|S3 SigV4, mount credentials| P[Rift S3 proxy: apps/s3proxy]
  P -->|checks| DB[(Postgres: api_keys, mount_sessions, audit_log)]
  P -->|S3, re-signed with proxy's lakeFS user| L[lakeFS S3 gateway]
  L --> S3[(S3 bucket)]
  C[rift CLI] -->|HTTPS, rk_ key| API[Rift API: apps/api]
  API -->|creates and revokes sessions| DB
```

The rule from spec section 3 still holds: clients never hold lakeFS, S3 or database credentials. The proxy is the only client-facing component that holds lakeFS credentials for the gateway.

**Why a proxy at all.** lakeFS open source has no per-user permissions. Giving clients lakeFS keys would expose every branch of every workspace.

**Why the proxy streams bytes.** Spec section 3 moves file bytes with presigned URLs. GeeseFS issues ordinary S3 requests against one endpoint, and per-file presigned URLs do not fit that model. So for mounts the proxy serves the S3 API itself. The presigned path stays for the API. This is a deliberate deviation, and it is the reason the bandwidth question Q5 exists.

| Piece | Location |
|---|---|
| Policy | `packages/shared/src/policy.ts` |
| Ref mapping, shared | `packages/shared/src/refs.ts` (move `toLakeRef` and `fromLakeRef` out of `apps/api/lib/lakefs.ts`) |
| Schema | `db/schema.sql` (append; the file is idempotent and runs on every deploy) |
| API routes | `apps/api/app/v1/ws/[workspace]/mounts/route.ts` (POST, GET) and `.../mounts/[access_key_id]/route.ts` (DELETE) |
| Proxy | `apps/s3proxy`, a new workspace package on `node:http`. Add it to the root `package.json` workspaces. |
| CLI | `packages/cli/src/cli/mount.ts` and `packages/cli/src/mount/geesefs.ts` (download and checksum) |
| Tests | vitest in `packages/shared` and `packages/cli`; end-to-end checks added to `apps/api/scripts/acceptance.mjs` |

The `--` mapping for `/` in branch names must be the same in the API and the proxy. Both import it from `packages/shared`. The proxy must not have its own copy.

## 6. Mount sessions

### 6.1 Table (append to `db/schema.sql`)

```sql
create table if not exists mount_sessions (
  access_key_id text primary key,            -- 'RMNT' + 16 base32 chars (20 chars, S3-style)
  api_key_id uuid not null references api_keys(id),
  workspace_id uuid not null references workspaces(id),
  branch text not null,                      -- Rift branch name, e.g. agent/navier/notes
  mode text not null check (mode in ('ro', 'rw')),
  expires_at timestamptz not null,
  revoked_at timestamptz,
  host text,                                 -- client hostname, informational only
  created_at timestamptz not null default now()
);
create index if not exists mount_sessions_key_idx on mount_sessions (api_key_id);
create index if not exists mount_sessions_workspace_idx on mount_sessions (workspace_id, created_at desc);
```

The principal is reached through `api_keys.principal_id`, so the table does not repeat it.

### 6.2 Secret

`secret_access_key = base64url(HMAC-SHA256(RIFT_MOUNT_SECRET, access_key_id))`, cut to 40 characters.

- `RIFT_MOUNT_SECRET` is a new variable in `apps/api/lib/env.ts` and in the proxy's environment. It must be separate from `AUTH_JWT_SECRET`.
- Nothing secret is stored in the database. Rotating `RIFT_MOUNT_SECRET` ends every mount at its next request.

### 6.3 Create: `POST /v1/ws/{workspace}/mounts`

Body `{ branch, mode: 'ro' | 'rw' }`, validated with a zod schema in `packages/shared/src/schemas.ts` (`branchName` and an enum for `mode`).

1. `ctx.require(mode === 'rw' ? 'mount_rw' : 'mount_ro', { branch })`. A denial returns 403 with the policy reason.
2. Check that the branch exists with `lakefs.getBranch` (`apps/api/lib/lakefs.ts`). Missing returns 404.
3. Insert the row with `expires_at = least(now() + 12 hours, <key expires_at>)`. If the key has no expiry, use the 12 hours. This needs `expiresAt` on `Session` in `apps/api/lib/auth.ts`, which may not be there yet.
4. Return 201 with `{ access_key_id, secret_access_key, endpoint, bucket, prefix, mode, expires_at }`. `bucket` is the workspace slug, `prefix` is `toLakeRef(branch)`, and `endpoint` is the proxy URL from configuration.
5. `ctx.note({ access_key_id, mode })`. Never note the secret. The audit row keeps only the method and path plus that note. Test this (C1).

### 6.4 List and revoke

- `GET /v1/ws/{workspace}/mounts` returns the caller's own sessions, or every session for an admin. It returns ids, branch, mode, `expires_at`, `revoked_at` and host. It never returns a secret.
- `DELETE /v1/ws/{workspace}/mounts/{access_key_id}` runs `ctx.require('mount_revoke', { targetOwnerId })`, sets `revoked_at`, and is idempotent.

### 6.5 Checks on every proxy request (no cache)

A session is valid only if every one of these holds. One query joins `mount_sessions`, `api_keys` and `principals`.

- The session exists, `revoked_at` is null, and `expires_at` is in the future.
- The key's `revoked_at` is null, and its `expires_at` is null or in the future.
- Build an `Actor` from the key row (principal id, kind, role, name) and call `authorize(actor, mode === 'rw' ? 'mount_rw' : 'mount_ro', { branch })`. The proxy uses the same function as the API, so the rules cannot drift apart. A key downgraded to `read` makes an `rw` session fail here.

This is one indexed join per request. Spec section 4 says "no auth cache". If measurement shows the join is too slow, we discuss a cache before adding one.

## 7. S3 proxy (`apps/s3proxy`)

### 7.1 Runtime and addressing

- Plain Node 20.9+ with `node:http`, matching the root `engines` field. Not Next.js: route handlers buffer bodies, which makes SigV4 and streaming awkward.
- Path-style addressing: `https://s3.<domain>/<bucket>/<key>`. The bucket is the workspace slug, which is also the lakeFS repository name. The lakeFS key is `<toLakeRef(branch)>/<path>`.
- The proxy gets its own host name through its own load balancer rule. GeeseFS is not reliable with an endpoint that has a path prefix, so do not put it under the API host.
- Environment (validated with zod, like `apps/api/lib/env.ts`): `PROXY_PORT`, `DATABASE_URL`, `RIFT_MOUNT_SECRET`, `LAKEFS_S3_ENDPOINT`, `LAKEFS_S3_ACCESS_KEY_ID`, `LAKEFS_S3_SECRET_ACCESS_KEY`.
- The proxy uses its own lakeFS user, `rift-s3proxy`, used only for the gateway. It is separate from the admin user the API uses, so it can be rotated alone. The local bootstrap script (`infra/lakefs/bootstrap-lakefs.sh`) should create it.

### 7.2 Per-request pipeline

1. Parse `Authorization: AWS4-HMAC-SHA256 Credential=<akid>/<date>/<region>/s3/aws4_request, SignedHeaders=..., Signature=...`. Reject presigned query authentication (`X-Amz-*` in the query string) in v1, unless test T3 shows GeeseFS needs it.
2. Load the session with the checks in 6.5. Unknown returns `InvalidAccessKeyId`. Revoked returns `InvalidAccessKeyId`. Expired returns `ExpiredToken`.
3. Recompute the SigV4 signature from the derived secret and compare in constant time. A mismatch returns `SignatureDoesNotMatch`. A request time more than 15 minutes from now returns `RequestTimeTooSkewed`.
4. Classify the operation (7.3). Anything not on the allowlist returns `NotImplemented`.
5. Scope check (7.4). A failure returns `AccessDenied`.
6. Forward to lakeFS, signed with the proxy's lakeFS credentials. Stream both bodies; never buffer whole objects. Pass through `Range`, `If-*`, `Content-*`, `x-amz-meta-*` and `ETag`. Drop the client's `Authorization` and `x-amz-security-token`, and any `x-amz-copy-source` that fails 7.4.
7. Audit (7.5).

Errors use the S3 XML error format. Never log the `Authorization` header, the secret, or request bodies.

**Payload hashing.** `x-amz-content-sha256` is one of three things:
- a hex SHA-256: verify the header signature (which covers the hash), then forward with the same header. lakeFS checks the body against it;
- `UNSIGNED-PAYLOAD`: forward as is; the header signature still covers the request;
- `STREAMING-AWS4-HMAC-SHA256-PAYLOAD` (aws-chunked): reject with `NotImplemented` in v1. If GeeseFS uses this mode, either verify each chunk signature or decode the chunks and forward as `UNSIGNED-PAYLOAD`. Test T3 decides which.

### 7.3 Operations

Allowlist. Everything else returns `NotImplemented`.

| Operation | Mode | Notes |
|---|---|---|
| ListBuckets | ro | Answered by the proxy with the session's bucket only. Not forwarded. |
| HeadBucket, GetBucketLocation | ro | Bucket must equal the workspace slug. |
| ListObjectsV2, ListObjects (v1) | ro | Prefix must start with `<lakeRef>/`. An empty prefix becomes `<lakeRef>/`. |
| HeadObject, GetObject | ro | Key must start with `<lakeRef>/`. `Range` passes through. |
| PutObject | rw | Key rule. |
| CopyObject, UploadPartCopy | rw | Source and destination both under `<lakeRef>/` in the same bucket. GeeseFS uses copy for renames. |
| DeleteObject, DeleteObjects | rw | Batch: every key must pass, or the whole request is rejected and nothing is deleted. |
| CreateMultipartUpload, UploadPart, CompleteMultipartUpload, AbortMultipartUpload, ListParts | rw | Key rule. Needed for large files. |

**Query parameters are an allowlist too.** Permitted: `list-type`, `prefix`, `delimiter`, `max-keys`, `continuation-token`, `start-after`, `encoding-type`, `uploads`, `uploadId`, `partNumber`. Anything else, such as `acl`, `tagging`, `versioning`, `policy`, `lifecycle` or `versionId`, returns `NotImplemented`. Without this, a sub-resource request could reach features the session was never meant to use.

Never supported: bucket create or delete, ACLs, bucket policies, versioning, tagging, ListMultipartUploads.

### 7.4 Scope

- `bucket` equals the workspace slug.
- Decode each key, prefix and copy source once, then split on `/`. Reject `.` and `..` segments, empty segments, NUL and backslash. After that, every key must start with `<toLakeRef(branch)>/`. This keeps a session on its own branch. lakeFS treats the first path segment as the ref, so this also stops commit IDs and other branches.
- Write operations require `mode == 'rw'` and an unprotected branch. Check this here too, not only at session creation, by calling `authorize` again.

### 7.5 Audit

Uses the existing `audit_log` table, with `key_id` taken from the session's key.

- Every write operation and every denied request gets one row: `action = 's3_<op>'`, `target = branch:path`, `result` of `ok`, `denied` or `error`.
- Reads are counted in memory per session and written once a minute as `action = 's3_read'`, with request count and bytes in `detail`. A crash loses at most one minute of counts.

This changes spec section 6, step 4, so it needs approval (Q2).

## 8. CLI

### 8.1 Commands

```
rift mount DIR [--branch B] [--ro]     mount a branch at DIR (default: the branch of the current clone)
rift unmount DIR                       unmount and revoke the session
rift mounts                            this machine's mounts, and the server's sessions with expiry
rift commit --mount DIR -m "msg"       flush the mount, then commit its branch
```

The existing command is `rift commit BRANCH -m "msg"`. The `--mount` form finds the branch from the mount record, flushes, and then commits. Nothing new is needed on `commit` otherwise.

### 8.2 `rift mount`

1. Resolve the branch. A protected branch forces `--ro`, and the CLI says so.
2. Refuse if `DIR` already has an entry in `mounts.json`, or if `/proc/mounts` shows it as a mount point. If `/dev/fuse` is missing, print `FUSE not available here; use rift clone or direct mode` and exit non-zero.
3. Find GeeseFS: use `RIFT_GEESEFS` if it is set, otherwise `~/.local/lib/rift/geesefs-<version>`. If it is missing, download the pinned release for this OS and architecture, and compare its SHA-256 with a constant in `packages/cli/src/mount/geesefs.ts`. On a mismatch, delete the download and fail. The version is pinned when implementation starts, and recorded in that source file.
4. `POST /v1/ws/{workspace}/mounts` to get credentials.
5. Start GeeseFS with the credentials only in the child's environment: `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`. Never put them on the command line (they show in `ps`), and never write them to disk. The flags below are a sketch. Check each one against the pinned version's `--help` before relying on it:
   ```
   geesefs --endpoint https://s3.<domain> --region us-east-1 \
     [-o ro] <workspace>:<toLakeRef(branch)> DIR
   ```
   Use short cache TTLs (about 30 seconds) so merges show up. For `ro`, pass `-o ro` so the kernel refuses writes before they reach the network.
6. Write `mounts.json` in `configDir()` with mode 0600: directory, workspace, branch, `access_key_id`, mode, pid and `expires_at`. It contains no secret.

### 8.3 Expiry in v1

- There is no supervisor. When the session expires, the proxy refuses requests and GeeseFS fails. `rift mounts` shows the expiry beforehand. To continue, run `rift unmount DIR` and then `rift mount DIR`.
- Files still open at expiry can lose unflushed writes. Document this. Writes that were already closed are on the branch.
- Hot reload of credentials (Q3) is a later investigation.

### 8.4 Committing from a mount

- GeeseFS uploads a file when it is closed or fsynced. Closed files are visible on the branch as uncommitted changes right away. `rift status` and `rift diff` show them.
- `rift commit --mount DIR -m` runs `sync` on `DIR` (`syncfs`, or fsync on the directory), waits for GeeseFS to finish its uploads, and then commits the branch through the API.
- Merges into the branch show up after the cache TTL, or after a remount.

## 9. Concurrency and limits (to document for users)

- Two mounts of the same branch share uncommitted changes. The last write wins with no warning, the same as `rift put` without `--if-match`.
- Conflicts between branches show up at merge time (409 from lakeFS). For work across many files, use a clone.
- GeeseFS is not fully POSIX. There are no hard links, directory renames are not atomic, and mmap writes and file locks are limited. Agents that need those should use `rift clone`.
- Cached entries can be stale for up to the TTL. That is not a consistency guarantee.

## 10. Security checklist (review before shipping)

- Credentials appear only in the single `POST /mounts` response. They are absent from `ps`, `mounts.json`, `~/.config/rift`, audit detail and logs. Test C1 greps for them.
- Authorization is recomputed on every request with `authorize()`. Nothing is cached.
- Revoking the `rk_` key, or the session, ends access on the next S3 request.
- The API and the proxy use separate lakeFS users.
- TLS on every client-facing host (P2).
- Proxy limits: maximum concurrent requests, maximum parts per multipart upload, and request timeouts. Start with conservative values in configuration.
- The GeeseFS binary: checksum enforced, runs as the user and never as root, no setuid.

## 11. Implementation order

Each phase ends when its tests pass.

0. **Prerequisites P0–P2** (section 4). Separate changes. P1 alone fixes the smoke-test bug.
1. **Policy.** `Actor.name`, `ownBranch`, `mount_ro`, `mount_rw`, `mount_revoke`, and unit tests for P-tests in section 12.
2. **Schema and API.** `mount_sessions`, the three endpoints, `expiresAt` on `Session`, and API checks in `apps/api/scripts/acceptance.mjs`.
3. **Proxy, read path.** SigV4 (checked against AWS's published SigV4 test vectors), the classifier, scope checks, GET, HEAD and LIST, and audit. Test against the local stack (12.2).
4. **Proxy, write path.** PUT, COPY, DELETE and multipart. Run T3, record the payload mode GeeseFS uses, and settle the aws-chunked question here.
5. **CLI.** `mount`, `unmount`, `mounts`, `commit --mount`, and the GeeseFS download with checksum.
6. **Infrastructure.** ECS service for the proxy, load balancer rule, TLS, secrets, and the `rift-s3proxy` lakeFS user. Real S3 tests need working AWS credentials. The SSO session had expired during the last run, so run `aws login` first.
7. Run the full list in section 12 against real S3 before calling this done.

## 12. Acceptance tests

### 12.1 Policy and API

- **P1.** Agent `a` creating, writing, committing or reverting on `agent/b/x` returns 403. This is the regression test for the smoke-test bug, and it covers `branch_create`.
- **P2.** Agent `a` asking for an `rw` mount of `agent/b/x` returns 403. For `agent/a/x`, `rw` succeeds with a write key and returns 403 with a read key.
- **P3.** Agent `a` asking for a `ro` mount of `agent/b/x` or of `main` succeeds.
- **P4.** A human admin asking for `rw` on any non-protected branch succeeds. `rw` on `main` returns 403. `ro` on `main` succeeds.
- **P5.** Revoking the `rk_` key makes the next S3 request fail with `InvalidAccessKeyId`.
- **P6.** An expired session fails the next S3 request with `ExpiredToken`.
- **P7.** Creating the same agent name twice in one workspace returns 409 (P0).
- **P8.** A session created with a key that expires in one hour has `expires_at` no later than that key's expiry.
- **P9.** Revoking a session: its owner (the human who owns the agent) gets 200, another agent gets 403, and an admin gets 200.

### 12.2 Proxy

- **T1.** A wrong secret returns `SignatureDoesNotMatch`. Clock skew over 15 minutes returns `RequestTimeTooSkewed`.
- **T2.** GET, PUT, LIST, COPY and DELETE on a key outside `<lakeRef>/` (another branch, a commit ID, `..`, `%2F..`, or a double-encoded slash) return `AccessDenied`. ListBuckets returns exactly one bucket.
- **T2b.** Query parameters outside the allowlist (`?acl`, `?tagging`, `?versionId=...`) return `NotImplemented`.
- **T3.** GeeseFS end to end: write a 1 KB file and a 200 MB file (multipart), read with a Range, rename, delete. Then `rift status` and `rift diff` show the changes, and `rift commit` succeeds. Record the payload-signing mode.
- **T4.** On a `ro` mount, `echo x > DIR/f` fails locally with EROFS. A raw PUT with the same credentials returns `AccessDenied`.
- **T5.** A batch delete with one key out of scope rejects the whole request and deletes nothing.
- **T6.** Streaming: the proxy's resident memory stays under 128 MB while a 2 GB file is uploaded and downloaded.
- **T7.** The audit log has write and denied rows. Reads appear only as aggregated rows.

### 12.3 CLI

- **C1.** Credentials appear in none of: `ps -ef`, `mounts.json`, `~/.config/rift`, API responses other than the creation response, and logs.
- **C2.** With the session lifetime forced to 2 minutes, the mount fails after expiry with a clear message. `unmount` followed by `mount` recovers. (Replaces the draft's supervisor test.)
- **C3.** A host without `/dev/fuse` prints the fallback message and exits non-zero.
- **C4.** A GeeseFS binary with the wrong checksum is refused and the download is removed.
- **C5.** `rift mount` on `main` without `--ro` is forced to `ro`, and the CLI says so.

### 12.4 Running locally

- **lakeFS 1.86 quirks** (see the project memory): branch names with `/` are stored as `--` via `toLakeRef`. The proxy must use the same mapping. Check the lakeFS 1.86 S3 gateway's behaviour for CopyObject and multipart in T3 before relying on them.
- **Local stack**: `infra/lakefs/docker-compose.yml` runs lakeFS and MinIO. Run the proxy with `npm run dev -w @rift/s3proxy` on port 8100, with `LAKEFS_S3_ENDPOINT` pointing at lakeFS. The lakeFS S3 gateway is assumed to share lakeFS's API port (8000 locally). Verify this first.

## 13. Changes from the draft on `agent/navier/smoke-test`

- **Read rules for mounts** now match the API (N1). The draft denied agents read mounts of other branches, and it said `main` mounts read-only for everyone while its own table denied agents. Both are fixed.
- **CLI references fixed.** `rift commit` takes the branch as a positional argument, and there is no `--branch` flag on it. `rift changes` is an API route, not a CLI command, so this plan uses `rift status` and `rift diff`.
- **No supervisor in v1** (Q3). Test C2 changed to match.
- **Query-parameter allowlist** added (7.3).
- **Agent-name uniqueness** added as P0. The draft assumed names were already unique.
- **`toLakeRef` moves to `packages/shared`**, so the proxy and the API share one implementation.
- **Paths adapted to this repo**: `apps/s3proxy`, `packages/cli/src/cli/mount.ts`, `db/schema.sql`, the existing `audit_log`, and the existing `workspaceRoute` and `authorize` helpers.
- **Phase 0 added**, so the smoke-test bug is fixed before any mount code exists.
- **Spec deviation stated** (section 5): mounts stream bytes through the proxy, while spec section 3 uses presigned URLs.
- **Expired session error** is `ExpiredToken`, not a generic access error.

## 14. Still open

- **Q2 needs your approval**, because it changes spec section 6, step 4.
- **Proxy host name and TLS rollout** for the API host (Q4).
- **Order of work:** my recommendation is to ship P0–P2 and the read path first. That lets agents mount branches read-only early and gives the proxy real traffic before write support lands.
