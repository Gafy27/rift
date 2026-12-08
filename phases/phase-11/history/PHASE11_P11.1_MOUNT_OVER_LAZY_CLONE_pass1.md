# P11.1: `rift mount` as a FUSE view over a lazy clone

> **RETIRED by P11.2 pass 2** (2026-11-25) — do not run. Pass 1 of Phase 11 (mount over a lazy clone). Replaced by the pure mount in `../PHASE11_P11.1_SERVER_PREREQUISITES.md` and `../PHASE11_P11.2_LINUX_MOUNT_ENGINE.md`, because the lazy clone grows a disk copy of the branch (Gabriel, 2026-11-25). Links below are relative to the phase folder and may not resolve from `history/`.

Status: **DRAFT** (pass 1, 2026-11-25). Design only; not BINDING until Gabriel says yes. No program sibling or tickets.
Depends on (all implemented on `instinct` `b0d1869c3b49`): [P4.3](../phase-4/PHASE4_P4.3_LAZY_PULL.md) lazy clone, `materialize` and checksum cache; [P4.1](../phase-4/PHASE4_P4.1_SYNC_DAEMON.md) `rift sync`; [P2.7](../phase-2/PHASE2_P2.7_BATCHED_TRANSFER.md) batch routes; [P2.1](../phase-2/PHASE2_P2.1_GIT_STYLE_SYNC.md) / [P2.2](../phase-2/PHASE2_P2.2_SAFE_PUSH_AND_IGNORE.md) clone state and ignore rules.
Research: [`indexing/CURRENT_CODE_READING.md`](indexing/CURRENT_CODE_READING.md).

## Design explained

`rift mount instinct ~/rift` makes a lazy clone of the branch in a hidden folder. That is one tree listing and no file bodies (P4.3). It then starts the same sync loop `rift sync` runs (P4.1), and mounts a small FUSE filesystem at `~/rift` that shows the hidden clone.

The FUSE layer adds the one thing a lazy clone cannot do. Every path in the snapshot shows up with its real size, including the files not yet fetched. Opening one asks the CLI to materialize it, and that file comes in from the shared checksum cache or one `/download-urls` batch for its folder. Everything else passes through to real files on disk. When a program saves, the FUSE layer tells the sync loop, and the loop pushes with `ifMatch` exactly as `rift sync` does today.

Nothing about pushing, pulling, merging, conflicts or caching is new. A mount is a lazy clone plus `rift sync` plus a view. Phase 4 ruled out FUSE as the sync mechanism, and this keeps that: sync is still the daemon. FUSE is only how a lazy clone looks.

## Decisions

### D1 — The mount is a lazy clone plus the P4.1 loop, in one CLI process

- `rift mount BRANCH DIR` creates or reuses a backing clone at `~/.rift/mounts/<space>/<branch-slug>/`. It uses `clone --lazy` (`cli/sync.ts:221-254`) and keeps the folder across mounts.
- The same `rift mount` process runs the `watchAndSync` loop (`cli/watch.ts:90`) on that folder, with its settle timer, head poll, one queue and one session. No second sync engine is written.
- `materialize` runs in that process, through the same `enqueue` queue (`cli/watch.ts:110`). `state.json` then has one writer. A separate `rift materialize` process would race the loop on that file.
- The key, the session and every API call stay in the CLI (Phase 7 "one engine: the CLI").

### D2 — The FUSE helper is a view, not a client

`rift-fuse` (Rust, P11.2) holds no key and makes no network call. It knows:

- **the snapshot:** path → size, checksum and lazy flag, sent by the CLI at start and again after every pull and push;
- **the backing folder:** real files for everything not lazy.

`lookup`, `getattr` and `readdir` are answered from those two sources with no network. A lazy file reports its snapshot size, so `ls -l`, `du` and `find -size` are right before anything is fetched.

### D3 — Fetch on open, a folder at a time

- Opening a lazy file asks the CLI over the local socket (P11.2 D3) to materialize it. The helper blocks that `open` until the CLI answers, then passes through to the real file.
- The CLI materializes the file's folder, not just the file. Only the lazy files directly in that folder count, up to 128 paths and 64 MiB; a file over 4 MiB is fetched alone. That is one `/download-urls` chunk and 16 parallel GETs, the same path `rift materialize DIR` takes today (`cli/materialize.ts:26-80`). It makes `grep -r` and builds cost about one batch per folder. Live, `phases/phase-4` took 0.47 s.
- Bytes come from `~/.rift/cache/<md5>` first (`packages/cli/src/cache.ts`). The md5 check and the copy (not a hard link) into place are unchanged.
- Only `open` triggers a fetch. `stat`, `readdir` and `access` never do, so `ls -R` and `find` cost nothing.

### D4 — Writes go to the backing file, and sync pushes them

- Opening a lazy file for writing materializes it first (D3), then writes go straight to the backing file. A new file is created in the backing folder.
- On `release`, `rename`, `unlink` and `mkdir`, the helper tells the CLI the path changed, and the CLI starts the settle timer the watcher uses. The loop's `fs.watch` keeps running as a second signal, because P4.1 Q1 (recursive watch on Linux) is not settled.
- The push is the P4.1 push: `ifMatch` on every put and delete (`cli/sync.ts:643-644`), `/upload-urls` and `/link-batch`, then one commit per batch. The mount sets a longer settle time, 2 s instead of 200 ms (`--settle`), so an editor's write, rename and chmod burst becomes one commit.
- Commits: each batch is a commit, as with `rift sync`. There is no separate "staged until `rift commit`" mode, because the P4.1 push always commits, and the foreign-staged check (`cli/sync.ts:666-674`) protects other writers' staged work.

