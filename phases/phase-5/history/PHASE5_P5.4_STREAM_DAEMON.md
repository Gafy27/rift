RETIRED (2026-11-25). Replaced by PHASE5_P5.2_HEAD_LONG_POLL.md. Kept for the record; do not build from this.

# P5.4: Upload, discovery and checked application

Status: draft revision (2026-11-23). Two-tier policy: [P7.2](../phase-7/PHASE7_P7.2_SYNC_STATE_AND_REMOTE_VIEW.md), not built.
Depends on [P5.2](PHASE5_P5.2_EVENT_STREAM.md). Outgoing ops wait for [P5.3](PHASE5_P5.3_OP_APPLY_AND_COMMIT_QUEUE.md).

## D1: Discover first, apply by policy

Compare local files, durable per-path accepted bases and remote metadata. Open P5.2 events at the stored cursor. Events refresh incoming path, immutable version and verified provenance. Discovery never itself writes working content or advances a base. Preserve lazy/unmaterialized paths without inventing deletions.

After discovery, P7.2 policy may apply clean changes made by the same person on their own devices, by default. Other principals, including that person's agents, require review unless explicitly enabled under P7.2 D6. Unknown or mixed provenance never qualifies as own-device work. Isolated proposal promotion remains next-phase gate 2, not a daemon shortcut.

Use exact-version, accepted-base, local-content and unsaved-editor checks for all application. Never invoke `pullTo` or an implicit merge. The metadata cursor is independent of accepted bases. Cursor reset changes no content or base by itself.

Confirm own uploads per path, not by globally advancing a base. Coalesced updates may contain several actors; a client id cannot classify or hide an entire event. Preserve verified actors per path/version.

## D2: Local edits upload conditionally

Keep the filesystem watcher, ignore rules and 200 ms settle. Upload against each path's accepted base. A remote mismatch pauses that path as conflict; other paths continue. No implicit pull-and-retry, adoption of unrelated incoming work or whole-tree base advance.

Before P5.3 lands, existing push is allowed only where the accepted-base precondition can be checked without a merge. Other paths report blocked, with no fallback push. Unchanged rejected or pending files are not local edits. Automatic downloads and cache writes must not loop back as new uploads.

## D3: Cache and application

P7.2 defines detected, cached and applied, separately from row state and review disposition. Diff may fetch verified bytes into a read-only cache without writing working files or advancing bases. Application, whether automatic or explicit, uses P7.2's same checked durable per-path path. Reject is version-specific. Keep local is conditional replacement, never a clear-conflict flag. No inserted line markers or `.remote` files.

Own-device auto-application starts on; other-principal auto-accept starts off and requires a local explicit setting. No conflicts, rejected work, changed files or unsaved text are automatically accepted. Cross-source promotion remains gated. Legacy explicit `rift pull` stays outside this daemon.

## D4: Reconnect and fallback

Reconnect from 0.5 s to 30 s with jitter and the last cursor. Reauth renews the session. Expiry re-lists metadata and recomputes incoming changes, never a whole-tree pull. If streams fail, a 5 s metadata fallback runs while retrying. Emit transport mode and connection status through CLI JSON. Either discovery route may then run the same policy-controlled application; fallback is never a trust or permission bypass.

## D5: One-shot sync

`rift sync --once --json` sends eligible work, refreshes metadata, applies eligible own-source or explicitly enabled incoming versions, and exits. Review-required or rejected paths remain reported. Exit 0 confirms eligible operations, not a globally identical tree. Timeout retains exit 3 and lists unconfirmed paths. Report conflicts and per-path applied/skipped/failed results. CLI schemas and migration are P7.2 D7/gate 3.

## Delivery checks

- A remote event first records metadata; only verified own-device clean work applies by default.
- Agent ownership, a client label or mixed publication cannot trigger own-device trust.
- Local edits upload conditionally; same-path divergence blocks only that path.
- Preview cache changes neither working content nor accepted base and is never uploaded.
- Reconnect/expiry/fallback obey identical policy, version and local-edit checks.
- Restart preserves bases, policies and rejections; interrupted writes are rechecked, not replayed blindly.
- Unsaved editors survive automatic application attempts. No download/upload loop.
- Migration refuses ambiguous bases. Proposal promotion remains gated by P7.2 gate 2.
