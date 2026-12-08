# CLI and API: `rm -r` of a folder

Status: draft (pass 2, 2026-11-21). From [problem 019](../../specs/problems/019-rm-is-not-recursive.md).
Depends on: [P2.4](PHASE2_P2.4_FILESYSTEM_COMMANDS.md) (`rm`), [P2.11](PHASE2_P2.11_SHELL_ERGONOMICS.md) (exit codes). Replaces the `rm -r` part of [P2.13](PHASE2_P2.13_FILE_OPS_COMPLETENESS.md) D3. `cp -r` and `mv -r` stay there.

## Why

`rm` deletes one file. A folder is 404, or 400 with a trailing slash. `cp` and `mv` already take `-r`. Cleaning a folder is one `rm` per file, and a failure halfway does not say what is left.

## Decisions

### D1 — Scope

`rift rm PATH` is unchanged: one file. A folder exits 2: `PATH is a folder. Use: rift rm -r`. It does not expand to a prefix.

`rift rm -r DIR` removes keys under `DIR/` only. `src/a` does not touch `src/a-old` or `src/ab`. A file exits 2: `PATH is a file. Drop -r`. If a file `x` and `x/y` both exist, `-r x` removes `x/y` and leaves `x`. The branch root (`main:`, `.`, `/`) exits 2. The server also refuses an empty prefix.

A prefix with nothing under it exits 1. `-n` lists the count with `GET /tree` and deletes nothing.

### D2 — Delete

`POST /delete-tree` body: `{branch, prefix, after?}`. `prefix` is a non-empty folder prefix. Same permission as `DELETE /object`, checked before anything is listed: `write`, `main` is a human admin, an agent only on its own `agent/<name>/*` branches.

One call lists up to 1,000 keys under `prefix` after `after`, deletes that page, and returns `{deleted, failed: [{path, reason}], after, more}`. `after` in the response is the next call's `after`. `more` means another page. A path that is already gone counts as deleted. The CLI calls until `more` is false.

The reply lists `failed`. Exit 0 when every page deleted and `failed` is empty. Exit 1 when any path failed or the prefix was empty. Exit 2 for usage. Nothing is committed until `rift commit`. This is not a transaction: a file written into the folder during the run may stay or go with the page that listed it. Run `rm -r` again to finish what remains.

The audit row records the branch, the prefix, and the counts. Not every path.

## Acceptance

- A nested `docs/` plus `docs-old/x` and `docsx`. `rm -r docs` removes `docs/` and leaves the other two. `ls` shows no `docs/`.
- `rm` of a folder exits 2 and deletes nothing. `rm -r` of a file exits 2. `rm -r` of the branch root exits 2 and deletes nothing. `rm -r` of an empty prefix exits 1.
- A prefix larger than one page is fully removed.
- `-n` prints the count and makes no delete call.
- An agent key on `main` is refused and deletes nothing.

Pure logic (the prefix, the page loop, the exit code) has vitest tests with no services. The route and the protected branch are checked on the `infra/lakefs` compose stack.

## Dropped

A confirmation prompt and a cap on the whole run. `-n` is the preview.

`rm -f`. A missing folder stays exit 1.

A recount of what remains, and a `complete` flag. `failed` is the account. `ls` shows what is left.

A per-path lock. This deletes what is there, like `DELETE /object`.

Deleting on a ref that is not a branch.

## Changelog

| Pass | Date | Status | Change |
|------|------|--------|--------|
| 1 | 2026-11-21 | draft | Folder scope, preview, `POST /delete-tree`, per-path failures, exact report. |
| 2 | 2026-11-21 | draft | Cut the remains recount, the dry-run path cap, and the race tests. One page loop and `failed`. |