### D5 — Editor and OS temp files never reach the clone

There is no default ignore list today (`packages/cli/src/ignore.ts:14-16`). Anything written into the backing folder would be pushed unless the branch's `.riftignore` covers it. So the helper keeps these names in a scratch folder outside the clone (`~/.rift/mounts/.../scratch/`) and serves them from there:

`*.swp`, `*.swo`, `*.swx`, `*~`, `.#*`, `#*#`, `4913`, `.DS_Store`, `._*`, `Thumbs.db`, `.~lock.*#`.

Renaming a scratch file to a real name moves it into the clone, which is how editors save. Renaming a real file to a scratch name moves it out, and that counts as a delete. The list lives in one place in the helper. Paths `.riftignore` covers are written to the clone as usual and simply never pushed.

### D6 — Rename is local; no `/move` needed

The server has no `/move` (P2.13 D1 is not built). A rename on the mount is a `rename(2)` in the backing folder. The next push carries it as one delete and one add in the same `/link-batch` call and the same commit, each with `ifMatch`. Renaming a folder is the same, path by path, in one batch of up to 128 paths per chunk. Renaming a lazy file materializes it first (D3), because the P4.1 push works on files on disk. A rename with no fetch would need a server-side move (P11.3 L5).

### D7 — Conflicts follow P4.1 as it is today

- Pull is the P4.1 3-way merge. Text gets markers in place, and a binary file keeps the local copy and writes `PATH.remote` (`cli/sync.ts:98-117`).
- Any conflict stops the sync loop (`refuseIfConflicted`, `cli/watch.ts:27`), as `rift sync` does. The mount stays up: reads keep working and writes stay local. `rift mount --list` and the helper's status file `.rift-mount-status` at the mount root show `sync stopped: conflict in PATH`. The user runs `rift resolve PATH` in the backing folder, or `rift mount --resolve DIR PATH`, and the loop restarts.
- A push refused by `ifMatch` (`status: conflict`) is handled the same way: the loop pulls, and the merge decides.
- Better conflict handling (no stop, `name.conflict-<clone>.ext`) is P5.3, which is not built. It is a later improvement (P11.3 L2), not a dependency.

### D8 — Freshness is the existing 5 s poll

Remote changes arrive through the P4.1 head poll (`pollMs` 5000, `cli/watch.ts:18`) and the full-tree `pullTo` (`cli/sync.ts:524`). After each pull the CLI sends the helper the new snapshot, and the helper drops the kernel cache for changed paths. `rift mount --refresh DIR` forces a poll now. The P5.2 long-poll and diff pull are later (P11.3 L1).

## What this does not do

- It writes nothing to a protected branch: the mount is read-only on `main` (P11.2 D6).
- It does not commit only some paths. A commit publishes every staged path, which is why the foreign-staged check exists.
- It never evicts the cache. P4.3 pass 3 rejected eviction, and a mount over a large branch fills `~/.rift/cache` (Q3).
- It does not run where `/dev/fuse` is missing. `rift mount` says so and suggests `rift clone --lazy` plus `rift sync`.

## Acceptance

- `rift mount instinct DIR`: the mount is ready in about 1 s for about 1,000 files. `ls -R DIR` and `find DIR -name '*.md'` make no API call after the initial tree.
- `cat` of a file in a folder that has not been opened yet: one `/download-urls` call, then the bytes. A second `cat` of a sibling: no network.
- `grep -r PHRASE DIR` gives the same hits as `rift grep` on the same commit.
- On a scratch branch:
  - create, edit, append, rename (file and folder), delete, and `mkdir -p a/b && echo x > a/b/c` each appear in `rift log` and `rift cat` within settle time plus one push;
  - `vim -c wq` and "write a temp file, then rename it" each make one commit, and no `.swp`, `~` or `4913` path ever appears on the branch.
- A `rift put` from another session to a file open in the mount: within one poll, the mount shows the new bytes, or, if both sides changed, markers or `PATH.remote` plus `sync stopped`. Nothing is silently lost.
- `rift umount DIR` leaves the backing clone. A later `rift mount` of the same branch reuses it and fetches nothing it already has.

## Open questions

- **Q1.** Should a mount commit every batch (D4, like `rift sync`), or stay staged until `rift commit`? Staged would need a new push mode and clashes with the foreign-staged check. Proposal: commit per batch, with a 2 s settle.
- **Q2.** Should read-write mounts of shared branches such as `instinct` be allowed, or only `agent/<name>/*` and personal branches? On a shared branch, the conflict stop and foreign-staged refusal will stall the mount often.
- **Q3.** Cache growth: accept no eviction (P4.3), or allow a mount-only size cap? A cap reopens a rejected P4.3 decision.
- **Q4.** Materialize the folder (proposed) or only the file opened? A folder costs more bytes but fewer calls on `grep -r`.
- **Q5.** Should the backing clone stay after `rift umount` (proposed, so a remount is fast) or be removed?

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-11-25 | draft | D1–D8 | First pass. The mount is a view over a P4.3 lazy clone, kept up to date by the P4.1 loop. Built only on implemented code. | A separate Rust sync core with its own API client, if-match writes and conflict copies (the earlier "phase 3" draft of the same day): it duplicated P4.1 / P4.3 and leaned on P5 and P2.13, which are not built. | Gabriel, chat 2026-11-25 (t397u–t400u) |
