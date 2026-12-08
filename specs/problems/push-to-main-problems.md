# Problems pushing local code to main with the Rift CLI

Scope: an existing local tree that was not a Rift clone.
Date: 2026-11-20.
Rules that replace the workarounds: [specs/002-git-style-pull-push.md](../002-git-style-pull-push.md).

## 1. The working directory is not a clone

`rift status` and `rift push` fail when there is no `.rift/state.json`.

Fix: `rift init <workspace>[/<branch>]` in that directory. It sets the space and does not download. `rift clone` still needs a missing or empty directory.

## 2. Clone refuses a non-empty directory

That refusal stays. Use `rift init` to point an existing directory at a space. Do not delete files a clone wrote.

## 3. main is protected

Nobody pushes to `main`. The workaround was `rift checkout -b`, push, then `rift merge` by an admin.

Fix: `rift push` on a protected branch stops before any upload and prints that next command. No `push --to`.

## 4. The client ignores almost nothing

`scanTree` skips only `.rift` and `.git`. A push would upload `node_modules` and `.env`.

Fix: one root `.riftignore`, applied to the local scan. Do not read `.gitignore`. Do not keep a second deny list.

## 5. A copied tree deletes remote-only paths

After a copy that dropped files, `rift push` deleted paths that existed on `main` but not on disk.

Fix: clone into an empty directory so those paths are on disk and in the base. Copy local files on top. Do not delete what the clone downloaded.

## 6. Subcommands reject `--help`

`rift push --help` fails with "Unknown option '--help'". Only the top-level banner documents usage. Accept `-h` / `--help` on every command. This is not part of the sync change.
