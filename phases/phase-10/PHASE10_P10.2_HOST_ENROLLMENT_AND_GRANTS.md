# P10.2: Host pairing and grant

Status: draft (2026-11-23). Not BINDING. No runner install or machine use authorized.
Depends on: [P10.1](PHASE10_P10.1_RUNNERS_AND_SESSIONS.md) rules 1–4; [P1.3](../phase-1/PHASE1_P1.3_AGENT_ALLOW_LIST.md) as amended by [P1.4](../phase-1/PHASE1_P1.4_AGENT_SELF_SERVICE.md).
Blocked by: B4 (isolation-mode names), B6 (pairing approval expiry).

## Requirements

1. **Pairing is human-owned.** A signed-in person approves pairing in Rift and becomes the host owner. The approval is single-use and expires. The exchange mechanism is program design. Agent keys cannot pair a host. A space admin who is not the owner cannot.
2. **Host record.** The record holds the owner, host name, declared OS, declared isolation mode, the engine it may run, and what a session can reach locally: files, network and credentials. A host with no declared isolation mode accepts no session.
3. **Host credential.** The runner holds its own credential. It is not a human login, a P6.2 key or a file key, and it cannot grant access or mint identities. Storage and lifetime are program design. P6.2 lifetimes do not apply. The owner can revoke it. Revocation refuses new dispatch and closes the channel within the B6 window.
4. **Grant.** A grant names one caller, permitted spaces, the engine, and the host's execution limits. The caller is a person, or an agent capped by its owner's current access. Group and space-wide grants are cut for v1 (B1). A grant never widens space or write access.
5. **Only the owner changes grants.** Revoking a grant refuses that caller's next request and ends their session ([P10.3](PHASE10_P10.3_SESSION_RUN_AND_CONTROL.md)).
6. **Invisible until granted.** A host does not appear in listings and accepts no session from any caller without a grant.
7. **Audit.** Pairing, grant changes and revocations are recorded with actor and time. Never record secrets.

## Own machines and sandbox hosts

- A PC or fitlet, behind NAT or elsewhere, dials out to Rift with no inbound ports. The human owner pairs it once; its host grant may be long-lived and revocable. Grant lifetime is separate from credential lifetime.
- A sandbox is another host. At creation, a human or human-authorized launcher passes a human-issued **host pairing key** via the environment, with no login inside the VM. It is short-lived, single-use, scoped to one named caller and the approved grant, and exchanged for that sandbox's host credential. Deletion ends the credential and grant. Agent keys cannot pair or change grants; optional agent file access remains subject to P10.3's session limits.
- [boat.dev](https://docs.boat.dev/snapshots/resume-and-fork) launches VMs by CLI/API; stop/resume retains the disk and forks copy it. Forks must re-pair: copied pairing state or credentials cannot authenticate another sandbox. Environment keys can be exposed or copied, so clear after use and enforce scope, expiry and one-time use server-side. Sandbox identity binding and deletion detection remain program-design gates, not provider guarantees.

## Checks

- An unpaired host gives no listing. An ungranted caller gets no session.
- An agent key that tries to pair a host or change a grant is refused.
- A space admin who is not the owner cannot change that host's grants.
- A used or expired pairing approval cannot be reused.
- Revoking a grant refuses that caller's next request.
- Revoking the host credential refuses dispatch and closes the channel. The credential is refused on file routes and session creation.
- A host with no declared isolation mode refuses sessions.
