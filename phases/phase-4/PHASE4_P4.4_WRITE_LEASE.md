# P4.4 — Branch write lease: one writer, enforced

Status: draft (2026-11-21).
Depends on: [P4.1](PHASE4_P4.1_SYNC_DAEMON.md). The agent branch-prefix rule and agent keys are [P1.3](../phase-1/PHASE1_P1.3_AGENT_ALLOW_LIST.md) and [P1.4](../phase-1/PHASE1_P1.4_AGENT_SELF_SERVICE.md).

## Why

Auto-sync makes "one writer per branch" load-bearing: two daemons on one branch will clobber each other within seconds, silently. Today the rule is a convention. A lease makes the second writer fail loudly at start instead of corrupting the branch.

## Do

A new `branch_leases` table: `branch`, `holder` (principal), `lease_id`, `expires_at`. One row per branch.

- `rift sync` and `rift sync --once` take the lease before the first push: `POST /v1/ws/<ws>/branches/<branch>/lease` returns the lease, or 409 with the holder's name and expiry. The daemon heartbeats every 60 s; the lease lives 3 minutes without a heartbeat.
- `rift sync` exit on a 409: `branch <b> is synced by <holder> until <expiry>. Use another branch, or --steal to take it over.` `--steal` forces the lease; the old holder's next heartbeat or push fails with exit 4.
- Manual `rift push` does not need the lease, but a push that lands while a lease is held by someone else prints a warning naming the holder. Pushing is never blocked by a stale lease.
- Releasing: clean daemon exit deletes the row. Crashed daemons expire on their own in 3 minutes.
- `main` and any branch with no daemon behave exactly as today.

## Done when

- Two `rift sync` processes on one branch: the second exits with the 409 message naming the first holder, and pushes nothing.
- Kill -9 the holder: a second sync succeeds within 3 minutes plus one heartbeat interval, without `--steal`.
- `--steal` from the second sync: it takes the lease; the first daemon's next push fails with exit 4 and uploads nothing.
- Manual `rift push` on a leased branch succeeds and prints the holder warning; manual push on an unleased branch is unchanged.
- Lease take, heartbeat, steal and expiry each write an audit row.
