# Phase 8: Full-text search

**Objective:** A person or agent searches the text of the files on a branch from the CLI or the desktop app and gets ranked hits with snippets in about a second, seeing only the files their membership or key can read.

**Status:** designing (2026-11-22). P8.1 first; P8.2 depends on it.

## Leave alone

- `rift grep` stays: the exact-regex scan with budget and `--resume` is still the tool for regex, unindexed branches and files the index skips. Search does not replace it, and its flags and exit codes do not change.
- Sync engine, sign-in and keys: untouched ([P4.1](../phase-4/PHASE4_P4.1_SYNC_DAEMON.md), [P5.2](../phase-5/PHASE5_P5.2_HEAD_LONG_POLL.md), [P6.1](../phase-6/PHASE6_P6.1_GOOGLE_SIGN_IN.md), [P6.2](../phase-6/PHASE6_P6.2_AGENT_KEY_RENEWAL.md)).
- Content stays in the object store. The index holds a text copy for searching, not a second content store; the stored bytes stay the source of truth.
- No external search service. The index lives in the Postgres the API already uses, next to the membership and branch-access tables, so a permission check is a join, not a sync pipeline.

## Files

| File | What |
|------|------|
| `PHASE8_P8.1_SERVER_SEARCH_INDEX.md` | Postgres full-text index built on push, ranked search route, access control inside the query. |
| `PHASE8_P8.2_SEARCH_CLI_AND_APP.md` | `rift search` beside `rift grep`, the `--json` contract, the desktop search bar, agent use. |
