# Phase 11 research index

**Objective:** know what the current server and CLI give a pure mount, and what P11.1 must add, at file:line.

**Exit criteria:** every server change in P11.1 cites the code that lacks it, and every call the mount makes names an existing route or S1/S2.

**Locked defaults** (2026-11-25, Gabriel, chat t390u–t404u): a pure FUSE mount (FlashDrive / SpaceFS model), no clone; Rust on `fuser`; FUSE-T / WinFsp later; no dependency on Phase 5, polling first; server prerequisites first; design only, DRAFT.

**Pass 3 (2026-11-25):** one spec, `../PHASE11_P11.1_MOUNT.md`. Server changes are only `changes-since` and `/move`. The commit-paths branch dance and the md5 check are on its Later list, so their research is no longer needed for v1.

**Pass 4 (2026-11-25):** `/move` is replaced by `dst_if_match` on the existing `/copy`. No other research change.

**Open research:** whether the bucket uses SSE-S3 or SSE-KMS (decides whether an S3 ETag check could ever serve as the md5; Later list only).

| Note | Question | Status |
|------|----------|--------|
| [`CURRENT_CODE_READING.md`](CURRENT_CODE_READING.md) | What do the API, shared package and CLI do today that a mount needs? | **draft** (pass 2, gaps table updated for pass 3, 2026-11-25). Feeds P11.1 |

See also: [`docs/fuse-mount.md`](../../../docs/fuse-mount.md), [`../phase-2/indexing/FILESYSTEM_PARITY_REVIEW.md`](../phase-2/indexing/FILESYSTEM_PARITY_REVIEW.md), [`../phase-4/README.md`](../phase-4/README.md).
