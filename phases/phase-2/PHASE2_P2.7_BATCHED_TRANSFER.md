# CLI and API: batched transfer

Status: draft (pass 2, 2026-11-21).
Depends on: [P2.1](PHASE2_P2.1_GIT_STYLE_SYNC.md) (clone), [P2.2](PHASE2_P2.2_SAFE_PUSH_AND_IGNORE.md) (ignore rules, `--prune`), [P2.3](PHASE2_P2.3_AGENT_MOUNT_PARITY.md) (`getBranch`, the bench).

**This replaces [P2.3](PHASE2_P2.3_AGENT_MOUNT_PARITY.md) D1.** P2.3 D1 fetches 16 files at a time and still does one `POST /download-url` per file. Here the S3 reads stay 16-wide and the per-file API call goes away. P2.3 D2 and D3 stay.

## Why

Bytes already go straight to S3. Each API call runs key lookup, workspace lookup, the handler, and an audit insert ([`guard.ts`](../../apps/api/lib/guard.ts)), and the CLI makes one call per file.

| Command, N files | API calls today |
|------------------|-----------------|
| `clone`, `pull`, `checkout` | 1 branch + 1 tree page per 1,000 files + **N** `download-url` |
| `push` of N adds or edits | 1 branch + **N** `stat` + **N** `upload-url` + **N** `link` + 1 `commit` |
| `push --prune` of D paths | **D** more `DELETE /object` |

An 86-file clone is 88 calls. Batching makes those per-chunk calls, so auth and audit run once per chunk. lakeFS still does one stat or one link per path, from the API, at a small fixed concurrency. The win is the client round trips.

## Decisions

### D1 — `POST /download-urls`, then 16 parallel S3 GETs

```
POST /v1/ws/:ws/download-urls
{ "ref": "<commit or branch>", "paths": ["a.md", "b/c.txt"] }

200 { "results": [
  { "path": "a.md", "url": "https://…", "expires_at": 1766000000, "checksum": "…", "size_bytes": 120 },
  { "path": "b/c.txt", "error": "not_found" } ] }
```

One result per path, same order. A missing path is `not_found` on that entry. The batch still succeeds. Same `download_url` action, so the role stays `read`. `checksum` and `size_bytes` come from the lakeFS stat that signs the URL.

`applyActions`, the conflict downloads in `syncTree`, and `rift diff` collect their paths, call `downloadUrls` in chunks, and GET each chunk with `mapLimit(…, 16)`. `delete-local`, `adopt`, and the conflict-marker merge stay sequential. Per-file temp file, rename, and errors stay as they are.

`POST /download-url` stays for `rift cat` and `rift stat`.

### D2 — `POST /upload-urls` and `POST /link-batch`

```
POST /v1/ws/:ws/upload-urls
{ "branch": "me/topic", "paths": ["a.md"] }
200 { "results": [ { "path": "a.md", "url": "https://…", "method": "PUT", "expires_at": 1766000000 } ] }

POST /v1/ws/:ws/link-batch
{ "branch": "me/topic",
  "puts":    [ { "path": "a.md", "checksum": "…", "size": 120, "if_match": "absent" | "<checksum>" } ],
  "deletes": [ { "path": "old.md", "if_match": "<checksum>" } ] }
200 { "results": [
  { "path": "a.md", "op": "put", "status": "ok" },
  { "path": "b.md", "op": "put", "status": "conflict", "message": "…" },
  { "path": "old.md", "op": "delete", "status": "ok" } ] }
```

**`upload-urls`.** One staging location per path, then one insert of the `pending_uploads` rows. The client never sends a physical address. Same `upload_url` action, so a protected branch is denied before lakeFS. If a staging call fails, the response is 502 and no pending row is written.

**`link-batch`.** Not a transaction. lakeFS 1.86 has no multi-object staging write, so some items can link and others not. Each put does what [`link/route.ts`](../../apps/api/app/v1/ws/[workspace]/link/route.ts) does now. Deletes that pass `if_match` go to lakeFS `objects/delete` as one list. Per item, `status` is `ok`, `conflict`, `no_upload`, or `error`. HTTP 200 means the request was valid and allowed. A delete of a path that is already gone is `ok`. Same `link` action.

**Push.**

1. `getBranch`. If the head equals `base_commit`, skip the pre-check. If it moved, one `GET /diff?left=<base_commit>&right=<branch>` replaces the per-file stats. A path we touch that is in the diff is a clash and fails before any upload.
2. Per chunk of adds and edits: `upload-urls`, PUTs at 16 wide, then `link-batch` for the files that uploaded. Deletes ride the last chunk, or one `link-batch` when there is nothing to upload. Link that chunk before asking for the next, because pending rows expire with the URLs (5 minutes).
3. After each `link-batch`, write the `ok` paths into `state.files` and `saveState` once. A failed PUT or a `conflict` stops the push, prints the paths, and exits non-zero with no commit. A retry skips what already linked.
4. `commit`.

`upload-url`, `link`, and `DELETE /object` stay for `rift put` and `rift rm`.

## Shared rules

- At most 1,000 paths. Paths are unique. A path is checked like `objectPath`. Otherwise 400 and nothing is signed or linked.
- CLI chunk is 128. Next chunk starts when this chunk's transfers finish. 16 transfers at a time.
- lakeFS calls inside one request stay at a small fixed concurrency.
- No new `Action`. Branch rules from [P2.5](PHASE2_P2.5_AGENT_SECURITY_AND_POLICY.md) apply to the batch the same way as a single call.
- One audit row per request, same as `workspaceRoute` today, with the count. A denied request still writes its row.
- `download-url`, `upload-url`, `link`, and `DELETE /object` stay as they are.

## Acceptance

- An 86-file clone is one `download-urls` plus the branch and tree calls, with at most 16 GETs in flight, and the files match a sequential clone.
- An 86-file push of new files is `getBranch`, `upload-urls`, `link-batch`, `commit`. A moved head adds one `diff`, and a clash fails before any PUT. `--prune` adds no extra request.
- In a `link-batch` where one `if_match` is stale, the other puts are `ok`, the response is 200, the CLI saves those, does not commit, and exits non-zero. Push again after pull finishes them.
- 1,001 paths, or a path listed twice, is a 400 and writes nothing.
- `upload-urls` and `link-batch` on a protected branch are 403 before any lakeFS call.
- `rift cat` and `rift put` still use the single-file routes.
- The bench gains a `push` row and a no-change `pull` row, with before and after in the PR. P2.3's 2 s clone bar stays.

## Dropped

- **`POST /archive`.** Same as P2.3. Only if clones of thousands of small files are still over 2 s after D1.
- **A transaction around `link-batch`.** It would cover Postgres only. lakeFS cannot roll the links back.
- **Per-file retry when an S3 GET returns 403.** URLs last 5 minutes and a chunk is 128 paths. Add a retry if the bench shows expiries.
- **A diff-shaped pull (`rules_digest`, skip `tree` when the head moved).** For 86 files `tree` is one call. Build it when the bench says the tree listing is a real part of `pull`.
- **A second spelling of `GET /diff`, or an empty-`from` diff for clone.** `left` and `right` stay. Clone has no empty ref. The listing is `tree`.
