# P8.2: Search in the CLI and the desktop app

Status: draft (2026-11-22).
Depends on [P8.1](PHASE8_P8.1_SERVER_SEARCH_INDEX.md) for the route, [P7.1](../phase-7/PHASE7_P7.1_DESKTOP_SHELL.md) for the app shell and [P7.2](../phase-7/PHASE7_P7.2_SYNC_STATE_AND_REMOTE_VIEW.md) for the remote-changed badge.

## Why

An index nobody can reach in one command is not search. The CLI needs a verb beside `grep`, and the desktop app needs a search bar that respects the same local-first model as the rest of the app.

## Do

### D1: `rift search`

`rift search QUERY [[REF:]PATH]`: ranked hits as `path: snippet` lines, best first. `-l` prints paths only, `--limit N` caps results, `--json` prints the hits with path, branch, snippet and indexed commit (a key may be added, never renamed or removed). `REF:` picks the branch exactly like `rift grep`; a clone's branch wins as usual. Exit codes mirror grep: 0 when something matched, 1 when nothing did, 2 on error.

### D2: Two verbs, kept apart

`grep` is exact regex over bytes, `search` is indexed words with ranking. Each command's help names the other and says when to use it. No shared flags, no mode where one silently becomes the other. `llm.md` gains a short section so agents pick the right one and pin reads to the indexed commit from a hit.

### D3: Desktop search bar

The app shell gets a search field that calls the P8.1 route for the open space and branch. A result row shows path and snippet; opening it opens the local copy of that file. Search hits describe the remote head, not the local copy: when the local file differs, the existing remote-changed badge says so, and the file's Diff tab shows the remote version. Offline, the bar says search needs a connection and shows nothing instead of stale results.

### D4: Agents

An agent searches before it reads: `search` to find candidate files, then `cat` or `get` pinned at the hit's indexed commit. An agent's results are already scoped to its branch namespace by the route; the CLI adds no widening flag.

## Done when

- `rift search` returns ranked snippets in about a second on an indexed branch, `-l`, `--limit` and `--json` behave, and exit codes match grep's.
- `rift grep` output, flags and exit codes are byte-identical to before this phase.
- Help text and `llm.md` describe both verbs; an agent following `llm.md` reaches a pinned read from a search hit.
- The app search bar opens local files from hits, marks stale local copies with the existing badge, and shows an explicit offline state instead of fake results.
