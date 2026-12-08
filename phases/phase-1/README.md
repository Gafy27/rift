# Phase 1 — Spaces

**Objective:** a human signs in once and, from the CLI, creates spaces, lists them, switches to one, and creates keys. Every key that touches files belongs to one space. The role is the role on that key.

**Status:** designing (2026-11-21). P1.2 and P1.3 are drafts that amend P1.1's key rules. P1.4 amends P1.3. No program or tickets exist for them yet.

| File | What |
|------|------|
| `PHASE1_P1.1_SPACES.md` | Spec. Account key (`rak_`) manages spaces. Space key (`rk_`) does file work. |
| `PHASE1_P1.1_SPACES_TICKETS.md` | Tickets 1–4, in order. |
| `PHASE1_P1.2_MEMBERSHIPS.md` | **draft** (2026-11-21) P1.2 memberships — no long-lived human key: a 12-hour `rak_` access token plus a rotating `rrt_` refresh token from `rift login`; access from a membership row. Amends P1.1 rules 1, 2, 4. |
| `PHASE1_P1.3_AGENT_ALLOW_LIST.md` | **draft** (2026-11-21) P1.3 agent credentials — one long `rk_` per agent per space, used only to get 30-minute `rst_` session tokens; rotation with a 5-minute overlap, reuse detection, branch-prefix scope, audit. Amends P1.1 rules 3, 4 for agents. Depends on P1.2. |
| `PHASE1_P1.4_AGENT_SELF_SERVICE.md` | **draft** (2026-11-21) P1.4 — any `write` member creates agents they own; each key lives its `lifetime_seconds` (1–30 days) and rotation sets a fresh expiry from it; an expired agent is renewed by its owner with a new key (`rift agent renew`), keeping its name and membership; rotate checks membership and removal revokes keys; an agent's role is capped at its owner's. Amends P1.3 rules 3, 7, 8, 9. |
