# Rift phases (plan)

One row per phase. Layout and rules: [`factory/policy/phases.md`](../factory/policy/phases.md). New phases start from [`_template/`](_template/).

| Phase | Objective | Status |
|-------|-----------|--------|
| [Phase 1: Spaces](phase-1/README.md) | A human signs in once and creates, lists, switches and keys spaces from the CLI, while every file key stays scoped to one space. | designing (2026-11-20) |
| [Phase 2: Git-style sync](phase-2/README.md) | A person or agent works on a Rift branch in the folder they already have, and the daily loop is `rift pull` and `rift push -m`, with local junk kept out by `.riftignore`. | designing (2026-11-20) |
| [Phase 3: Safe install](phase-3/README.md) | A person or agent installs the CLI over HTTPS, reads the installer first, checks the download against a hash the server did not supply, needs no Node, and signs in from stdin. | designing (2026-11-21) |
| [Phase 4: Auto sync](phase-4/README.md) | A person or agent points a folder at a branch once, then just edits files; a daemon keeps the branch up to date, one command confirms everything is pushed, and a lazy clone downloads only what is read. | designing (2026-11-21) |
| [Phase 5: Real-time sync](phase-5/README.md) | A change made in one synced clone reaches the other clones of that branch in under a second. Pulls use a long-poll on the branch head and read only the paths that changed. | designing (2026-11-25) |
| [Phase 6: Sign-in without email, keys that renew](phase-6/README.md) | A person signs in with Google and nothing is ever emailed, and an agent key lives 30 or 90 days and is renewed in place, never re-created. | designing (2026-11-22) |
| [Phase 7: Desktop app](phase-7/README.md) | A person browses and edits a space in one Obsidian-style tabbed window, sees sync state per file, pulls, pushes or syncs with three buttons, takes in remote changes only by accepting a file, and manages agents and members in an Access tab, not chat. The app runs the CLI for sync, status and diff. | designing (2026-11-23) |
| [Phase 8: Full-text search](phase-8/README.md) | A person or agent searches file text on a branch from the CLI or the desktop app and gets ranked hits with snippets in about a second, seeing only what their access allows, while `rift grep` stays the exact-regex scan. | designing (2026-11-22) |
| [Phase 9: API ingress trial](phase-9/README.md) | `https://api.rift.gripe` is served by the cheapest ingress that passes the same measurements as the ALB, and no ingress change reaches production until those measurements are recorded. | designing (2026-11-23) |
| [Phase 11: Pure FUSE mount](phase-11/README.md) | A person or agent runs `rift mount BRANCH DIR` and works on one branch as ordinary files with no copy of the branch on disk: metadata in memory, files downloaded on open into a capped cache, saves uploaded on close, collisions merged or saved beside the original. One spec (P11.1). | designing (2026-11-25), DRAFT pass 3 |

## Cross-phase docs

| File | Role |
|------|------|
| [`../specs/001-spaces-cli.md`](../specs/001-spaces-cli.md) | **draft** (2026-11-20). Source spec for P1.1; the phase-1 architecture spec supersedes it once BINDING. |
| [`../specs/002-git-style-pull-push.md`](../specs/002-git-style-pull-push.md) | **draft** (2026-11-20). Same rules as the phase-2 architecture spec. |
| [`../vortex-simple-lakefs-spec.md`](../vortex-simple-lakefs-spec.md) | v0 spec the current code implements. |

## CLI `--json`

A key may be added. A key is not renamed or removed. Human text is not a contract.
