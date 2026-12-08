# P7.2: Own-source sync and incoming review

Status: draft revision (2026-11-23). The two-tier policy, preview cache and proposed CLI contracts below are not built.
Depends on P7.1, [P5.2](../phase-5/PHASE5_P5.2_HEAD_LONG_POLL.md) (pull) and [P5.3](../phase-5/PHASE5_P5.3_MERGE_RULES.md) (merge rules for conditional uploads and writes).

## D1: Two tiers

Settled local edits upload automatically against each path's accepted base. Incoming changes follow verified source and actor identity:

- **Own sources:** changes made by the signed-in person on their own devices sync down automatically by default. No approval click for a clean update or deletion. An agent owned by that person is still an agent, not an own-device writer.
- **Other principals:** agents and other members work in isolated sources. Their work is shown as Pending from X, with a read-only diff and per-file Accept or Reject. It does not reach the person's files automatically unless the person explicitly enabled the named source's auto-accept policy under D6.

This is the target policy, not a claim that the agent proposal inbox exists. Cross-source review and promotion wait on gate 2, the next phase. Until that gate is designed, no other-principal change is promoted into a target through same-source sync. A foreign change already present in the current source stays pending locally; that does not undo its remote write or provide source isolation.

Own-source classification requires trusted provenance for every contributing actor on that path/version. Never infer it from a device label, source name, key owner or the worker publishing a combined update. Unknown or mixed own/other provenance requires review. Server write permissions remain separate and are not widened by this policy.

Row states: synced, ahead, behind, conflict. Review disposition records pending or rejected incoming versions. Rejected is never synced. A folder shows conflict before ahead before behind before synced. Changes can show rejected versions on demand.

The discovery cursor is metadata-only and independent of the durable per-path accepted base. Cursor reset or expiry re-lists metadata; it changes no content or base by itself. An eligible own-source update may then apply through the checked application path.

## D2: Detected, cached, applied

Track the incoming version's content lifecycle separately from row state and review disposition:

1. **Detected:** metadata identifies source, path, immutable revision, actor and content or deletion identity. A moving head is not a reviewed version.
2. **Cached:** the exact revision's bytes have been verified and fetched into a read-only preview cache. Diff uses this revision without changing the working file or accepted base. Preview never executes incoming code or active content. Uncached content cannot be previewed offline; return a typed unavailable/offline result, not an empty diff.
3. **Applied:** checked application writes the working file or deletion and advances that path's accepted base. A deletion has no body to cache. Own-source automatic application may fetch and apply without a visible preview, but uses the same version and local-content checks.

Accept applies exactly the version reviewed after verifying or fetching its bytes. Offline Accept returns a typed offline error and changes nothing in this revision. Recheck local content against the review snapshot, the accepted base and the incoming revision. A newer incoming version needs fresh review. Unsaved text must be saved, explicitly discarded or preserved first, never overwritten. Automatic own-source application also refuses local divergence and unsaved text; the editor must reload a clean file without losing edits. A rename is a removal plus an addition; the exact rename contract is deferred.

Accept all snapshots eligible (path, version, base) tuples when pressed. Exclude conflicts, rejected versions, unsaved or changed files, and unimplemented cross-source proposals. New arrivals are not included. Report applied, skipped or failed per path, never a false all-or-nothing success or whole-folder replacement.

## D3: Reject is version-specific

Reject leaves local bytes and accepted base unchanged. Persist it for the exact source, path and revision in this clone, surviving restart and cursor reset. Do not prompt again for that version. A later revision is pending again. Rejected work remains inspectable and may be accepted explicitly later. Rejection does not delete source work, revoke its author or upload local bytes over it. Cross-device rejection sharing is out of scope.

If local content changes while its source differs from the accepted base, report conflict instead of uploading. An unchanged file with rejected incoming work is never mistaken for a local edit. Auto-accept never clears a rejection.

## D4: Conflicts are explicit and per path

- **Take incoming** applies the reviewed file under D2's checks.
- **Keep local** preserves local bytes and authorizes a conditional replacement of the reviewed source revision. Bind it to that revision and the local content identity at the click. If either changes, stop that path and review again.

Reject and Keep local are different. Do not use existing `rift resolve PATH` for conditional replacement or base updates until its contract is specified. No line-level merge or inserted conflict markers. Binary conflicts use the same whole-file choices. Other paths keep syncing.

