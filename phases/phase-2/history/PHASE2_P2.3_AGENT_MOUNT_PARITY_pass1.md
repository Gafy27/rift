# CLI: mount-like speed and reach for agents

Status: draft (pass 1 cut down, 2026-11-21).
Depends on: [P2.1](../PHASE2_P2.1_GIT_STYLE_SYNC.md), [P2.2](../PHASE2_P2.2_SAFE_PUSH_AND_IGNORE.md).

A clone of the 86-file space takes about 15 s because `applyActions` downloads one file at a time. There is no mount and there will not be one. The fix is fewer round trips, plus the few commands and rules agents actually hit.

```sh
rift clone instinct work
rift ls -r main:src --glob '*.ts'
rift cat --head 40 main:src/queue.ts
rift cp main:src/queue.ts agent/bot/fix:src/queue.ts
rift commit agent/bot/fix -m "retry with backoff"
```

## Decisions

### D1 — Fetch files in parallel

`clone`, `pull`, and `checkout` use the existing `mapLimit` at 16 in flight. Same per-file download as today. No archive endpoint.

### D2 — Look up one branch

`getBranch` calls the lakeFS branch-by-name endpoint. It does not list every branch.

### D3 — `ls -r` and a slice read

`rift ls -r REF[:PATH] [--glob]` lists under that prefix. `rift cat` gains `--head N`, `--tail N`, and `--range A-B` (bytes) and reads only that slice from the presigned URL.

`rift diff LEFT RIGHT` prints added, changed, and deleted paths from the existing `GET /diff`. `rift log [REF] -- PATH` lists commits that touch that path.

### D4 — `cp` stays uncommitted

`rift cp REF:PATH BRANCH:PATH` copies on the lakeFS server. Same uncommitted result as `put`. Destination must not exist unless `--overwrite`. Protected branches stay denied.

### D5 — `--json` on reads

`ls`, `cat`, `log`, and `diff` accept `--json`. One JSON object per line. Human text is not a contract.

### D6 — Refuse plain http

The CLI refuses an `http://` API URL and an `http://` presigned URL unless `--insecure` (`RIFT_INSECURE=1`). No loopback exception.

### D7 — Agents only under `agent/<name>/`

An agent may create and delete branches named `agent/<its name>/` plus one more segment. A human admin is unchanged. `whoami` includes `branch_prefix` for agents. The CLI does not rewrite names.

### D8 — A merge that deletes files needs a flag

If the source deleted a path and the destination did not change it, `POST /merge` returns 409 `deletes_pending` and merges nothing, unless `allow_deletes` is set. `rift merge SRC DEST --allow-deletes` prints the deleted paths.

## Acceptance

- Clone of the 86-file space is under 2 s, with at most 16 downloads in flight.
- `ls -r --glob` lists only matches. `cat --head` does not download the whole file.
- `cp` stages equal bytes and the CLI does not talk to the storage host.
- `--json` prints the fields and nothing else. An `http://` URL exits non-zero without `--insecure`.
- An agent key cannot create `instinct` and can create and delete `agent/<name>/t1`.
- Merge of a deletion without the flag leaves the file in place.

## Cut

These were in the first draft and do not belong in this subphase.

- Tar archive endpoint, custom tar reader, path-jail checks, md5 refetch, file and byte caps. Sixteen parallel downloads remove the 15 s. An archive is a later ticket only if the bench is still over 2 s.
- Server `grep`, RE2, scan budgets, match caps, binary detection, per-key concurrency, and hiding the pattern from the audit log.
- `find` as its own command (`--type`, `--size`, `--max-depth`). `ls -r --glob` is the list.
- One shared glob engine also used by `.riftignore`.
- Unified `diff -p`, a 50-file cap, and a 500-commit history walk when lakeFS has no path filter.
- `mv`, recursive `cp` with rollback, and copy-then-delete crash rules.
- `watch` and its poll loop. That is a client daemon. The write model stays explicit commands.
- Versioned JSON (`v`, zod, golden key sets, RFC 3339, snake_case rules) and `--json` on every command including `whoami` and `merge`.
- Bench harness, `Server-Timing`, gzip, parallel ranged downloads, multipart upload, and a before/after table for every command.
- End-to-end suite against compose as step 0. `apps/api` having no tests is not a requirement of this work.
- HSTS, ALB 443, and rewriting `/install.sh`. The live URL is an infra ticket.
- Ed25519 installer signatures on a second origin, KMS, and a release-host one-liner.
- Forced key expiry, maxima, rotation, grace periods, migration of old keys, `whoami` expiry warnings, `--key-file` mode checks, and ignoring `RIFT_KEY`. Expiry stays optional, as in the v0 spec.
- Unique agent names, 409 on duplicate principals, and a duplicate report.
- `keys rotate`, login-from-stdin as a product, and agents rotating their own keys.
- Merge-base planner detail, the 100 000-object `too_large` override, and reporting deletes that both sides already made.

## Changelog

| Pass | Date | Status | Change |
|------|------|--------|--------|
| 1 | 2026-11-21 | draft | First write: D1–D14, archive, grep, watch, JSON contract, bench program, https, key rotation, installer signatures, branch policy, merge deletes. |
| 1b | 2026-11-21 | draft | Cut to D1–D8. Dropped the items in Cut. |
