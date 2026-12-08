# 003: API ingress: ALB or Cloudflare Tunnel

Status: DRAFT, 2026-11-23. Ingress decision pending. No tunnel deployment or cutover is authorized by this document.

## 1. Goal and baseline

Keep `https://api.rift.gripe` and lakeFS isolation while reducing ingress cost. Test a named Cloudflare Tunnel alongside the ALB before deciding to remove the ALB.

Repository deployment baseline, not a fresh AWS inventory:

- DNS-only CNAME `api.rift.gripe` to internet-facing ALB `rift-api`; ACM HTTPS 443; port 80 redirects to 443.
- Target group port 3000, health path `/v1/health`.
- API: one Fargate task, 256 CPU units / 512 MiB, public IPv4; inbound 3000 only from the ALB security group.
- lakeFS: 256 CPU units / 2048 MiB, public IPv4; inbound 8000 only from the API security group. API uses `http://lakefs.rift.local:8000` through Cloud Map. Publicly addressed does not mean publicly accessible: verify the security groups.
- API task JSON has no ECS container health check. `/v1/health` reports liveness and build id, not database or lakeFS readiness.
- Earlier single-location measurement: health total 0.63-1.0 s, TCP connect about 180 ms. Re-measure with location, date and sample counts before comparing ingress.

Live DNS, task counts, public address count, sizing metrics and the bill need checking before execution.

## 2. Options

**A. Keep the ALB.** Lowest migration risk; retains target health checks and ALB access logging capability. About $27.38/month before LCUs if there are three public IPv4 addresses (section 3).

**B. Named Cloudflare Tunnel, then remove ALB.** A pinned `cloudflared` sidecar in the API task dials out; a published hostname routes to `http://localhost:3000`. No inbound API port is needed after the ALB fallback is retired. This removes the ALB cost, not API/lakeFS compute or task egress requirements. Tunnel is offered at no charge; confirm the chosen plan's WAF, rate limits, logs and support separately. Cloudflare becomes an ingress dependency and TLS terminates at its edge.

A sidecar shares the task's resource allocation. Measure CPU/memory headroom at 512 MiB; increase the task size only if needed and recalculate cost. A single task is not fault-tolerant, although an overlapping rolling deployment can avoid planned downtime. Additional connectors do not prove application health or provide app-aware load balancing.

**C. Cloudflare Load Balancer targeting public task IPs.** Not recommended for this cost-saving change: addresses change on deploy, requiring origin updates, and the service adds a fee. Tunnel-based load-balancing origins are a different design, not evaluated here.

**D. API Gateway.** Not ruled out on load-balancer cost: HTTP API private integrations support ALB, NLB or Cloud Map directly through a VPC link. A mandatory NLB is not a valid assumption. Evaluate request/payload limits, streaming duration, integration timeouts, Cloud Map registration requirements and actual traffic pricing before choosing it for Rift.

Recommendation: trial B if the saving justifies the new dependency; otherwise keep A. No latency improvement is assumed.

## 3. Cost model

Ohio (`us-east-2`), Linux x86 on-demand, 730 hours/month, before tax/credits. Rates checked 2026-11-23; estimates, not a verified invoice.

| Item | Monthly estimate |
|---|---:|
| API .25 vCPU / .5 GiB compute | $9.01 |
| API public IPv4 | $3.65 |
| lakeFS .25 vCPU / 2 GiB compute | $13.88 |
| lakeFS public IPv4 | $3.65 |
| ALB base | $16.43 |
| Three ALB public IPv4 addresses, if confirmed | $10.95 |
| Each average full ALB LCU | $5.84 |

Compute rates: $0.04048/vCPU-hour and $0.004445/GiB-hour. IPv4: $0.005/address-hour. ALB: $0.0225/hour plus $0.008/LCU-hour. Calculate from unrounded hourly figures.

Two tasks plus the three-address ALB model total about $57.56/month before LCUs, Neon, S3, transfer, logs, secrets and discovery. Removing that ALB saves about $27.38/month plus its LCU usage. A second API task with public IPv4 adds about $12.66/month, not $9. Task public IPv4 costs remain unless a separate outbound network design replaces them. A tunnel is not an outbound gateway to Neon or AWS services.

## 4. Required safeguards

