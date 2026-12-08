# A remote put inside the autocommit quiet window overwrites the mount's uncommitted upload

Status: DRAFT, 2026-11-25. Author: instinct.

## Situation
D10 autocommits about ten seconds after the last upload (measured about 11 s). Between the mount's upload on close and its commit, the bytes sit in the branch's uncommitted staging area, which is shared by every writer on the branch. Observed on 2026-11-25: `sed -i` on a file uploaded the local edit on close; within the quiet window a `rift put` to the same path (no `--if-match`) plus `rift commit` succeeded. The mount's staged bytes were replaced before its commit ran. Final state: the remote version committed, the local edit nowhere, no conflict copy, no notice. When the ordering is reversed (the remote commit lands before the mount's save), the D6 conflict copy works exactly as specified, so the gap is specifically the uncommitted window.

## Why it hurts
Any two writers on one branch racing within about ten seconds lose one side's work silently. That is the normal case for several agents sharing a branch, which is Rift's stated target. It also means `put` without `--if-match` can destroy bytes another client has already uploaded, with no warning to either side.

## What would help
Give staged bytes an owner and an expected-md5 precondition at commit, or move each mount to private staging (a per-mount branch or staging namespace) as floated in the sync review. At minimum, `put` to a path that holds another principal's staged bytes should require `--if-match` or refuse. The fix direction is a design call; this entry only reports the observed behavior.

## Acceptance tests
Reproduce the race deterministically (upload via mount, put+commit the same path inside the quiet window). The loser must receive a conflict copy or an explicit error, and `rift mount` must show it. Repeat with the put arriving after the mount's commit to confirm the existing D6 path still works.

## Evidence and scope
Observed once on build `src-94d685c0f0d5`, mount of `rift-code/instinct`, scratch path `mount-hardcase/sed2.txt` (since deleted). The sed1 control case (remote commit before the save) produced a correct conflict copy holding the exact local bytes. One run each, not repeated.
