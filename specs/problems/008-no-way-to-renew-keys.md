# Agent keys expire, and there is no way to renew them

Status: DRAFT, 2026-11-21.

Related: [004-plain-http-and-forever-keys.md](004-plain-http-and-forever-keys.md). This doc answers its open question ("With expiring keys, what is the renewal flow for long-running agents: refresh token, or re-login on 401?"). Current state checked against the code on branch `instinct` at 9fb191696adb ("update to rift code phase 1.3 and login") and the live API (`src-314de3a2ce05`).

## Situation
Key expiry is now enforced, which fixed half of 004:

- Every new key expires. Defaults and caps live in `packages/shared/src/keys.ts` (`KEY_LIFETIME_DAYS`): an agent key lives 1 day by default, 30 at most; a human key 90 days by default, 365 at most. `keyExpiry` in `packages/shared/src/schemas.ts` refuses an explicit null, so the server cannot create a key that never expires.
- `rift whoami` reports the expiry of the key in use.
- Revocation is immediate: authentication reads the database on every request, and `DELETE /v1/ws/<space>/keys/<id>` takes effect on the next request.

But there is no renewal path:

- Keys are single-tier. One `rk_` token is presented on every request until it expires or is revoked. There is no session-token or refresh-token layer anywhere in `apps/api/app/v1`.
- Key management is human-only. `keys_create` and `keys_list` require an admin and are `humanOnly` in `packages/shared/src/policy.ts`; an agent can never mint or rotate its own key. Revoke is the one exception an agent's owner can reach.
- So when an agent key hits its 1-day default, the agent stops mid-task and waits for a human admin to run `rift keys create` and deliver the new token out of band. Delivery happens over chat, which is how keys leak in the first place (004).
- Login still handles keys awkwardly: `rift login --key` reads `RIFT_KEY` or a prompt line. The prompt does read one line from stdin when there is no TTY, but there is no documented `--key-stdin` or `--key-file`, so agents end up exporting the key into the shell environment.
- Legacy keys created before expiry was enforced still say "key expires never" in `whoami` (the `instinct` agent key does). Both failure modes exist at once: keys that die daily with no renewal, and old keys that never die.

## Why it hurts
- Expiry without renewal is an availability cliff. A 1-day agent key means a human mints and hand-delivers a key per agent per space every day, or long-running agents die mid-task.
- Manual delivery keeps putting keys in chats, logs and CI dumps, recreating the leak channel 004 warns about.
- Re-keying today is cut-over, not rotation: the moment the old key is revoked, in-flight work fails. There is no overlap window.
- A stolen key is indistinguishable from the real agent until someone revokes it by hand. There is no reuse detection and no per-key usage audit (last used, IP, command) to spot one.

## How other services handle this
None of them renew the long-lived credential itself. They exchange a well-protected long credential, or a workload identity, for short-lived tokens, and make rotation automatic.

- **GitHub Apps.** The app holds a private key, signs a short JWT with it, and exchanges that JWT for an installation access token that "will expire after 1 hour", optionally scoped to specific repositories and permissions. A leak of the token self-heals in an hour; the private key never leaves the app's store. ([docs.github.com](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation))
- **AWS STS.** `AssumeRole` returns temporary security credentials (access key, secret, session token) with a `DurationSeconds` between 900 seconds (15 minutes) and the role's maximum session duration, 1 to 12 hours. Processes request fresh credentials when they need them instead of holding long-lived ones. ([docs.aws.amazon.com](https://docs.aws.amazon.com/STS/latest/APIReference/API_AssumeRole.html))
- **OAuth 2.0 Security BCP (RFC 9700).** Short-lived access tokens plus rotating refresh tokens: each refresh returns a new refresh token and invalidates the previous one. Refresh tokens for public clients "MUST be sender-constrained or use refresh token rotation" (Section 4.14). The pattern's payoff is reuse detection: if an already-rotated token shows up, the authorization server treats the family as compromised and revokes it. ([rfc-editor.org](https://www.rfc-editor.org/rfc/rfc9700.html#section-4.14))
- **HashiCorp Vault.** Every dynamic secret and service token gets a lease with a TTL. "Consumers of secrets need to check in with Vault routinely to either renew the lease (if allowed) or request a replacement secret." Revoking a lease invalidates the secret immediately and stops further renewals, and the routine check-ins make the audit log useful. ([developer.hashicorp.com](https://developer.hashicorp.com/vault/docs/concepts/lease))
- **CI OIDC (GitHub Actions).** No stored cloud secrets at all: the workflow proves its identity with an OIDC token and the cloud provider issues "a short-lived access token that is only valid for a single job, and then automatically expires". ([docs.github.com](https://docs.github.com/en/actions/concepts/security/openid-connect))

## What would help
1. Two tiers of credential. A long-lived, revocable enrollment key per agent (and space) that is only good for `POST /v1/auth/agent/token`, which returns a session token good for 15-60 minutes. Data routes accept only session tokens. The CLI stores the enrollment key in its credentials file, renews the session token silently, and a leaked session token expires on its own.
2. Rotation with overlap: `rift keys rotate` creates the replacement key, keeps the old one valid for a few minutes, then retires it. An agent mid-task survives re-keying. OAuth's version is refresh-token rotation; the overlap window is what makes it safe to rotate under load.
3. Reuse detection with family revocation. If an already-rotated key or token is presented, revoke every key descended from that enrollment key and notify the owner. This is the single highest-value detection primitive in the OAuth design.
4. Renewal bounded by the enrollment key's health: session tokens are minted only while the enrollment key is neither revoked nor expired, so revocation stays the one switch that kills everything immediately (it already takes effect on the next request).
5. Agent-safe login: document `rift login --key-stdin` and add `--key-file PATH` (004 asks for both), plus a device-code flow so a headless agent can enroll without a browser and without the key passing through a chat.
6. Scope keys tighter: bind each agent key to its space (already true) and to its branch prefix `agent/<name>/` (enforced server-side for branch create/delete today; make it a property of the key itself so read/write routes enforce it too).
7. Audit per key: last-used-at, source IP and command, shown in `rift keys list` alongside the expiry `whoami` already reports.
8. Sunset legacy "never" keys: flag them in `rift keys list` and let `rotate` replace them in place.

## Acceptance tests
- An agent holding only an enrollment key can mint a session token and clone/push with it; the token expires within its TTL and the CLI renews it without user input.
- A session token presented after expiry gets 401. An enrollment key presented to any data route gets 403.
- `rift keys rotate` keeps the outgoing key working for the overlap window and not past it.
- Presenting a rotated-out key revokes the whole family and notifies the owner.
- `rift login --key-stdin` reads the key from stdin; the key never appears in argv or the shell environment.
- `rift keys list` flags keys with `expires_at` null, and `rotate` gives them a real expiry.

## Open questions
- Do enrollment keys live in `api_keys` with a scope column, or in a separate enrollments table with its own lifecycle?
- Should human keys get the same two-tier treatment, or is 90 days plus browser re-login (which already exists, one-time code and all) acceptable for humans?
- Family revocation notice: email the owner, or audit log only?
- Session tokens: opaque and database-checked like today's keys (cheap, keeps instant revocation), or signed and stateless (faster, needs a revocation list)?
