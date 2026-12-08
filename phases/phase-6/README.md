# Phase 6: Google sign-in, keys that renew

**Objective:** A person signs in with Google, or with an emailed 6-digit code. An agent key lasts 30 days by default, or 90 if asked, and renewal moves that key's deadline. The secret stays. The agent is not recreated.

**Status:** designing (2026-11-22). P6.1 and P6.2 are independent.

## Leave alone

- `rift login` loopback: the browser opens, a one-time handoff is issued, `exchangeHandoff` redeems it. The 30-day browser session and refresh tokens stay.
- Who may sign in stays a grant in `account_access` or a membership. P6.1 adds Google beside the emailed code.
- `rift key rotate` stays: a new secret, a 5-minute overlap, and reuse revokes the family ([P1.3](../phase-1/PHASE1_P1.3_AGENT_ALLOW_LIST.md) rules 9 and 10). Renewal is not rotation.
- Session tokens (`rst_`, 30 minutes, renewed by the CLI) stay.

## Files

| File | What |
|------|------|
| `PHASE6_P6.1_GOOGLE_SIGN_IN.md` | Google sign-in beside an emailed 6-digit code. The mailer and SMTP config stay. |
| `PHASE6_P6.2_AGENT_KEY_RENEWAL.md` | Key lifetime is 30 days, or 90. Renewal extends the same key. |

No shared code. Either can land first.
