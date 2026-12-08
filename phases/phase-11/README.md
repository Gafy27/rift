# Phase 11 — Pure FUSE mount

Specs sit here. `history/` holds retired docs, and `indexing/` holds the research notes for this phase ([`indexing/README.md`](indexing/README.md)).

**Objective:** `rift mount BRANCH` shows one Rift branch as ordinary files with no copy of the branch on disk. Opening a file downloads it into a capped cache. Saving uploads it on close. A save that collides with someone else's is merged, or saved beside the original. Nothing is lost.

**Status:** designing (2026-11-25). Pass 4, **DRAFT**, one spec, awaiting Gabriel's review. Build order: read-only mount (no server change), then writes, then merge and autocommit.

## Relation to other phases

- [Phase 4](../phase-4/README.md) put FUSE out for sync (no `/dev/fuse` in many sandboxes, hung `ls` on a bad network). That stays true: `rift clone` plus `rift sync` remains the default for agents and offline work. The mount is opt-in.
- It does not use the P4.1 daemon or a clone. It reuses the batch routes, `/copy` ([P2.7](../phase-2/PHASE2_P2.7_BATCHED_TRANSFER.md)), `if_match` with the path lock ([P2.9](../phase-2/PHASE2_P2.9_WRITE_INTEGRITY.md)) and `.riftignore` ([P2.2](../phase-2/PHASE2_P2.2_SAFE_PUSH_AND_IGNORE.md)).
- It does not need [Phase 5](../phase-5/README.md). It polls; the long-poll is on the Later list.
- Who may write which branch stays with `packages/shared/src/policy.ts`. The mount adds no rule.
- Supersedes the GeeseFS + S3-proxy client in [`docs/fuse-mount.md`](../../docs/fuse-mount.md).

| File | Role |
|------|------|
| `PHASE11_P11.1_MOUNT.md` | **draft** (pass 4, 2026-11-25). The whole v1: server S1 `changes-since`, S2 `dst_if_match` on `/copy`, S3 `expect` on `/commit`; one Rust `rift-fuse` process, no flags; in-memory tree with 3 s polling; whole-file LRU cache; one `save` routine (close, rename-over, delete) with `if_match`, 3-way text merge, conflict copies; editor junk local; autocommit that never commits foreign staged files; diff3 merge with shared golden fixtures. |
| `history/PHASE11_P11.1_MOUNT_pass3.md` | **RETIRED by pass 4** (2026-11-25). Pass 3: `/move` route, `EBUSY` on rename, flags. |
| `history/PHASE11_P11.1_SERVER_PREREQUISITES_pass2.md` | **RETIRED by P11.1 pass 3** (2026-11-25). Pass 2 server prerequisites (D1–D5). |
| `history/PHASE11_P11.2_LINUX_MOUNT_ENGINE_pass2.md` | **RETIRED by P11.1 pass 3** (2026-11-25). Pass 2 mount engine (D1–D13): supervisor, block cache, generation counters. |
| `history/PHASE11_P11.3_LATER_pass2.md` | **RETIRED by P11.1 pass 3** (2026-11-25). Folded into the Later list. |
| `history/PHASE11_P11.1_MOUNT_OVER_LAZY_CLONE_pass1.md` | **RETIRED by pass 2** (2026-11-25). The mount as a view over a lazy clone. Replaced because of disk use. |
| `history/PHASE11_P11.2_LINUX_HELPER_AND_COMMANDS_pass1.md` | **RETIRED by pass 2** (2026-11-25). Pass 1 helper and commands. |
