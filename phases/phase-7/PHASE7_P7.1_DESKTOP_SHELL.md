# P7.1: Desktop shell

Status: draft revision (2026-11-23). The existing shell is implemented. The two-tier sync and review policy is not built.
Depends on [P5.2](../phase-5/PHASE5_P5.2_HEAD_LONG_POLL.md) and [P7.2](PHASE7_P7.2_SYNC_STATE_AND_REMOTE_VIEW.md).

## D1: One engine

Tauri Rust owns CLI calls, local folder listing and the watcher. The web UI never calls the API or receives tokens. Sync, review, status, diff, login and access use CLI JSON contracts. Human text is not a machine contract.

## D2: Local files, one window

Keep the light grey and white tabbed window. Home shows spaces. Folder shows local files and breadcrumbs. A file opens once in a File tab. Changes lists incoming and outgoing work. Diff compares selected versions. Access manages agents and members. Offline reads and edits work. No chat, split panes, floating windows, dock or sidebar.

Normal labels say space, files, incoming changes and author. No branch or commit terms, Pull or Push buttons. Lower-level commands stay available for explicit technical use; review actions never invoke them.

## D3: One Sync button, two tiers

Settled local edits upload automatically. Verified changes by the same person on their own devices apply automatically by default when clean. Other principals' work requires review and isolated sources under P7.2; their proposal inbox is the next-phase gate, not a shipped feature. Owning an agent does not make its writes own-device changes.

Sync sends eligible pending work, refreshes metadata and runs only policy-eligible checked application. Status is Sending, Incoming N, Conflicts N, Offline or Synced. Upload success alone is not Synced; pending or rejected incoming work and conflicts remain visible. Accept and Reject live in Changes and Diff. Settings show the effective source policy and P7.2 D6's limits; no setting bypasses the proposal gate or grants write permission.

Behind or conflicted paths never upload over unseen content. Other paths continue. Unknown or mixed authors require review, never automatic own-device trust.

## D4: Edit and compare

Save writes locally. Discovery updates badges first. Eligible own-source updates may then update disk and reload a clean editor. Never overwrite unsaved text or divergent local content; report the blocked path while others continue.

Diff is read-only. It fetches and verifies the exact incoming revision into a preview cache without replacing the working file or advancing its accepted base. Show verified actors or Unknown author. P7.2 distinguishes detected, cached and applied, separately from synced/behind/conflict and review disposition. Accept rechecks local edits made after the diff opened. Preview never executes incoming code or active content. Images render; Markdown stays plain text. Unsupported binaries show metadata.

## Delivery checks

- Offline edits stay on disk; reconnect uploads eligible work.
- Clean own-device updates and deletions apply without clicks, not through a merge tool.
- Another principal's, unknown or mixed-author work stays pending until an authorized review action; cross-source inbox tests wait for P7.2 gate 2.
- Cached preview changes no working file or base. Accept refuses stale review or later local edits.
- An unsaved editor is never overwritten by either automatic application or Accept.
- Changes shows per-path outcomes, never a false global success. Disconnect, reconnect and expiry do not bypass policy or race checks.
- Existing lower-level sync is not assumed compatible before P5.2 sync tests pass.
