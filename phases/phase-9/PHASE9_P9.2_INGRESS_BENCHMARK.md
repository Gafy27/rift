# P9.2 — Ingress benchmark

Status: **draft** (2026-11-23). Pass criteria are a proposal for Gabriel to approve. Nothing has passed yet. This benchmark measures latency and liveness only. It is not an acceptance test.

## Method

- Script: `infra/aws/bench/ingress-bench.sh <label> <url> [samples]`. It sends only GET requests and prints p50 and p95 for cumulative connect (includes DNS) and total time. Each sample is an error unless curl exits 0 and returns HTTP 200; the summary reports `transport_errors` (curl exit != 0, including a body cut short after a 200) and `http_errors` (non-200) separately. Percentiles use error-free samples only. The script exits 0 only when all samples succeed, 2 when any failed, and 1 when none succeeded.
- Targets: `https://api.rift.gripe/v1/health` (ALB, production) and `https://api-tunnel.rift.gripe/v1/health` (trial tunnel). Running the ALB baseline hits production; do it only with Gabriel's approval.
- Locations: at least two, one near `us-east-2` and one far from it. Record each location's network and approximate distance.
- Samples: 20 per run is a smoke test and is not decision evidence. Decisions need at least 200 samples per target per location, in three runs at different times of day.
- Interleave or randomize ALB and tunnel runs to reduce time-of-day bias.
- Record the date (UTC), location, network, curl version, sample count and full script output for every run.

## Pass criteria (proposal)

1. Zero failed requests across all decision runs for the tunnel target. A failure is a non-200 or a curl transport failure. Check the `errors` count and capture curl exit codes: the script exits 0 even when some requests fail, and its percentiles use HTTP-200 samples only. A transfer can fail after returning HTTP 200, so the current script cannot certify zero transport failures without a fix or an independent exit-code capture.
2. Tunnel total p50 within 100 ms of the ALB total p50 from the near-`us-east-2` location.
3. From the far location, tunnel total p50 is no more than the ALB total p50. The tunnel may win there; it must not lose.
4. Tunnel total p95 is no more than 250 ms above the ALB total p95 at either location.
5. The P9.1 prerequisites pass, including the spec 003 §4 recovery tests and the §6 acceptance tests.

If any criterion fails, the trial stops and the ALB stays. Diagnose the cause or propose a revised criterion for approval. Do not record success for an unexplained result.

## Results

| Date (UTC) | Location | Target | Samples | Errors | Connect p50 | Connect p95 | Total p50 | Total p95 |
|------------|----------|--------|---------|--------|-------------|-------------|-----------|-----------|
| 2026-11-23 16:16 | sandbox (`thinkpad`, one location) | ALB `api.rift.gripe` | 20 | 0 | 0.200 s | 0.404 s | 0.622 s | 0.813 s |
| 2026-11-23 19:44 | sandbox (`thinkpad`, one location) | tunnel `api-tunnel.rift.gripe` | 20 | 0 | 0.011 s | 0.072 s | 0.305 s | 0.505 s |
| 2026-11-23 19:48 | sandbox (`thinkpad`, one location) | ALB `api.rift.gripe` | 200 | 1 (transport) | 0.213 s | 0.371 s | 0.698 s | 0.831 s |
| 2026-11-23 19:48 | sandbox (`thinkpad`, one location) | tunnel `api-tunnel.rift.gripe` | 200 | 0 | 0.012 s | 0.069 s | 0.287 s | 0.416 s |
| 2026-11-23 20:06 | sandbox (`thinkpad`, one location) | ALB `api.rift.gripe` | 200 | 0 | 0.183 s | 0.256 s | 0.590 s | 0.698 s |
| 2026-11-23 20:16 | sandbox (`thinkpad`, one location; network not recorded) | tunnel `api-tunnel.rift.gripe` | 200 | 0 | 0.016 s | 0.096 s | 0.296 s | 0.403 s |
| 2026-11-23 20:16 | sandbox (`thinkpad`, one location; network not recorded) | ALB `api.rift.gripe` | 200 | 0 | 0.210 s | 0.397 s | 0.650 s | 0.833 s |

**Decision run 1 of 3 (2026-11-23 20:16–20:20 UTC, sandbox location, curl 7.81.0).** Approved by Gabriel on 2026-11-23 (ALB runs). Order: tunnel, then ALB, in randomized order. Full output saved at `/tmp/claude-1000/-home-gaby-bitbucket-rift/1d13c05b-c0b7-4082-bff4-038153a3ddea/scratchpad/p92-run1-20261123T2016.txt`:

```
tunnel	n=200	ok=200	errors=0	transport_errors=0	http_errors=0	curl_exit=-	connect_p50=0.016s	connect_p95=0.096s	total_p50=0.296s	total_p95=0.403s
alb	n=200	ok=200	errors=0	transport_errors=0	http_errors=0	curl_exit=-	connect_p50=0.210s	connect_p95=0.397s	total_p50=0.650s	total_p95=0.833s
```

Against the criteria, from this run only: criterion 1 met (0 failures on the tunnel). Criterion 2 met under the agent's reading (tunnel 0.296 s is not slower than ALB 0.650 s). Under the literal "within 100 ms" wording it fails, because the tunnel is 354 ms faster. Criterion 4 met (tunnel p95 0.403 s is under ALB p95 0.833 s + 0.250 s). Criterion 3 not run (no second location). Criteria 2 and 3 remain unconfirmed for the same reason as before. This is one run from one location, so it is not a decision.

Both rows are smoke tests from one sandbox location with an unrecorded network. They are not decision evidence. The two rows were taken about 3 hours apart with no interleaved run, so they must not be compared as a result. The 19:44 run is the first run of the fixed script (see below).

Full output, 19:44 UTC run (curl 7.81.0, 20 samples):

```
tunnel	n=20	ok=20	errors=0	transport_errors=0	http_errors=0	connect_p50=0.011s	connect_p95=0.072s	total_p50=0.305s	total_p95=0.505s
```

Script checks run on 2026-11-23 against local servers, not against the trial: all-200 (exit 0), all-404 (exit 1, `http_errors`), closed port (exit 1, `transport_errors`), mixed 200/500 (exit 2), and a body cut short after a 200 (exit 1, `transport_errors`). The last case is the one the old script would have counted as a success.

Trial state checked read-only on the same day: secret `rift/cloudflared-token` exists and is not deleted (metadata only, value not read); `rift-api-tunnel` is ACTIVE with desired 1 and running 1, task definition `:3`, no load balancer; the running task's `api` container is HEALTHY. The tunnel's ingress rule for the hostname was not inspected; the tunnel answers with `version: local-p91b`, which shows it reaches the trial build and not production.

**19:48 UTC ALB baseline (approved in chat on 2026-11-23, see note):** one 200-sample run of each target, in randomized order (tunnel first, then ALB). Full output:

```
tunnel	n=200	ok=200	errors=0	transport_errors=0	http_errors=0	connect_p50=0.012s	connect_p95=0.069s	total_p50=0.287s	total_p95=0.416s
alb	n=200	ok=199	errors=1	transport_errors=1	http_errors=0	connect_p50=0.213s	connect_p95=0.371s	total_p50=0.698s	total_p95=0.831s
```

Result against the proposed criteria, from this one near-location run only:

- Criterion 1 (tunnel zero failures): met for this run. The ALB had one transport error, which the criterion does not cover. Cause not diagnosed: the 19:48 run did not keep curl exit codes.
  - Follow-up 20:06 UTC: the script now prints `curl_exit` (for example `7x5` for a closed port, `18x5` for a body cut short after a 200). A second 200-sample ALB run at 20:06 had 0 errors, so the 19:48 error did not reproduce. The cause is still unknown. The next run that shows a transport error will report its curl exit code.
- Criterion 2 (tunnel total p50 within 100 ms of ALB): not met on a literal reading. Tunnel p50 is 0.411 s faster than the ALB. The wording says "within", so a faster tunnel fails it. Gabriel should decide whether the criterion means "not slower by more than 100 ms".
- Criterion 3 (far location): not run.
- Criterion 4 (tunnel total p95 ≤ ALB p95 + 250 ms): met at this location (0.416 s vs 0.831 s).
- Criterion 5 (P9.1 prerequisites, spec 003 §4 and §6): not met. Not done.

Not decision evidence yet: decisions need two locations, three runs at different times of day, and criterion 5 must pass. The 19:44 and 19:48 runs are from one location on one day.

Note: the ALB baseline was approved by the user in chat on 2026-11-23, who asked for the run to be done. Confirm with Gabriel that this covers the approval the handoff requires.

