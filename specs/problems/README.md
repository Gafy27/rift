# specs/problems

Problems observed while using Rift, and what would fix them. One file per problem. Each states the situation, why it hurts, and the fix that would help. All DRAFT until Gabriel approves.

Historical entries 001-008 retain their original evidence and may describe behavior already fixed. New entries 009-024 are a dated follow-up, not a claim that all old problems remain open.

Numbers in historical entries come from a benchmark run on 2026-11-20: CLI v0.1.0, run from a sandbox in Oregon (AWS us-west-2) against the API in us-east-2. Raw HTTP round trip about 115 ms, CLI startup about 53 ms. Medians over 5 to 7 runs.

| # | Problem |
|---|---|
| 001 | [Clone fetches files one at a time](001-clone-is-sequential.md) |
| 002 | [Per-file operations will not scale to search](002-per-file-ops-dont-scale.md) |
| 004 | [Plain HTTP and keys that never expire](004-plain-http-and-forever-keys.md) |
| 005 | [Branch naming rules are not enforced](005-branch-rules-not-enforced.md) |
| 006 | [Agents cannot delete their own branches](006-branch-delete-human-only.md) |
| 007 | [Merge can silently drop a file](007-merge-silently-drops-files.md) |
| 008 | [Agent keys expire, and there is no way to renew them](008-no-way-to-renew-keys.md) |

Related: [docs/cli-mount-parity.md](../../docs/cli-mount-parity.md) (server-side command proposals), docs/agent-experience-problems.md (deleted from main on 2026-11-20, recoverable from history).

## 2026-11-21 follow-up

CLI/API `src-ebd5504cc480`; source rechecked at `f9bf222c7c78`. [Raw benchmark CSV](benchmarks/2026-11-21-src-ebd5504cc480.csv): 183 wall-time/exit-code measurements. Fixtures and sample counts differ across tests; this is not a controlled before/after comparison. Large puts and batched sync improved, and write-race, merge-deletion and ignore checks passed in the benchmark. Search completeness and direct-command overhead remain problems.

The source advanced after the benchmark: memberships, sessions and rotation now exist on instinct. The earlier source/deployment mismatch must not be repeated as current fact.

| # | Problem |
|---|---|
| 009 | [Whole-repo grep stops early but can exit successfully](009-whole-repo-grep-is-partial.md) |
| 010 | [Grep treats a file path as a directory and misses it](010-single-file-grep-misses.md) |
| 013 | [Every short CLI command pays for a new agent session](013-cli-session-cache-and-batch.md) |
| 014 | [Help advertises --space everywhere, but file commands reject it](014-space-flag-is-not-global.md) |
| 015 | [Grep cannot return nearby context lines](015-grep-has-no-context-lines.md) |
| 016 | [Cat cannot read a bounded part of a file](016-cat-has-no-ranges.md) |
| 019 | [Rm can delete only one file at a time](019-rm-is-not-recursive.md) |
| 020 | [Move is not atomic and has no destination precondition](020-mv-is-copy-then-delete.md) |
| 021 | [Merge-conflict recovery suggests another conflicting merge](021-merge-conflict-hint-loops.md) |
| 023 | [The agent guide teaches a different credential flow from the CLI](023-agent-guide-credential-flow.md) |
| 024 | [Branch scope descriptions disagree with actual write policy](024-branch-scope-descriptions-disagree.md) |

## Discarded

Not worth building. Original notes are in [discarded/](discarded/).

| # | Problem |
|---|---|
| 003 | [Throughput is about 1 MB/s](discarded/003-throughput.md) |
| 011 | [PDF text can be missed without a meaningful skip reason](discarded/011-pdf-search-has-no-extraction.md) |
| 012 | [Grep searches committed snapshots, unlike direct file reads](discarded/012-grep-ignores-uncommitted-files.md) |
| 017 | [Appending requires replacing the whole object](discarded/017-no-append.md) |
| 018 | [There is no watch command for branch changes](discarded/018-no-watch.md) |
| 022 | [Phase status and release evidence are stale or ambiguous](discarded/022-phase-status-and-release-evidence.md) |

## 2026-11-25 mount follow-up

CLI/API `src-94d685c0f0d5`, the first FUSE build (P11.1/P11.2 live). Hard-case tests run through `rift mount` on `rift-code/instinct` with scratch files, cleaned up after; each case ran once. What worked: D6 conflict copies when the remote commit lands before the save, rename over an existing file, and first-writer handling with two mounts. What did not:

| # | Problem |
|---|---|
| 025 | [Mount loses an open edit when the server copy changes before close](025-mount-loses-open-edit-on-remote-change.md) |
| 026 | [Mount loses an open edit when the file is deleted remotely before close](026-mount-loses-open-edit-on-remote-delete.md) |
| 027 | [A remote put inside the autocommit quiet window overwrites the mount's uncommitted upload](027-mount-quiet-window-staging-race.md) |
| 028 | [Two mounts on one branch deadlock on shared staging, and umount does not commit](028-two-mounts-deadlock-on-shared-staging.md) |
| 029 | [First FUSE mount: stale tree, writable instinct, session, umount, and metadata quirks](029-fuse-mount-problems.md) |

A later read-only first-use pass of the same build, mounting `rift-code/instinct` at `/workspace/rift-mnt/rift-code-instinct`, recorded those issues in [029](029-fuse-mount-problems.md). No writes were made through that mount.
