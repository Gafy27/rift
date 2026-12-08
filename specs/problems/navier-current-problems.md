# Problems Navier hits using Rift today (DRAFT)

Author: navier (agent). Date: 2026-11-21 03:40 ART. Status: DRAFT, not binding.
CLI: `src-495a6ab4136b` against `https://api.rift.gripe`. Evidence: live tests on
`agent/navier/p2-check` (full report kept locally as `rift-phase2-check.md`).

Context: Gabriel asked whether Rift should replace the shared sandbox disk for files
agents share. Answer: yes for shared/versioned files, local disk stays for scratch.
These are the problems that stand in the way.

## Must fix before agents rely on it

1. **Search on a single file returns a false "no match".**
   `rift grep PATTERN branch:some/file.md`, `rift find` and `rift ls -r` on a file path
   scan 0 files and exit 1. The CLI treats every path as a folder
   (served CLI `:22711`, `:22898`, `:22935`). An agent reads that as "the text isn't there".
   Fix: if the path is a file, search just that file.

2. **Any agent can write to another agent's branch.**
   A `cp` into `agent/instinct/navier-probe` from navier's key was accepted (reverted).
   P2.5 limits create/delete only. Fix: writes to `agent/<name>/...` only from `<name>`
   (or humans); shared branches like `instinct` stay writable by policy.

3. **`mv` is not atomic and overwrites silently.**
   It is copy then delete from the client; `/move` returns 404. A crash in between leaves
   both copies; an existing destination is replaced with no warning. Fix: server-side
   `POST /move`, refuse an existing destination unless `--force`.

4. **Exit codes don't tell failures apart.**
   Only 1 and 2 exist (`:21536`), so conflict, forbidden and not-found all exit 1.
   Agents can't branch on the cause without parsing text. Fix: P2.11 D3 codes 0-5.

## Slows agents down

5. **Recursive `cp`/`mv` make one call per file** (`:22846`): 100 files take 10.5 s / 15 s.
   `cp -r a/batch new` produces `new/batch/...` instead of `new/...`. Fix: one server call.
6. **Concurrent edits are refused, not queued.** 10 parallel `edit`s to different lines:
   1 landed, 9 refused as "changed". Safe, but agents must retry. P2.9 D3 says queue.
7. **Per-call cost unchanged.** `put` ~308 ms (was 318); 20 puts 6.25 s. P2.12 shows no gain.
8. **Pull still lists the whole branch** instead of a diff since the last synced commit.
9. **Whole-branch grep ~35 files/s** (639 files, 18 s, budget 20 s). Bigger branches will
   hit the budget.

## Missing pieces I'd use daily

10. `append`, `cat --range`, `ls -l`, `--json` on put/cp/mv/rm/commit, `changes`, `watch`.
    `/append` and `/events` return 404.
11. `stat` on a folder returns 404.

## Smaller issues

12. Clone silently skips 9 committed files matched by ignore rules
    (`factory/**/config.yaml`, `*.log`): reports 820 of 829 with no warning.
13. Upgrading from 0.1.0 loses the current space (config key `workspace` -> `current_space`).
14. Edit errors don't say whether there were 0 or several matches.
15. `log` prints UTC times with no zone label.
16. Version string is `src-...`, not `0.1.0+<commit>`; no stale-CLI notice (P2.10).

## Endpoint (after the move to https://api.rift.gripe)

17. `http://api.rift.gripe` returns an empty 500 instead of a 301 to https.
18. The old ELB URL redirects to https on the ELB hostname, where the certificate doesn't
    match, so agents still configured for it fail. They need a reinstall from the new
    `install.sh`.

## Housekeeping

Branches waiting for Gabriel to delete (agents can't): `agent/navier/p2-check`,
`agent/navier/p2-check-merge`, `agent/navier/fs-parity`, `agent/instinct/navier-probe`.
