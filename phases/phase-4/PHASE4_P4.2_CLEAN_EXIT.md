# P4.2 — `rift sync wait`: the clean-exit contract

Status: draft (2026-11-21).
Depends on: [P4.1](PHASE4_P4.1_SYNC_DAEMON.md).

## Why

Short-lived agent jobs end with a report, and the sandbox disk can be wiped right after. The job must be able to say "everything is pushed" before it reports done, and a silent unflushed write is the worst case. One command makes that a checkable fact instead of a hope.

## Do

`rift sync wait [--timeout N]` (default 30 s) runs in a synced folder and exits only when the branch contains every non-ignored local change.

- With a `rift sync` daemon running (it writes `.rift/sync.pid` and `.rift/sync.state`): wait until the daemon reports the tree clean, then verify once against the branch head. Print `clean at <commit>` and exit 0.
- With no daemon: do one scan-and-push itself (equivalent to `rift sync --once`), then the same verify. So the contract works in scripts that never start a daemon.
- On timeout or a failed verify, exit 3 and print what is still unpushed, one path per line, max 20.
- If the branch head moved (another writer), exit 4 with the same message as P4.1.

`rift sync status` prints the same information without waiting: `clean at <commit>` or `N file(s) unpushed` plus the list. Exit 0 clean, 1 dirty, so `rift sync status || rift sync wait` works in scripts.

## Done when

- A script that writes a file and immediately runs `rift sync wait` never prints `clean` before a second session can `rift cat` the file. Tested with the file written in the same millisecond as the wait starts.
- `rift sync wait` in a clean tree returns in under 1 s.
- Timeout with the API unreachable exits 3 and lists the unpushed paths.
- No daemon, changes pending: `wait` pushes them and exits 0; a following `status` says clean.
- The branch head moved by another writer: exit 4, nothing uploaded.
