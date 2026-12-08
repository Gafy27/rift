# 002: Git-style clone on a branch — pull and push

Status: DRAFT, 2026-11-20. The factory copy is [phases/phase-2/PHASE2_P2.1_GIT_STYLE_SYNC.md](../phases/phase-2/PHASE2_P2.1_GIT_STYLE_SYNC.md). This file states the same rules.

Related: [specs/problems/push-to-main-problems.md](problems/push-to-main-problems.md).

## 1. Problem

People cloned into `/tmp` and copied a local tree over it with deletes. The next push removed files from `main` that the copy had dropped.

## 2. Daily loop

```sh
rift clone <workspace>[/<branch>] <empty-dir>
rift pull
rift checkout -b <name>
rift push -m "message"
```

No new verb. No `rift commit`. `commit` stays an alias of `push`. No `push --to` and no `push -b`.

## 3. Clone

`rift clone` only accepts a missing or empty directory, the same as `git clone`. A directory that already has files fails, and nothing is written. The clone downloads the branch and records that tip as the base.

`rift init <workspace>[/<branch>]` points the current directory at a space, the same as setting `origin`. It writes `.rift/state.json` and does not download or change files. A path that exists on both sides records the branch checksum as the base, so your copy is a local change. A path only on disk is added on the next push. A path only on the branch is left alone until `rift pull`.

Do not delete files the clone wrote. A later push deletes a path only when you remove it from disk after that.

## 4. `.riftignore`

One file at the clone root. Blank lines and `#` comments. A line ending in `/` matches that directory and everything under it. Any other line matches an equal path, or a final name that matches a `*` glob. No `!`. No nested ignore file. `.gitignore` is not read.

The matcher applies to the local scan only. Ignored paths stay out of status, diff, and push. A file already on the branch still pulls. `.rift/` and `.git/` are always skipped. `.riftignore` is a normal tracked file. It is optional: if the file is absent, nothing is ignored, and push uploads new paths like any others.

This repo ships `node_modules/`, `.next/`, `dist/`, `.env`, `.env.local`, `*.log`, `*.tsbuildinfo`. `.env.example` is not listed.

## 5. `checkout -b` and protected push

`rift checkout -b` does not change files. It creates the branch from the current base when that base is the branch head, and it keeps local changes. If the head has moved, it fails and tells you to `rift pull` first.

`rift push` on a protected branch stops before any upload unless the key is a human admin. A human admin pushes straight to it. The message names the branch in state and the next command: `rift checkout -b`, then `rift push -m`. The CLI uses `isProtectedBranch` and does not keep its own branch list. The server applies the same rule (`packages/shared/src/policy.ts`). Plain `rift checkout <branch>` still refuses local changes.

## 6. Acceptance

- A1. Empty dir: clone downloads the branch and status is clean.
- A2. Non-empty dir: clone fails and writes nothing.
- A3. After clone, a file you add shows as added. A file you edit shows as modified. A file you delete shows as deleted.
- A4. With `.riftignore`, status does not show `node_modules` or `.env`. Those paths are not uploaded. A branch file that matches the same pattern still pulls.
- A5. A bad branch or a wrong-workspace key writes no `.rift`.
- A6. `checkout -b` with local edits, while base is the head, pushes to the new branch.
- A7. `checkout -b` when the head has moved fails and creates no branch.
- A8. A non-admin push on a protected branch uploads nothing. A human admin push on `main` commits directly.
- A9. `rift push -m` is still how a change lands. There is no new `rift commit`.
