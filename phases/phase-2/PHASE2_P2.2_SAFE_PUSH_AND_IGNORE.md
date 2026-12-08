# CLI: safe push, gitignore-style ignore, landing on main

Depends on [P2.1](PHASE2_P2.1_GIT_STYLE_SYNC.md). No new verb, endpoint, or role. `merge` into `main` stays admin and human only. Clone stays empty-directory only.

## Decisions

### D1 — Push deletes only with `--prune`

`rift push` uploads adds and modifications. A path that is in the base and gone from disk is listed, not deleted. `rift push --prune` deletes those paths. No prompt. Pull is unchanged.

### D2 — Landing on main is `rift merge`

Path: `checkout -b`, `push`, then a human admin runs `rift merge <branch> main`.

The CLI says that after a blocked push on a protected branch and after a successful push on any other branch (naming the protected destination). A 403 says to ask an admin. A 409 also says to merge the other way (`rift merge main <branch>`), pull, resolve, push, and retry.

### D3 — Ignore uses gitignore patterns, both ways

`.riftignore` if present in a directory, otherwise `.gitignore`. Nested files apply to that directory and below; a deeper file overrides. Syntax is gitignore, last match wins. `.git/` and `.rift/` are always skipped. Both files sync as normal tracked files.

One matcher covers local, base, and remote. An ignored path is never uploaded, downloaded, deleted, or a conflict. `clone`, `pull`, and `checkout` load the rule files first, then download the rest. Changing or removing a pattern is picked up on the next pull even when the head has not moved.

A rule file is optional. With neither file, nothing is ignored and push uploads new paths like any others. An empty `.riftignore` also means ignore nothing.

### D4 — `checkout -b` works when the head has moved

The new branch starts at `base_commit`. Local files stay. If the source head is ahead, say so and point at `rift merge main <name>` then `rift pull`.

### D5 — Pull refuses unresolved conflicts

If `state.conflicts` is not empty, `pull` writes nothing and tells the user to resolve first.

## Acceptance

- Push without `--prune` keeps missing paths and lists them. `--prune` removes exactly those.
- Push on `main` uploads nothing and prints the checkout / push / merge chain. A successful branch push prints the merge hint.
- A `.gitignore` (and a nested `.riftignore`) filters `status`, download, and `--prune`. Removing a pattern then pulling downloads that file.
- No ignore file and a new file: push uploads it. The ignore file is optional.
- `checkout -b` after the head moved branches from `base_commit` and keeps local edits.
- `pull` with unresolved conflicts changes no file and exits non-zero.
