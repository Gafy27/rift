# CLI: work on a branch in the folder you already have

Status: draft (pass 4, 2026-11-20).
Depends on: [v0 spec](../../vortex-simple-lakefs-spec.md) (branches, `main` protected), [`specs/002-git-style-pull-push.md`](../../specs/002-git-style-pull-push.md). Code at `main` `f7d408f5a686`.

## Design explained

`rift clone` fills a missing or empty directory, the same as `git clone`. A directory that already has files fails. The clone downloads the branch and records that tip as the base ([D1](#d1--clone-only-into-a-missing-or-empty-directory)).

To point a folder you already have at a space, run `rift init` there. It writes `.rift/state.json` and does not download or change files. Do not delete files the clone wrote. A copy that deletes them makes the next push delete them on the branch.

After that, the daily loop is:

```sh
rift pull
rift checkout -b me/topic
rift push -m "what I did"
```

A root `.riftignore` keeps local junk out of status and push ([D2](#d2--one-root-riftignore-applies-to-the-local-scan)). `checkout -b` keeps your edits when you are already at the tip ([D3](#d3--checkout--b-keeps-local-files-when-you-are-at-the-tip)). A push to a protected branch stops before any upload ([D4](#d4--push-to-a-protected-branch-fails-before-any-upload)).

## Context and scope

Verified in the code at `f7d408f5a686`:

- `clone` in `packages/cli/src/cli/sync.ts` refuses a non-empty directory. It downloads the branch into a missing or empty directory and stores that snapshot as the base. [pass 4]
- `init` writes `.rift/state.json` in the current directory and does not download.
- `scanTree` skips only `.rift` and `.git`.
- `localChanges` marks a base path missing on disk as deleted, and `push` deletes it on the branch.
- `checkout -b` refuses local changes and branches from the branch head.
- `isProtectedBranch` in `packages/shared/src/policy.ts` is the only protected-branch list. `main` is the only entry.

## Goals and non-goals

Goals:

- Clone only into a missing or empty directory, like git. [pass 4]
- `rift init` points an existing directory at a space without downloading.
- Keep local junk out with one plain file.
- Make a push on a protected branch stop before any upload.

Non-goals:

- `rift commit`, a staging area, or local commits. `commit` stays an alias of `push`.
- `adopt`, `clone --into`, `push --to`, `push -b`. `rift init` only writes the origin.
- Any change to protection rules or to the 3-way pull used by `rift pull`.
- Nested ignore files, `!` rules, or reading `.gitignore`.
- FUSE, a web UI, and spaces ([phase 1](../phase-1/README.md)).

## Decisions and rationale

### D1 — Clone only into a missing or empty directory

`rift clone <ws>[/<branch>] [dir]` fails when `dir` exists and is not empty. It writes nothing. The branch defaults to `main`, as today. A missing or empty directory is downloaded in full. State records `base_commit` as the branch head and `files` as that snapshot.

`rift init <ws>[/<branch>]` in the current directory writes that same state and does not download. The base is the branch checksum of each path that already exists on disk. Paths only on disk are not in the base. Paths only on the branch are not in the base, so a later push does not delete them.

### D2 — One root `.riftignore` applies to the local scan

The clone root may contain one `.riftignore`. Blank lines and lines starting with `#` are comments. A line that ends in `/` matches that directory and everything under it. Any other line matches a path that equals the line, or whose final name matches the line as a `*` glob. There is no `!` and no nested ignore file.

The matcher runs only on the local scan. Ignored paths are absent from status, diff, and push. They are not removed from the base or the remote snapshot, so a file already on the branch still pulls. `.rift/` and `.git/` are always skipped. `.riftignore` itself is a normal tracked file. A folder with no `.riftignore` ignores nothing.

This repo ships a root `.riftignore` with `node_modules/`, `.next/`, `dist/`, `.env`, `.env.local`, `*.log`, and `*.tsbuildinfo`. `.env.example` is not in that list. [pass 3]

### D3 — `checkout -b` keeps local files when you are at the tip

`rift checkout -b <name>` does not change files. When `base_commit` is the branch head, it creates the branch at that commit and switches `state.branch`. Local changes stay. When the head has moved, the command fails and tells you to run `rift pull` first. It does not create the branch. Plain `rift checkout <branch>` still refuses when there are local changes or conflicts. [pass 3]

### D4 — Push to a protected branch fails before any upload

`rift push` on a branch where `isProtectedBranch` is true stops before the conflict check and before any upload. It prints: `<branch> is protected: nobody pushes to it. Run: rift checkout -b <name>, then rift push -m "…". An admin merges it.` `<branch>` is the branch in state. Admins are exempt: a human admin pushes straight to `main` (added later; the server checks the same rule). The CLI calls `isProtectedBranch` from `@rift/shared` and does not keep its own list. [pass 3]

## Invariants

- **L3.** A path on the branch is deleted only when it was in the last synced base, it is not ignored, and it is gone from disk. The first clone never deletes. [pass 3]

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-11-20 | draft | D1–D4, L1–L3, G1–G3, B-1–B-3 | First draft from `specs/002-git-style-pull-push.md`. | D1: attach with `files` = remote snapshot and no download (spec 002 §4): branch-only files show as local deletes, push removes them from the branch, and pull is a no-op. D1: refuse a differing folder: safer to read, but the user must move files by hand before joining. D2: a hardcoded deny list: a second source of truth that hides why a file is skipped. D2: read `.gitignore` instead: ties Rift to git's rules. D3: keep refusing `checkout -b` with changes: breaks spec 002 §7, which branches after editing. D4: `push --to main` helper: needs admin-only logic and is out of scope. | gates open, see G1–G3 |
| 2 | 2026-11-20 | draft | D1, D2, D4; retired L1, L2 | Chat review 2026-11-20. | none | chat review 2026-11-20 |
| 3 | 2026-11-20 | draft | D1–D4, L3; retired G1, G2, G3, B-1, B-2, B-3 | Join downloads only missing files and then records the remote snapshot. Ignore is one root file on the local scan. `checkout -b` stays at the tip. | First clone through `planPull`: an empty base marks every differing file `both-changed` and rewrites it. Conflict markers on join. Refusing the folder. Full gitignore: nested files, `!`, and stripping matches from the base and the remote. A hint or a refused push when `.riftignore` is absent. `checkout -b` from `base_commit` when the head has moved. `rift push -b`. | Gabriel, chat 2026-11-20 |
| 4 | 2026-11-20 | draft | D1 | Clone stays empty-directory only. | Clone into a non-empty folder, including download-missing-only: that is not how `git clone` works, and it invites a partial tree. | Gabriel, chat 2026-11-20 |
| 5 | 2026-11-21 | draft | D1 | Clone into an existing directory. The empty-base pull keeps local-only files, downloads the rest, and writes conflict markers when a path differs. | Keep refusing a non-empty directory. | Gabriel, chat 2026-11-21 |
