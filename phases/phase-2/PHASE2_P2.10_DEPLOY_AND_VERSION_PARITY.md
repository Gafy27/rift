# Release: the running API is the commit you built

Status: draft (pass 2, 2026-11-21). From the [filesystem parity review](indexing/FILESYSTEM_PARITY_REVIEW.md) (P0-4, P0-5).
Depends on: `infra/aws/api/Dockerfile` (`npm run build -w @rift/api` already writes `apps/api/public/cli/rift.mjs` before `next build`).

## Why

On 2026-11-21 the source has `cp`, `mv`, `put -`, and `ls -r`. The live API answers `POST /v1/ws/:ws/copy` with 404 `text/html`. The CLI at `/cli/rift.mjs` reports `0.1.0` and does not have those commands. `--version` cannot tell which commit is running.

## Decisions

### D1 — The image is the release

No separate CLI publish. The API image build is the only build. `/cli/rift.mjs` is the CLI from that same build.

### D2 — Version is the commit

`rift --version` and `GET /v1/health` `version` both print the git commit the image was built from (`RIFT_BUILD_COMMIT`, set by the deploy). Short hash is enough.

## Acceptance

- After a deploy, `curl …/v1/health` and `rift --version` (the binary from `/cli/rift.mjs`) show the same commit.
- That commit's API serves `POST /v1/ws/:ws/copy` (not 404 `text/html`).
