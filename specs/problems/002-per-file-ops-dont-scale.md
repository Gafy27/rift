# Per-file operations will not scale to search

Status: DRAFT, 2026-11-20.

## Situation
Every read command costs one or two HTTP round trips per file. Medians measured: ls 235 ms, stat 226 ms, cat of 11 KiB 475 ms, log 219 ms, from a client with about 115 ms round trip. That is fine for single files. But the tools agents reach for next, grep and find, would be built on the same per-file fetches. At about 170 ms per file (see 001), a client-side grep over a 500-file tree means about 85 seconds and 500 requests.

## Why it hurts
Search is the most common thing an agent does in a repo it does not know. If grep and find are client-side loops over per-file GETs, they will be too slow to use, and every agent will clone instead, which makes problem 001 worse.

## What would help
Server-side search and listing, so the round trips stop depending on tree size:
- `rift grep PATTERN [REF[:PATH]]`: server-side content search, returns file and line matches.
- `rift find [REF[:PATH]] [--name GLOB]` or `rift ls -r`: recursive listing in one request.
- `rift diff REF REF` and `rift log REF -- PATH` server-side too (also proposed in docs/cli-mount-parity.md).

## Acceptance tests
- `rift grep` over a 500-file branch returns matches in under 2 s from a client with about 115 ms round trip.
- `rift ls -r` returns a full recursive listing in one request.
- Results respect branch and path scoping.

## Open questions
- Regex support, or substring only to start?
- Result caps and pagination for large trees?
