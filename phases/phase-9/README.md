# Phase 9 — API ingress: measured trial of a Cloudflare Tunnel

Trial design and benchmark proposal. Nothing here authorizes deployment, spending, cutover or ALB deletion.

**Objective:** `https://api.rift.gripe` is served by the cheapest ingress that passes the same measurements as the ALB. No ingress change reaches production until those measurements are recorded and approved.

**Status:** designing (2026-11-23). The trial runs beside the live ALB and nothing is cut over. Next: the agent checks the Cloudflare CLI already installed on Gabriel's PC and sets up the named test tunnel through that CLI after the deployment prerequisites are approved. Gabriel approves the P9.2 criteria and trial scope; he is not expected to do the Cloudflare setup manually.

## Boundaries

- Ingress options, cost model and acceptance tests are defined in [`../../specs/003-api-ingress.md`](../../specs/003-api-ingress.md). This phase is the trial plan and benchmark on top of it.
- The trial service is a second API process beside production. Shared database and lakeFS are not isolation. Sync needs no cross-process fan-out: the [Phase 5](../phase-5/README.md) P5.2 long-poll is stateless. Production stays on one task.
- A passing benchmark is evidence for a decision. It does not approve cutover, spending or ALB deletion.

## Files

| File | Role |
|------|------|
| `PHASE9_P9.1_API_INGRESS.md` | **draft** (2026-11-23) trial design: decisions D1–D4, steps, rollback, prerequisites. |
| `PHASE9_P9.2_INGRESS_BENCHMARK.md` | **draft** (2026-11-23) benchmark: method, pass criteria, recorded results. |
| `PHASE9_P9.2_HANDOFF.md` | Handoff for the P9.2 agent: what is deployed now, how it was set up, ground rules, rollback. Read first. |
| `../../infra/aws/ecs/api-tunnel-task-definition.json` | Trial task definition (`rift-api-tunnel`), copied from `api-task-definition.json`. **Not registered, not verified against AWS.** The `cloudflared` image is a placeholder. |
| `../../infra/aws/bench/ingress-bench.sh` | Health-only GET timing script; prints p50/p95 for one URL. Not an acceptance test. |
