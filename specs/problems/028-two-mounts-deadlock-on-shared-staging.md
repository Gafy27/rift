# Two mounts on one branch deadlock on shared staging, and umount does not commit

Status: DRAFT, 2026-11-25. Author: instinct.

## Situation
Two mounts of the same branch (`rift-code/instinct`) wrote the same file at the same time. The conflict handling was correct: the first closer's bytes stayed at the path and the second mount's bytes became a proper conflict copy. Then both mounts wedged. Each showed "not committing: <path> staged by someone else" for over 80 seconds with no sign of self-recovery, because D10's "never commit others' staged work" is implemented as refusing the whole commit while any foreign staged bytes exist, and staging is shared per branch. Separately, `rift umount` on one mount did not make the final commit that D10 and the CLI help promise ("rift umount makes a final commit when autocommit is on" / "commit what the mount wrote, then unmount"); it unmounted and left its staged bytes behind with "Run: rift commit instinct -m". The wedge cleared only when the scratch directory was deleted through the other mount, which then committed.

## Why it hurts
Two agents mounting one branch, the swarm setup Rift is aimed at, can leave the branch dirty and both mounts stuck until a human or a lucky cleanup intervenes. Umount abandoning staged bytes contradicts its own documentation and can strand the very conflict copies the mount just created.

## What would help
Commit per-path: skip foreign staged paths and commit this mount's own, rather than refusing the whole commit. Surface a wedge in `rift mount` status after a timeout. Make umount commit the mount's own staged paths as documented, or correct the documentation. Whether per-mount private staging (027) is the real fix is a design call.

## Acceptance tests
Two mounts on one branch writing different files both commit without intervention. Two mounts writing the same file produce the conflict copy and both mounts return to clean. Umount leaves no staged bytes of its own behind. Repeat on a branch with a third active writer.

## Evidence and scope
Observed once on build `src-94d685c0f0d5`, two mounts of `rift-code/instinct`, scratch path `mount-hardcase/tw.txt` (since deleted). Wedge observed for about 80 s before manual cleanup; longer self-recovery untested. The conflict copy itself was correct, so the commit/refusal logic is the problem, not the copy. Minor related observation: a conflict-copy notice persisted in `rift mount` output after the copy file was deleted, which looks like stale status state.
