# Roast — Phase 5

Cuts against the draft of 2026-11-22. Claims below are from those drafts and from the code cited. Nothing was pushed.

## README

- **Removed** the opening claim that `prompts/`, `history/`, and `indexing/` live in this phase. **Why:** `phases/phase-5/` contains only the spec files. The sentence is the placeholder in `phases/_template/README.md`. **If this is wrong:** a reader looks for notes that were never in this directory anyway.
- **Removed** the effort table (2–3 days through "about two months"). **Why:** the draft said the numbers were copied from the design note and not re-estimated, then told the reader not to trust them. **If this is wrong:** the only copy of those week-counts in this folder is gone. They were not a measured plan.
- **Removed** the latency-budget table (50–100 ms debounce, 100–300 ms commit, 300–600 ms end to end, "under 200 ms is not a goal"). **Why:** the draft marked every cell estimated and unmeasured, then set that table next to an under-one-second objective. P5.1 exists because the commit number is unknown. **If this is wrong:** an implementer can satisfy the 1 s check in P5.4 and miss a 600 ms target nobody measured.
- **Removed** "when P5.2 is approved, edit P2.14 D1 so it points here." **Why:** that edits another draft. It does not change sync. P5.2 already says it replaces that feed. **If this is wrong:** P2.14 D1 still describes a long-poll over `audit_log`. It is marked lower priority and unbuilt.
- **Removed** P5.5 from the build order. See that file.

## P5.1

- **Removed** the local-stack half of the commit grid, writer counts 2, 10, and 25, file counts 1 and 100, and branch sizes 1k and 50k. **Why:** the go/no-go in the same draft is production p95 with 5 writers. The README puts swarm scale outside this phase. **If this is wrong:** a branch near 50k objects, or 25 writers, can be slower than the 10k / 5-writer probe and still pass the gate.
- **Removed** the LISTEN spike: hold a direct Neon connection for an hour, test the 8000-byte NOTIFY limit, look up the plan's connection cap. **Why:** P5.2 listens only when P5.1 finds more than one API process. The payload is a pointer, so the byte cap does not apply. An hour is longer than the stream rule that remains (token expiry). **If this is wrong:** a direct connection that dies at 20 minutes is discovered while building P5.2, not during the spike. The 5-minute stream probe does not catch it.
- **Removed** timing `getBranch`, `/upload-urls`, `/link-batch`, and `/commit` as its own item. **Why:** the gate is the commit. `getBranch` and `link-batch` are the poll and the push this phase replaces. The draft already said `bench-p2.12.json` is the wrong clock. **If this is wrong:** P5.3's per-op `statObject` cost is unknown, and the worker can be slower than today's push.
- **Removed** the 30-minute stream hold. **Why:** five minutes covers the 60 s idle timeout the draft was worried about. The 25-minute cap that wanted a 30-minute test is cut in P5.2. **If this is wrong:** a proxy that kills the stream at 10 minutes looks healthy in the spike.
- **Removed** the done-when line that P5.2 and P5.3 must replace their "Assumes" lines, and the decision "go with staging area." **Why:** neither spec had an Assumes line. P5.3 Q1 already said not to build a second staging area on a hunch. **If this is wrong:** a commit that stays slow after coalescing has no designed fallback in this phase. The spike says stop.
- **Removed** the opinion that the spike should add 100 branches if the target is a swarm. **Why:** the phase README says swarm tooling is a later phase. **If this is wrong:** this spike never measures 100 branches.

## P5.2

- **Removed** event types `put`, `delete`, `branch_created`, and `branch_deleted`. **Why:** a clone needs the commit that published paths. `put`/`delete` were a second channel for uncommitted staging. `branch_created` is not a change on the branch you are synced to. A missing branch already fails `getBranch` (`watch.ts:56`). **If this is wrong:** other clones wait for the coalesced commit (up to 500 ms) before they see a file. A deleted branch looks present until the next request.
- **Removed** the gapless per-branch counter row (`update ... returning`). **Why:** `after=<seq>` still works when `bigserial` skips. The counter was a second hotspot on the branch, which the draft's own opinion admitted. **If this is wrong:** a client that treats a hole in `seq` as data loss will false-alarm. No such client is specified.
- **Removed** "keep 24 hours or 100k events, whichever is larger." **Why:** 24 hours plus `cursor_expired` is one rule. The 100k figure was a second retention policy. **If this is wrong:** a client offline longer than a day on a quiet branch re-lists instead of replaying. That re-list is the recovery the draft already specified.
- **Removed** `Last-Event-ID` as an alias for `after`. **Why:** the client is the CLI. It can send the query param. Two cursors means two parsers. **If this is wrong:** a browser `EventSource` cannot resume. Nothing in the phase is a browser client.
- **Removed** the hard 25-minute stream cap. **Why:** the draft called it a way to exercise reconnect. Agent tokens already end at 30 minutes (`keys.ts`, `sessionSeconds`). Person tokens end at expiry, and the 60 s revocation check covers the 12-hour case. **If this is wrong:** a platform limit between 5 minutes and token expiry shows up in production, not as a self-inflicted reconnect.
- **Removed** the catch-up read every 30 s. **Why:** connect, reconnect, and a dropped `LISTEN` already replay from `seq`. A 30 s poll is a slower version of the 5 s poll this phase deletes. **If this is wrong:** a lost `NOTIFY` that does not drop the connection sits until the stream ends.
- **Removed** "max 20 streams per principal, 200 per workspace." **Why:** both numbers were invented before P5.1, and this phase is not the swarm. **If this is wrong:** one client can open streams until the process runs out of memory.
- **Removed** Q2 (paths up to 500, then `truncated: true`, client diffs). **Why:** the queue caps a commit at 200 ops, so the path list is already bounded. A second payload shape is a second client. **If this is wrong:** a large manual commit produces a fat event. The client can still full-pull. The queue never emits that commit.

