# P5.4: Upload, discovery and checked application

Status: draft revision (2026-11-23). Two-tier policy: [P7.2](../phase-7/PHASE7_P7.2_SYNC_STATE_AND_REMOTE_VIEW.md), not built.
Depends on [P5.2](PHASE5_P5.2_EVENT_STREAM.md). Outgoing ops wait for [P5.3](PHASE5_P5.3_OP_APPLY_AND_COMMIT_QUEUE.md).

## D1: Discover first, apply by policy

Compare local files, durable per-path accepted bases and remote metadata. Open P5.2 events at the stored cursor. Events refresh incoming path, immutable version and verified provenance. Discovery never writes working content or advances a base. Keep lazy/unmaterialized paths; invent no deletions.

P7.2 policy may apply clean changes made by the same person on their own devices, by default. Other principals, including that person's agents, require review unless explicitly enabled under P7.2 D6. Unknown or mixed provenance never counts as own-device work. Isolated proposal promotion is next-phase gate 2, not a daemon shortcut.

Every application uses exact-version, accepted-base, local-content and unsaved-editor checks. Never invoke `pullTo` or an implicit merge. The metadata cursor is independent of accepted bases; a cursor reset changes no content or base by itself.

Confirm own uploads per path, not by globally advancing a base. A coalesced update may contain several actors; a client id never classifies or hides a whole event.

## D2: Local edits upload conditionally

Keep the filesystem watcher, ignore rules and 200 ms settle. Upload against each path's accepted base. A remote mismatch pauses only that path as conflict; other paths continue. No implicit pull-and-retry, no adopting unrelated incoming work, no whole-tree base advance.

Before P5.3 lands, push only where the accepted-base precondition can be checked without a merge. Other paths report blocked, with no fallback push. Unchanged rejected or pending files are not local edits. Automatic downloads and cache writes must not loop back as uploads.

## D3: Cache and application

P7.2 defines detected, cached and applied, separate from row state and review disposition. Diff may fetch verified bytes into a read-only cache without writing working files or advancing bases. Application, automatic or explicit, uses P7.2's checked per-path path. Reject is version-specific. Keep local is a conditional replacement. No inserted line markers or `.remote` files.

Own-device auto-application starts on. Other-principal auto-accept starts off and needs an explicit local setting. Conflicts, rejected work, changed files and unsaved text are never automatically accepted. Cross-source promotion stays gated. Legacy explicit `rift pull` stays outside this daemon.

## D4: Reconnect and fallback

Reconnect from 0.5 s to 30 s with jitter, using the last cursor. Reauth renews the session. Expiry re-lists metadata and recomputes incoming changes, never a whole-tree pull. If streams fail, a 5 s metadata fallback runs while retrying. Fallback is never a trust or permission bypass: either route runs the same policy-controlled application. Emit transport mode and connection status in CLI JSON.

## D5: One-shot sync

`rift sync --once --json` sends eligible work, refreshes metadata, applies eligible own-source or explicitly enabled incoming versions, and exits. Review-required or rejected paths are reported, not applied. Exit 0 confirms eligible operations, not a globally identical tree. Timeout keeps exit 3 and lists unconfirmed paths. Report per-path applied, skipped and failed results. CLI schemas and migration are P7.2 D7 and gate 3.

## Delivery checks

- Restart preserves bases, policies and rejections; interrupted writes are rechecked, not replayed blindly.
- Unsaved editors survive automatic application attempts.
- Migration refuses ambiguous bases.
