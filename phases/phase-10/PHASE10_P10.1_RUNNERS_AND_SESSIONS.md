# P10.1: Runners and coding sessions — v1 overview

Status: draft (2026-11-23). Not BINDING. Nothing here authorizes installing a runner, using a machine, spending money or running code.
Depends on: [P1.3](../phase-1/PHASE1_P1.3_AGENT_ALLOW_LIST.md) as amended by [P1.4](../phase-1/PHASE1_P1.4_AGENT_SELF_SERVICE.md); [P6.2](../phase-6/PHASE6_P6.2_AGENT_KEY_RENEWAL.md) (unchanged); [P7.2](../phase-7/PHASE7_P7.2_SYNC_STATE_AND_REMOTE_VIEW.md) gates 1 and 2.

## Goal

Prove one end-to-end session. An owner pairs one host. A permitted caller starts one installed coding engine on files from a Rift space, observes and talks to it, and stops it. Its output returns through the space into an isolated output source for review.

The engine works in a normal local folder. Rift does not build a filesystem.

Out of scope for v1: a machine pool or marketplace, provisioning or buying sandboxes, schedulers, multi-agent orchestration, engine frameworks, distributed filesystems, host-to-host transfer, desktop chat, automatic promotion, and arbitrary remote shells.

## Proposed v1 scope

- One host OS, one engine adapter, one active session per host, and one controlling client: the caller who started the session.
- These scope cuts are recommendations pending review, not previously selected product decisions. Engine and host OS are not selected (B4).

## Rules

1. **Owner consent.** A host runs nothing until a signed-in human owner pairs it and grants a named caller. Agent keys cannot pair a host or change its grants. A space-admin role alone gives no host authority; a human admin may pair their own host.
2. **Two checks.** A session needs a host grant and caller access to the space. Read access never authorizes execution. Execution never grants file access.
3. **Separate credentials.** Host credential, session authority and P6.2 agent keys are distinct. No reusable caller key or human credential reaches a runner. Session authority is bound to one session and one absolute deadline. It cannot renew, rotate or mint anything.
4. **Outbound only.** No inbound SSH and no public port on the host.
5. **Stop and deadline.** Stop and revocation refuse further session use. The runner enforces the deadline locally, including during an outage. The revocation window is not set (B6).
6. **Unknown is not success.** Lost contact is unknown. Nothing retries or resumes an uncertain run automatically. A new session is always a fresh run.
7. **Files only through the space.** Input comes from one immutable space version. Output goes only into the one isolated output source named at session start, never main. Nothing is copied from a human working directory, browser profile, environment file or credential store.
8. **Output is other-principal work.** It is never own-device trust, even when the caller owns the agent or the host. Review goes through P7.2.
9. **Honest isolation.** The owner declares an isolation mode before the host accepts sessions. A directory is not a sandbox. File permissions are not execution authority.
10. **No widening.** Agent write scope, P6.2 lifetimes, renewal and rotation are unchanged. No desktop chat.
11. **Refuse what cannot be proved.** If output authority cannot be proved, the session is refused before it starts.

## Stated v1 limits

- When a runner loses contact, its session shows unknown. The runner requests termination at its deadline. Report completion only after termination is confirmed; a process-group kill alone cannot guarantee all descendants are gone.
- Reconnecting does not restore live control in this proposed v1. Report running/unknown truthfully until a final state is confirmed, not a fabricated final result.
- A runner restart stops the session process it recorded and reports the session failed. If it cannot confirm that process is gone, the host accepts no new session until it can.
- Events are not stored or replayed. A reattaching client sees status from that point and a gap marker for anything it missed.
- Start, stop and input still require durable request deduplication and a single active run per host. One API process does not prevent concurrent requests, duplicate runners or replay after a restart. The proposed deployment is one API process; prove that fact before use. Multi-process routing is deferred.

## Open decisions

None selected. Recommendations below are not choices.

| Id | Decision | Effect in v1 | Recommendation (not selected) |
|----|----------|--------------|-------------------------------|
| B1 | Observers beyond the caller | Proposed cut. Caller only | Keep cut until a second client is needed |
| B2 | How session file access is issued | Blocks file input, so the first session | Capability delegated from the caller and capped by the host grant. Never a reusable caller key |
| B3 | Runner transport | Blocks the host connection | One outbound authenticated connection. Check Phase 9 proxy behavior first |
| B4 | Engine, host OS, isolation mode | Blocks the first host and session | One engine that runs without interactive approvals. A container or VM where the host supports it. A dedicated account is labeled not a sandbox |
| B5 | Input control handoff | Proposed cut. Caller only | Defer |
| B6 | Revocation window, pairing approval expiry, deadline, output size, retention, cleanup timing | Session start refused until set | Set each explicitly. No default is assumed |
| P7.2 gate 1 | Agent write-scope enforcement | Blocks any session output | Resolve before the first session |
| P7.2 gate 2 | Proposal inbox and promotion | Not needed. No promotion path | Keep unbuilt |

Keys remain 30d default with only 30/90-day choices and same-secret renewal; rotation stays separate under [P6.2](../phase-6/PHASE6_P6.2_AGENT_KEY_RENEWAL.md). None of them is a session credential.

## Subphases

| Id | Doc | Covers |
|----|-----|--------|
| P10.2 | [Host pairing and grant](PHASE10_P10.2_HOST_ENROLLMENT_AND_GRANTS.md) | Owner pairing, host credential, grant, declared isolation mode |
| P10.3 | [Session run and control](PHASE10_P10.3_SESSION_RUN_AND_CONTROL.md) | Start, launch, observe, input, stop, recovery, CLI and API |
| P10.4 | [Session files through the space](PHASE10_P10.4_SESSION_FILES_THROUGH_THE_SPACE.md) | Input version, isolated output source, review handoff |
