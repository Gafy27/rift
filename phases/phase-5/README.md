# Phase 5: Real-time sync

**Objective:** a change made in one synced clone reaches the other clones of that branch in under a second. Pulls use a long-poll on the branch head and read only the paths that changed. Two edits to different lines merge without help. Two edits to the same line never drop a version (rules and Gabriel's 2026-11-25 choices: P5.3): the daemon writes markers, the API refuses with a loud error, and every conflict goes in a visible list.

**Status:** designing (2026-11-25). P5.1 runs first. P5.2 and P5.3 follow P5.1 going go.

## Boundaries

- The folder watcher, `.riftignore`, `settleMs` (200) and the push batch are [Phase 4](../phase-4/README.md) and stay as they are, except where P5.3 changes the conflict stop.
- The long-poll is on the existing branch route. It replaces `GET /events` in [P2.14](../phase-2/PHASE2_P2.14_WATCH_METADATA_LARGE_FILES.md) D1 for sync. P2.14 D2 and D3 are not touched.
- Who may apply incoming changes is [P7.2](../phase-7/PHASE7_P7.2_SYNC_STATE_AND_REMOTE_VIEW.md). Not built. This phase does not change it.
- `rift merge` (branch-to-branch) and `main` protection stay as they are ([P1.3](../phase-1/PHASE1_P1.3_AGENT_ALLOW_LIST.md)).

## Why this shape

Phase 4 pulls in up to 5 s (`pollMs`, `watch.ts:18`), and every pull lists the whole remote tree. Two live clones on one busy branch also hit the 3-pass retry limit (`MAX_PASSES`, `watch.ts:24`, exit 4), and any overlap stops the daemon. The first version of this phase added an event table, SSE, and an op queue. Each one added a second source of truth or a stream to keep alive. Those specs are retired in `history/`. Line-level merge was cut and is now back, with rules.

## Files

| File | What |
|------|------|
| `PHASE5_P5.1_MEASUREMENT_SPIKE.md` | **draft** P5.1. Platform and timeouts, long-poll through the load balancer, commit latency, pull cost, merge cost. |
| `PHASE5_P5.2_HEAD_LONG_POLL.md` | **draft** P5.2. Long-poll on the branch route, diff-based pull, daemon loop. |
| `PHASE5_P5.3_MERGE_RULES.md` | **draft** P5.3. One 3-way line merge in `packages/shared`. Clean-merge criteria. Markers, structured-file and binary rules. Conflict list. |
| `history/` | Retired: the event stream, the op queue, the stream daemon. Line merge P5.5, reversed. |
| `ROAST.md` | The 2026-11-22 review of the first version. Its points about the retired specs do not apply to P5.2 or P5.3. |

## Open gates

- **Platform.** If `api.rift.gripe` cannot hold a 25 s request, P5.2 falls back to a 1 s poll (P5.1 decides).
- **Load.** Each waiting request reads the head every 500 ms. P5.1 counts lakeFS reads with ten clones.
- **Merge cost.** The server merge reads three versions per write. P5.1 measures it.
- **Open questions in P5.3:** where the last-wins opt-in is written (Q1), and whether "the first one keeps the real name" means the version already on the branch (Q3).
- **Q4 in P5.3:** what a structured file holds while its conflict is open (proposal: the branch version keeps the name).
- **Out of scope:** the op queue for two writers on different files, provenance-gated apply (P7.2), per-agent quotas, server-side search of uncommitted files.
