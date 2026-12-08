# P10.4: Session files through the space

Status: draft (2026-11-23). Not BINDING. No write-scope rule is chosen here.
Depends on: [P10.1](PHASE10_P10.1_RUNNERS_AND_SESSIONS.md); [P7.2](../phase-7/PHASE7_P7.2_SYNC_STATE_AND_REMOTE_VIEW.md) gate 1 (blocks any output); [P5.2](../phase-5/PHASE5_P5.2_HEAD_LONG_POLL.md).
Blocked by: B2 (file capability), P7.2 gate 1 (output authority). P10.3 consumes this file contract; this unit does not depend on the session-control artifact.

The session file capability binds verified caller/session identity, space, permitted read paths and immutable input version, isolated output source, role and absolute deadline. Every use checks current revocation and the caller/owner access ceiling. No reusable caller key reaches the runner. B2 chooses the mechanism, not these limits.

## Input

- Rift prepares input from one immutable space version. The session records that version when it starts. A moving head is not used.
- Input is limited to the paths the caller may read and the session file capability allows.
- The runner receives input into the session directory only. It never reads a human working directory. A Rift folder need not be a Git repository.

## Output

- Output is written through the space, using the session file capability. It goes into the one isolated output source named at session start, and nowhere else, including main.
- Writes are attributed to the session's verified principal, never to a device or to the host owner.
- If output authority cannot be proved under P7.2 gate 1, the session is refused before it starts.
- A same-source view of the isolated output may show pending work from the session's verified principal. Output never inherits own-device trust. Explicit per-source opt-in remains governed by P7.2 D6; cross-source auto-accept and pending inbox visibility stay gated on the proposal design. Exact-version, local-edit and unsaved-text checks remain intact.
- There is no promotion path. Output stays in its isolated source. Promotion waits for P7.2 gate 2, which is not needed to write isolated output.

## Session directory

- A new directory per session holds only prepared input and engine output.
- It never receives files from a human checkout, browser profile, environment file or credential store.
- Cleanup timing is B6.

## Checks

- The recorded input version stays fixed while the space changes. The session directory contains only permitted paths from that version.
- A path outside the caller's read scope never appears in the session directory.
- A write to main or any other source is refused by the server.
- A session whose output authority cannot be proved is refused before dispatch.
- Same-source output review preserves the verified principal and excludes own-device trust. No different-target inbox is claimed before P7.2 gate 2.
- Accept refuses stale or locally edited paths, using P7.2's checks.
- No promotion action exists for session output.
- No file in the session directory comes from a human working directory or a credential store.
