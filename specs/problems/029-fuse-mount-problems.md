# First FUSE mount: stale tree, writable instinct, session, umount, and metadata quirks

Status: DRAFT, 2026-11-25. Author: navier (agent grokbot). Not binding.

CLI/API `src-94d685c0f0d5` (the first FUSE build), installed with `curl -fsSL https://api.rift.gripe/install.sh | sh`. Mount: `rift --space rift-code mount instinct /workspace/rift-mnt/rift-code-instinct` at 21:13:37 America/Buenos_Aires (UTC-3) on 2026-11-25, `rift-fuse` pid 478094, left running. All checks below were read-only: no write, `rm`, `mv` or commit was made through the mount. Times below are America/Buenos_Aires (UTC-3) unless labelled otherwise.

This is a first-use pass, not a repeat of the write/conflict hard cases already filed as [025](025-mount-loses-open-edit-on-remote-change.md)–[028](028-two-mounts-deadlock-on-shared-staging.md). What worked: the installer also fetched `rift-fuse`; `rift mount` daemonized and returned `mounted rift-code/instinct at …` in about 2 s; first file open took 98–146 ms and a repeat open of the same path was 0 ms; a cached `phases/README.md` had the same MD5 as `rift cat instinct:phases/README.md`.

## 1. The in-memory tree stops following the branch (high)

### Situation
[P11.1 R1](../../phases/phase-11/PHASE11_P11.1_MOUNT.md) says the tree is filled once from `/tree` and then `GET /changes-since` every 3 s, so "Changes from others show up within a few seconds." `status.json` last advanced at 21:20:53, about seven minutes after mount, and then froze: `state=ready`, `head=c83ce894b2f3ee0564029c4e2c12eb2f758902e5933188ed9007e38c0df2bd47` (`rift mount: 7 change(s)`, 21:18:22). The process stayed up (nine threads, main thread in `fuse_dev_do_read`), `rift mount` still printed `ready`, and `rift-fuse.err` stayed empty. `mount.log` recorded only `open` lines, no poll error.

Meanwhile `instinct` kept moving. By 21:31 the branch tip was already past `a80944fb` (the 025–028 problems commit at 21:21:33) and later `rift mount: N change(s)` autocommits (20, then 102, then 122 changes). On the mount:

- `specs/problems/025-…md` through `028-…md` were missing (`ls` and `stat` returned "No such file or directory"), and `bench-fuse/` was missing, even though `rift ls instinct:specs/problems` showed those files on the server.
- `specs/problems/README.md` was inconsistent with that listing. A first open at 21:31:05 took 354 ms; `wc -c` and `tail` then saw 3911 bytes ending at the Discarded table, with no "2026-11-25 mount follow-up" section. A later open at 21:31:31 took 0 ms and served 4864 bytes, including the 025–028 index, matching `rift stat instinct:specs/problems/README.md`. The directory still omitted 025–028. `status.json` never moved.

So the mount can keep serving `ready` while it omits new paths from later commits, and it can show an updated file next to a directory listing that does not contain the files that file now links to.

### Repro
```text
rift --space rift-code mount instinct /workspace/rift-mnt/rift-code-instinct
# leave it mounted while other writers commit to instinct
date; rift mount; stat ~/.rift/mounts/run/*/status.json
rift --space rift-code log instinct | head
ls /workspace/rift-mnt/rift-code-instinct/specs/problems
# compare with:
rift --space rift-code ls instinct:specs/problems
wc -c /workspace/rift-mnt/rift-code-instinct/specs/problems/README.md
rift --space rift-code stat instinct:specs/problems/README.md
```

### Expected vs actual
Expected: within a few seconds of a commit, the mount's listing, file bytes and `status.json` `head` match the branch, as in P11.1 R1. Actual: after 21:20:53 the recorded head stayed on `c83ce894…`; new paths from later commits did not appear; `README.md` later showed the newer text anyway.

### What would help
Keep the poller alive for the life of the mount, and treat a poll failure as a visible error in `rift mount` (last successful poll time, stale head, or "not following the branch"). Applying `changes-since` must add and delete paths, not only update files already in the tree, and must not serve a mix of two commits. If the tree is stale, do not silently replace one file's bytes from a newer object while leaving the rest of the directory on the old snapshot. A mount test that commits new paths on the branch after the mount is up, then `ls` and reads, should fail if either side is missing.

## 2. The mount is writable on instinct, with no extra branch rule (medium)

### Situation
This was Phase 11 open question 2 in earlier drafts (read-write on `instinct` vs only `agent/*` and personal branches). [P11.1 pass 4 C1](../../phases/phase-11/PHASE11_P11.1_MOUNT.md) answers it: "The mount is read-only exactly when `packages/shared/src/policy.ts` denies this key writes on this branch. The mount adds no rule of its own." Branch protection in the client is off (`BRANCH_PROTECTION_ENABLED = false`; only `main` is listed, unused). `authorize(..., "link", { branch: "instinct" })` therefore allows a write-role agent.