Before any base moves, record durable per-path state for application, rejection and conditional replacement. After a crash, recheck interrupted work against its stored identities; never replay blindly. No edit may be lost silently. The journal format is a program-design gate.

## D5: Attribution and proposal boundary

Show the verified actor for each incoming path/version, not the worker publishing a combined update. Keep multiple contributors visible. Show Unknown author when provenance is absent. Client-supplied names and file content prove no identity.

Same-source acceptance updates this clone from its existing source. An isolated proposal needs a source, target, target base and review permission. Accepting it is a separately authorized conditional target write, not a download. Rejecting leaves its source intact. Every proposal result must identify source and target. These are requirements for next-phase gate 2, not a new inbox design or implemented route.

## D6: Defaults and explicit auto-accept

Own-source clean updates apply automatically by default. The person may disable that default for a named space/source in this clone to require review. Other-principal auto-accept starts off. Only the local person may opt in for a named source within a named space, after being told that eligible files and deletions will apply without review. Never treat a key owner, agent request, membership role or broad space toggle as consent for all writers.

No automatic policy accepts conflicts, unsaved or changed files, rejected versions or unknown/mixed provenance. All application uses D2's checks and reports per-path outcomes. Cross-source auto-accept stays unavailable until gate 2 defines target authorization; turning on a setting cannot bypass it. Other clones do not inherit these settings.

Notifications, reconnect and fallback discover metadata first. Policy then decides whether checked application is allowed. Trigger cadence, editor coordination, policy persistence and clone migration must be settled before implementation. The default does not authorize accepting an ambiguous existing tree during migration.

## D7: CLI contracts before UI wiring

Proposed, not shipped:

- `rift sync [--once] --json`: upload eligible local work, refresh metadata and apply eligible own-source updates or explicitly enabled sources through D2/D6. Review-required versions stay pending. No implicit merge. Existing scripts need a migration notice.
- `rift status --json`: preserve existing keys; add per-path accepted base, incoming version, verified actors, effective policy, content lifecycle, review disposition and source/target where applicable. Do not rename fields.
- Daemon events: `rift sync --json` emits NDJSON for state changes (uploads, incoming versions seen, applied, conflicts). Notification delivery is not acceptance. Report checked application separately. The daemon learns of changes from the P5.2 branch long-poll. There is no events route and no SSE.
- `rift accept PATH --version V --json`: accept one reviewed same-source version with local/base preconditions. `rift accept --all --json` uses D2's snapshot.
- `rift reject PATH --version V --json`: persist version-specific rejection without changing working content.

Take incoming and Keep local CLI forms are gate 3. Return typed per-path outcomes, offline, stale-version and conflict errors, and idempotent retries. Same-source acceptance needs read permission. Promotion and Keep local also need target write permission. The existing `rift pull` remains a lower-level tool; neither desktop nor daemon invokes it.

## Open gates

1. **Agent write scope conflict.** P1.3 and P7.3 say `agent/<name>/...`; The retired P5.3 policy (`phases/phase-5/history/`) allowed any non-main source. Confirm deployed enforcement and owner intent. This revision widens neither. Refuse operations whose authority cannot be proved. A non-main source alone is not per-agent isolation.
2. **Next phase: isolated agent/member proposal inbox.** Define source/target authorization, immutable base and revision, additions/deletions, overlapping proposals and durable decisions. Include explicitly enabled auto-accept. This is new work, not existing P5 events or same-source Accept. No isolated inbox or promotion feature is claimed before review.
3. **Final CLI schemas and routes.** Include Take incoming and Keep local, accepted-base storage, provenance/policy eligibility, preview-cache verification, editor coordination, recovery, safe conversion of existing clones and compatibility notices.

## Delivery checks

Own-device clean updates and deletions apply automatically; clean local edits upload. An agent owned by the same person still requires review. Other-member, unknown and mixed-author changes never use the own-device default. Cache-only preview changes no working bytes or base. Accept applies exactly the reviewed version and refuses later local or remote changes. Reject persists across restart and cursor reset. Accept all excludes conflicts, unsaved files, rejected work and new arrivals. Own-source automatic application preserves local edits and unsaved text. Offline Accept changes nothing. Migration refuses ambiguous bases. Cross-source proposal and auto-accept tests remain gated by next-phase gate 2.
