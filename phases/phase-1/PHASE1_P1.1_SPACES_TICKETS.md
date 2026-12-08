# P1.1 tickets

Spec: [`PHASE1_P1.1_SPACES.md`](PHASE1_P1.1_SPACES.md). Do these in order.

| # | What | Done when |
|---|------|-----------|
| 1 | Unique index on `lower(email)` for human principals. `account_keys` table (humans only). One-time merge of duplicate humans that share an email into the oldest principal. | Migrate twice. One principal per email. Existing keys still work. |
| 2 | `authenticateAccount()`. Account key refused on file routes, space key refused on account routes. | Unit tests for both refusals. |
| 3 | `POST /v1/spaces`: insert workspace, create lakeFS repo, insert admin key. On lakeFS failure, delete the row. Email login without a workspace returns `rak_`. `GET /v1/account`, `GET /v1/spaces`, `POST /v1/spaces/{slug}/keys`. `POST /keys` reuses a human by email. | Create works. Duplicate slug is 409. lakeFS stopped leaves no row. |
| 4 | CLI: `login --email` without a space, `space create/list/use`, two key slots, `--space`. | `npm test -w @rift/cli`. Manual create then `ls` against the local stack. |
