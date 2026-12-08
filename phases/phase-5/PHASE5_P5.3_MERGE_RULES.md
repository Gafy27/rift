# P5.3: Merge rules: line merge, structured check, visible conflicts

Status: draft (2026-11-25). Reverses the cut of P5.5 (kept in `history/`). Build with or right after P5.2.
Decided by Gabriel (2026-11-25): text uses line merge and keeps both when it overlaps (option 3); structured files must parse after the merge or both versions are kept as copies; binary keeps both as copies named `name.conflict-<clone>.ext` (option 1). These match the Rules below. Not decided: Q1, Q3, Q4.
Depends on: [P5.2](PHASE5_P5.2_HEAD_LONG_POLL.md) for the daemon side. The API side needs nothing from P5.2.

## Why

A conflict that stops the daemon, or a write that is refused on any change to the same file, makes the other clone wait for a person. The goal is that two edits merge without help when they can, and that when they can't, nothing is dropped and the conflict is listed where agents and people will see it.

## Rules

**One merge function.** Put the 3-way line merge in `packages/shared`. The CLI and the API call the same function, so the same three inputs give the same output on both sides.

**Clean merge.** Three inputs: base B, local L, remote R. Diff B against each side by line. An edit that touches only one side takes that side. The same edit on both sides takes it once. Two different edits to the same base lines (or to the same insertion point) overlap. Anything else merges.

**Plain text, daemon (`rift sync`).** Overlapping hunks are written into the file with conflict markers. The path goes in the conflict list (R6). The daemon keeps syncing the other paths and does not stop. A file with markers is not pushed until the markers are gone. This replaces the stop in `refuseIfConflicted` (`watch.ts`).

**Structured files: `.json`, `.yaml`, `.yml`, `.toml`.** A line merge that parses is accepted. A merge that does not parse is replaced by two files, both of which parse. The version already on the branch keeps the real name. The local version goes to `name.conflict-<clone>.ext`. Both go in the conflict list.

**Binary files.** Nothing is merged. The version on the branch keeps the name, and the local version goes to `name.conflict-<clone>.ext`. Both go in the conflict list.

**API and CLI writes (optimistic).** A write names the revision it was based on. If the path has moved:
1. Run the clean merge on the server against the current head.
2. If it is clean, and for structured files also parses, apply it. Respond with the merged checksum and `merged: true`.
3. If it overlaps, or is binary, write nothing. Respond `409` with the path, the kind, and both checksums. The writer gets a loud error, not a quiet success.

This replaces the refusal on any change to the same path (`ifMatch` in `link-batch` and `put`, and the foreign-staged check in `pushChanges`, `sync.ts:519-528`) with the merge above.

**Conflict list (R6).** Every conflict is recorded: path, kind (`text`, `structured`, `binary`, or `overwritten`), the base, local and remote checksums, the clone, and the time. A silent copy is the failure to avoid. Any copy file written also has an entry.
- Daemon: stored in `.rift/state.json` (`conflicts` already exists), and shown by `rift status --json`.
- API: the `409` body for that write. The agent reads it there.
- API, readable later: the server also keeps the list per space and branch, and `rift conflicts [--json]` and `GET /v1/ws/{space}/conflicts` return it, so an agent that was not the writer can still see it. An entry stays open until the path is written again by `resolve` or a clean write. (Added 2026-11-25; the daemon-only list above would hide a refused API write from other agents.)

**Last-wins, opt-in only (R7).** Per-path opt-in for caches and state files. Default is off. A last-wins write still records an `overwritten` entry in the list, so nothing is lost without a trace.

## Done when

- Two clones edit different lines of one text file: both edits land, no markers, no conflict entry.
- Two clones edit the same line: the daemon writes markers, lists the path, and keeps syncing another file in the same folder.
- Two API writes on the same line from one base: the second gets a `409` naming the path. Nothing is written.
- A JSON file whose clean merge does not parse: two parseable files, both listed, neither dropped.
- A binary file edited on both sides: two files, both listed.
- The same edit on both sides: merged, not a conflict.
- A last-wins path: the newer version stays, and an `overwritten` entry exists for the older one.

## Current code, checked 2026-11-25 (commit b0d1869c3b49)

Nothing merges file contents today. `put` without a flag overwrites. `put --if-match` returns 412 when the checksum moved. `edit` applies snippets to the current file (409 when a snippet matches 0 or more than 1 time). `rift merge` is per path and refuses a path changed on both sides. The daemon writes whole-file markers (text) or `<path>.remote` (binary) and stops; markers in JSON/YAML are not parse-checked. This phase adds the shared merge function, the parse check, the conflict list and the copy naming.

## Open

- **Q1.** Where the last-wins opt-in is written. My proposal: a `.riftmerge` file at the repo root, with one path pattern per line. Not decided.
- **Q2.** The server-side merge reads three versions (base, local, current head). Measure its cost with the P5.1 spike, next to the commit numbers.
- **Q3.** My reading of "the first one keeps the real name": the version already on the branch keeps the name. Confirm or change.
- **Q4.** What a structured file (for example `config.json`) holds while its conflict is open. Proposal: the version already on the branch keeps the real name, so every reader and program sees a file that parses, and the other version is the `.conflict-<clone>` copy. This follows Q3. Not decided.