### Gate status, 2026-11-23 20:13 UTC (P9.2 agent run, stopped at step 1)

- **Approval of pass criteria: not met.** The repo has no record of Gabriel approving the criteria. The criteria are still labelled "proposal" here and in the handoff (line 81). The 19:48 ALB approval covers that run only.
- **Criterion 2 wording: open.** "Within 100 ms" fails a faster tunnel (19:48 run: tunnel total p50 0.287 s, ALB 0.698 s). Gabriel must choose: "absolute difference ≤ 100 ms", or "tunnel not slower than ALB by more than 100 ms".
- **Trial end date conflict: open.** 2026-11-30 is 7 days from this run. The remaining work (three decision runs at different times of day, the §4 drills, the §6 acceptance tests and the one-week observation window in spec 003 §5 step 7) does not fit before that date. Gabriel must decide whether to extend the trial or end it.
- **Done in this run:** nothing measured. No benchmark, drill, readiness check or acceptance test ran. No ALB traffic was sent. No cutover plan was written. Production DNS, the ALB, its target group, listeners, `rift-api` and the trial were not changed.

### Approval record, 2026-11-23 20:14 UTC

- **Approver:** Gabriel, in chat.
- **Date:** 2026-11-23, 20:14 UTC.
- **Approved:** the P9.2 pass criteria in this document, criteria 1, 3, 4 and 5 as written.
- **Criterion 2, reading applied by the agent:** "tunnel total p50 is not more than 100 ms slower than the ALB total p50 from the near-`us-east-2` location". This matches criterion 3's intent ("the tunnel may win, it must not lose"). Gabriel has not yet confirmed this wording.
- **Not approved by this message:** cutover of `api.rift.gripe`, termination of the trial, ALB runs beyond the 19:48 baseline, any production writes, and any spending or ALB deletion. The approval record that cutover needs (date, scope, approver) has not been written yet.
- **Open:** the trial end date (2026-11-30), the second benchmark location, and the test-data choice for the §6 write tests. Gabriel was asked these in chat.

### Decisions and checks, 2026-11-23 20:24 UTC

- **Trial end (Gabriel, in chat):** the trial ends: service `rift-api-tunnel`, tunnel and `api-tunnel` hostname removed. Production stays on the ALB, with no cutover. The trial ends after the P9.2 gates are finished. Whether to keep the secret `rift/cloudflared-token` and log group `/ecs/rift-tunnel` is still open and needs Gabriel's decision at teardown.
- **§6 write data (Gabriel, in chat):** use the same data the trial has used so far. Agent's reading, not yet confirmed by Gabriel: writes create only records under a unique test prefix and delete them afterwards. No migrations, bulk or destructive changes.
- **Trial cost so far (estimate, not billing data):** the service was created at 19:04 UTC and the current task started at 19:39 UTC. At the spec 003 rate of $0.0173/hour (0.25 vCPU, 0.5 GiB, public IPv4), about $0.02–0.03 so far. The secret adds under $0.01 (prorated at the $0.40/month list price, not checked this session). If left running to 2026-11-30, about $2.91 more. Cost Explorer would give billed figures, but each request is a charge, so it was not called.
- **Drill constraint:** both `api` and `cloudflared` are essential, so stopping either stops the task and ECS replaces it. ECS Exec is off (`enableExecuteCommand` is false) and `session-manager-plugin` is not installed. Stopping one container alone needs a service change first.
- **Unauthenticated calls on the tunnel (§6):** `/v1/account` and `/v1/spaces` return HTTP 401 with JSON `{"code":"unauthorized"}`. `/v1/health` returns 200 with `version: local-p91b`. Unknown paths, such as `/v1/files`, return the web app's HTML 404, which is not a JSON API error.
- **Readiness gap (§6):** there is no authenticated readiness check. `/v1/health` is liveness only, and the spec 003 §6 readiness test is not implemented.

### Cutover approval and status, 2026-11-23

