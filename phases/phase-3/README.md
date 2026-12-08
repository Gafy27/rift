# Phase 3 — Safe install

**Objective:** install the CLI over HTTPS, read the script before it runs, check the file against a hash from the repo, need no Node, and log in from stdin.

**Status:** designing (2026-11-21). Order: P3.1, P3.4, P3.2, P3.3.

## Complaints

| # | Complaint | Today | Fixed by |
|---|-----------|-------|----------|
| 1 | Plain HTTP | Installer uses the request's protocol, so `http://` produces an `http://` installer. The CLI already refuses `http://`. | P3.1 |
| 2 | Checksum proves nothing | `install.sh` fetches the file and its `.sha256` from the same origin. | P3.2 |
| 3 | README says HTTPS, endpoint may be HTTP | Deployment, not code. The installer refuses `http://`. | P3.1 |
| 4 | `curl \| sh` runs before review | README and the home page show only the pipe. | P3.1 |
| 5 | Node 20+ required | Open. | P3.3 |
| 6a | Key never expires | Done. Human keys 90 days (max 365), agent keys 1 day (max 30). `null` is refused. | — |
| 6b | Login from a pipe | Piped stdin works only because the prompt falls back to it. | P3.4 |

## Out

Keys, spaces, and roles. Code-signing certificates. `rift update`.

## Files

| File | What |
|------|------|
| `PHASE3_P3.1_HTTPS_AND_REVIEW_FIRST.md` | Installer refuses `http://`. Docs show download, read, run. |
| `PHASE3_P3.2_PINNED_HASH.md` | Caller passes the hash from the repo. No hash, no install. |
| `PHASE3_P3.3_SINGLE_BINARY.md` | One binary per OS and arch. No Node. |
| `PHASE3_P3.4_LOGIN_FROM_STDIN.md` | `rift login --key-stdin`. |
