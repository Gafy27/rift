# Phase 2 — Git-style sync

Specs and tickets sit here. `prompts/` holds design and implementation session prompts, `history/` holds retired or absorbed docs, and `indexing/` holds the research notes for this phase.

Research index: [`indexing/README.md`](indexing/README.md).

**Objective:** a person or agent works on a Rift branch in the folder they already have, and the daily loop is `rift pull` and `rift push -m`, with local junk kept out by a `.riftignore` file.

**Status:** designing (2026-11-20). Pass 4. Next: review, then the program sibling.

## Boundaries

- Spaces and keys live in [Phase 1](../phase-1/README.md).
- Protection rules for `main` are not in this phase. P2.2 only changes what the CLI says about the existing `rift merge`.

| File | Role |
|------|------|
| `PHASE2_P2.17_RECURSIVE_RM.md` | **draft** (pass 2, 2026-11-21) P2.17. `rift rm -r DIR` removes keys under `DIR/` only, never the branch root. `-n` prints the count. `POST /delete-tree` deletes 1,000 per call and returns `failed`. Problem 019. Replaces P2.13 D3 for `rm`. |
| `PHASE2_P2.16_GLOBAL_SPACE_FLAG.md` | **draft** (pass 3, 2026-11-21) P2.16. `main` removes `--space` the way it removes `--insecure`, so a command that reads a space cannot reject the flag. Commands that do not read one ignore it. Problem 014. |
| `PHASE2_P2.15_GREP_COMPLETENESS.md` | **implemented** (2026-11-21), live acceptance passed on the local stack (10 of 10). P2.15. A budget stop exits 2 even with hits printed. The summary carries `resume: {commit, path, line}`, and `rift grep --resume COMMIT:PATH --line N` continues past a file that exceeded the match budget. `-m` stays exit 0. Problem 009. Amends P2.6 D2, D5. |
| `PHASE2_P2.11_SHELL_ERGONOMICS.md` | **draft** (pass 1, 2026-11-21) P2.11. `rift use` / `RIFT_BRANCH` current branch (no silent `main`), one path normalizer, exit codes 0–5, `--json` on every remote command, quiet EPIPE, per-command `--help`, `ls` on a missing folder is exit 1. Amends P2.4 ("no `--json`"). D1–D6. |
| `PHASE2_P2.10_DEPLOY_AND_VERSION_PARITY.md` | **draft** (pass 2, 2026-11-21) P2.10. The API image is the only release. `--version` and `/health` show the build commit. D1–D2. |
| `PHASE2_P2.9_WRITE_INTEGRITY.md` | **draft** (pass 2, 2026-11-21) P2.9. `upload_id` ties `link` to its own upload. Conditional `link` and delete take a per-path lock so `--if-match` and create-only conflict with 412. No ETag check, no upload sweep. |
| `PHASE2_P2.8_SERVER_SIDE_EDIT.md` | **implemented** (2026-11-21), live acceptance pending. P2.8. `POST /edit` replaces each `old` once, byte-exact, or 409 and writes nothing. 4 MiB / binary limits, optional `if_match`. `rift edit --old/--new`. No patch mode. |
| `PHASE2_P2.7_BATCHED_TRANSFER.md` | **draft** (pass 1, 2026-11-21) P2.7. `POST /download-urls`, `/upload-urls`, `/link-batch`: auth and audit once per batch, S3 transfers 16 wide, push in 4 calls. `link-batch` reports per item and is not a transaction. Pull by diff is gated on the bench. Replaces P2.3 D1. |
| `PHASE2_P2.6_GREP_FULL_TEXT_SEARCH.md` | **implemented** (2026-11-21), live acceptance pending. P2.6. `rift find` matches names. `rift grep` matches file text on the server: native RE2, `POST /grep` as NDJSON, scan budgets, binary skip, no pattern in the audit row, `grep(1)` exit codes. No context lines yet. Split from P2.3. |
| `PHASE2_P2.6_GREP_FULL_TEXT_SEARCH_TICKETS.md` | P2.6 tickets. Next.js streaming-handler note. Context lines are a later ticket. |
| `PHASE2_P2.5_AGENT_SECURITY_AND_POLICY.md` | **draft** (pass 2, 2026-11-21) P2.5. The CLI refuses http without `--insecure`. Keys expire by default (agent 24 h, human 90 d). `login --key-stdin`. The server limits agents to `agent/<name>/*`. A merge that deletes files needs `--allow-deletes`. Split from P2.3. |
| `PHASE2_P2.4_FILESYSTEM_COMMANDS.md` | **draft** (pass 3, 2026-11-21) P2.4. Core file commands: `ls`, `cat`, `put` (stdin via `-`), `rm`, `mv`, `cp`, `stat`. No `mkdir`. `find` and `grep` are in P2.6. |
| `PHASE2_P2.3_AGENT_MOUNT_PARITY.md` | **draft** (pass 2, 2026-11-21) P2.3. Three changes: fetch 16 files at a time, look up one branch, and a bench with `Server-Timing`. Pass 1 is in `history/`. |
| `PHASE2_P2.2_SAFE_PUSH_AND_IGNORE.md` | **draft** P2.2. Push deletes only with `--prune`. Gitignore-style ignore in both directions. CLI prints the `rift merge` path to `main`. `checkout -b` works at a moved head. Pull refuses over unresolved conflicts. |
| `PHASE2_P2.1_GIT_STYLE_SYNC.md` | **draft** (pass 4, 2026-11-20) P2.1. Clone only into a missing or empty directory. `rift init` points an existing directory at a space. One root `.riftignore` on the local scan. `checkout -b` keeps files when you are at the tip. Protected push fails before any upload. |
| `PHASE2_P2.1_GIT_STYLE_SYNC_PROGRAM.md` | Not written yet. Will land P2.1 in `packages/cli/src/{cli/sync.ts,files.ts,ignore.ts}`. Needs the architecture BINDING first. |
| `PHASE2_P2.1_GIT_STYLE_SYNC_TICKETS.md` | Not written yet. Needs architecture and program BINDING. |
