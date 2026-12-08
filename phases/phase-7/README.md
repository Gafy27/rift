# Phase 7: Desktop app

**Objective:** A person works on local files. Their edits upload automatically. Clean changes from their own devices apply automatically by default; other principals require isolated work and review. One Sync button sends pending work, discovers changes and applies only policy-eligible updates. No chat.

**Status:** designing (2026-11-23). Revised policy, not implemented. The existing shell needs the P7.1 and P7.2 changes below. Existing tabs and visual design stay unchanged.

## Boundaries

- One engine: the CLI. The app never makes direct API requests or handles tokens. Local folder reads and writes stay in the Rust side.
- [P5.2](../phase-5/PHASE5_P5.2_HEAD_LONG_POLL.md) owns the daemon's pull (long-poll on the branch head, diff-based). Upload is [P4.1](../phase-4/PHASE4_P4.1_SYNC_DAEMON.md). Discovery is separate from policy-controlled application.
- [P7.2](PHASE7_P7.2_SYNC_STATE_AND_REMOTE_VIEW.md) owns the two tiers, detected/cached/applied lifecycle, per-file review and explicit source policy. [P5.3](../phase-5/PHASE5_P5.3_MERGE_RULES.md) merges must keep actor attribution per path.
- The isolated agent/member proposal inbox is the next phase, open gate 2 in P7.2. No cross-source promotion is claimed here.
- Agent write scope is an open gate (P7.2 gate 1). This phase grants no wider access.
- Sign-in and same-secret renewal stay in [Phase 6](../phase-6/README.md). Search stays Phase 8. Remote session execution stays Phase 10.

| File | Role |
|------|------|
| `PHASE7_P7.1_DESKTOP_SHELL.md` | **draft** shell: one Sync action, local files, Changes and Diff tabs. |
| `PHASE7_P7.2_SYNC_STATE_AND_REMOTE_VIEW.md` | **draft** own-device auto-sync, other-principal review, preview cache, race checks and CLI contract. |
| `PHASE7_P7.3_ACCESS_PANELS.md` | **draft** agents and members; no chat. |

Light grey and white, tabs, no dock, sidebar or floating windows. The design folder is a visual guide, not acceptance of layout changes. No shared Rust-core refactor is required.
