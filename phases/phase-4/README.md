# Phase 4 — Auto sync

Specs and tickets sit here. `prompts/` holds design and implementation session prompts, `history/` holds retired or absorbed docs, and `indexing/` holds the research notes for this phase.

**Objective:** a person or agent points a folder at a branch once, then just edits files. A daemon keeps the branch up to date in the background, `rift sync --once` confirms the push before the job ends, and `rift materialize PATH` fetches only the files a large clone should not have downloaded.

**Status:** designing (2026-11-22). Order: P4.1, then P4.3. P4.2 and P4.4 are retired. Requested by Gabriel, chat 2026-11-21 ("cheap automatic sync like fuse ... super simple and usable"). Cold start brought back 2026-11-22.

## Boundaries

- Clone, init, push, pull and `.riftignore` live in [Phase 2](../phase-2/README.md) (P2.1, P2.2, P2.7). This phase adds a daemon on top; it does not change the manual loop.
- P4.1 watches the *local* tree and polls the branch head for remote changes. Faster pulls (a long-poll on the branch route, diff-based) are [Phase 5](../phase-5/README.md) P5.2.

## Why

Per-call cost dominates agent work today: every file read or write is a session, a round trip and a Node start (benchmarks 2026-11-20/21, `bench-p2.12.json`). A long-lived daemon holds one session and one connection, so agents use plain local files at full disk speed and Rift becomes the backup and share layer. Gabriel asked for the cheapest option that feels like FUSE without FUSE.

## Out

- **FUSE mount.** Needs privileges agent sandboxes often don't have (no `/dev/fuse`), behaves differently per OS, and a network hiccup becomes a hung `ls`. The daemon gives the same feel without a mount.
- **A write lease on shared branches.** Several clones may run `rift sync` on one branch. The daemon pulls the others' commits with the same 3-way merge as `rift pull`, and stops on a conflict. Nothing takes a lease (P4.4 retired).

## Files

| File | What |
|------|------|
| `PHASE4_P4.1_SYNC_DAEMON.md` | **implemented** (2026-11-22) P4.1. `rift sync` watches the local tree, debounces ~200 ms, and pushes each batch in one request through the P2.7 routes. `--once` is the one scan-push and the "everything is pushed" check. Pulls commits from other clones (polled head, 3-way merge), and stops on a conflict. |
| `history/PHASE4_P4.2_CLEAN_EXIT.md` | **RETIRED by P4.1** (2026-11-21). `rift sync wait` / `status` and the pid files. `--once` covers it. |
| `PHASE4_P4.3_LAZY_PULL.md` | **implemented** (2026-11-22) P4.3. Second, after the daemon. `rift clone --lazy` writes the snapshot and no bodies. `rift materialize PATH` fetches that path through `~/.rift/cache/<checksum>`. No fetch-the-tree form. |
| `history/PHASE4_P4.4_WRITE_LEASE.md` | **RETIRED** (2026-11-21). Branch write lease, heartbeat, `--steal`. Dropped. The head-moved stop in P4.1 stands. |
