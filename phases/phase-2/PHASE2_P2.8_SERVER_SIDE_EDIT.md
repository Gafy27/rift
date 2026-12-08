# CLI and API: server-side partial edits

Status: implemented (2026-11-21), live acceptance pending. Nothing here is BINDING.
Depends on: [P2.4](PHASE2_P2.4_FILESYSTEM_COMMANDS.md) (`cat`, `put`). Same write path as `link`.

## Why

Changing one line today is `cat`, edit locally, `put`: the agent reads and writes the whole file. `rift edit` sends only the changed text. The server reads the file, replaces each `old` with `new`, and links the result as one uncommitted change.

## Behavior

```
POST /v1/ws/:ws/edit
{ "branch": "me/topic", "path": "docs/a.md",
  "edits": [ { "old": "foo()", "new": "bar()" } ],
  "if_match": "<checksum>" }

200 { "path": "docs/a.md", "checksum": "<md5>", "size_bytes": 1234 }
```

`edit` is a write action, same rule as `link`: `main` is 403, a read key is 403. Missing path is 404. `if_match` is optional and is a checksum, never `"absent"`.

`edits` is 1 to 16 objects. `old` is a non-empty string. `new` is a string. Request body max 256 KiB.

Order:

1. Stat the object. `if_match` that does not match: 412, no read.
2. Size over 4 MiB: 413, no read.
3. Read the body. A NUL in the first 8 KiB: 415.
4. Apply edits. Result over 4 MiB: 413, no write.
5. If the bytes did not change, return the current checksum and write nothing.
6. Otherwise upload to staging, stat again, and link. Checksum changed since step 1: 412, same as `link`. A failed upload links nothing.

Match is exact UTF-8 bytes. No case, whitespace, or line-ending conversion. Edits run in order on the result of the previous edit. Each `old` must occur once. Zero or more than one is 409 `conflict`, nothing written. The message is `edits[i]` (0-based) and, if more than one, the count. It does not include `old`, `new`, or file text.

BOM, `\r\n`, a missing trailing newline, and non-UTF-8 bytes outside the replaced span stay as they were. `new` is inserted as sent.

```
rift edit BRANCH:PATH --old TEXT --new TEXT [--old TEXT --new TEXT ...] [--if-match MD5]
```

`--old` and `--new` pair by position. Unequal counts are a usage error before any request. Success prints one line like `put`: `Edited BRANCH:PATH (N edits, md5 …). It is uncommitted until: rift commit`. Any refusal exits 1. A 409 prints `--old #N` (1-based). A 412 uses the `put` stale text. A 413 or 415 says to use `rift put`.

## Acceptance

- One exact match is replaced. Zero or two matches is 409 and the branch is unchanged.
- Later edits see earlier replacements.
- A CRLF file, a BOM, and a missing trailing newline are unchanged outside the replacement.
- NUL in the first 8 KiB is 415. Over 4 MiB, or a result over 4 MiB, is 413.
- Stale `if_match` is 412 and writes nothing. The returned checksum is the md5 of `rift cat`.
- `main` and a read key are 403. Missing path is 404.
- An edit that changes nothing does not show up in `rift status`.
- Unequal `--old` / `--new` exits 1 before a request.

Tests: pure matcher over `Uint8Array` in `packages/shared` (exact once, zero, two, order, CRLF, no-op). Route cases that need lakeFS go in `apps/api/scripts/acceptance.mjs` (412, 403 on `main`, 413, 415).

## Dropped

Unified diffs. Regex and replace-all. Insert-at-line. Multi-file edits. Dry-run. Auto-commit. Editing `main`. Converting `new` to the file's line endings. Extra audit fields. A per-path lock (same check-then-link gap as `put`; [P2.9](PHASE2_P2.9_WRITE_INTEGRITY.md) owns locks).

## Changelog

| Pass | Date | Status | Change |
|------|------|--------|--------|
| 1 | 2026-11-21 | draft | First draft, including patch mode and open questions. |
| 2 | 2026-11-21 | draft | Cut patch mode, overlap rules, CRLF hints, audit notes, and open questions. One exact replace. |
