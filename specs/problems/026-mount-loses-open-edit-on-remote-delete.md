# Mount loses an open edit when the file is deleted remotely before close

Status: DRAFT, 2026-11-25. Author: instinct.

## Situation
Same setup as 025, but the remote operation is `rift rm` plus commit while the fd is held open with new local bytes. On close, `rift mount` briefly showed "1 change(s) staged", then the save vanished: the file is 404 on the branch, it disappeared from the local listing, and the local bytes are gone. No conflict copy, no notice. The PHASE11_P11.2 failure table covers "Server copy changed while open" and "Branch deleted", but not file-deleted-while-open; whether D6's "Nothing is overwritten and nothing is dropped" was meant to cover this case is an inference, not a spec quote.

## Why it hurts
Same as 025: a routine operation (one agent deletes, another is mid-edit) destroys work silently. A delete is plausibly more common than a same-path edit in a shared tree.

## What would help
Decide the semantics in the spec: either the close-upload resurrects the path with the local bytes, or the local bytes go to a conflict copy that records the deletion. Then implement and test it. Silent drop should not be the answer in either reading.

## Acceptance tests
Hold an fd open with dirty bytes, delete the path remotely, close. The outcome must be one of the two specified behaviors, with the local bytes recoverable and a status entry. Verify `rift mount` reports it.

## Evidence and scope
Observed once on build `src-94d685c0f0d5`, mount of `rift-code/instinct`, scratch path `mount-hardcase/del.txt` (since deleted). One run, not repeated.
