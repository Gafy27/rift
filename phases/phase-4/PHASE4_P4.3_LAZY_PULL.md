# P4.3 — Lazy pull: `rift materialize PATH` and a checksum cache

Status: implemented (2026-11-22) in `packages/cli/src/cli/sync.ts`, `src/cli/materialize.ts`, `src/cache.ts`; tests in `packages/cli/test/lazy-pull.test.ts`. Not yet run against the live API.
Depends on: [P4.1](PHASE4_P4.1_SYNC_DAEMON.md), [P2.1](../phase-2/PHASE2_P2.1_GIT_STYLE_SYNC.md) (clone state), [P2.7](../phase-2/PHASE2_P2.7_BATCHED_TRANSFER.md) (`/download-urls`).
Build after P4.1.

## Why

Cold start. A `rift-code` clone was 7.6 s for 771 files (2026-11-22); install and login cost more than that today, so this saves a few seconds per job now. It is the pain at 10,000+ files, or with large binaries such as the dano PDFs. The trigger to care is a clone over about 15 s. Those repos are expected, so it stays in this phase, second after the daemon.

## Do

`rift clone --lazy <ws>/<branch> [dir]` writes `.rift/state.json` with the snapshot (`base_commit`, every path and checksum, each marked `lazy`) and downloads no file bodies.

`rift materialize PATH` fetches that file, or every lazy file under that directory. PATH is required. There is no fetch-the-whole-tree form.

Fetch goes through `~/.rift/cache/<checksum>`:

1. Checksum in the cache: link or copy it into place. No network.
2. Otherwise fetch via `/download-urls`, write the cache first, then link into place.
3. A file already on disk with that checksum is left alone and unmarked.

No eviction. Two clones on one machine share the cache.

A path still marked `lazy` is not a local delete and not a modification. `status` shows it as `lazy`. `rift sync` does not push it and does not fetch it. `cat`, `get`, and `grep` read a ref on the server and do not materialize.

## Done when

- `rift clone --lazy` downloads zero file bodies and finishes in one round trip after the branch lookup.
- `rift materialize specs/` fetches exactly the lazy files under `specs/` and nothing else. `rift materialize` with no PATH does not fetch.
- Materializing a file whose checksum is already in the cache does no download.
- `status` on a fresh lazy clone shows no `modified` entries.
- `rift sync --once` in a lazy clone pushes local edits, does not delete lazy paths, and does not download them.

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-11-21 | draft | | Lazy clone, `materialize`, the checksum cache. | | |
| 2 | 2026-11-21 | draft | | `cat`, `get` and `grep` are not materialize triggers. | `cat`, `get`, `grep` reading lazy files from the clone. | designer, from the 2026-11-21 brief |
| 3 | 2026-11-22 | draft | | Brought back, smaller, second after the daemon. PATH is required. Cache stays. Sync does not fetch or delete lazy paths. No eviction. | `materialize` with no PATH. Sync fetching on demand. Cache LRU. | Gabriel, chat 2026-11-22 |