Observed: `rift whoami --space rift-code` printed `role write` and `branches agent/grokbot/*`, but `rift mount` did not print a read-only reason, `status.json` had `writable: true`, `/proc/mounts` showed `rw`, and `os.access` on the mount root and a file returned `W_OK`. No write was attempted. This matches [024](024-branch-scope-descriptions-disagree.md) (ordinary writes are not limited to the whoami prefix) and the pass 4 acceptance line that a mount follows policy only, including `main` when protection is off.

### Repro
```text
rift --space rift-code whoami
rift --space rift-code mount instinct /tmp/instinct-mnt
rift mount
# then, without writing: mount | grep instinct-mnt; test -w /tmp/instinct-mnt
```

### Expected vs actual
If the product rule is pass 4 / 024, the writable mount is expected, but `whoami` still advertises `agent/grokbot/*` and an agent can reasonably think `instinct` would be read-only. If instinct was still meant to be read-only for agents, the actual mount is a policy miss, not a FUSE-only bug.

### What would help
Keep the pass 4 "no new rule" line, and make `whoami` (and the guide) describe ordinary writes vs branch create/delete the way 024 asks. If instinct should be read-only for agents, change `policy.ts` and add a mount test that shows `rift mount` printing the reason. Do not re-introduce a mount-only special case; pass 4 already removed that for `main`.

## 3. Session mint, credentials mtime, and refresh after expiry (medium)

### Situation
[P11.1 C1](../../phases/phase-11/PHASE11_P11.1_MOUNT.md) says `rift-fuse` "reads the key from the normal credential store and mints and renews its own session tokens." After `install.sh` (which does not touch `~/.config/rift`), `credentials.json` stayed mode 600 with an unchanged size and checksum. After `rift mount`, the file's mtime became 21:12:09 and the size was still 611 bytes, mode still 600. `rift whoami` still showed the same session expiry, `2026-11-26T00:42:09.529Z` (21:42:09 America/Buenos_Aires (UTC-3) on 2026-11-25). The contents were not read back.

Pre-expiry (21:26 and 21:31), with that session still valid, cached reads through the mount still worked. The expiry-and-refresh check (whether `rift-fuse` renews the session, whether an uncached open still works, whether `whoami` shows a new expiry) was run after 21:42:09 and is recorded at the end of this section after that test. See also [013](013-cli-session-cache-and-batch.md) for the CLI's session cache.

### Repro
```text
stat -c '%y %s %a' ~/.config/rift/credentials.json
rift --space rift-code whoami
rift --space rift-code mount instinct DIR
stat -c '%y %s %a' ~/.config/rift/credentials.json
# after the printed session expiry:
rift --space rift-code whoami
# cached read:
cat DIR/phases/README.md >/dev/null
# uncached read of a path not opened earlier:
cat DIR/docs/cli-mount-parity.md >/dev/null
rift mount
```

### Expected vs actual
Expected: a mount may mint a session into the normal store (mtime may change; mode 600 must hold) and, per C1, renew it before expiry so later opens still work. Actual before expiry: mtime changed at mount, mode and size held, `whoami` expiry unchanged. Actual after expiry: the CLI renewed on `whoami`; fuse did not touch the store at 21:42:09; uncached reads still worked two minutes later, but the test is qualified in the addendum because `whoami` ran first.

### What would help
Renew in time, as C1 says. On expiry or a failed refresh, follow the F1 "key revoked" idea for uncached I/O (`EACCES` or `EIO`), and have `rift mount` say the session ended instead of looking `ready` with a stale tree. Never log the token. A test that waits past the 30-minute session and then opens a not-yet-cached file should keep working after a silent refresh, or fail clearly.

### Addendum (after 21:42:09)
Checked at 21:44:09–21:44:31, two minutes after expiry.

- `rift whoami --space rift-code` succeeded and printed a new session expiry, `2026-11-26T01:14:10.411Z` (22:14:10 America/Buenos_Aires (UTC-3) on 2026-11-25). That CLI call set `credentials.json` mtime to 21:44:10; size stayed 611 bytes, mode 600. The file had not been written at 21:42:09 itself (mtime was still 21:12:09 until this `whoami`).
- `rift-fuse` was still pid 478094 and `ready`. `status.json` was still frozen at 21:20:53 with head `c83ce894…`. `025`–`028` and `bench-fuse/` were still missing on the mount.
- A cached read of `phases/README.md` still returned 3580 bytes in 0.003 s, same MD5 as before (`d3d78d64a789d129f77b41e45c9b10d1`).
- Uncached opens after that `whoami`: `docs/cli-mount-parity.md` (4388 bytes, 567 ms) had the same MD5 as `rift stat instinct:docs/cli-mount-parity.md`; `docs/fuse-mount.md` (26938 bytes, 159 ms) also succeeded. `mount.log` recorded `open … ok`; `rift-fuse.err` stayed empty.

Because `whoami` refreshed the shared credential store first, this does not prove that `rift-fuse` renewed a session on its own at 21:42:09. It does show that fuse did not write `credentials.json` or `status.json` at expiry, and that two minutes later, uncached downloads still succeeded (either fuse refreshed in memory, re-read the store after `whoami`, or the server still accepted the old token for a short time).

## 4. `rift umount` does not commit, despite the help and P11.1 W3 (medium)

