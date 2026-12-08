# CLI and API: https, key expiry, agent branch names, and merges that delete

Status: draft (pass 3, 2026-11-21). Cut from pass 2: anything that is not one of the four defects below.
Depends on: [P2.2](PHASE2_P2.2_SAFE_PUSH_AND_IGNORE.md) (`--prune`, the merge hint). Code read at `packages/cli/src/{config.ts,main.ts}`, `packages/shared/src/policy.ts`, `apps/api/lib/{lakefs.ts,guard.ts}` and the `keys`, `branches`, `merge` routes on 2026-11-21. `apps/api/AGENTS.md` warns that this Next.js version has breaking changes: read `node_modules/next/dist/docs/` before changing route handlers.

## Why

Agents hit four defects in real use:

- The CLI accepts an `http://` API URL, and sends keys over it.
- Keys can have `expires_at: null`, and email login returns such keys.
- `branch_create` needs only `write` with no name rule, and `branch_delete` needs a human `admin`. An agent may create `instinct` and may not delete it. The `agent/<name>/…` convention is only in the README.
- `POST /merge` calls lakeFS `merge` directly. A 3-way merge applies a deletion made on the source when the destination left the path unchanged, and reports it nowhere. Merging `main` into a branch removed `docs/agent-experience-problems.md` this way, with one line of output.

## Decisions

### D1 — The CLI refuses http

An `http://` API URL, from `RIFT_API_URL`, stored config, or `--api`, fails unless `--insecure` or `RIFT_INSECURE=1`. The message says to use https or pass `--insecure`.

The live endpoint is http today. Turning on TLS is an infra ticket (`infra/aws`), not code here. Local use sets `RIFT_INSECURE=1`.

### D2 — Keys expire by default

The server sets `expires_at` when a create request has none, and email login uses the human default.

| Key | Default | Maximum |
|-----|---------|---------|
| Agent | 24 h | 30 d |
| Human | 90 d | 365 d |

A request for no expiry, or one past the maximum, gets 400. Constants live in `packages/shared/src/keys.ts`. Existing keys are not changed.

### D3 — Agents create and delete only under `agent/<name>/`

The rule moves into `policy.ts`. `Actor` gains `name`. The route passes `branch` to `require` for `branch_create`.

- `branch_create` by an agent needs the name `agent/<actor name>/` plus at least one more segment.
- `branch_delete` by an agent needs that prefix and an unprotected branch. A human `admin` keeps today's right. Humans create any valid name.
- The refusal says `agents may only create or delete branches under agent/<name>/`.
- Existing branches such as `instinct` stay. A human deletes them.

### D4 — A merge that deletes files says so and needs a flag

Before merging, the route resolves both refs, finds the merge base, and diffs base→source and base→destination. A path is a silent delete when the source removed it and the destination did not change it. A path both sides removed is not a silent delete. A path the destination changed is already a lakeFS 409.

- Without `allow_deletes: true`, the route returns 409 `deletes_pending` with a `deletes` list and merges nothing.
- With the flag, it merges, and the response carries `deleted` (those paths).
- `rift merge SRC DEST --allow-deletes`. On success the CLI prints `Deleted N file(s) from DEST by this merge:` and the list. On refusal it prints `Nothing was merged` and the same command with the flag.
- This applies to every destination, including `main`. After `rift push --prune`, the admin merge needs the flag too.

## Acceptance

- `http://` as `RIFT_API_URL`, as `--api`, or in stored config exits non-zero without `--insecure`.
- A new agent key has a 24 h expiry. A request for none, or for 31 days, gets 400.
- With an agent key: creating `instinct` returns 403, `agent/<name>/t1` returns 201, deleting it returns 200, and deleting `main` or another agent's branch returns 403. The suite leaves no branches behind.
- **Regression for the merge bug.** `main` and a branch share a base containing `docs/agent-experience-problems.md`, and `main` deletes it. `merge main → branch` without the flag returns 409 `deletes_pending` listing the path, and the branch keeps the file. With `--allow-deletes` it succeeds and `deleted` lists the path. If both sides deleted it, it is not listed. If the branch changed it, the result is the existing 409 conflict.

Pure logic (policy matrix, key defaults, the delete planner) has vitest tests with no services. `apps/api` has no tests today, so the route behavior above is checked against the `infra/lakefs` compose stack.

## Dropped

From pass 1: `keys rotate` and its grace period, agents rotating their own keys, a deadline migration for existing keys, `login --key-file`, `whoami` `branch_prefix` and expiry warnings, signed installer, HTTPS-only `install.sh`, `--json` on `merge`.

From pass 2: `login --key-stdin` and ignoring `RIFT_KEY` on `login` (agents already pass `RIFT_KEY`). Refusing https-to-http redirects and http presigned URLs. Warning on every `--insecure` use. `whoami` printing `never`. A 409 when two agents share a name, and a report of existing duplicates. Refusing a merge as `too_large` at a 100 000-object diff cap. A transition period for branch names.