- **Approver:** Gabriel, in chat.
- **Date:** 2026-11-23.
- **Scope approved:** cutover step 6 only. Change `api.rift.gripe` from the DNS-only CNAME to the ALB (`rift-api-762288764.us-east-2.elb.amazonaws.com`) to the proxied tunnel CNAME (`132616b9-5b97-4f68-b557-87af24f9b6aa.cfargotunnel.com`). The ALB, its listeners and target group stay in place. No ALB deletion (spec 003 §5 step 8 is not approved).
- **Gates Gabriel waived:** "forget it" on the remaining gates. Not run: decision runs 2 and 3, the second location, the §4 failure drills, and the §6 authorized write, presigned and SSE checks. The readiness check gap stands. Gabriel reports the sign-in variables are set in the environment and sign-in works on the trial. Whether the waiver covers the drills and write tests is not confirmed.
- **Keep (Gabriel: "ok keep it"):** the tunnel service, the secret `rift/cloudflared-token` and the log group `/ecs/rift-tunnel`. Agent's reading: the test hostname `api-tunnel.rift.gripe` is not removed.
- **Blocked, not done:** the cutover needs two prerequisites that were not in place.
  1. A tunnel public-hostname rule for `api.rift.gripe` → `http://localhost:3000`. The `cf` CLI has no tunnel commands. Reading the tunnel configuration through the Cloudflare API was denied by the auto-mode permission check. The DNS change has not been made, so nothing has moved.
  2. A new `rift-api-tunnel` revision with `RIFT_PUBLIC_URL=https://api.rift.gripe`. The current revision 3 has `https://api-tunnel.rift.gripe`, so sign-in callbacks would target the test host.
