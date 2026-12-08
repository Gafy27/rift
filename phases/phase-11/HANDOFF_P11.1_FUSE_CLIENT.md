# Handoff prompt: P11.1 `rift mount`, client side

Paste everything below the line into the next agent. Status date: 2026-11-25.

---

You continue the client side of `rift mount` (spec: `phases/phase-11/PHASE11_P11.1_MOUNT.md`, pass 4). The server half (S1 `changes-since`, S2 `dst_if_match` on `/copy`, S3 `expect` on `/commit`) already exists in `apps/api` and `packages/shared`. Do not use subagents. Before coding, read `factory/skills/caveman/SKILL.md` (chat is caveman, files and commits are plain prose), `factory/stack/rust/code-style.md` and `factory/stack/rust/comments.md` (one-line comments, no magic values), and `factory/policy/implementation.md`.

Rules from the user: no hardcoded tunables, every number lives in a zod schema with a default; ask when something looks odd; never read `~/.config/rift` or run anything with the user's real key (ask the user to run it).

## What is done

- `packages/shared/src/mount-spec.ts`: zod `mountSettings` (all tunables), `mountSpec` (what the CLI hands to `rift-fuse`), `mountStatus` (what `rift-fuse` writes). Exported from `packages/shared/src/index.ts`.
- `packages/shared/test/mount-spec.test.ts` writes and checks `packages/fuse/tests/fixtures/spec.json` and `status.json`. Regenerate with `UPDATE_FIXTURES=1 npx vitest run --root packages/shared test/mount-spec.test.ts`. The Rust tests parse the same files, so zod and serde cannot drift.
- `packages/shared/test/merge-fixtures/`: 16 golden merge cases made by `git merge-file` (`generate.py`). The Rust merge (`diffy`) passes all of them.
- `packages/fuse` (Rust, `fuser` 0.15, no Tokio): `spec`, `creds` (reads the CLI credential store, mints sessions), `api`, `meta` (in-memory tree), `cache` (whole-file LRU, md5 on landing, pins), `rules` (W2 junk plus `.riftignore`), `merge`, `save` (W1: if_match, merge, conflict copy, unsent queue), `unsent`, `commit` (W3 with `expect`, drops paths the server no longer shows as ours), `poll` (R1), `pool`, `work`, `ops` (open, create, flush, unlink, rename, truncate), `fs` (FUSE handlers), `main` (lifecycle, SIGTERM unmount, final commit).
- `cargo build` is warning-free; 34 unit tests pass. Run cargo from `packages/fuse`, with `PATH=$HOME/.cargo/bin:$PATH`. `cargo clippy` is not installed here. Release binary is about 4 MB.

## Added since the first draft of this note

- `packages/fuse/tests/mount.rs` and `tests/support/mod.rs`: 11 black-box tests that mount the real binary on a stub API (`tiny_http`) and drive it with ordinary file calls: `ls` makes no calls, create, append, truncate, mkdir, rename, delete, editor junk, `sed -i` merge, conflict copy, remote delete of an open file, offline save then retry, 20 saves make one commit, foreign staged blocks the commit, read-only, wrong server checksum. All pass (`cargo test -j 4 -- --test-threads=1`). They found two bugs (scratch file size, cache evicting its own new file) and a third came from unit tests (`\#*#` junk pattern).
- `packages/cli/src/cli/mount.ts`: `rift mount [BRANCH [DIR]]`, `rift umount DIR`, registered in `main.ts` with help text. `riftHome()` is now in `config.ts` (also used by `update.ts`), `credentialSource()` in `cli/context.ts` (`credentialFor` uses it), config key `mount_cache_bytes`. `packages/cli/test/mount.test.ts` covers the pure parts. Typecheck and both vitest suites pass.

## What is not done, in this order

1. **Run the real path once, with the user.** `rift mount` against a real API has never run: it needs the user's key, so ask the user to run `rift mount BRANCH` on a scratch branch (set `RIFT_FUSE_BIN` to `packages/fuse/target/release/rift-fuse`) and check the spec's acceptance list by hand, especially the real credential store lookup (`creds.rs`) and `changes-since` polling, which the stub does not exercise (it always answers no changes). Add stub tests for polling a remote change and for `kill -9` then `rift umount`.
2. **Shipping.** `rift-fuse` is installed beside `rift.mjs` by the installer (`apps/api/app/install.sh/route.ts`) and `rift update` (`packages/cli/src/cli/update.ts`), checksum-verified like `rift.mjs`. Add a build script (release build, sha256 file beside it, under `apps/api/public/cli/`; `infra/aws/api/Dockerfile` builds the CLI today and has no Rust) and the download in both. Linux x86_64 only.
3. **Switch `rift sync` to `expect`** on `/commit` (spec S3 last paragraph): `packages/cli/src/cli/sync.ts` around the foreign-staged check. Not started.
4. Update the spec status line and the memory note `rift-mount-phase11.md`; tell the user what is verified and what is not.

## Open points to raise with the user, not to decide silently

- Human sign-in with no agent key: the Rust side supports the `account` source (reads the access token, refreshes in memory from the refresh token, never writes a secret). The spec only says "the key". Confirm this is wanted.
- `unlink` returns `EBUSY` when someone changed the file meanwhile (the spec says only "the file stays").
- Close saves in `flush`, so the closing program waits for the upload attempt; failures go to the unsent queue and `close` still returns 0.
- `rift-fuse` unmounts on SIGTERM with `fusermount -u` semantics (busy mounts are refused, not lazily detached).
