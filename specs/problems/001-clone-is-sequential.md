# Clone fetches files one at a time

Status: DRAFT, 2026-11-20.

## Situation
`rift clone` downloads each file with its own request, sequentially. Benchmark: cloning a branch of 86 files and 573 KiB total took 15 s (range 14.1 to 16.7 s over 5 runs), about 170 ms per file. The per-file time is dominated by network round trip, not by file size.

## Why it hurts
Clone time grows with file count, not with data size. A branch with 1,000 small files would take about 3 minutes even if it holds only a few MB. Agents clone at the start of almost every task, so this is the first cost every task pays. It also punishes splitting a repo into many small files, which is otherwise good practice.

## What would help
Either of:
- A single archive endpoint, for example `GET /v1/ws/{ws}/branches/{branch}/archive`, returning a tarball of the whole branch in one request.
- Parallel fetches in the CLI (8 to 16 concurrent), which needs no API change.

The archive endpoint is the better fix: one round trip regardless of file count, and it can stream.

## Acceptance tests
- Cloning a 1,000-file branch of 5 MB total completes in under 10 s from a client with about 115 ms round trip.
- Clone output is byte-identical to today's per-file clone (same paths, same bytes).
- Cloning an empty branch works.

## Open questions
- Tarball, or a content-addressed bundle so re-clones can skip files the client already has?
- Should the archive carry commit history or only the tree?
