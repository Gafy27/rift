# P10.3: Session run and control

Status: draft (2026-11-23). Not BINDING.
Depends on: [P10.1](PHASE10_P10.1_RUNNERS_AND_SESSIONS.md), [P10.2](PHASE10_P10.2_HOST_ENROLLMENT_AND_GRANTS.md), [P10.4](PHASE10_P10.4_SESSION_FILES_THROUGH_THE_SPACE.md) for input.
Blocked by: B2 (file access), B3 (transport), B4 (engine and isolation), B6 (deadline value).

## Start

A start request carries the host, the caller's grant, the engine, the input version, the output source and the deadline. Rift checks the grant and the caller's space access, then dispatches only to the paired host.

- **Deadline.** Each session has one absolute deadline, set at start. Start is refused until a deadline value is set (B6).
- **One session per host.** A second start is refused while a session is active or unconfirmed. Atomically record the start request and one active run per host before dispatch; deduplicate retries at both service and runner. Refuse a second runner instance for that host. Persist run/process identity across restart. No general scheduler or distributed lease framework is required, but these checks cannot be omitted.
- **Session authority.** It is bound to this session, host, caller, space and deadline. It cannot renew, rotate or mint. It ends on stop, deadline, host/grant/caller revocation or loss of current space access. Agent callers remain capped by their owner's current membership. Recheck authorization on each file/control use; neither authority outlives its parent.
- **No credential import.** The engine gets only credentials the owner made available for that engine on that host. Provider login stays host-local. No caller key reaches the runner.

## Launch

- The runner accepts only an allowlisted engine adapter and validated request fields. It refuses, before any process starts, a caller-supplied command, executable path, environment dump or working directory outside the session directory.
- The runner refuses an engine it does not have installed.
- In v1 the adapter must run without interactive approvals. A session that needs approval is refused. No bypass flag is enabled to make an adapter work.
- Each session gets a fresh session directory. It holds only prepared input and engine output.
- The runner requests process-group termination at the deadline or on stop. A process-group kill alone may leave detached children. B4 must either provide containment that enforces the claimed execution limit or restrict the trial to explicitly trusted workloads and disclose the weaker guarantee. Until that choice and its termination check are settled, do not claim all execution stops or start an untrusted workload.

## Observe and talk to it

- **One controlling client.** Only the caller who started the session can attach, read, send input or stop. Other space members cannot.
- **Events.** Each event has a per-session sequence number and a schema version. A client sees events from its attach point. Events missed while disconnected are not replayed; the client gets a gap marker.
- **Input.** Input is sent on stdin with a request id. The same request id is never queued twice. Input is never passed as a command argument.
- **Approvals.** No approval relay in v1. Choose an adapter/configuration whose permission behavior is known. If an unexpected approval request appears after launch, fail closed and report it; never auto-approve or enable a bypass mode.
- **Stop.** Stop revokes session authority first, then asks the runner to terminate. Status reads "stop requested" until the runner confirms. The confirmed result follows.

## States and recovery

States: queued, starting, running, stopping, unknown, and terminal results succeeded, failed, cancelled and expired.

- **Lost contact.** The session shows unknown. Stop cannot be delivered while disconnected, so the deadline is the backstop.
- **Reconnect.** The runner reports its actual session state; running stays running and uncertain stays unknown until termination is confirmed. There is no reattach, no resume and no second process.
- **Runner restart.** The runner stops the process group it recorded and reports the session failed. If it cannot confirm the group is gone, it reports unknown and the host accepts no new session until it confirms.
- **No automatic retry.** Nothing restarts an uncertain run. A new session is labeled fresh.
- **Partial output.** Output already written is kept and marked partial.

## Client surface

The CLI and API use the same session API. Command names are proposals; program design fixes them. Proposed: `start`, `attach` (NDJSON with sequence and schema version), `send` (stdin), `stop`, `status`. JSON keys may be added, never renamed or removed. Labels use space, host, session and version, with no branch, commit, pull or push terms.

## Checks

- A launch request with a shell command, executable path or out-of-directory path is refused before any process starts.
- An engine that needs approval refuses the session. No bypass flag appears in its launch.
- A second start while one session is active is refused.
- Lost contact shows unknown, no second process starts anywhere, and termination is requested at the deadline and the result distinguishes requested from confirmed termination.
- Reconnect reports actual state without restoring control; it does not label a live/uncertain process terminal. Duplicate starts, duplicate runner connections and retried dispatch produce no second process, including after a restart.
- After a runner restart, a recorded process group is stopped and reported failed. If it cannot be confirmed gone, the host accepts no start.
- Two sends with the same request id queue one input.
- Stop shows "stop requested" until confirmed. Session authority is refused after stop or expiry.
- A space member other than the controlling caller cannot attach, read, send or stop.
- Session events are not branch changes and never appear in the [P5.2](../phase-5/PHASE5_P5.2_HEAD_LONG_POLL.md) long-poll.