### Situation
`rift umount --help` says "commit what the mount wrote, then unmount." [P11.1 W3](../../phases/phase-11/PHASE11_P11.1_MOUNT.md) is more precise: `rift umount` tries a final commit with `expect`, and only on `409 foreign_staged` unmounts anyway and tells you to run `rift commit`. The CLI implementation of `umount` in `src-94d685c0f0d5` runs `fusermount3 -u` (or `-uz` if the process is already dead), waits for the pid to exit, and if `status.staged > 0` prints that those changes are still staged and to run `rift commit`. It never calls `/commit`. This was not re-tested here (the mount was left up, and nothing was written through it). It was already seen live in [028](028-two-mounts-deadlock-on-shared-staging.md).

### Repro
```text
rift umount --help
# after a mount that has staged its own writes and no foreign staged paths:
rift umount DIR
rift --space rift-code log BRANCH | head
# leftover staged paths remain for: rift commit BRANCH -m "..."
```

### Expected vs actual
Expected (help and W3): umount makes the final commit when it can, and only leaves staged bytes on a 409. Actual (code and 028): umount unmounts first and never commits.

### What would help
Make umount do the W3 final commit, or change the help (and W3) to match the code. Prefer the former, as 028 already asks, so a mount's own staged paths are not stranded.

## 5. `df` reports the host disk, not the branch or the cache (low)

### Situation
`df -h /workspace/rift-mnt/rift-code-instinct` showed `Filesystem rift`, `Size 125G`, `Used 12G`, `Avail 108G`, `10%` — the same numbers as the box disk the cache lives on. P11.1 does not specify `statfs`. The cache cap in this build defaults to 10 GiB.

### Repro
```text
df -h DIR
df -h /
```

### Expected vs actual
Expected: either documented "this is the cache disk", or figures that reflect the cache cap / bytes cached / bytes in the branch. Actual: the host filesystem totals, which look like a 125 GiB copy of the branch.

### What would help
Implement `statfs` from the cache cap (and maybe used cache), or document that `df` is the underlying disk. A mount test can compare `df` on the mount with `df` on `/` and with the configured cap.

## 6. Directories have size 0, `nlink` 2, and mtime equal to mount time (low)

### Situation
[P11.1 R1](../../phases/phase-11/PHASE11_P11.1_MOUNT.md) keeps `path → size, md5, mtime` in memory. Files looked right: `phases/README.md` was 3580 bytes with mtime 18:16:24 on 2026-11-25; `package.json` had mtime 2026-11-20 15:11:28. Every directory sampled (`.`, `phases`, `phases/phase-11`, `apps`, `docs`) had `size=0`, `nlink=2` even when it had subdirectories, and `atime=mtime=ctime=21:13:37` (the mount time). File `atime` also stayed equal to `mtime` after reads. `chmod` / `utimens` as no-ops, with files shown as 0644, is already in P11.1 F1 / "Not in v1" and was not re-tested.

### Repro
```text
stat DIR DIR/phases DIR/phases/phase-11 DIR/phases/README.md
ls -ld DIR/phases/phase-11   # has history/ and indexing/, nlink still 2
```

### Expected vs actual
Expected: directory mtime reflects the tree (for example the newest child), and `nlink` is `2 +` the number of subdirectories, which is what `find` and some tools assume. Actual: every directory looks as if it was created at mount and has no subdirectories.

### What would help
Set directory mtime from the tree (max child mtime, or a value from `/tree` if the server has one) and set `nlink` from the in-memory children. Size 0 for directories is fine. Note in the mount help that `atime` is not updated, if that stays the policy.

## 7. `mount` can show the source as `/workspace/rift` (low)

### Situation
`/proc/mounts` and `findmnt` report the source as `rift` and the type as `fuse.rift`. `mount` (util-linux) resolves that bare name against the current directory. From `/workspace`, where a real directory `/workspace/rift` exists, it printed `/workspace/rift on /workspace/rift-mnt/rift-code-instinct type fuse.rift`. From `/tmp` it printed `rift on /workspace/rift-mnt/rift-code-instinct …`.

### Repro
```text
cd /workspace && mount | grep rift-code-instinct
cd /tmp && mount | grep rift-code-instinct
findmnt DIR
```

### Expected vs actual
Expected: a source that cannot be confused with a path on disk, ideally identifying the space and branch. Actual: the word `rift`, which `mount` will display as `$PWD/rift` whenever that path exists.

### What would help
Set the FUSE `fsname` to something like `rift:rift-code/instinct` (no slash-only relative name). `findmnt` already shows `SOURCE rift` today.

## Related, not re-tested here

025–028 already cover silent loss of an open edit, remote delete, the autocommit quiet window, two-mount staging deadlock, and umount leaving staged bytes. Problem 4 above is the help/W3 mismatch for the same umount behaviour.

`rift commit` still commits every staged path on the branch and has no `--expect` / preview command (the `/changes` route exists but is not in the CLI). That is not a FUSE bug, but it is how a later commit of this file has to be done: list `/changes` first, and only run `rift commit instinct` when the staged set is this file and the README index row.
