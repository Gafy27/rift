# Phase 10 — Runners and coding sessions

**Objective:** An owner pairs a host. A permitted caller then runs one installed coding engine on files from a Rift space, observes and talks to it, and stops it. Files reach and leave the session only through the Rift space. No inbound machine ports are opened.

**Status:** draft (2026-11-23). Design only. Not BINDING. Nothing here authorizes installing a runner, using a machine, spending money or running code.

## Documents

| Id | Doc | Covers |
|----|-----|--------|
| P10.1 | [Overview](PHASE10_P10.1_RUNNERS_AND_SESSIONS.md) | v1 scope, rules, stated limits, open decisions |
| P10.2 | [Host pairing and grant](PHASE10_P10.2_HOST_ENROLLMENT_AND_GRANTS.md) | Pairing, host credential, grant |
| P10.3 | [Session run and control](PHASE10_P10.3_SESSION_RUN_AND_CONTROL.md) | Start, launch, observe, input, stop, recovery, client surface |
| P10.4 | [Session files through the space](PHASE10_P10.4_SESSION_FILES_THROUGH_THE_SPACE.md) | Input version, isolated output source, review handoff |

Related: [P1.3](../phase-1/PHASE1_P1.3_AGENT_ALLOW_LIST.md), [P6.2](../phase-6/PHASE6_P6.2_AGENT_KEY_RENEWAL.md) (unchanged), [P7.2](../phase-7/PHASE7_P7.2_SYNC_STATE_AND_REMOTE_VIEW.md) gates 1 and 2. Session data does not use the [P5.2](../phase-5/PHASE5_P5.2_HEAD_LONG_POLL.md) long-poll.

Read P10.1 first. Open decisions (B1–B6, P7.2 gates) are listed there and in each doc's header.
