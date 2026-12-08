# P5.1: Measurement spike: hosting, long-poll, commit latency

Status: draft (2026-11-25). Gates P5.2.

## Why

P5.2 holds a request for up to 25 s and relies on commits to move the head. Three facts decide it: whether the platform serving `api.rift.gripe` allows a request that long and keeps it through the load balancer, how fast a commit is with several writers, and what the diff-based pull costs on a large branch. Measure those, not the design.

## Do

Throwaway scripts under `packages/cli/scripts/` (next to `bench.mjs`). No product code. Results go in `indexing/P5.1_RESULTS.md`, with the commands that produced them.

1. **Platform.** Find whether Vercel (`infra/aws/README.md`) or the ECS task `rift-api:v9` (`infra/aws/ecs/api-task-definition.json`) serves `api.rift.gripe`, and how many tasks take traffic. Record the load balancer idle timeout and the function or request time limit. If the limit is under 30 s, stop and say so.
2. **Long-poll through `api.rift.gripe`.** Hold `GET .../branches?name=B&after=<head>&wait=25` for 2 minutes, and commit to B every 20 s from another clone. Record each response's delay from commit to answer, and whether any request drops.
3. **Commit latency, production.** One writer and three writers, each staging 10 small files, then `lakefs.commit` (`apps/api/lib/lakefs.ts:408-419`) on one branch, 20 commits each. Record p50 and p95. Also record whether a path one writer stages while another commit runs gets published by that commit. That interference is the reason `pushChanges` refuses foreign staged paths (`sync.ts:519-528`).
4. **Long-poll load.** Ten clones on one branch hold long-polls for 2 minutes. Count lakeFS head reads.
5. **Pull cost.** On a branch of about 10k files, run one `diff` against a base one commit back. Time it against `remoteSnapshot` (`sync.ts:31`), which lists the whole tree.

The local stack (`infra/lakefs/docker-compose.yml`) has no load balancer, TLS, Neon or S3 and does not gate this phase.

## Done when

- `indexing/P5.1_RESULTS.md` answers each item and includes the commands that produced the numbers.
- Decision: **go** if items 1 and 2 pass and the end-to-end pull p95 is under 1 s. Commit latency counts toward that total, so report it alongside. **Stop** if the platform cannot hold a 25 s request. Then P5.2 drops to a 1 s poll on the branch route, with the same diff pull.
