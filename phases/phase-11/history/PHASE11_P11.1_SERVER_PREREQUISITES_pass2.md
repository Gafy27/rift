# P11.1: Server prerequisites for a pure mount

> **RETIRED by P11.1 pass 3** (2026-11-25) — do not run. Replaced by `../PHASE11_P11.1_MOUNT.md`, which keeps only D1 (`changes-since`) and D2 (`/move`, single path). D3 and D4 moved to its Later list. Links below may not resolve from `history/`.

Status: **DRAFT** (pass 2, 2026-11-25). Design only; not BINDING until Gabriel says yes. No program sibling or tickets. Build before P11.2.
Depends on: [P2.7](../phase-2/PHASE2_P2.7_BATCHED_TRANSFER.md) batch routes and [P2.9](../phase-2/PHASE2_P2.9_WRITE_INTEGRITY.md) path lock, both in the code. Pulls forward one piece of [P5.2](../phase-5/PHASE5_P5.2_HEAD_LONG_POLL.md) (D2) without the rest of Phase 5. Implements [P2.13](../phase-2/PHASE2_P2.13_FILE_OPS_COMPLETENESS.md) D1 and D2 for `/move`.
Source checked: `instinct` `71d260cdcd8b`. Paths are relative to `apps/api/` unless they say otherwise.

## Design explained

A mount with no local copy asks the server three things a clone never needs:

1. What changed on the branch since I last looked, with checksums? Without that it relists the whole tree every few seconds.
2. Rename this file now, only if it is still the version I saw, and do not overwrite anything.
3. Commit only what I wrote.

Today the server answers none of these. It also needs a checksum it can trust for every object, because the mount's cache and write checks are keyed by md5. Ranged reads already work: a presigned S3 GET honours `Range`. That needs no change, only a note.

| Need | Today | Change |
|---|---|---|
| Changes since a commit | `GET /diff` compares two refs, committed only (`lib/lakefs.ts:431`), and returns no checksum (`lib/views.ts:16-23`). Staged changes are a separate call (`GET /changes`, `lib/lakefs.ts:397`). | D1 |
| Atomic rename | No `/move` route. `rift mv` is `copy` then `delete` (`packages/cli/src/cli/remote.ts:350-351`). `/copy` takes no precondition and overwrites the destination (`app/v1/ws/[workspace]/copy/route.ts:8-16`, `copyRequest` `packages/shared/src/schemas.ts:432`). | D2 |
| Commit my paths | `commitRequest` is `{branch, message}` (`packages/shared/src/schemas.ts:555`). The route commits everything staged (`app/v1/ws/[workspace]/commit/route.ts:7-12`, `lib/lakefs.ts:408`). | D3 |
| Trustworthy md5 | `link` stores the checksum the client sends (`lib/transfer.ts:121-138`). Nothing compares it with the bytes (P2.9 pass 2: "No ETag check"). One presigned PUT per path (`lib/lakefs.ts:330`, `app/v1/ws/[workspace]/upload-urls/route.ts`), so files are capped at 5 GiB. | D4 |
| Ranged reads | Presigned GETs from `presignDownload` (`lib/lakefs.ts:320`), valid 300 s by default (`RIFT_PRESIGN_TTL_SECONDS`, `lib/env.ts:31`). S3 honours `Range`. | D5, note only |

## Decisions

### D1 — `GET /changes-since`: what changed since a commit, with checksums

`GET /v1/ws/<ws>/changes-since?branch=B&since=<commit_id>&cursor&limit=1000`

- The response is `{head: <commit_id>, results: [{path, op: put|delete, checksum?, size_bytes?, mtime?}], next_cursor}`.
- The server takes the two-dot diff `since..head` (`lakefs.diffRefs`, `lib/lakefs.ts:431`), plus the branch's staged changes (`lakefs.uncommittedChanges`, `lib/lakefs.ts:397`), so another writer's uncommitted `put` shows up the same way the tree already shows it. It then stats each changed path at the branch to get the checksum that `changeView` drops today.
- Staged entries are listed on every poll until they are committed (lakeFS has no "staged since"). The client skips the ones whose checksum it already has.
- `since` equal to the head with no staged changes returns `results: []`: one diff call and one diff-branch call.
- When `since` is not an ancestor of the head (a revert, a force move), or the change count passes 10,000, the reply is `410 Gone` with `code: "resync"`. The client then relists the tree with `/tree`.
- Auth: the existing `diff` action, read role. This is P5.2 D2 built on its own: no long-poll, no events table, no SSE.

### D2 — `POST /move`: atomic rename with a source check and no silent overwrite

`POST /v1/ws/<ws>/move {branch, src_path, dst_path, src_if_match?, dst_if_match?: <md5>|"absent"}`

- `dst_if_match` defaults to `"absent"`, so a move never overwrites unless the caller names the destination checksum it expects.
- Under the P2.9 path lock on both paths (`withPathLocks`, `lib/transfer.ts:83-91`, sorted, so two moves cannot deadlock):
  1. check `src_if_match` (`requireChecksum`, `lib/transfer.ts:100-108`);
  2. check `dst_if_match`;
  3. `copyObject` (`lib/lakefs.ts:379`, metadata only);
  4. delete the source.

  If the delete fails, the route deletes the copy and returns 502, so the result is never both paths.
