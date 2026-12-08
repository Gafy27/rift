# 004: Async mount writes (FlashDrive-style close)

Status: DRAFT, 2026-11-25. Author: instinct. Not binding until Gabriel approves.
Amends [P11.2](../phases/phase-11/PHASE11_P11.2_LINUX_MOUNT_ENGINE.md) D6 and D10. Depends on [P11.1](../phases/phase-11/PHASE11_P11.1_SERVER_PREREQUISITES.md) D3 (`commit` with `paths` / `only_mine`) for the shared-staging problems, which this spec does not fix on its own.

## Why

The 2026-11-25 mount benchmark (Rift mount vs FlashDrive mount, same sandbox, same network, same data, one run each, so rough):

- One 1 KiB write, open+write+close: Rift ~350 ms average (median ~327 ms, range 280-696). FlashDrive ~1.5 ms. Rift's close does a synchronous server round-trip (P11.2 D6: `flush`/`release` upload before returning); FlashDrive writes locally and syncs in the background.
- Copy of 100 x 1 KiB files: Rift 38.9 s (~0.39 s per file, the per-close round-trip dominates). FlashDrive 0.21 s.
- One 100 MiB file: Rift copy 5.1 s, readable server-side 2.9 s later. FlashDrive copy 1.3 s (page cache), 85 s to synced.

Reads are not the problem: Rift cold reads were ~0.2 ms from the local replica vs FlashDrive ~500 ms per uncached file. The weak spot is exactly the synchronous close, and it is what an agent feels when it writes many small files (source files, notes, JSON state). That is Rift's stated target workload.

The danger of copying FlashDrive here is that async close is where silent loss happens. The same day, [025](problems/025-mount-loses-open-edit-on-remote-change.md) and [026](problems/026-mount-loses-open-edit-on-remote-delete.md) observed the installed build dropping local bytes with no signal when the server copy changed or vanished before close, and [027](problems/027-mount-quiet-window-staging-race.md)/[028](problems/028-two-mounts-deadlock-on-shared-staging.md) observed losses and wedges in the shared staging window between upload and commit. FlashDrive's own model accepts this trade: a save conflict surfaces later as a `(conflict)` copy, never to the writing program. This spec takes FlashDrive's fast close and keeps D6's guarantee: nothing is overwritten and nothing is dropped.

## Goals

- `close` of a written file returns at local-disk speed. Target: under 10 ms for a 1 KiB file, vs ~350 ms today.
- Every byte written through the mount is durable on local disk before `close` returns, and reaches the branch (or a conflict copy) without any program having to wait for it.
- The conflict, failure and status behavior of P11.2 D6 is preserved. Only the timing changes: the outcome can now arrive after `close` returned, so the signal moves entirely to the conflict copy, the status file and the log.

Non-goals: fixing the shared-staging race and deadlock (027, 028; owned by P11.1 D3), read performance (already good), `rift sync` (Phase 4), and multi-branch mounts (P11.3 L3).

## Decisions

### D1 — The write path up to close is unchanged

`open` for write still copies or streams the cached file into the mount's `tmp/`, records `base` (the md5 at open, or `absent`), and writes go to the temp file (P11.2 D6, implemented as `Base::Md5` in `packages/fuse/src/ops.rs`). Nothing in this spec changes what a program sees while the file is open.

### D2 — Close is durable locally, then returns

`flush` and `release` no longer upload. On the last `release` of a dirty handle:

1. the temp file is fsync'ed to local disk and moved into the mount's `outbox/` directory (`~/.rift/mounts/<…>/outbox/<inode>-<gen>`), so the bytes survive a daemon crash;
2. an entry is appended to the upload queue in `meta.db`: `{path, bytes_ref, base, size, md5, queued_at, principal}`;
3. the in-memory tree entry is updated to the new size and md5, marked **pending**;
4. `release` returns 0.

The upload happens in the background (D3). A failed local fsync is the only way `release` returns an error for a dirty file (`EIO` / `ENOSPC`), because after this point the bytes are safe locally and the rest is retryable.

### D3 — A durable upload queue per mount

- The queue lives in `meta.db` (WAL) next to the tree, so a crash, a supervisor restart (P11.2 D13) or a reboot loses nothing queued. On start, the daemon re-enters every queue entry whose bytes still exist in `outbox/`.
- A small pool of upload workers (default 4, `--upload-workers`) drains the queue. Different paths upload in parallel; one path is strictly serial (D4).
- Upload mechanics are exactly P11.2 D6: inline `/put` up to 1 MiB, `/upload-urls` + `/link-batch` up to 64 MiB, multipart above, every upload with `if_match: base`.
- On success: `base` becomes the new md5, the tree entry flips from pending to **staged** (uploaded, awaiting autocommit, D8), the bytes enter the content cache under the new md5, the `outbox/` file is removed, and the queue entry is deleted.
- There is no quiet window before upload. FlashDrive debounces (its docs describe ~2 s for small files, ~30 s above 64 MiB; the benchmark measured far longer in practice). Rift already has the D10 autocommit quiet window at the commit layer, which is where batching belongs. Uploading immediately keeps time-to-durable close to today's ~10 s instead of adding a second delay.

