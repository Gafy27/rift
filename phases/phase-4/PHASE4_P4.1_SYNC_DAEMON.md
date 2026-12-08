# P4.1 — `rift sync`: local watch, batched push

Status: draft (2026-11-21).
Depends on: [P2.1](../phase-2/PHASE2_P2.1_GIT_STYLE_SYNC.md) (clone/init, `.rift/state.json`, `scanTree`, `localChanges`), [P2.7](../phase-2/PHASE2_P2.7_BATCHED_TRANSFER.md) (`/upload-urls`, `/link-batch` — both routes verified live on branch `instinct`, 2026-11-21).

## Why

Agents work in short jobs and pay per-call cost for every file. With a daemon running, the agent edits plain local files and the branch follows within about a second. The manual `rift push -m` loop keeps working; the daemon is the same push, automated.

## Do

`rift sync` runs in the foreground in a clone or init folder. It holds one session open and loops:

1. Scan once at start (`scanTree` + `localChanges`, as `status` does in `packages/cli/src/cli/sync.ts`) and push whatever differs.
2. Watch the tree with `fs.watch` (recursive on macOS/Windows; on Linux a per-directory watcher set up at start and when directories appear). A change starts a 200 ms settle timer; each new change resets it.
3. When the timer fires, push the changed paths as one batch: one `/upload-urls` call, the S3 transfers, one `/link-batch` call (P2.7). Deletions go in the same batch, subject to the same rules as push (L3: only paths that were in the base and are gone from disk).
4. Print one line per batch: `pushed 3 file(s), 12.4 KiB -> <commit>`. `--json` prints NDJSON.

Rules:

- `.riftignore` applies exactly as in push (P2.1 D2). Ignored paths are never pushed.
- **Pull (added).** The daemon reads the branch head every `pollMs` (default 5000) and at each batch. If the head has moved past `base_commit` (someone else pushed), it runs the same 3-way merge as `rift pull` before it pushes: local edits the branch did not touch stay local and go up in the batch. If the head moves again between that pull and the push, it pulls again, up to three passes, then stops with exit 4.
- **Conflicts stop the daemon.** A pull that leaves a conflict stops it with exit 1 and names the paths, before any push. Conflict markers are never published. It never force-pushes.
- `rift sync --once` does the pull (if moved) and the push, then exits 0. This is the fallback where `fs.watch` is unavailable or unreliable, and the scriptable form.
- The daemon uses the key's existing session; it renews the session token as it expires, the same as any long command.

## Done when

- Edit a tracked file in a synced folder: it is readable from a second session (`rift cat`) within 2 s, with no command run in the synced folder.
- 50 file edits inside one second produce at most 2 push batches, not 50.
- Delete a file that was in the base: the branch deletes it. Delete a file that was never pushed: nothing happens remotely.
- An ignored path (`.env`, `node_modules/`) is never pushed, however often it changes.
- Push to the same branch from a second clone: within one poll interval the daemon pulls that commit into the folder. A local edit to a path the other clone changed stops the daemon with exit 1, and it uploads nothing.
- `rift sync --once` in a clean tree exits 0 and pushes nothing; with changes it pushes exactly one batch.
- Kill the daemon mid-batch: the branch holds either the old commit or the whole batch, never a partial path set (inherits `link-batch` per-item reporting; a retried `--once` converges).

## Open questions

- **Q1.** Linux has no recursive `fs.watch`: keep a watcher per directory, or poll `scanTree` every 2 s on Linux only? Proposal: per-directory watchers, poll as fallback when the watch limit is hit.
