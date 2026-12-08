# P6.2: Agent keys that renew in place

Status: draft (2026-11-22).
Depends on [P1.3](../phase-1/PHASE1_P1.3_AGENT_ALLOW_LIST.md). Supersedes rule 9's lifetime (1 day default, 30 max) and the recreate behavior of `rift agent renew`. Rotation (overlap, reuse revoke) stays.

## Do

### D1: 30 days, or 90

`agentKeyDefaultDays` becomes 30. `agentKeyMaxDays` becomes 90. Create and renew accept only `30d` or `90d`. Anything else is refused by the CLI and the shared schema. A key keeps its current lifetime until the next renewal.

### D2: The key renews itself

`POST /v1/agent/renew`, authenticated by the `rk_` key, with the same `liveKey` checks as session and rotate.

While the key is not expired, revoked, or replaced: set `expires_at` to now plus the requested lifetime, or plus its current lifetime if none was requested. If a lifetime was requested, store it as `lifetime_seconds`. The id, family, and secret do not change. The response is `{ expires_at }`.

CLI: `rift key renew [--expires-in 90d]`, run by the agent.

### D3: The owner renews the same key

`rift agent renew KEY_ID` (the owner or a space admin) updates that row the same way, including when `expires_at` is already past. It prints the new expiry and no secret.

An expired key cannot call D2. The owner runs D3, and the secret the agent already holds works again.

Never renewable:

- Revoked. It stays dead, including rotated descendants. Bring the agent back with `rift agent create`.
- Replaced. Renew the family's live key. Renewing the replaced row returns 409 with the live key's id.

### D4: Callers

- Delete `renewAgentKey`. `agent renew` calls the in-place update. The audit row is "key renewed", with the key id and the new expiry.
- `rift agent renew` extends the existing key. The stored secret keeps working, including after expiry. Add `rift key renew` beside `rift key rotate`. Rotate still replaces the secret.
- P1.3 rule 9 is superseded by D1 and by the renew/rotate split above.

## Done when

- `rift agent create` with no `--expires-in` expires in 30 days. `--expires-in 90d` expires in 90. `--expires-in 7d` is refused.
- `rift key renew` moves `expires_at`, leaves the key id and secret unchanged, and file routes keep working.
- The owner renews a key that expired an hour ago: the same secret works on the next request. The command prints no secret.
- The owner renews a revoked key: refused. A replaced key: 409 with the live key id.
- `rift agent renew` returns no `token` field.
