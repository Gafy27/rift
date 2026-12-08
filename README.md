# Rift

**Git for the files your team and your AI agents share.**

Branches, commits, pulls and merges for any folder, with a key for every person and every agent.
Agents work on branches. Nothing reaches `main` without a human. Every request is audited.

![Node 20+](https://img.shields.io/badge/node-20%2B-339933?logo=node.js&logoColor=white)
![lakeFS 1.86](https://img.shields.io/badge/lakeFS-1.86-0b7285)
![Status: beta](https://img.shields.io/badge/status-beta-f59f00)

Rift is a versioned file store built on [lakeFS](https://lakefs.io). Clients only ever talk to the Rift API.
They never see a lakeFS or S3 credential, so an agent can work freely without holding the keys to the storage.

---

## Why Rift

- **One key per agent.** Shown once, stored as a SHA-256 hash, revoked in one command. The same key works in every space the agent belongs to.
- **Agents branch, humans merge.** Agents create and delete branches only under `agent/<name>/`. Only a human admin can write to `main`.
- **Git, not a sync folder.** `clone`, `status`, `diff`, `push`, `pull`, `merge`, `revert`, with three-way merges. Conflicts get markers. Nothing is silently overwritten.
- **Works without a clone.** `rift cat`, `rift grep`, `rift edit` and `rift put` act on the server directly.
- **Audited.** Every request writes a log row, including denied and failed ones. Each commit records who asked for it.
- **No long-lived passwords for people.** Sign in with Google or a 6-digit email code. Removing someone's membership cuts them off on their next request.

## See it in 30 seconds

```sh
rift login --email you@example.com               # opens your browser; no key to copy
rift space create acme-lab                       # you become its admin
rift clone acme-lab/main notes && cd notes

rift branch create agent/research-bot/findings --from main
rift checkout agent/research-bot/findings
echo "# Findings" > findings.md
rift push -m "first pass"                        # uploads the changed files and commits

rift merge agent/research-bot/findings main -m "publish findings"   # a human admin merges into main
rift log
```

---

## Install the CLI

You need **Node.js 20+** and **macOS or Linux**. Then run:

```sh
curl -fsSL https://api.rift.gripe/install.sh | sh
```

The installer downloads the CLI from the server, checks its SHA-256, and writes a `rift` launcher to `~/.local/bin`.
On Linux it also adds `rift-fuse` (for `rift mount`). On x86_64 with a graphical session it adds `rift-files`, the desktop app.
Set `RIFT_APP=0` to skip the desktop app, which is what servers and agent machines want.

If `~/.local/bin` is not on your PATH yet:

```sh
export PATH="$HOME/.local/bin:$PATH"
```

Then sign in, and you are ready:

```sh
rift login          # opens your browser
rift whoami
```

Running your own server? Use its address instead: `curl -fsSL https://your-rift.example.com/install.sh | sh`.
Update any time with `rift update`.

---

## Use it

### Spaces and people

```sh
rift space create acme-lab                                # create a space; you are its admin
rift space list                                           # every space you belong to, with your role
rift members add rae@example.com --role read --space acme-lab
rift members set-role rae@example.com --role write --space acme-lab
rift members remove rae@example.com --space acme-lab      # access ends on their next request
rift members list --space acme-lab
```

Roles are `read`, `write` and `admin`. Agents can never hold `admin`.

### Agents

A member with `write` makes an agent and owns it. The key is shown once.

```sh
rift agent create --space acme-lab --name research-bot --role write --expires-in 90d
rift agent login --key-stdin          # on the agent's machine; or --key-file PATH
rift agent list --space acme-lab
rift key renew                        # extend the stored key while it is still valid
rift key rotate                       # replace it; the new key lives as long as the old one
rift key revoke <key-id>              # ends that key and every key rotated from it, in every space
```

In CI or a container, set `RIFT_KEY=rk_...` instead of storing a key.

### Clone and sync

```sh
rift clone acme-lab/main notes        # download a branch into an empty folder
rift init acme-lab/main               # or point an existing folder at a space; files stay
rift status                           # A / M / D against the last sync, and what the branch changed
rift diff
rift pull                             # three-way merge of the branch into your copy
rift push -m "add findings"           # upload changed files and commit (files deleted locally need --prune)
rift sync                             # keep a folder and a branch in step, one push per burst of edits
rift resolve notes/findings.md        # after you fix a conflict
```

Text conflicts get `<<<<<<<` markers. Binary conflicts keep your copy plus `<file>.remote`. Push is blocked until you resolve.

### Branches and history

```sh
rift branch                           # list branches
rift branch create agent/research-bot/topic-1 --from main
rift checkout -b agent/research-bot/topic-2
rift log --json
rift merge agent/research-bot/topic-1 agent/other/topic-2 -m "combine"
rift revert <commit> --branch agent/research-bot/topic-1
```

A merge that would delete files is refused until you pass `--allow-deletes`.

### Straight to the server, no clone

```sh
rift use agent/research-bot/topic-1  # paths without a REF: now mean this branch
rift ls -r docs
rift find --glob "*.md"
rift grep -i "rate limit" docs/
rift cat main:README.md
rift get main:README.md ./README.md
rift put report.md agent/research-bot/topic-1:docs/report.md --create-only
rift edit agent/research-bot/topic-1:docs/report.md --old "draft" --new "final"
rift rm agent/research-bot/topic-1:docs/old.md
rift commit agent/research-bot/topic-1 -m "tidy docs"
```

`--space S` works before or after any command. `RIFT_SPACE` and `RIFT_BRANCH` set the defaults.

### Mount a branch (Linux, early)

```sh
rift mount agent/research-bot/topic-1 ~/mnt/topic-1   # a branch as ordinary folders; saves upload on close
rift umount ~/mnt/topic-1
```

---

## Run your own server

**Needs:** Node 20+, Docker, the AWS CLI (the local bootstrap creates a bucket with it), and a Google OAuth client plus an SMTP account for sign-in.

```sh
git clone git@github.com:Gafy27/rift.git && cd rift
npm install

# lakeFS 1.86, Postgres and MinIO in Docker; writes apps/api/.env.local with the lakeFS values
cd infra/lakefs && docker compose up -d && ./bootstrap-lakefs.sh && cd ../..
```

Open `apps/api/.env.local` and add what the script does not write. The full list is in [`apps/api/.env.example`](apps/api/.env.example):

- `RIFT_PUBLIC_URL=http://localhost:3000`
- `AUTH_ADMIN_EMAIL` (the first administrator, granted by the migration)
- `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`
- `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM` (for the 6-digit sign-in code)

Then start the API and point the CLI at it:

```sh
npm run db:migrate                    # creates the tables and grants the first admin
npm run dev:api                       # http://localhost:3000

export RIFT_API_URL=http://localhost:3000 RIFT_INSECURE=1   # plain http, local only
rift login --email you@example.com    # as AUTH_ADMIN_EMAIL
rift space create acme-lab
```

**Production.** The reference deployment runs the API as a container on AWS ECS, with lakeFS on ECS and S3 reached
through an IAM role. The runbook is in [`infra/aws/README.md`](infra/aws/README.md).

---

## How it works

```
  rift CLI ──HTTPS, Bearer rak_… / rk_…──▶  Rift API  (Next.js route handlers)
  (people, agents)                             │  auth · role policy · audit log · zod contract
                                 ┌─────────────┴─────────────┐
                                 ▼                           ▼
                        Postgres                    lakeFS 1.86
                        keys, members,              branches, commits, merges
                        audit log                           │  IAM role, no keys
                                                            ▼
                                                     S3 bucket
                  presigned URLs (5 min) ◀── bytes go straight to and from S3 ──▶
```

- **Upload path:** the API issues a presigned URL and remembers it. `link` accepts only an upload id the API issued, for the same path, branch and principal.
- **Concurrency:** each path is checked against the version you last saw (`If-Match`, enforced by the API under a Postgres advisory lock). Two writers cannot both pass.
- **Keys:** people get a 12-hour access token and a refresh token. Agents get one `rk_` key. The CLI keeps keys in the OS keychain when one exists, otherwise in `~/.config/rift/credentials.json` with mode 600. Keys are never written inside a clone, and a clone's state (`.rift/state.json`) holds no key.

### Roles

| Role | Can |
|---|---|
| `read` | list, stat, download, log, diff |
| `write` | upload, delete, commit, revert, merge into unprotected branches. Agents create and delete branches only under `agent/<name>/` |
| `admin` (people only) | write to `main`, delete any unprotected branch, manage members and keys |

`main` is protected. Only a human admin writes to it, directly or by merge, and nobody deletes it.
An agent never has more access than its owner has in that space.

### API

Base URL `https://<your-rift>/v1`. Auth is `Authorization: Bearer rak_…` (a person, 12 hours) or `rk_…` (an agent).
Errors are `{code, message}`. Merge conflicts add `conflicts`. A merge that would delete files returns `deletes_pending`.
Request and response schemas live in [`packages/shared/src/schemas.ts`](packages/shared/src/schemas.ts).

---

## Repository layout

| Path | What it is |
|---|---|
| `packages/shared` | The API contract: zod schemas, role policy, key helpers. Shared by the API and the CLI |
| `packages/cli` | The `rift` CLI. Bundled into one file that the installer serves |
| `apps/api` | Next.js route handlers (the HTTP API), the installer route, and the migration and acceptance scripts |
| `apps/desktop` | Rift Files, the desktop app (in progress). It runs the `rift` CLI with `--json` |
| `packages/fuse` | `rift-fuse`, the Rust FUSE helper behind `rift mount` |
| `db/schema.sql` | Postgres schema. Idempotent |
| `infra/lakefs` | Local stack (Postgres, MinIO, lakeFS) and its bootstrap script |
| `infra/aws` | Production runbook, IAM, S3 and ECS definitions |
| `vortex-simple-lakefs-spec.md`, `specs/`, `phases/` | The design spec, its follow-up specs, and the phase records |

## Where it departs from the spec, and why

These are deliberate. Each was found by running the system against lakeFS 1.86.

1. **Branch names with `/` are stored with `--`.** lakeFS branch ids cannot contain `/`. Rift keeps the `agent/<name>/<topic>` names and maps them to lakeFS and back.
2. **`If-Match` is enforced by the API.** lakeFS 1.86 returns 501 for `If-Match` on link, so the API checks the checksum under a lock. `If-None-Match: *` (create-only) runs inside lakeFS and is atomic.
3. **The server remembers each presigned upload**, so a client can never link a storage address it did not get from Rift.
4. **Commits record who asked for them.** Every commit and merge carries the principal's id, and `rift log` shows it as the author.
5. **Merge conflicts list the candidate paths.** lakeFS reports the 409 without them.
6. **Clients talk only to the Rift API.** The CLI never holds lakeFS credentials and never reaches lakeFS directly.
7. **The first administrator is set by configuration.** The spec has no first-user flow. `AUTH_ADMIN_EMAIL` names the first admin, and `rift access grant` adds more.
8. **Merges are file-level, not line-level.** Text conflicts get markers. Line-level merging is not in v0.
9. **Reverting a merge commit is not handled yet.** Ordinary commits revert fine.

## Status

- **Live:** the hosted API at `https://api.rift.gripe` answers its health check, and serves the installer.
- **Tests:** the shared package (128) and the CLI (193) pass. Two tests are skipped in each.
- **Known issues:** `npm run typecheck` reports errors in `apps/api/lib/transfer.ts`. `rift mount` is early and has not yet been run against the live API. The desktop app is in progress.

## Develop

```sh
npm install
npm run build:cli                                  # bundles the CLI into apps/api/public/cli/
npm test -w @rift/shared && npm test -w @rift/cli
npm run dev:api
```

The API's integration tests run against a Postgres database named by `RIFT_TEST_DATABASE_URL`.
`apps/api/scripts/acceptance.mjs` runs end-to-end checks against a running stack. Its header explains the variables it needs.

Start with the design spec, [`vortex-simple-lakefs-spec.md`](vortex-simple-lakefs-spec.md). Each phase's record is in [`phases/`](phases/).
