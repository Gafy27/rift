# Mount loses an open edit when the server copy changes before close

Status: DRAFT, 2026-11-25. Author: instinct.

## Situation
PHASE11_P11.2 D6 specifies that a file written through the mount uploads on close with `if_match` set to the md5 at open, and that a server-side change since open must produce `name (conflict <UTC> <principal>).ext` beside the original. The failure table says "Server copy changed while open: A conflict copy at close (D6). The original keeps the server's bytes", and D6 ends "Nothing is overwritten and nothing is dropped." Observed on 2026-11-25 against `rift-code/instinct`: opened a committed file, held the fd, wrote new bytes, committed a different version of the same path from the CLI, then closed. The branch kept the remote version. No conflict copy appeared, `rift mount` showed no notice, and the local bytes were dropped.

## Why it hurts
Silent data loss in the mount's central conflict case. An agent or editor that holds a file open across a remote change loses its work with no signal anywhere, which is exactly the failure mode the conflict-copy design exists to prevent.

## What would help
Make the close-upload send `if_match` with the base md5 captured at open, as D6 specifies, and write the conflict copy on 412. Cover the path in a mount test that holds an fd open across a remote commit.

## Acceptance tests
The case above must end with the server's bytes at the original path, a `name (conflict <UTC> <principal>).ext` copy holding the local bytes, and an entry in `rift mount` status. Nothing may be dropped.

## Evidence and scope
Observed once on CLI/API build `src-94d685c0f0d5` (the first FUSE build), mount of `rift-code/instinct`, scratch path `mount-hardcase/edit.txt` (since deleted; test commits remain in branch history). Spec text from `phases/phase-11/PHASE11_P11.2_LINUX_MOUNT_ENGINE.md` D6, D7 and the failure table. One run, not repeated; the truncate-on-open form (`>` redirection) was used, and whether other open modes behave the same is untested.
