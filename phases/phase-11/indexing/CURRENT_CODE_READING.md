# What the current code gives a pure mount

Status: **draft** (pass 2, 2026-11-25, navier). Research note, not a decision. Pass 1, about the lazy-clone design, is replaced. Its Phase 4 facts are kept in the last table.

Source: `instinct` at `71d260cdcd8b`. `api/` means `apps/api/`, `ws/` means `apps/api/app/v1/ws/[workspace]/`, `cli/` means `packages/cli/src/`, and `shared/` means `packages/shared/src/`. Live, read-only checks ran on 2026-11-25 against `https://api.rift.gripe` (`/v1/health`: `local-p91b`; served CLI `src-98bdbee802fb`) as agent `grokbot`.

## Routes a mount can use today

| Need | Route and code | Notes |
|---|---|---|
| Whole tree | `GET /tree` (`cli/client.ts:331`, `treeEntry` `shared/schemas.ts:348`) | Recursive, 1,000 per page, with md5, size and mtime. Live: `ls -r instinct:phases` took 0.29 s. |
| URLs for many files | `POST /download-urls` (`cli/client.ts:375`, `downloadUrlsResponse` `shared/schemas.ts:488`) | Up to 1,000 paths, each with its checksum. These are presigned S3 GETs (`api/lib/lakefs.ts:320`), and S3 honours `Range`. |
| URL TTL | `RIFT_PRESIGN_TTL_SECONDS` (`api/lib/env.ts:31`), `presignExpiry` (`api/lib/transfer.ts:11`) | 300 s by default, 3600 s at most. |
| Small write | `POST /put` (`cli/client.ts:361`) | Inline up to 1 MiB (`inlineLimits`, `shared/transfer.ts:22`). |
| Batch write | `POST /upload-urls` (`ws/upload-urls/route.ts`), `POST /link-batch` (`cli/client.ts:387-394`) | One presigned single PUT per path (`api/lib/lakefs.ts:330`). No multipart. |
| Conditional write | `linkStaged` (`api/lib/transfer.ts:121-138`) under `withPathLocks` (`:83-91`). `requireChecksum` (`:100-108`) gives 412. `ifMatch` is an md5 or `"absent"` (`shared/schemas.ts:404`). | lakeFS 1.86 answers 501 to If-Match on link, so a checksum is checked by the server under the lock. `absent` uses If-None-Match. |
| What the checksum is | `linkStaging` sends the client's `checksum` (`api/lib/lakefs.ts:350-375`) | Never compared with the bytes. P2.9 pass 2 has no ETag check. |
| Conditional delete | `DELETE /object?…&if_match` (`ws/object/route.ts:7-19`), and deletes in `link-batch` (`ws/link-batch/route.ts:46-52`) | Under the path lock. |
| Copy | `POST /copy` (`ws/copy/route.ts:8-16`, `copyRequest` `shared/schemas.ts:432`) | No precondition. Overwrites the destination. |
| Commit | `POST /commit` (`ws/commit/route.ts:7-12`, `api/lib/lakefs.ts:408`, `commitRequest` `shared/schemas.ts:555`) | Commits everything staged on the branch. |
| Diff | `GET /diff` (`ws/diff/route.ts:7-13`, `api/lib/lakefs.ts:431`) | Two-dot, between refs, committed only. `changeView` drops checksums (`api/lib/views.ts:16-23`). |
| Staged changes | `GET /changes` (`api/lib/lakefs.ts:397`) | Everything staged since the last commit. |
| Branch head | `GET /branches?name=` (`cli/client.ts:279`, `listBranchesQuery` `shared/schemas.ts:601`) | No `after` or `wait`: the P5.2 long-poll is not built. |
| Session | `POST /v1/agent/session` (`api/app/v1/agent/session/route.ts`), `mintSession` (`cli/client.ts:579`), `keyPolicy` (`shared/keys.ts:76`) | A key gives a 30-minute token, valid in every space the agent belongs to. |
| Policy | `ACTIONS` (`shared/policy.ts:47-70`), `isProtectedBranch` (`:30`), `agentNamespace` (`:43`) | Agents create and delete branches only under `agent/<name>/`. Object writes are allowed on any branch that is not protected. |

All routes under `ws/`: `branches changes commit copy delete-tree diff download-url download-urls edit grep keys link link-batch log merge object put revert stat tree upload-url upload-urls whoami`. There is no `move`, `changes-since`, `events`, multipart, or `lease`.

## Gaps and how pass 3 handles them

| Gap | Evidence | P11.1 pass 3 |
|---|---|---|
| Changes since a commit, with checksums | `ws/diff/route.ts` returns no checksums and no staged changes | S1 |
| Rename without overwrite | no `move` route; `rift mv` is copy then delete (`cli/cli/remote.ts:350-351`); `/copy` overwrites | S2 (pass 4): `dst_if_match` on `/copy`, then a conditional delete |
| Commit only named or own paths | `commitRequest` is `{branch, message}` | Not built. Autocommit uses the foreign-staged check of `cli/cli/sync.ts:666-674` (W3); a server fix is Later |
| A checksum that is the md5 of the bytes | client-claimed checksum; single PUT only | Not built. The mount hashes what it downloads (R2); a server check is Later |
| Ranged reads | already work through presigned GETs | Not used in v1 (whole-file cache); Later |
| 3-way merge | `rift sync` writes two-way markers only (`cli/cli/sync.ts:97-118`), no base | New in the mount (W1) |

## Phase 4 code the pure mount does not use (from pass 1)

| Piece | Where | Why not used |
|---|---|---|
| Lazy clone, materialize | `cli/cli/sync.ts:221-254`, `cli/cli/materialize.ts:26-80` | A mount should not grow a disk copy (Gabriel, 2026-11-25). |
| Content cache with no eviction | `cli/cache.ts:5-18` | The mount needs a cap and LRU. It keeps the same `<md5>` naming in its own folder. |
| `rift sync` loop | `cli/cli/watch.ts:90-186` | The mount writes on close and polls `changes-since`. It needs no folder watcher and no 3-way merge. |
| Foreign-staged refusal | `cli/cli/sync.ts:666-674` | Not reused as code (the mount is Rust), but its rule is the mount's autocommit rule (P11.1 W3). |