### D4 — One path, one chain

A path is a serial chain so `if_match` always means something:

- A new queued write to a path whose upload has **not started** coalesces: the queue entry keeps the oldest `base` and takes the newest bytes and md5. Intermediate versions are superseded before they ever left the machine, so nothing is dropped that anyone could have seen elsewhere.
- A write to a path whose upload is **in flight** queues behind it with `base` = the md5 of the bytes in flight. If that upload succeeds, the next upload runs with `if_match` = the md5 it just set. If it conflicts (D5), the queued upload's `if_match` no longer matches either: it also conflicts, and its bytes join the same resolution (its newest bytes replace the conflict copy just written, via a normal `if_match: "absent"` write of the copy path).

### D5 — A conflict after close is a conflict copy, exactly as D6

A 412, `status: conflict`, or a 404/absent-mismatch on a path that was remotely deleted (026) produces the same artifact as today: `name (conflict <UTC> <principal>).ext` beside the original with `if_match: "absent"`, a log line, and an entry in `.rift-mount-status`. The original keeps the server's bytes (or stays deleted).

What changes, and must be said plainly: the writing program has already seen `close` succeed. There is no channel to tell it. The conflict copy, the status entry and the log are the whole signal. This is the accepted trade for the fast close, and it is why the copy must be unconditional and reliable, including in the delete case (026) and the truncate-on-open case (025's repro form).

### D6 — `fsync` is the opt-in durability point

Programs that need to know at a point in time (git-style writers, editors on save-and-quit, test harnesses) call `fsync`:

- `fsync` on a dirty handle uploads inline and waits, exactly like P11.2 D6's old `fsync`: success, conflict copy, or `EIO` after the first failed attempt. Its `close` then has nothing queued.
- `fsync` on a clean handle whose last write is still queued waits for that path's chain to finish (success or conflict copy), and returns `EIO` on an unrecoverable failure.

This keeps the fast path fast and gives every program a correct way to wait, instead of guessing whether a save landed.

### D7 — Read-your-writes and polls

- From `close` until the upload commits, reads of the path serve the local bytes (the `outbox/` file, or the cache block once uploaded). `getattr` reports the pending size. This extends P11.2 D7's "a path with an open dirty handle is not changed by a poll" to "a path with a pending or staged local write is not changed by a poll": the generation rule in D2 already covers it, but the pending mark must participate, or a poll would resurrect the old server bytes under the program that just wrote.
- A remote change to a path with a pending write is not a conflict yet. It becomes one when the upload's `if_match` fails, and D5 handles it. The poller still records the server's new md5 so the conflict resolution and status text can name it.
- `mkdir`/`readdir` and empty-folder state are metadata-only and unaffected.

### D8 — Autocommit only finished work

P11.2 D10 stands, amended: the 10-second autocommit covers this mount's paths whose uploads have **completed** (state staged). It never commits a path with a queued or in-flight upload, and a commit never runs while any of its paths is mid-upload; the timer starts at the last completed upload. With D3 uploading immediately, time from `close` to committed stays around today's ~10-13 s in the common case, while the program saw a ~ms close.

`rift umount` drains the queue before the final commit: it waits for every queued and in-flight upload (bounded by `--umount-timeout`, default 60 s), then commits, then unmounts, per P11.2 D13. Anything still unsent stays in `outbox/`, is named in the exit output, and is retried by the next mount of the same branch. This also fixes the 028 observation of umount leaving its own staged bytes behind.

### D9 — Deletes and renames stay synchronous, and respect the queue

- `unlink` stays a synchronous conditional delete (`if_match`). A delete of a path with a pending write discards the queue entry and the `outbox/` bytes after the delete succeeds: the user asked for the bytes to be gone, and keeping them would resurrect the file as a conflict copy.
- `rename` (P11.2 D9) waits for the source path's chain to finish before issuing `/move`. This is the one case where an async write can still block a later operation, bounded by one upload. It replaces a hidden two-call fallback, which P11.2 already forbids.

### D10 — Backpressure, never a silent drop

The queue is capped in bytes (default 1 GiB, `--write-queue-size`) and in entries (default 1024). When a cap is hit, `write` blocks until an upload frees space. `close` never blocks on the cap, because D2 made it local-only, and nothing is ever refused or dropped because the network is slow. A full queue of large files is the only case where async writes degrade to sync-like waiting, and the status file says so.

### D11 — Status and logs carry the outcome

`.rift-mount-status` and `rift mount --status DIR` show, per path: `queued` (waiting), `uploading`, `staged` (uploaded, awaiting commit), `conflicted` (with the copy's path), `failed` (with retry count and last error). Each entry carries queued_at, completed_at and ms, so the benchmark that motivated this spec is reproducible from the log. Log lines keep the P11.2 D13 rule: no key, token, presigned URL or file contents.

### D12 — Escape hatch

`rift mount --sync-writes` restores P11.2 D6 exactly (upload in `flush`/`release`, conflict reported at close). It exists for debugging and for the A/B benchmark, not as a recommended mode. Async is the default.

## Failure modes

| Event | Behaviour |
|---|---|
| Network down | `close` still returns at local speed. The queue grows; uploads retry with backoff (1, 5, 30 s). At the cap, `write` blocks (D10). Cached reads keep working. |
| Server copy changed before the upload ran | Conflict copy, status entry, log (D5). The original keeps the server's bytes. |
| Path deleted remotely before the upload ran | Same conflict copy, and the status entry records the deletion (026). The original stays deleted. |
| Daemon crash with a non-empty queue | `ENOTCONN` until the supervisor restarts it; the new daemon re-enters the queue from `meta.db` + `outbox/` and resumes. `if_match` makes a retried upload that already landed a no-op conflict, which D5 turns into a copy only when the bytes genuinely differ. |
| Branch deleted | As P11.2: the mount turns read-only. Queued writes stay in `outbox/`, named by `rift umount`. |
| Key revoked / session refused | Uploads pause on 401 until the supervisor mints a new session; a dead key means cached reads only and the queue held locally (P11.2 D11). |
| Disk full in `outbox/` | `write` returns `ENOSPC`; nothing is queued half-written. |

## Interaction with the open mount problems

- **025 / 026 (lost edit on remote change or delete):** this spec widens the window those cases cover, because the upload now happens after `close`. It also makes their fix mandatory rather than optional: D5's conflict copy is the only signal, so the async path must not ship before the conflict-copy behavior passes its acceptance tests. The observed build (`src-94d685c0f0d5`) failed exactly here.
- **027 (quiet-window staging race):** unchanged by this spec. The race lives between upload and commit, and async close does not make that window longer. It is fixed by per-path commit ownership (P11.1 D3 `only_mine`), which is why this spec depends on D3 rather than re-solving it.
- **028 (two mounts, shared staging deadlock):** D8's umount drain removes the "umount abandons staged bytes" half. The wedge itself is the same shared-staging problem as 027 and waits on P11.1 D3.

## Acceptance tests

On a scratch branch, with the mount in default (async) mode:

- **Speed:** 100 x 1 KiB writes, each open+write+close: every close under 10 ms. All 100 committed with matching checksums within 60 s of the last close. Same shape as the 38.9 s benchmark case.
- **Read-your-writes:** write and close a file, then immediately `cat` and `md5sum` it through the mount: the new bytes, before any upload completes. `rift stat` on the branch still shows the old md5 until the upload lands.
- **Conflict after close:** write and close file A; before the upload runs (use `--upload-workers 1` and a stalled first upload to force ordering), `rift put` a different version of A plus commit. Result: A holds the put bytes, `A (conflict <UTC> <principal>).ext` holds the mount's bytes, and the status lists it. Repeat with the remote operation being `rift rm` + commit (026): same copy, and A stays deleted.
- **fsync:** write, `fsync`, then check the branch: the bytes are staged before `fsync` returns. A forced conflict during that upload makes `fsync` return EIO and the conflict copy exists.
- **Coalescing:** 5 saves of one file within a second with uploads stalled: one upload, with `base` = the pre-saves md5 and the final bytes. The branch history shows one change.
- **Crash:** queue 20 files, `kill -9` the daemon mid-upload, let the supervisor restart it: all 20 land once each, no duplicates beyond a conflict copy with identical bytes (which the test flags as a defect), nothing left in `outbox/` afterward.
- **Umount:** queue writes, immediately `rift umount`: it waits, commits, and leaves no staged bytes of its own (028 regression). With the network cut, umount times out, exits nonzero, names the unsent files, and the next mount uploads them.
- **Backpressure:** set `--write-queue-size` just above one 50 MiB file and queue three: the third `write` blocks until the first upload finishes; nothing is dropped or refused.
- **Sync mode:** `--sync-writes` reproduces the P11.2 D6 timing (a 1 KiB close costs a round-trip) and reports a forced conflict at close.
- **027 regression:** with P11.1 D3 live, repeat 027's race (mount uploads, a remote `put` + commit lands inside the quiet window): the loser gets a conflict copy or an explicit 409, never a silent overwrite. Without D3, this test stays xfail and the gap is named in the release notes, as today.

## Open questions

- **Q1. `fsync` waits (D6), or also goes async?** Proposal: waits. It is the only correctness point a program can rely on after close stops reporting. A purely async fsync makes data loss undetectable by design.
- **Q2. Coalesce queued writes to one path (D4), or preserve every intermediate version?** Proposal: coalesce. Intermediate versions never left the machine, and preserving them multiplies uploads and conflict copies for editor save loops.
- **Q3. Queue caps of 1 GiB / 1024 entries (D10)?** FlashDrive's equivalent cap, if any, is undocumented; these are picked to bound a runaway agent without affecting the benchmark shapes.
- **Q4. Async default on, `--sync-writes` to opt out (D12)?** Proposal: yes. The 350 ms close is the mount's worst measured trait, and every loss mode of async is covered by the conflict copy plus status, once 025/026's fix lands.