- 412 on either precondition, and nothing changes. The body names which side failed.
- A folder move, `{src_prefix, dst_prefix}`, runs the same steps per path for up to 1,000 paths and reports per item, like `link-batch`. It is not a transaction. More than 1,000 paths gets 413, and the client pages.
- Auth: new action `move`, write role, the same protected-branch rule as `copy`. `rift mv` switches to it, which retires the copy-then-delete in `remote.ts:350-351`.

### D3 — `POST /commit` with `paths`: commit only named paths

`{branch, message, paths?: string[]}`

- No `paths`: the commit takes everything staged, in one call (the existing route).
- `paths` given and nothing staged outside them: the same one call.
- `paths` given and other staged entries exist: the server commits only the named paths. lakeFS has no partial commit, so it stages the others aside:
  1. take a short branch-wide lock (one advisory lock on the branch);
  2. create a temporary branch from the head;
  3. re-link the named staged entries there by physical address (no bytes move);
  4. commit it, then fast-forward-merge it into the branch;
  5. delete the temporary branch.

  The other staged entries stay staged on the branch.
- When a named path was re-staged by another principal after the caller's last link to it, the reply is 409 with `conflicts: [path]` (the `errorBody.conflicts` shape), and nothing is committed. The server knows "the caller's last link" from the audit rows of `link`, `link-batch`, `put`, `edit`, `move` and `delete`.

### D4 — A checked md5 for every object

- **Single PUT** (up to 5 GiB, the current presign limit): at link time the server reads the staged object's S3 ETag. For a single PUT that is the md5. The server refuses the link with 422 if it differs from the claimed `checksum`. This is the ETag check P2.9 pass 2 left out.
- **Multipart is not part of this phase.** The 5 GiB single-PUT cap stands.
- **Stable meaning:** `checksum` is the md5 of the bytes. `stat`, `/tree` and `changes-since` return it, and `if_match` compares it. Objects written before this change keep their stored checksum.

### D5 — Ranged reads: no server change

`/download-url` and `/download-urls` return presigned S3 GETs, and S3 honours `Range: bytes=A-B` on them. The mount uses that (P11.2 D5). The only server ask is a TTL: the 300 s default (`lib/env.ts:31`) is fine, because the mount re-asks when a URL is within 30 s of expiry. A `checksum` next to each URL is already in `/download-urls` (`downloadUrlsResponse`, `packages/shared/src/schemas.ts:488`).

## Acceptance

- `changes-since` with `since` = head and nothing staged answers `results: []`. After another writer's `rift put` (staged, uncommitted), it lists that path with the new md5. After a commit, it lists the committed path and the new `head`. A `since` from before a revert gives `410 resync`.
- `move` with a stale `src_if_match` gives 412 and both paths are unchanged. A `move` onto an existing file without `dst_if_match` gives 412. A forced failure of the delete leaves only the source. 20 parallel moves of different files all land.
- `commit` with no `paths` commits everything staged in one call. `commit {paths:[a]}` with nothing else staged is one call.
- `commit {paths:[a]}` while `b` is also staged commits only `a`. `/changes` still shows `b`. A path re-staged by another principal after the caller's link gives 409 and nothing is committed.
- A single PUT whose claimed md5 is wrong gives 422 and nothing is linked. A 200 MiB single PUT shows the same `checksum` in `/tree` as `md5sum` locally.
- A ranged GET of bytes 0–99 of a 50 MiB object transfers about 100 bytes.

## Open questions

Decided by Gabriel (2026-11-25, KBGA-77 comment):

- **Q1. Commit all staged by default.** No `paths`: one call. The temporary-branch steps in D3 run only when `paths` are named and other staged entries exist.
- **Q2. Ownership rule.** "Last link by the caller's principal" is the right rule. If another principal re-links after the caller's write, the reply is 409 and nothing commits. That is the safe failure.
- **Q3. Wait for Phase 5.** Switching `rift sync` to `changes-since` is a daemon change with its own tests. P11.1 stays server-only.

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 2 | 2026-11-25 | draft | D1–D5 | New in pass 2. The id P11.1 was the pass 1 lazy-clone architecture (now in `history/`). Server pieces moved first, as Gabriel asked. | Long-poll and events (Phase 5, not built). | Gabriel, chat 2026-11-25 (t404u) |
| 2.1 | 2026-11-25 | draft | D3, D4, Q2, Q3 | Cut multipart upload and its ceiling question; cut the `only_mine` parameter (the 409 ownership rule stays); cut the checksum backfill job; cut the Phase 4 sync paragraph. | Multipart (`upload-multipart`, `link-multipart`, `rift-md5` metadata); `only_mine`; backfill job. | Roaster, KBGA-77 (Gabriel, WhatsApp 2026-11-25) |
| 2.2 | 2026-11-25 | draft | D3, Q1–Q3 | Q1 decided: commit all staged by default (one call); the temporary-branch steps only for named paths with other staged entries. Q2 decided: keep the last-link rule. Q3 decided: wait for Phase 5; P11.1 stays server-only. | Running the temporary-branch steps on every commit (about 4 lakeFS calls). | Gabriel, KBGA-77 comment 2026-11-25 |