## P5.3

- **Removed** "manual `rift put` and `link-batch` go through the queue as a one-op batch," and "old push keeps working until P5.4 has shipped and one release has passed." **Why:** wrapping is another client. The old routes stay as they are until a branch's clients speak `/ops`. After that, those routes return 409 so the worker is the only stager. A one-release waiting period has no behavior attached. **If this is wrong:** `rift put` on a live synced branch returns 409. An old CLI breaks the day the worker is enabled, not one release later.
- **Removed** the third coalesce trigger ("a branch-quiet signal") and the 300 ms end of the "300 to 500 ms" range. **Why:** quiet was never defined. 500 ms is the delay. 200 ops is the cap. **If this is wrong:** a burst that ended at 50 ms still waits out 500 ms. That is inside the one-second bar.
- **Removed** "an `applied` event means readable, a `commit` event means durable," and "every op is attributable in `rift log --json`." **Why:** readable-before-commit depends on staging behavior this phase does not establish. `commitViewOf` has one `author`, from one `rift_principal` string (`views.ts:25-34` and `provenance` at `views.ts:62-74`). A second read mode and a new log shape do not move bytes to the other clone. Per-op principal stays on `branch_ops`. **If this is wrong:** other clones wait for the commit before the file is visible. `rift log` names the worker, not each writer, on a coalesced commit.
- **Removed** Q3 (who may send ops). **Why:** it restated the `link` role and the `main` rule, and asked them as if they were open. They are one sentence in D2. **If this is wrong:** nothing, unless ops were supposed to grow a new role.
- **Removed** the opinions "budget 4 to 5 weeks" and "branch-per-agent beats this for a swarm." **Why:** a week-count is not a behavior. Swarm scope is already out of the phase. **If this is wrong:** a planner does not see, inside P5.3, the warning that the queue is more than a two-week job.

## P5.4

- **Removed** lowering `settleMs` from 200 to 50–100, and Q1 which proposed 100. **Why:** the server already waits up to 500 ms to coalesce. `syncSettings.settleMs` is 200 (`watch.ts:16`). A faster client debounce does not outrun the commit. **If this is wrong:** the first hop stays 200 ms. End to end can miss the deleted 600 ms table and still meet 1 s.
- **Removed** the MD5-collision paragraph and "note a later swap to SHA-256." **Why:** downloads use the cache P4.3 ships. `cache.ts` already keys files by MD5 hex under `~/.rift/cache`. A future hash is not this phase. **If this is wrong:** the spec no longer says "do not share that directory across users." The default path is already per home directory.
- **Removed** Q2 (`fs.watch` on Linux, proposal: keep as is). **Why:** the proposal was to change nothing. **If this is wrong:** Node's watcher stays whatever P4.1 already shipped.
- **Did not promote** the opinion that the daemon must rescan every 30–60 s. It was never a Do item. P4.1 schedules only on watcher events (`watch.ts:131-133`). **If leaving it out is wrong:** a dropped `fs.watch` event still sits until the next local event or the next start pass. That is today's behavior.
- **Corrected, not cut:** the draft cited `writeState` at `sync.ts:378-389`. Those lines are `pullTo`. `writeState` is `packages/cli/src/state.ts:65`.

## P5.5

- **Removed** the unit. Server diff3, the same function on the client, the UTF-8 / 1 MiB gate, line-ending normalization, "server must not store markers," the library-or-hand-rolled question, the JSON reparse, the `.riftmerge` file, and the "keep both as `name (copy from agent).ext`" idea. **Why:** the objective is delivery under a second without dropping a write. `applyActions` already keeps both sides (`sync.ts:103-116`). Agents are the callers P5.2 designs for, and a clean line merge of two code edits can be text that is simply wrong. **If this is wrong:** two clones that add different lines to one file get a paused conflict instead of a merged file. No bytes are dropped.

## Left in on purpose

Hosting check, production commit p95, 5-minute stream probe, SSE with `after` and a 15 s keepalive, 60 s revocation re-check, 24 h retention, `op_id` idempotency, 409 while the worker owns the branch, coalesce at 500 ms or 200 ops, poll fallback, per-path pause, exit 3 for a timed-out `--once`.
