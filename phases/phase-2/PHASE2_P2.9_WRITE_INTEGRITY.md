# API: write integrity

Status: draft (pass 2, 2026-11-21). From the [filesystem parity review](indexing/FILESYSTEM_PARITY_REVIEW.md). Nothing here is BINDING.
Depends on: [P2.4](PHASE2_P2.4_FILESYSTEM_COMMANDS.md) (`put`). `link-batch` in [P2.7](PHASE2_P2.7_BATCHED_TRANSFER.md) uses the same `upload_id`.

## Why

Measured on 2026-11-21, one agent key:

- Concurrent `put --create-only` to one path stored another writer's bytes. `link` takes the newest `pending_uploads` row for that path, then deletes every row, so the loser gets 404.
- The stored checksum was the winner's md5 on the loser's bytes, so later `--if-match` trusts a lie.
- Five `put --if-match` of the same base: three succeeded. The check is stat-then-link. lakeFS 1.86 returns 501 for `If-Match` on link.

## Behavior

`POST /upload-url` returns `upload_id` (the pending row's UUID) with the URL. `POST /link` and each `link-batch` put require that id. The row must be this principal, branch, and path, and not expired, or the answer is 404. A finished link deletes only that row. There is no lookup by path.

`link` with `if_match` or `absent`, and `DELETE /object` with `if_match`, take `pg_advisory_xact_lock` on `workspace_id`, branch, and path for the check and the lakeFS write. A `put` with no precondition does not lock. A later conditional write uses this same lock. A conflict is 412.

The checksum and size sent to lakeFS are the ones stored for that upload. The race above was two uploads sharing one row, not a bad hash.

## Acceptance

- 10 concurrent `put --create-only` from one key to one path: one exits 0, the stored bytes are that writer's, and `stat` checksum is the md5 of those bytes. The other nine get 412.
- 10 concurrent `put --if-match <base>`: one succeeds.
- `link` without `upload_id` is 400.

Race tests run against the `infra/lakefs` compose stack in `apps/api/scripts/acceptance.mjs`.

## Dropped

A HEAD of the staged object to compare ETag and size (the bad checksum was the wrong upload). A one-release fallback that still links by path. Deleting S3 objects on refusal, and a sweep script. Locks on unconditional `put`. Designing two-path lock order for `mv` here.

## Changelog

| Pass | Date | Status | Change |
|------|------|--------|--------|
| 1 | 2026-11-21 | draft | Upload ids, ETag check, advisory lock, upload sweep. |
| 2 | 2026-11-21 | draft | Cut the ETag check, the sweep, and the path-lookup fallback. Lock only conditional writes. |
