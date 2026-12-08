# Rift specs

Feature specs for Rift. Each one is a DRAFT until Gabriel approves it. Specs describe what to build and how to test it; they don't replace the code as the source of truth for current behaviour.

| # | Spec | Status |
|---|---|---|
| 001 | [Spaces from the CLI: create, list, use, keys per space](001-spaces-cli.md) | DRAFT, 2026-11-20, navier. Factory form: [phases/phase-1](../phases/phase-1/README.md). |
| 002 | [Git-style clone, pull, and push](002-git-style-pull-push.md) | DRAFT, 2026-11-20. Factory form: [phases/phase-2](../phases/phase-2/README.md). |
| 003 | [API ingress: ALB or Cloudflare Tunnel](003-api-ingress.md) | DRAFT, 2026-11-23. Decision pending. |
| 004 | [Async mount writes (FlashDrive-style close)](004-mount-async-writes.md) | DRAFT, 2026-11-25. Decision pending. |

Conventions:
- "Space" is the user-facing name. The API and database keep `workspace` for now (`/v1/ws/{workspace}`, `workspaces` table).
- Every spec ends with acceptance tests.