- **Done after approval (2026-11-23):**
  1. Gabriel added the tunnel public hostname `api.rift.gripe` → `http://localhost:3000` in the Cloudflare dashboard. The save did not change DNS.
  2. `rift-api-tunnel:4` registered: copy of revision 3 with `RIFT_PUBLIC_URL=https://api.rift.gripe`. Service rolled to it and reached steady state. Through `api-tunnel.rift.gripe`: `/v1/health` returns 200 with `version: local-p91b`; `/v1/account` returns 401 JSON. Containers: `api` HEALTHY, `cloudflared` RUNNING.
  3. DNS for `api.rift.gripe` is unchanged: CNAME to the ALB, not proxied. Production health via `https://api.rift.gripe/v1/health` returns 200.
  4. Cutover (step 6), done 2026-11-23 on Gabriel's go. DNS record `f832ecd4c5d15a474ddabc71728875cf` (`api.rift.gripe`) changed from the ALB CNAME to `132616b9-5b97-4f68-b557-87af24f9b6aa.cfargotunnel.com`, proxied. Verified: `https://api.rift.gripe/v1/health` returns 200 `version: local-p91b` (the tunnel build). `/v1/account` and `/v1/spaces` return 401 JSON. The ALB (`rift-api`) is still active, and its service runs 1 of 1 task.
  5. A first attempt failed because the `cf` command needed `--zone rift.gripe`. My check that day wrongly reported success, because it tested the ALB, which was still serving. The second attempt above was checked against the tunnel build and the DNS record.
  6. ALB removal, done 2026-11-23 on Gabriel's approval ("remove now"). He was told that the one-week window and rollback drill in spec 003 §5 steps 7–8 were skipped, and that DNS rollback to the ALB is gone. Steps, each with `api.rift.gripe/v1/health` checked afterwards (200 each time):
     - `rift-api` ECS service detached from the target group (`loadBalancers` now empty). Rolling deploy; the task was replaced. Service stable, 1 of 1 running.
     - ALB `rift-api` deleted (listeners removed with it). Deletion protection was off.
     - Target group `rift-api` deleted.
     - Rule removed from `rift-tasks-sg` (`sg-0e412bf39b263e699`): TCP 3000 from ALB security group `sg-08e0203945f7fb676`.
     - ALB security group `rift-alb-sg` (`sg-08e0203945f7fb676`) deleted.
     - Left unchanged: the `rift-tasks-sg` rule TCP 8000 from itself (lakeFS, do not touch) and TCP 3000 from itself. The 3000 self-rule is an open item (spec 003 §5 step 8): tunnel traffic is outbound only, so it can be removed on approval.
     - Still running: `rift-api` at `task-definition rift-api:9`, desired 1, no load balancer. It serves no traffic and still costs compute and IPv4, about $12.66 a month. Stopping it is a separate decision.
     - Saved config (for recreation if ever needed): `/tmp/claude-1000/-home-gaby-bitbucket-rift/1d13c05b-c0b7-4082-bff4-038153a3ddea/scratchpad/alb-lb.json`, `alb-listeners.json`, `alb-tg.json`, `alb-tg-health.json`.
  7. Database correction, done 2026-11-23 on Gabriel's go ("Point the tunnel at production now"). Found after the cutover: the tunnel revisions 3 and 4 used `rift/trial-db-url` (described as a separate Neon DB, `rift_trial`) and `rift/trial-lakefs-iJkR82`. So `api.rift.gripe` was served from the trial database and was not reaching production data. The `rift login` check showed "No spaces yet" for that reason. The handoff statement that the trial used production secrets was out of date.
     - `rift-api-tunnel:5` registered: same as revision 4, with `DATABASE_URL` → `rift/rift-db-url-2XNC2C` and `LAKEFS_ACCESS_KEY_ID`/`LAKEFS_SECRET_ACCESS_KEY` → `rift/lakefs-admin-LVmZOt`, copied from `rift-api:9`. Values not read. Service stable on revision 5.
     - `api.rift.gripe/v1/health` 200, `/v1/account` 401 JSON.
     - Effect: sessions and writes made through `api.rift.gripe` since the cutover (including the CLI login) are in the trial database and are not in production. Sessions from that database are revoked, so `rift login` must be run again. The trial database still holds those rows. Whether to keep, migrate or delete them is open.
     - Not verified: the database name inside `rift/rift-db-url` (the secret was not read), and whether the trial lakeFS key used to reach the same `rift-drive` data.
  8. Google sign-in on `api.rift.gripe` failed with "internal error with google" (reported by Gabriel, 2026-11-23). Findings, no secret values read:
     - The live production task `rift-api:9` has no Google secrets. The repo's production definition points at `rift/google-oauth`, which was created 2026-11-23 15:45 -03 and is described as "Google OAuth client for the Rift trial".
     - `rift-api-tunnel:5` uses that trial client (`rift/google-oauth-Y55FKP`, not the same secret name). The app builds its redirect URI from `RIFT_PUBLIC_URL`, so it sends `https://api.rift.gripe/v1/auth/browser/google/callback`.
     - Likely cause (not confirmed): that URI is not on the Google client's authorized redirect list. The trial only registered the `api-tunnel` callback.
     - Fix needed from Gabriel: add `https://api.rift.gripe/v1/auth/browser/google/callback` to the redirect URIs of the Google OAuth client, or create a production client. The agent cannot change Google Cloud settings.
     - Cause, confirmed from the `/ecs/rift-api` log (the API container's log group): `column "nonce" of relation "browser_logins" does not exist`, and then `expires_at`. The production database predates the browser-login schema. The redirect URI was already registered with Google, so that was not the cause.
     - Fix, on Gabriel's choice "Full migration": one-off ECS task `rift-migrate-once:1` (the trial image, the production secrets, no cloudflared sidecar) ran `npm run db:migrate -w @rift/api`. Exit code 0. Output: applied `db/schema.sql`; merged 0 duplicate human principals; capped 0 access tokens; every API key has a lifetime; revoked 0 agent keys with no membership; unique index `principals_human_email_uq` in place; bootstrap admin already listed. The task definition was then deregistered (INACTIVE).
     - After the migration: `api.rift.gripe/v1/health` 200, `/v1/account` 401. The tunnel service is on revision 5.
     - Not yet tested: a full Google sign-in on `api.rift.gripe`. Gabriel needs to run `rift login` again.
  9. Not yet done: Gabriel's sign-in test on `api.rift.gripe` (Google and emailed code), the §4 failure drills, the §6 write checks, and the decision runs. (Superseded by item 6: the ALB was removed on Gabriel's approval, without the one-week window or the rollback drill.)
- **Rollback, if cut over later:** set DNS record `f832ecd4c5d15a474ddabc71728875cf` (`api.rift.gripe`) back to CNAME `rift-api-762288764.us-east-2.elb.amazonaws.com` with proxied off.

## Measurement limits

- **Health only.** `/v1/health` is a liveness check. Auth, file and recovery coverage stays in spec 003 §6. SSE stays unverified until it is implemented and tested.
- **Fresh connections.** The script starts a new curl per sample, so timings are fresh-connection, not pooled client throughput.
- **Connect includes DNS.** `time_connect` is cumulative from request start. It is not isolated TCP time.
- **Errors are separate.** Percentiles cover successful samples only. Validate the sample count and error count before relying on the output.
- **Thresholds are proposals.** They need approval. No far-location speed improvement is guaranteed.
