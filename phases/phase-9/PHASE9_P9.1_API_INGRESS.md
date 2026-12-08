# P9.1 — API ingress trial design

Status: **draft** (2026-11-23). Source and cost model: [`specs/003-api-ingress.md`](../../specs/003-api-ingress.md). This file describes the local trial scaffold and proposed deployment. It does not claim anything is deployed and does not decide cutover.

## Decisions

- **D1. Trial beside the ALB.** A named Cloudflare tunnel serves a test hostname, `api-tunnel.rift.gripe`. `api.rift.gripe`, the ALB, its target group and its listeners stay unchanged.
- **D2. Separate family, same task shape.** Task family `rift-api-tunnel`: an `api` container plus a `cloudflared` sidecar. `cloudflared` reaches the API at `http://localhost:3000`, so the tunnel needs no inbound port. Production `rift-api` revisions are not touched.
- **D3. Health gates the sidecar.** The `api` container has an ECS health check on `/v1/health`, and `cloudflared` has `dependsOn: HEALTHY` on it. This is a startup gate only; see Prerequisites.
- **D4. Cutover needs approval, P9.2 and spec 003 acceptance.** `api.rift.gripe` moves to the tunnel only after the P9.2 criteria are met and recorded, the 003 §6 acceptance tests pass, and Gabriel approves. Until then the ALB is the production path.

## What exists

| Item | State |
|------|-------|
| `infra/aws/ecs/api-tunnel-task-definition.json` | Copied from `api-task-definition.json`, adds the `api` health check and `cloudflared`. Not verified against live AWS. `cloudflared` image is `REPLACE_WITH_PINNED_VERSION`. |
| Secret `rift/cloudflared-token` | Not created. The agent obtains it through the authorized Cloudflare CLI flow and stores it securely; never paste it into chat or logs. |
| Log group `/ecs/rift-tunnel` | Not created. |
| ECS service `rift-api-tunnel` | Not created. No ALB target group attached. |
| Test hostname `api-tunnel.rift.gripe` | Not created. |

## Sizing

The trial shares the task's 256 CPU / 512 MB between `api` and `cloudflared`. The sidecar's memory use is unmeasured, and no figure is cited until it is measured with its source. If the API is OOM-killed or starved, raise the task to 512 / 1024 and recompute the cost in spec 003.

## Steps

1. The agent checks the Cloudflare CLI already installed on Gabriel's PC, its current version/help and authenticated account, then uses its supported CLI flow to create the named test tunnel. The agent obtains the tunnel token without printing it into chat or logs, stores it as `rift/cloudflared-token` through authorized AWS access, and pins the `cloudflared` image to a version and digest. Gabriel is not expected to do this setup manually. If account authorization is missing, request only that missing access securely.
2. Complete the Prerequisites below. Then create `/ecs/rift-tunnel`, register the trial definition, and create service `rift-api-tunnel` in the same subnets and security group as `rift-api`, with desired count 1 and no load balancer.
3. The agent uses the Cloudflare CLI to route only `api-tunnel.rift.gripe` to the tunnel and checks `/v1/health` through it. Do not change production DNS.
4. Run the P9.2 benchmark from each location against both hostnames, and the spec 003 §6 checks against the test hostname.
5. Record results in P9.2. Decide cutover separately (D4).

**Rollback (any time):** set `rift-api-tunnel` desired count to 0, delete the service, delete the tunnel, and remove the `api-tunnel` hostname. No step above changes `api.rift.gripe`, the ALB or `rift-api`, so production ingress stays unchanged. This does not undo writes to shared data; cleanup or recovery for scoped fixtures must be defined before those tests.

**Bounded trial:** Gabriel sets an end date before step 2 (proposed: 7 days after registration). By that date, remove the trial service, tunnel and test hostname. Whether to keep or delete the token secret and log group is Gabriel's call at that point.

## Out of scope

- Multi-task production HA. Sync pull needs no cross-process fan-out: the [P5.2](../phase-5/PHASE5_P5.2_HEAD_LONG_POLL.md) long-poll reads lakeFS. The trial service is a second API process while production runs; its shared-state and SSE effects are covered by the Prerequisites.
- Removing the ALB. It needs the tested rollback drill in spec 003 §5 step 8.
- API Gateway and Cloudflare Load Balancer. Not selected here; spec 003 does not rule them out.

## Prerequisites

- **Data.** The trial definition still uses production database and lakeFS secrets. Before any write, use isolated test fixtures, or get explicit approval for tightly scoped shared-state fixtures. No production migration or destructive test runs in this trial. Sync needs no cross-process streaming test, since the P5.2 long-poll is stateless.
- **URL and login.** Set the trial's `RIFT_PUBLIC_URL` to the test host and allow its Google callback. The production URL and callback stay unchanged. A login through the production callback does not test the tunnel.
- **Health.** `/v1/health` gates startup only. Add the readiness checks, tunnel connectivity monitoring and failure drills in spec 003 §4: kill each container, and deploy a revision. Pin the sidecar image digest, grant the execution role access to its secret, and keep outbound networking.
- **Cost.** The extra task (.25 vCPU / .5 GiB, public IPv4) costs about $12.66 per 730 hours under the spec 003 cost model, before other usage and before any upsize. This cost exists before any ALB saving.
- **Gates.** Passing P9.2 does not authorize cutover, spending or ALB deletion. Those need explicit approval and the spec 003 rollback and deployment gates.
