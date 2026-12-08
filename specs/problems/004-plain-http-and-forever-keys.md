# Plain HTTP and keys that never expire

Status: DRAFT, 2026-11-20.

## Situation
The API endpoint is plain http. The installer, the CLI bundle, its checksum and the login key all travel unencrypted. The checksum comes from the same host as the bundle, so it proves the download was not corrupted but not who served it. Separately, keys show expiry "never" (confirmed with `rift whoami`: "key expires never"). A key that leaks into a chat, a log or a CI dump stays valid until someone revokes it by hand.

## Why it hurts
Anyone on the network path can read or rewrite traffic, including keys and file contents. A forever-key leak is a permanent write compromise for every branch the role allows. Both are standard findings any security review will raise on day one.

## What would help
1. Serve the API over HTTPS only. Redirect or refuse plain http. Publish the CLI checksum, or better a signature, somewhere independent of the download host.
2. Short-lived agent keys by default. `rift keys create` already has `--expires-in 30d`; make expiry the default instead of the option, and make rotation one command.
3. Add `rift login --key-stdin` and `--key-file PATH`, so agents do not have to pass the key through the shell environment or an interactive prompt.

## Acceptance tests
- `curl http://<api>/...` fails or redirects. All traffic is TLS.
- A key created without `--expires-in` expires by default.
- A revoked key stops working immediately.
- `rift login --key-stdin --workspace WS` reads the key from stdin and works.

## Open questions
- With expiring keys, what is the renewal flow for long-running agents: refresh token, or re-login on 401?