- Define ECS API health checks and an application-readiness test before removing ALB checks. Define sidecar health, essential-container/restart behavior, startup dependency on a healthy API, logs, image digest and secret injection/rotation. A connected tunnel can be healthy while the API is unavailable. Verify recovery by killing each container and by deploying a revision.
- Preserve lakeFS port-8000 isolation. Remove API inbound port 3000 only after retiring ALB fallback. Keep outbound connectivity for Cloudflare, Neon and required AWS services.
- Do not blindly trust `CF-Connecting-IP`. During coexistence, clients can supply that header through the ALB. Accept forwarded identity only on a verifiably trusted ingress path; otherwise ignore it. Current API lib/routes inspection found no IP-based limiter; email-code throttling is keyed by email. Recheck if IP-based logging or limiting is added.
- Disable caching and interactive browser challenges on API, auth and stream routes. Preserve authorization headers, cookies, error bodies and methods. Free/Pro proxied uploads have a 100 MB request-body cap; Cloudflare documents a 125 s proxy-read timeout and 30 s proxy-write timeout. Test applicable request paths; large presigned S3 transfers should bypass ingress.
- Use a named tunnel, not a Quick Tunnel. Validate the sync long-poll (held request, reconnect, no missed head change) through it. The long-poll is stateless, so a second API task needs no fan-out for sync. A second API task alone is not complete HA.

## 5. Trial, cutover and rollback

1. Inventory live services, DNS, security groups, ALB resources and costs. Save reproducible listeners, target group, certificate references, service association and security-group configuration.
2. Create a named tunnel; store its token in Secrets Manager (`rift/cloudflared-token`) with execution-role access. Do not log the token.
3. Add the sidecar and health/recovery settings to a task revision. Route `api-tunnel.rift.gripe` to `localhost:3000`; keep ALB serving production. Test readiness and resource headroom.
4. Run section 6 against the test hostname. Google requires its test redirect URI explicitly allowed; retain the final production redirect. Keep `RIFT_PUBLIC_URL`, callback and cookie behavior consistent with the hostname under test.
5. Measure tunnel versus ALB from at least two user locations. Record p50/p95, errors, sample counts and test conditions. Decide whether to proceed; there is no assumed latency win.
6. Cut the final hostname to the proxied tunnel record while retaining the ALB. Test both sign-in paths, authenticated file traffic and failure recovery on the final hostname.
7. Observe for a week. During this window, rollback changes DNS back to the ALB and restores the tested DNS-only setting; allow for caches and active connections, not just nominal TTL.
8. Only after acceptance, remove the ECS service's load-balancer association. This causes a deployment: wait for stability and retest. Then remove listeners, ALB, target group and obsolete ALB security group in dependency-safe order; remove obsolete API ingress rules. Do not change lakeFS access rules.
9. ALB deletion ends DNS-only rollback. Preserve a tested recreation procedure or explicitly accept the longer recovery time. Update AWS README sections 6-7 to the chosen topology and verify later billing contains no continuing ALB usage after deletion (earlier usage will still be billed).

## 6. Acceptance and unresolved choices

- Health returns 200/current build through the tunnel; authenticated readiness checks reach required dependencies. Unauthorized API calls remain JSON 401, not proxy HTML or a challenge page.
- Google sign-in/callback and emailed-code sign-in work; existing sessions and loopback handoff work. Unauthorized accounts remain denied. Verify final-hostname behavior, not only the temporary hostname.
- Authorized list/read/write, inline put, presigned upload/download, batch operations and representative error responses work. Test large files without sending their bodies through a size-limited ingress path where presigned transfer is intended.
- The P5.2 long-poll holds up to 25 s, returns on a head change, and reconnects cleanly through the tunnel and ALB. Record it as unverified until P5.1 measures it.
- Stop the sidecar and API separately; verify bounded recovery, readiness and alert/log visibility. Exercise a rolling deploy. Verify lakeFS is still unreachable from an unauthorized network.
- If client-IP use is added, test legitimate tunnel headers and spoofed headers through the fallback ALB.
- Record two-location latency/error results and a successful ALB rollback drill before deletion. Confirm resource removal and usage charges afterward.

Decisions before cutover: one task or two (and fan-out readiness); Cloudflare plan/log retention; acceptable recovery and timeout targets; whether ALB access logging must be replaced. Nothing in this draft proves those choices or the deployment tests have passed.

## References

- [Ohio Fargate rates](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonECS/current/us-east-2/index.json), [Ohio ELB rates](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AWSELB/current/us-east-2/index.json), [IPv4 pricing](https://aws.amazon.com/vpc/pricing/).
- [API Gateway private integrations](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-develop-integrations-private.html).
- [ECS service load-balancer and health behavior](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/service_definition_parameters.html), [container health checks](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/healthcheck.html).
- [Tunnel](https://developers.cloudflare.com/tunnel/), [replicas](https://developers.cloudflare.com/tunnel/configuration/), [health limitations](https://developers.cloudflare.com/tunnel/observability/), [timeouts](https://developers.cloudflare.com/fundamentals/reference/connection-limits/), [upload limits](https://developers.cloudflare.com/support/troubleshooting/http-status-codes/4xx-client-error/error-413/).
