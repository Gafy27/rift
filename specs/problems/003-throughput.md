# Throughput is about 1 MB/s

Status: DRAFT, 2026-11-20.

## Situation
Measured transfer times, medians from a client with about 115 ms round trip:
- cat of 11 KiB: 475 ms
- cat/get of 1 MiB: 724 to 733 ms
- put of 1 KiB: 574 ms
- put of 1 MiB: 1019 ms

A 1 MiB file takes about a second in each direction, so effective throughput is around 1 MB/s. Single small files are fine. Anything attachment-sized or bigger gets slow fast.

## Why it hurts
Docs and code are small, but repos collect binaries: images, archives, fixtures. At 1 MB/s a 50 MB asset is a 50-second wait each way, and clone multiplies it by the per-file problem (001).

## What would help
- Measure first. Plain HTTP on one connection should go much faster than 1 MB/s, so profile the server path (storage read, hashing, proxy) before optimizing the client.
- gzip transfer encoding for text.
- Multipart or chunked upload for large puts, so a 50 MB put is not one giant request.
- Longer term: content-addressed storage with dedupe, so unchanged blobs never transfer twice.

## Acceptance tests
- A 10 MiB file transfers at at least 5 MB/s in each direction from a client with about 115 ms round trip.
- A failed large put can retry without re-uploading the whole file.

## Open questions
- Where does the time go today: storage read, hashing, or the HTTP layer?
